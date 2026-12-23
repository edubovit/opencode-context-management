import type { Message } from "@opencode/ai"
import type { SessionMessageInfo } from "@opencode/client"
import { z } from "zod"
import { arrayPrefixes, hash } from "./fingerprint.ts"
import type { TokenBasis } from "./tokens.ts"
import { budgetUnits, localTokens, outputUnits, type BudgetUnit } from "./budget-units.ts"
export { budgetUnits, localTokens, type BudgetUnit } from "./budget-units.ts"

const count = z.number().int().nonnegative()
const unitSchema = z.object({ key: z.string(), tokens: count })
const prefixSchema = z.object({ length: count, hash: z.string() })
const anchorSchema = z.object({
  reportID: z.string(), prefix: prefixSchema, policy: z.string(), units: z.array(unitSchema),
  input: count, output: count, matched: z.boolean(),
  inputUnitCount: count.optional(), effortSwitch: z.literal(true).optional(),
})
export const BUDGET_VERSION = 3
// Older units used different media or reasoning counts. Preserve ownership
// and exclusions, and reconstruct a compatible report before pairing again.
export const budgetStateSchema = z.object({
  version: z.literal([1, 2, BUDGET_VERSION]), scope: z.string(), excludedReports: z.array(z.string()).optional(),
  pending: z.object({ prefix: prefixSchema, policy: z.string(), units: z.array(unitSchema) }).optional(),
  anchor: anchorSchema.optional(),
}).refine(({ version, anchor }) => {
  if (version !== BUDGET_VERSION || !anchor) return true
  if (!anchor.matched) return anchor.inputUnitCount === undefined && !anchor.effortSwitch
  return anchor.inputUnitCount !== undefined && anchor.inputUnitCount <= anchor.units.length
}, "Invalid measured input boundary").transform(({ version, scope, excludedReports, ...samples }) => ({
  version: BUDGET_VERSION, scope,
  ...(excludedReports ? { excludedReports } : {}),
  ...(version === BUDGET_VERSION ? samples : {}),
} as const))
export type BudgetState = z.infer<typeof budgetStateSchema>
export type BudgetReading = {
  tokens: number; local: number; source: "provider-matched" | "provider-unpaired" | "local-fallback"
  added: number; removed: number
  reported?: { messageID: string; input: number; output: number }
}
export type BudgetIdentity = {
  scope: string; model: Assistant["model"]; agent: string
  credentialHash?: string; reportsAvailable?: boolean
  previousEffort?: { scope: string; variant: string; reportID: string }
}
type Assistant = Extract<SessionMessageInfo, { type: "assistant" }>

export function budgetScope(identity: Pick<BudgetIdentity, "model" | "agent" | "credentialHash">, basis: TokenBasis, configuration: unknown) {
  return hash({
    model: { ...identity.model, variant: identity.model.variant ?? "default" }, agent: identity.agent,
    credentialHash: identity.credentialHash, tokenizer: { encoding: basis.encoding, library: basis.library }, configuration,
  })
}

// Share only within a single hook, over its unchanged native snapshot.
export function nativePrefixes(native: readonly SessionMessageInfo[]) {
  return arrayPrefixes(native, message => message)
}

function reported(message: Assistant, identity: BudgetIdentity, variant = identity.model.variant) {
  if (message.error || !message.finish || ["error", "content-filter", "unknown"].includes(message.finish) ||
      message.time.completed === undefined || !message.tokens || message.agent !== identity.agent ||
      message.model.providerID !== identity.model.providerID || message.model.id !== identity.model.id ||
      (message.model.variant ?? "default") !== (variant ?? "default")) return
  // Apply the same check to persisted anchors, pending replies and bootstrap.
  // An untagged route cannot claim a tagged reply, or vice versa.
  if ((message.credentialID === undefined ? undefined : hash(message.credentialID)) !== identity.credentialHash) return
  const values = [message.tokens.input, message.tokens.cache.read, message.tokens.cache.write, message.tokens.output, message.tokens.reasoning]
  if (values.some((value) => !Number.isSafeInteger(value) || value < 0)) return
  const input = values[0] + values[1] + values[2]
  const output = values[3] + values[4]
  if (!input || !Number.isSafeInteger(input + output)) return
  return { input, output }
}

function baselineMessages(native: readonly SessionMessageInfo[], index: number, messages: readonly Message[]) {
  const before = new Set(native.slice(0, index + 1).map(message => message.id))
  // Anonymous results can reuse an earlier call ID. When ownership is
  // ambiguous, count those results as additions to the reconstructed request.
  const earlierTools = new Set<string>()
  for (const [i, message] of native.entries()) if (message.type === "assistant") {
    for (const part of message.content) if (part.type === "tool") {
      if (i < index) earlierTools.add(part.id)
      else earlierTools.delete(part.id)
    }
  }
  return messages.filter(message => message.role !== "system" && (message.id ? before.has(message.id) : message.role === "tool"))
    .map(message => {
      if (message.role === "tool") return { ...message, content: message.content.filter(part => earlierTools.has(part.id)) }
      if (message.role === "assistant") return { ...message, content: message.content.filter(part => part.type !== "tool-result" || earlierTools.has(part.id)) }
      return message
    })
}

export function prepareBudget(
  identity: BudgetIdentity, native: readonly SessionMessageInfo[], current: readonly Message[],
  system: readonly { text: string }[], tools: Record<string, unknown>, basis: TokenBasis, policy: string,
  saved?: BudgetState, bootstrap?: (response: Assistant) => { messages: readonly Message[]; policy: string },
  prefix = nativePrefixes(native),
): BudgetState {
  const matches = (expected: z.infer<typeof prefixSchema>) =>
    expected.length <= native.length && expected.hash === prefix(expected.length).hash
  const reset = (): BudgetState => ({
    version: BUDGET_VERSION, scope: identity.scope, excludedReports: native.filter(message => message.type === "assistant").map(message => message.id),
  })
  if (identity.reportsAvailable === false) return reset()
  const changed = saved && saved.scope !== identity.scope
  const prior = changed ? identity.previousEffort : undefined
  if (changed && saved.scope !== prior?.scope) return reset()
  const state: BudgetState = { version: BUDGET_VERSION, scope: identity.scope, ...(saved?.excludedReports ? { excludedReports: saved.excludedReports } : {}) }
  const boundary = native.findLastIndex((message) => message.type === "compaction" && message.status === "completed")
  const excluded = new Set(state.excludedReports)
  const index = native.findLastIndex((message, index) => {
    if (index <= boundary || message.type !== "assistant" || excluded.has(message.id)) return false
    if (prior && message.id !== prior.reportID) return false
    return !!reported(message, identity, prior?.variant)
  })
  // Keep the newest verified measurement across retries and failed steps.
  // The prefix hash binds the original variant even after an effort switch.
  const anchor = saved?.anchor
  if (!changed && anchor && anchor.prefix.length - 1 >= index && anchor.prefix.length - 1 > boundary) {
    const report = native[anchor.prefix.length - 1]
    if (report?.type === "assistant" && report.id === anchor.reportID && !excluded.has(report.id) &&
        reported(report, identity, anchor.effortSwitch ? report.model.variant : identity.model.variant) && matches(anchor.prefix))
      return { ...state, anchor }
  }
  const response = native[index]
  const pending = saved?.pending
  const paired = pending && pending.prefix.length === index && matches(pending.prefix)
  if (changed && !paired) return reset()
  if (response?.type !== "assistant") return state
  const usage = reported(response, identity, prior?.variant)!
  const sample = { reportID: response.id, prefix: prefix(index + 1), ...usage }
  if (paired) {
    const units = [...pending.units, ...outputUnits(response, basis)]
    return { ...state, anchor: {
      ...sample, policy: pending.policy, units, matched: true, inputUnitCount: pending.units.length,
      ...(prior ? { effortSwitch: true } : {}),
    } }
  }
  const reference = bootstrap?.(response)
  const baseline = baselineMessages(native, index, reference?.messages ?? current)
  const units = budgetUnits(baseline, system, tools, basis, native)
  return { ...state, anchor: { ...sample, policy: reference?.policy ?? policy, units, matched: false } }
}

export function recordRequest(
  state: BudgetState, native: readonly SessionMessageInfo[], units: BudgetUnit[], policy: string,
  prefix = nativePrefixes(native),
): BudgetState {
  return { ...state, pending: { prefix: prefix(native.length), policy, units } }
}

export function estimateBudget(current: readonly BudgetUnit[], state: BudgetState): BudgetReading {
  const local = localTokens(current)
  const anchor = state.anchor
  if (!anchor) return { tokens: local, local, source: "local-fallback", added: local, removed: 0 }
  const remaining = new Map<string, number>()
  for (const item of current) {
    const key = `${item.key}:${item.tokens}`
    remaining.set(key, (remaining.get(key) ?? 0) + 1)
  }
  let added = local, removed = 0
  // Bound removal credit separately for the prompt and the reply. A large
  // overestimate of an old tool result cannot erase a retained response.
  const retained = (start: number, end: number, measured: number) => {
    let original = 0, missing = 0
    for (let i = start; i < end; i++) {
      const item = anchor.units[i]
      original += item.tokens
      const key = `${item.key}:${item.tokens}`
      const count = remaining.get(key)
      if (!count) missing += item.tokens
      else {
        remaining.set(key, count - 1)
        added -= item.tokens
      }
    }
    removed += missing
    const credit = original > measured ? Math.floor(measured * missing / original) : missing
    return measured - credit
  }
  const end = anchor.units.length
  const measured = anchor.inputUnitCount === undefined ? retained(0, end, anchor.input + anchor.output)
    : retained(0, anchor.inputUnitCount, anchor.input) + retained(anchor.inputUnitCount, end, anchor.output)
  const forecast = measured + added
  const tokens = anchor.matched ? forecast : Math.max(local, forecast)
  if (!Number.isSafeInteger(tokens)) throw new Error("Provider budget is outside supported numeric bounds")
  return { tokens, local, source: anchor.matched ? "provider-matched" : "provider-unpaired", added, removed, reported: { messageID: anchor.reportID, input: anchor.input, output: anchor.output } }
}
