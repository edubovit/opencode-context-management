import type { ModelInfo, ProviderInfo, SessionInfo } from "@opencode/client"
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
export async function requestRoute(ctx: PluginContext, event: SessionContext, session: SessionInfo, config: Settings, epoch?: string) {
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
  const scopeFor = async (target: ModelInfo) => {
    const provider = (await ctx.provider.get({ providerID })).data
    if (provider.id !== providerID) throw new Error(unavailableLimits(choice))
    const { kind, credentialHash } = await account(ctx, provider)
    const scope = budgetScope({ model: event.model, agent: event.agent, credentialHash }, basis, {
      hostVersion: ctx.app.version, historyEpoch: epoch, toolUpdates, effortUpdates: effort.length ? effort : undefined,
      provider: {
        ...definition(provider), activation: provider.activation, integrationID: provider.integrationID,
        identity: provider.experimental?.identity, connection: kind,
      },
      model: {
        ...definition(target), modelID: target.modelID, capabilities: target.capabilities, limit: target.limit,
        type: target.type, family: target.family, defaultVariant: target.experimental?.defaultVariant,
        variant: target.variants.find(entry => entry.id !== "default" && entry.id === variant),
      },
      overrides: Object.fromEntries(Object.entries(event.options).filter(([key]) => key !== "maxTokens")),
    })
    return { scope, credentialHash: /^v?2\.[45]\./.test(ctx.app.version) ? undefined : credentialHash, reportsAvailable: kind !== "unavailable" }
  }
  const observed = await scopeFor(selected)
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
