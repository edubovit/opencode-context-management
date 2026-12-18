import type { ModelInfo, ProviderInfo, SessionInfo, SessionMessageInfo } from "@opencode/client"
import type { SessionContext } from "@opencode/plugin/promise/session"
import { unavailableLimits } from "./auto-state.ts"
import { budgetScope } from "./budget.ts"
import type { Settings } from "./config.ts"
import { hash } from "./fingerprint.ts"
import type { PluginContext } from "./host.ts"
import { modelView } from "./normalize.ts"
import { tokenBasis } from "./tokens.ts"

function definition(value: ProviderInfo | ModelInfo) {
  const { canonical, package: integration, settings, headers, body, compatibility } = value
  return { canonical, package: integration, settings, headers, body, compatibility }
}

function selection(session: SessionInfo) {
  return hash([session.agent, session.model?.providerID, session.model?.id, session.model?.variant ?? "default"])
}

function effortUpdates(event: SessionContext) {
  return event.messages.flatMap((message, index) =>
    message.role === "system" && message.content.length === 1 && message.content[0].type === "effort" ? [[index, message.content[0]] as const] : [])
}

function incompatibleEffort(settings?: Record<string, unknown>, body?: Record<string, unknown>) {
  const experimental = settings?.experimental
  const reasoning = body?.reasoning
  return settings?.reasoningMode === "pro" || settings?.contextManagement !== undefined || body?.context_management !== undefined ||
    (!!experimental && typeof experimental === "object" && "persistentReasoning" in experimental) ||
    (!!reasoning && typeof reasoning === "object" && ("effort" in reasoning || ("mode" in reasoning && reasoning.mode === "pro")))
}

function effortSettings(target: ModelInfo, variant: string) {
  const entry = target.variants.find(item => item.id === variant)
  if (!entry || !/^(none|minimal|low|medium|high|xhigh|max)$/.test(variant)) return
  const { id, settings, ...rest } = entry
  if (settings?.reasoningEffort !== id || incompatibleEffort(settings, entry.body)) return
  const { reasoningEffort, ...other } = settings
  return hash({ ...rest, settings: other })
}

// Recreate the previous request's exact scope only for a continuous sequence
// of effort updates appended after its reply. Never relax the live gate check.
function effortTransition(
  event: SessionContext, target: ModelInfo, provider: ProviderInfo,
  native: readonly SessionMessageInfo[], updates: ReturnType<typeof effortUpdates>,
) {
  if (!updates.length || target.compatibility?.supportsEffortUpdates !== true) return
  if (incompatibleEffort(event.options) || incompatibleEffort(target.settings, target.body) || incompatibleEffort(provider.settings, provider.body)) return
  const { providerID, id, variant } = event.model
  if (!variant || (event.options.reasoningEffort !== undefined && event.options.reasoningEffort !== variant)) return
  const index = native.findLastIndex(message => message.type === "assistant")
  const reply = native[index]
  if (reply?.type !== "assistant" || !reply.model.variant) return
  const position = event.messages.findLastIndex(message => message.id === reply.id && message.role === "assistant")
  if (position < 0) return
  const changes = native.slice(index + 1).filter(message => message.type === "model-switched")
  const appended = updates.filter(([at]) => at > position)
  if (!changes.length || appended.length !== changes.length) return
  const previous = updates.slice(0, -changes.length)
  if (previous.length && previous.at(-1)![1].effort !== reply.model.variant) return
  const settings = effortSettings(target, variant)
  if (!settings || effortSettings(target, reply.model.variant) !== settings) return
  let from = reply.model.variant
  for (const [i, change] of changes.entries()) {
    const marker = appended[i][1]
    const to = change.model.variant
    if (change.previous?.providerID !== providerID || change.previous.id !== id || change.previous.variant !== from ||
        change.model.providerID !== providerID || change.model.id !== id || !to || effortSettings(target, to) !== settings ||
        marker.previous !== from || marker.effort !== to) return
    from = to
  }
  if (from === variant) return { variant: reply.model.variant, reportID: reply.id, updates: previous }
}

// Sample only the connection ID. Never resolve a credential or include its
// label, environment variable, or any error from the connection in diagnostics.
async function account(ctx: PluginContext, provider: ProviderInfo) {
  if (provider.experimental?.identity !== undefined) return { kind: "identity" }
  try {
    if (!ctx.integration?.connection?.active) return { kind: "unsupported" }
    const active = await ctx.integration.connection.active(provider.integrationID ?? provider.id)
    if (active === undefined) return { kind: "none" }
    if (active.type === "env") return { kind: "env" }
    if (active.type === "credential" && typeof active.id === "string" && active.id.trim())
      return { kind: "credential", credentialHash: hash(active.id) }
  } catch { /* No reliable usage baseline or resumable pause on lookup failure. */ }
  return { kind: "unavailable" }
}

// Only 2.6+ stamps stored replies. The current account is evidence for an
// already absent empty reasoning part; it never supplies request content.
export async function replayTarget(ctx: PluginContext, model: SessionContext["model"]) {
  const provider = (await ctx.provider.get({ providerID: model.providerID })).data
  if (provider.id !== model.providerID) return model
  return { ...model, credentialHash: (await account(ctx, provider)).credentialHash }
}

// A router may keep the session selector constant while changing the model
// that must fit the request. Recheck both before admitting a held request.
export async function requestRoute(ctx: PluginContext, event: SessionContext, session: SessionInfo, config: Settings, native: readonly SessionMessageInfo[], epoch?: string) {
  const { providerID, id, variant } = event.model
  const choice = { providerID, modelID: id, variant }
  const lookup = async () => (await ctx.model.list()).data.find(model => model.id === id && model.providerID === providerID)
  const selected = await lookup()
  if (!selected) throw new Error(unavailableLimits(choice))
  const model = modelView(selected)
  const basis = tokenBasis(choice, model, config.tokenizer)
  const changes = event.messages.flatMap((message, index) => message.role === "system" && message.tools ? [[index, message.tools]] : [])
  const toolUpdates = changes.length ? hash({ changes, tools: event.tools }) : undefined
  const effort = effortUpdates(event)
  const scopeFor = async (target: ModelInfo, initial = false) => {
    const provider = (await ctx.provider.get({ providerID })).data
    if (provider.id !== providerID) throw new Error(unavailableLimits(choice))
    const { kind, credentialHash } = await account(ctx, provider)
    const overrides = Object.fromEntries(Object.entries(event.options).filter(([key]) => key !== "maxTokens"))
    const scopeOf = (level: string | undefined, updates: typeof effort) => budgetScope({ model: { ...event.model, variant: level }, agent: event.agent, credentialHash }, basis, {
      hostVersion: ctx.app.version, historyEpoch: epoch, toolUpdates, effortUpdates: updates.length ? updates : undefined,
      provider: {
        ...definition(provider), activation: provider.activation, integrationID: provider.integrationID,
        identity: provider.experimental?.identity, connection: kind,
      },
      model: {
        ...definition(target), modelID: target.modelID, capabilities: target.capabilities, limit: target.limit,
        type: target.type, family: target.family, defaultVariant: target.experimental?.defaultVariant,
        variant: target.variants.find(entry => entry.id !== "default" && entry.id === level),
      },
      overrides: level !== variant && overrides.reasoningEffort !== undefined ? { ...overrides, reasoningEffort: level } : overrides,
    })
    const prior = initial ? effortTransition(event, target, provider, native, effort) : undefined
    const previousEffort = prior && { variant: prior.variant, reportID: prior.reportID, scope: scopeOf(prior.variant, prior.updates) }
    return { scope: scopeOf(variant, effort), previousEffort, credentialHash: /^v?2\.[45]\./.test(ctx.app.version) ? undefined : credentialHash, reportsAvailable: kind !== "unavailable" }
  }
  const observed = await scopeFor(selected, true)
  const initial = selection(session)
  let live = observed.reportsAvailable
  const valid = async () => {
    if (!live) return false
    try {
      const current = await ctx.session.get({ sessionID: session.id })
      const target = selection(current) === initial && await lookup()
      if (!target || (await scopeFor(target)).scope !== observed.scope) live = false
    } catch { live = false }
    // A late successful read cannot undo a switch another check observed.
    return live
  }
  return { choice, model, basis, ...observed, valid }
}
