import type { SessionInfo, SessionMessageInfo } from "@opencode/client"
import type { SessionContext } from "@opencode/plugin/promise/session"
import type { Autocompaction, RequestOwner } from "./autocompaction.ts"
import { inputBudget, unavailableLimits } from "./auto-state.ts"
import { blockMessages } from "./blocks.ts"
import { budgetScope, budgetUnits, estimateBudget, prepareBudget, recordRequest, type BudgetReading, type BudgetState, type BudgetUnit } from "./budget.ts"
import { AGENT, EDIT_AGENT, type Settings } from "./config.ts"
import { hash, historyHash } from "./fingerprint.ts"
import { protectedMessages } from "./history.ts"
import type { pluginHost, PluginContext } from "./host.ts"
import { readPolicy, type Policy } from "./ledger.ts"
import { requireNoUndo, type Envelope } from "./model.ts"
import { modelView, transcriptView } from "./normalize.ts"
import { projectContext, projectRequest } from "./projection.ts"
import type { RuntimeCapture, Storage } from "./storage.ts"
import { SUMMARIZER_SYSTEM, SUMMARY_EDIT_SYSTEM } from "./summarize.ts"
import { tokenBasis, type TokenBasis } from "./tokens.ts"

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

function definition(value: { canonical?: string; package?: string; settings?: unknown; headers?: unknown; body?: unknown; compatibility?: unknown }) {
  const { canonical, package: integration, settings, headers, body, compatibility } = value
  return { canonical, package: integration, settings, headers, body, compatibility }
}

function selection(session: SessionInfo) {
  return hash([session.agent, session.model?.providerID, session.model?.id, session.model?.variant ?? "default"])
}

// The selector and the effective model are separate identities. A router may
// keep the former constant while changing the model that must fit the request.
async function requestRoute(ctx: PluginContext, event: SessionContext, session: SessionInfo, config: Settings, epoch?: string) {
  const { providerID, id, variant } = event.model
  const choice = { providerID, modelID: id, variant }
  const lookup = async () => (await ctx.model.list()).data.find(model => model.id === id && model.providerID === providerID)
  const selected = await lookup()
  if (!selected) throw new Error(unavailableLimits(choice))
  const model = modelView(selected)
  const basis = tokenBasis(choice, model, config.tokenizer)
  const changes = event.messages.flatMap((message, index) => message.role === "system" && message.tools ? [[index, message.tools]] : [])
  const toolUpdates = changes.length ? hash({ changes, tools: event.tools }) : undefined
  const effort = event.messages.flatMap((message, index) =>
    message.role === "system" && message.content.length === 1 && message.content[0].type === "effort" ? [[index, message.content[0]]] : [])
  const scopeFor = async (target: typeof selected) => {
    const provider = (await ctx.provider.get({ providerID })).data
    return budgetScope({ model: event.model, agent: event.agent }, basis, {
      hostVersion: ctx.app.version, historyEpoch: epoch, toolUpdates, effortUpdates: effort.length ? effort : undefined,
      provider: { ...definition(provider), integrationID: provider.integrationID, identity: provider.experimental?.identity },
      model: {
        ...definition(target), modelID: target.modelID, capabilities: target.capabilities,
        variant: target.variants.find(entry => entry.id !== "default" && entry.id === variant),
      },
      overrides: Object.fromEntries(Object.entries(event.options).filter(([key]) => key !== "maxTokens")),
    })
  }
  const scope = await scopeFor(selected)
  const initial = selection(session)
  const valid = async () => {
    if (selection(await ctx.session.get({ sessionID: session.id })) !== initial) return false
    const target = await lookup()
    return !!target && hash(target.limit) === hash(selected.limit) && await scopeFor(target) === scope
  }
  return { choice, model, basis, scope, valid }
}

type Projection = ReturnType<typeof projectContext> & { key: string; units?: BudgetUnit[]; history?: string }

function accounting(
  event: SessionContext, native: SessionMessageInfo[], raw: Envelope[], policy: Policy,
  scope: string, basis: TokenBasis, previous: BudgetState | undefined, multiplier: number,
) {
  const incoming = [...event.messages]
  // One candidate per hook. Same-revision alternatives can have different content.
  let cached: Projection | undefined
  const project = (candidate: Policy) => {
    const key = hash(candidate)
    if (cached?.key !== key) cached = { key, ...projectContext(native, raw, incoming, candidate, event.model) }
    return cached
  }
  const initial = project(policy)
  const state = prepareBudget({ scope, model: event.model, agent: event.agent }, native, initial.messages, event.system, event.tools, basis, initial.key, previous, response => {
    const position = native.findIndex(message => message.id === response.id)
    const future = new Set(native.slice(position).map(message => message.id))
    const changed = policy.operations.findIndex(op => op.created >= response.time.created || op.sourceIDs.some(id => future.has(id)))
    if (changed < 0) return { messages: initial.messages, policy: initial.key }
    const historical = { ...policy, revision: changed, operations: policy.operations.slice(0, changed) }
    return { messages: projectRequest(native, raw, incoming, historical, event.model), policy: hash(historical) }
  })
  const measure = (candidate: Policy) => {
    const projection = project(candidate)
    const units = projection.units ??= budgetUnits(projection.messages, event.system, event.tools, basis)
    const budget = estimateBudget(units, state, multiplier)
    return { projection, units, budget }
  }
  return { state, measure, estimate: (candidate: Policy) => measure(candidate).budget }
}

function capture(event: SessionContext, measured: { projection: Projection; budget: BudgetReading }): RuntimeCapture {
  const { projection, budget } = measured
  const { providerID, id: modelID, variant } = event.model
  const chronological = event.messages.filter(message => message.role === "system")
    .map(message => message.content.flatMap(part => part.type === "text" ? [part.text] : []).join("\n"))
  return {
    sessionID: event.sessionID, time: Date.now(), model: { providerID, modelID, variant }, variant, agent: event.agent,
    historyHash: projection.history ??= historyHash(blockMessages(projection.blocks)), budget,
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

  async function currentSession(sessionID: string, owner?: RequestOwner) {
    const current = await adapter.nativeSession(sessionID)
    owner?.check()
    requireNoUndo(current)
    return current
  }

  async function context(event: SessionContext, owner?: RequestOwner) {
    const { sessionID } = event
    const current = await currentSession(sessionID, owner)
    if (owner) {
      owner.busySince = current.time.busy
      owner.check()
    }
    const policy = readPolicy(current)
    const helper = [AGENT, EDIT_AGENT].includes(event.agent) && current.metadata?.context_manager_job === true
    if (helper) isolateHelper(event)
    const native = await ctx.session.context({ sessionID })
    const raw = transcriptView(current, native, event.model)
    owner?.check()
    if (!owner || (helper && adapter.manualJob(sessionID))) {
      event.messages = projectRequest(native, raw, event.messages, policy, event.model)
      return
    }

    const route = await requestRoute(ctx, event, current, config, policy.epoch).catch(error => {
      if (helper && error instanceof Error) adapter.budgetFailure(sessionID, error.message)
      throw error
    })
    owner.check()
    // A stopped predecessor may already have admitted an artifact write.
    await writes.get(sessionID)?.catch(() => {})
    let previous = await store.budget(sessionID)
    owner.check()
    if (!previous && (current.fork || policy.epoch)) {
      const excludedReports = native.filter(message => message.type === "assistant").map(message => message.id)
      previous = { version: 2, scope: route.scope, excludedReports }
    }
    const { state, estimate, measure } = accounting(event, native, raw, policy, route.scope, route.basis, previous, config.autocompaction.estimateMultiplier)
    await persist(sessionID, owner, () => store.saveBudget(sessionID, state))
    owner.check()
    if (helper) {
      const { inputLimit } = inputBudget(route.model, 0)
      const { tokens } = estimate(policy)
      if (tokens > inputLimit) {
        const message = `Summary request budget ${tokens} exceeds helper input capacity ${inputLimit}; choose a larger model or prune first`
        adapter.budgetFailure(sessionID, message)
        throw new Error(message)
      }
    } else {
      await persist(sessionID, owner, () => store.saveCapture(capture(event, measure(policy))))
      owner.check()
      await auto.beforeRequest(raw, {
        model: route.choice, effectiveModel: route.model, protectedIDs: [...protectedMessages(native)], estimate, valid: route.valid,
      }, owner)
    }

    const latest = await currentSession(sessionID, owner)
    const final = measure(readPolicy(latest))
    const pending = recordRequest(state, native, final.units, final.projection.key)
    await persist(sessionID, owner, () => store.saveBudget(sessionID, pending))
    if (!helper) await persist(sessionID, owner, () => store.saveCapture(capture(event, final)))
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
