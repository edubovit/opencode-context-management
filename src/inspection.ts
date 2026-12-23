import type { AutoState } from "./auto-state.ts"
import type { Settings } from "./config.ts"
import { activeMessages, historyHash, project, readPolicy, type Block, type Envelope, type Policy } from "./context.ts"
import type { SessionSnapshot } from "./host-contract.ts"
import { lastReportedUsage } from "./metrics.ts"
import type { Model, ModelChoice, Session } from "./model.ts"
import { pruningTargets } from "./operations.ts"
import { revertPolicy } from "./revert.ts"
import { turnIndex } from "./status.ts"
import type { RuntimeCapture } from "./storage.ts"
import { bindPruneRule, type PruneRule } from "./text.ts"
import { tokenBasis, type TokenBasis } from "./tokens.ts"

type InspectionData = {
  session: Session
  policy: Policy
  blocks: Block[]
  fingerprint: string
  runtime?: RuntimeCapture
  models: Model[]
  main?: ModelChoice
  tokenizer: TokenBasis
  pruneRule: PruneRule
  usage?: ReturnType<typeof lastReportedUsage>
  auto?: AutoState
  idle?: boolean
}

export type Loaded = InspectionData & { raw: Envelope[] }
export type ProjectedView = InspectionData & { sourceTurns: [string, number][] }
export type View = Loaded | ProjectedView

export function sessionModel(session: Session, raw: Envelope[], models: Model[]): ModelChoice | undefined {
  const active = session.model
  if (active) return { providerID: active.providerID, modelID: active.id, variant: active.variant }
  // An unselected session can continue on its own last model, independently of the server default.
  const history = activeMessages(raw, session.revert)
  const last = history.findLast(message => message.info.kind === "assistant")?.info
  if (last?.role === "assistant") {
    const { providerID, modelID, variant } = last
    if (models.some(model => model.id === modelID && model.providerID === providerID)) return { providerID, modelID, variant }
    return undefined
  }
  const user = history.findLast(message => message.info.role === "user")?.info
  return user?.role === "user" && user.model.providerID && user.model.modelID ? user.model : undefined
}

export function mainTokenizer(main: ModelChoice | undefined, models: Model[], config: Settings) {
  const model = models.find(model => model.id === main?.modelID && model.providerID === main.providerID)
  return tokenBasis(main, model, config.tokenizer)
}

export function loadInspection({ session, messages: raw, runtime, models, auto, idle }: SessionSnapshot, config: Settings): Loaded {
  const saved = readPolicy(session)
  const policy = session.revert ? revertPolicy(raw, saved, session.revert.messageID) : saved
  const main = sessionModel(session, raw, models)
  const tokenizer = auto?.pause?.tokenizer ?? mainTokenizer(main, models, config)
  return {
    session, raw, policy, blocks: project(activeMessages(raw, session.revert), policy), fingerprint: historyHash(raw),
    runtime, models, main, tokenizer, pruneRule: bindPruneRule(config.prune, tokenizer), usage: lastReportedUsage(raw), auto, idle,
  }
}

// The terminal needs exact visible block pre-images to propose edits. Keep
// hidden history, restoration bytes and the duplicate metadata ledger local.
export function projectInspection({ raw, blocks, session, ...data }: Loaded): ProjectedView {
  const { metadata: _metadata, ...identity } = session
  return {
    ...data, session: identity,
    sourceTurns: [...turnIndex(activeMessages(raw, session.revert))],
    blocks: blocks.map(block => {
      const { previous: _previous, pruning: _pruning, segments: _segments, ...visible } = block
      const restorePruning = pruningTargets(block)
      return restorePruning.length ? { ...visible, restorePruning } : visible
    }),
  }
}
