import type { SessionInfo, SessionMessageInfo } from "@opencode/client"
import type { SessionContext } from "@opencode/plugin/promise/session"
import type { Autocompaction, RequestOwner } from "./autocompaction.ts"
import { inputBudget } from "./auto-state.ts"
import { blockMessages } from "./blocks.ts"
import { BUDGET_VERSION, budgetUnits, estimateBudget, nativePrefixes, prepareBudget, recordRequest, type BudgetReading, type BudgetState, type BudgetUnit } from "./budget.ts"
import { AGENT, EDIT_AGENT, type Settings } from "./config.ts"
import { hash, historyHash } from "./fingerprint.ts"
import { protectedMessages } from "./history.ts"
import type { pluginHost, PluginContext } from "./host.ts"
import { requireHelperInput } from "./host-response.ts"
import { atLeast26 } from "./host-version.ts"
import { readPolicy, type Policy } from "./ledger.ts"
import { requireNoUndo, type Envelope } from "./model.ts"
import { sessionView, transcriptView } from "./normalize.ts"
import { projectContext, projectRequest } from "./projection.ts"
import { replayTarget, requestRoute } from "./request-route.ts"
import type { RuntimeCapture, Storage } from "./storage.ts"
import { SUMMARIZER_SYSTEM, SUMMARY_EDIT_SYSTEM } from "./summarize.ts"

function isolateHelper(event: SessionContext) {
  event.system = [{ type: "text", text: event.agent === EDIT_AGENT ? SUMMARY_EDIT_SYSTEM : SUMMARIZER_SYSTEM }]
  event.tools = {}
  // Chronological declarations can re-advertise tools after clearing event.tools.
  event.messages = event.messages.flatMap<typeof event.messages[number]>(message => {
    if (message.role !== "system" || !message.tools) return [message]
    const { tools: _, ...rest } = message
    return rest.content.length || rest.metadata !== undefined || rest.id !== undefined ? [rest] : []
  })
}

// Before 2.6.5 Code Mode's history-free llm() could reach generate.
// Newer hosts always include session history in this hook.
function standalonePrompt(event: SessionContext) {
  const [message] = event.messages
  return event.messages.length === 1 && message.role === "user" && message.id === undefined && message.metadata === undefined &&
    message.content.every(part => part.type === "text" || part.type === "media") &&
    event.system.length <= 1 && event.system.every(part => part.metadata === undefined)
}

type Projection = ReturnType<typeof projectContext> & { key: string; units?: BudgetUnit[]; history?: string }

function accounting(
  event: SessionContext, native: SessionMessageInfo[], raw: Envelope[], policy: Policy,
  route: Awaited<ReturnType<typeof requestRoute>>,
  previous: BudgetState | undefined,
) {
  const { scope, basis, credentialHash, reportsAvailable } = route
  const target = { ...event.model, credentialHash }
  const incoming = [...event.messages]
  // One candidate per hook. Same-revision alternatives can have different content.
  let cached: Projection | undefined
  const project = (candidate: Policy) => {
    const key = hash(candidate)
    if (cached?.key !== key) cached = { key, ...projectContext(native, raw, incoming, candidate, target) }
    return cached
  }
  const initial = project(policy)
  const prefix = nativePrefixes(native)
  const identity = { scope, model: event.model, agent: event.agent, credentialHash, reportsAvailable, previousEffort: route.previousEffort }
  const state = prepareBudget(identity, native, initial.messages, event.system, event.tools, basis, initial.key, previous, response => {
    const position = native.findIndex(message => message.id === response.id)
    const future = new Set(native.slice(position).map(message => message.id))
    const changed = policy.operations.findIndex(op => op.created >= response.time.created || op.sourceIDs.some(id => future.has(id)))
    if (changed < 0) return { messages: initial.messages, policy: initial.key }
    const historical = { ...policy, revision: changed, operations: policy.operations.slice(0, changed) }
    return { messages: projectRequest(native, raw, incoming, historical, target), policy: hash(historical) }
  }, prefix)
  const measure = (candidate: Policy) => {
    const projection = project(candidate)
    const units = projection.units ??= budgetUnits(projection.messages, event.system, event.tools, basis, native)
    const budget = estimateBudget(units, state)
    return { projection, units, budget }
  }
  return { state, prefix, measure, estimate: (candidate: Policy) => measure(candidate).budget }
}

function capture(event: SessionContext, measured: { projection: Projection; budget: BudgetReading }, limits: ReturnType<typeof inputBudget>): RuntimeCapture {
  const { projection, budget } = measured
  const { providerID, id: modelID, variant } = event.model
  const chronological = event.messages.filter(message => message.role === "system")
    .map(message => message.content.flatMap(part => part.type === "text" ? [part.text] : []).join("\n"))
  return {
    sessionID: event.sessionID, time: Date.now(), model: { providerID, modelID, variant }, variant, agent: event.agent,
    historyHash: projection.history ??= historyHash(blockMessages(projection.blocks)), budget, limits,
    system: [...event.system.map(part => part.text), ...chronological],
    tools: Object.entries(event.tools).map(([id, tool]) => ({ id, description: tool.description, parameters: tool.input })),
    warnings: ["Captured at this plugin's context hook; later hooks, provider framing, media and opaque state are not fully counted."],
  }
}

export function requestHooks(ctx: PluginContext, adapter: ReturnType<typeof pluginHost>, auto: Autocompaction, config: Settings, store: Storage) {
  const writes = new Map<string, Promise<string>>()
  async function persist(sessionID: string, owner: RequestOwner, save: () => Promise<string>) {
    owner.check()
    const write = save()
    writes.set(sessionID, write)
    try { await write } finally { writes.delete(sessionID) }
  }

  async function context(event: SessionContext, owner?: RequestOwner) {
    const { sessionID } = event
    const snapshot = await adapter.requestSession(sessionID)
    const current = snapshot.session
    owner?.check()
    requireNoUndo(current)
    if (owner) {
      owner.busySince = current.time.busy
      owner.check()
    }
    const policy = readPolicy(current)
    const helper = [AGENT, EDIT_AGENT].includes(event.agent) && current.metadata?.context_manager_job === true
    if (helper) isolateHelper(event)
    if (!owner && (!policy.operations.length || (!atLeast26(ctx.app.version, 5) && standalonePrompt(event)))) return
    if (owner && helper) return adapter.dispatchHelper(sessionID, async (promptID, trigger) => {
      if (policy.operations.length) throw new Error("Summary helper history was edited")
      const native = await ctx.session.context({ sessionID })
      owner.check()
      requireHelperInput(native, event.messages, promptID)
      if (trigger === "manual") return
      await budgetRequest(event, owner, current, policy, native, true)
    })
    const native = snapshot.native ?? await ctx.session.context({ sessionID })
    owner?.check()
    // Visibility depends on the routed model. Only reuse the normalized
    // snapshot when it used this same provider and model.
    const sameModel = current.model?.providerID === event.model.providerID && current.model.id === event.model.id
    const raw = (sameModel && snapshot.messages) || transcriptView(current, native, event.model, policy)
    if (owner) return budgetRequest(event, owner, current, policy, native, false, raw)
    const target = native.some(message => message.type === "assistant" && message.credentialID &&
      message.content.some(part => part.type === "reasoning" && !part.text && part.native))
      ? await replayTarget(ctx, event.model) : event.model
    event.messages = projectRequest(native, raw, event.messages, policy, target)
  }

  async function budgetRequest(
    event: SessionContext, owner: RequestOwner, current: SessionInfo,
    policy: Policy, native: SessionMessageInfo[], helper: boolean,
    raw = transcriptView(current, native, event.model, policy),
  ) {
    const { sessionID } = event
    const route = await requestRoute(ctx, event, current, config, native, policy.epoch)
    owner.check()
    // A stopped predecessor may already have admitted an artifact write.
    await writes.get(sessionID)?.catch(() => {})
    let previous = await store.budget(sessionID)
    owner.check()
    if (!previous && (current.fork || policy.epoch)) {
      const excludedReports = native.filter(message => message.type === "assistant").map(message => message.id)
      previous = { version: BUDGET_VERSION, scope: route.scope, excludedReports }
    }
    const { state, prefix, estimate, measure } = accounting(event, native, raw, policy, route, previous)
    const limits = inputBudget(route.model, helper ? 0 : config.autocompaction.headroom)
    async function recheck() {
      const latest = await adapter.recheck(current)
      owner.check()
      requireNoUndo(latest.session)
      // An edit can change the ledger while the hook is held. Only reapply
      // it to these canonical messages if the original native input survived.
      if (latest.native && (latest.native.length !== native.length ||
          readPolicy(latest.session).epoch !== policy.epoch ||
          nativePrefixes(latest.native)(native.length).hash !== prefix(native.length).hash))
        throw new Error("Session history changed during request preparation; retry with the current context")
      return latest.session
    }

    await persist(sessionID, owner, () => store.saveBudget(sessionID, state))
    owner.check()
    if (helper) {
      const { inputLimit } = limits
      const { tokens } = estimate(policy)
      if (tokens > inputLimit)
        throw new Error(`Summary request budget ${tokens} exceeds helper input capacity ${inputLimit}; choose a larger model or prune first`)
    } else {
      await persist(sessionID, owner, () => store.saveCapture(capture(event, measure(policy), limits)))
      owner.check()
      await auto.beforeRequest(raw, {
        session: sessionView(await recheck()),
        model: route.choice, effectiveModel: route.model, protectedIDs: [...protectedMessages(native)], estimate, valid: route.valid,
      }, owner)
    }

    const final = measure(readPolicy(await recheck()))
    if (final.budget.tokens > limits.threshold)
      throw new Error("Final context exceeds the checked request budget; reduce the context and retry")
    const pending = recordRequest(state, native, final.units, final.projection.key, prefix)
    await persist(sessionID, owner, () => store.saveBudget(sessionID, pending))
    if (!helper) await persist(sessionID, owner, () => store.saveCapture(capture(event, final, limits)))
    owner.check()
    event.messages = final.projection.messages
  }

  return {
    async primary(event: SessionContext) {
      const owner = auto.beginRequest(event.sessionID)
      try { await context(event, owner) } finally { owner.release() }
    },
    generate: (event: SessionContext) => context(event),
    drain: () => Promise.allSettled(writes.values()),
  }
}
