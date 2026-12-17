import type { Model, ModelChoice, Session } from "./model.ts"
import type { BudgetReading } from "./budget.ts"
import type { TokenBasis } from "./tokens.ts"

export const AUTO_KEY = "opencode_context_autocompaction"
export const STRATEGIES = ["MANUAL", "AUTO_PER_TURN", "AUTO_SESSION"] as const
export type Strategy = typeof STRATEGIES[number]
export type Expected = { revision: number; fingerprint: string }
export type Pause = {
  id: string; userID: string; phase: "manual" | "auto" | "resuming" | "aborting" | "invalid"
  tokens: number; threshold: number; inputLimit: number; derived: boolean; message: string
  protectedIDs?: string[]
  accounting?: BudgetReading
  tokenizer?: TokenBasis
}
export type AutoState = { strategy: Strategy; pause?: Pause }
export type AutoWarning = { sessionID: string; pauseID: string; message: string }
export type AutoCommand = { action: "strategy"; strategy: Strategy } | { action: "run" | "resume" | "abort"; pauseID: string; model?: ModelChoice }
export type AutoControl = {
  state(sessionID: string): Promise<AutoState>
  command(sessionID: string, command: AutoCommand): Promise<AutoState>
  commit(sessionID: string, metadata: Record<string, unknown>, expected: Expected): Promise<void>
}

export function strategy(session: Pick<Session, "metadata" | "parentID">): Strategy {
  const state = session.metadata?.[AUTO_KEY] as AutoState | undefined
  const selected = state && STRATEGIES.includes(state.strategy) ? state.strategy : "AUTO_PER_TURN"
  return session.parentID && selected === "MANUAL" ? "AUTO_PER_TURN" : selected
}

export function unavailableLimits(choice: ModelChoice) {
  return `Cannot verify input limits for effective model ${choice.providerID}/${choice.modelID}: it is not in OpenCode's available model list. Select a visible model directly or configure the router to use a visible target.`
}

export function inputBudget(model: Pick<Model, "limit">, headroom: number) {
  const { context, input, output } = model.limit
  const derived = input === undefined || input === 0
  // Claude Agent reports a known window but zero (unknown) output. Keep
  // OpenCode's summary reserve even on helpers, which have no extra headroom.
  const configured = derived ? context - (output === 0 ? 16_000 : output) : input
  if (!Number.isFinite(configured) || configured <= 0 || (derived && output < 0))
    throw new Error("Autocompaction needs a valid model input limit, or context and output limits. Configure the model limits before starting this run.")
  const inputLimit = Number.isFinite(context) && context > 0 ? Math.min(configured, context) : configured
  const threshold = inputLimit - headroom
  if (threshold <= 0) throw new Error(`Autocompaction headroom ${headroom} must be smaller than the model input budget ${inputLimit}`)
  return { inputLimit, threshold, derived }
}
