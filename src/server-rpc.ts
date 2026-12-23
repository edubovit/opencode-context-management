import type { RpcHandlers } from "@opencode/plugin/promise/rpc"
import type { Autocompaction } from "./autocompaction.ts"
import { KEY, VERSION, type Settings } from "./config.ts"
import { Controller } from "./controller.ts"
import { hash } from "./fingerprint.ts"
import { loadInspection, projectInspection } from "./inspection.ts"
import type { SessionSnapshot } from "./host-contract.ts"
import type { pluginHost, PluginContext } from "./host.ts"
import { readPolicy } from "./ledger.ts"
import { requireNoUndo } from "./model.ts"
import { sessionView, transcriptView } from "./normalize.ts"
import { ContextManager, errorMessage } from "./rpc.ts"
import type { Storage } from "./storage.ts"
import { summaryProgress, type ProgressParts } from "./summary-progress.ts"
import { FALLBACK_BASIS, tokenBasis, type TokenBasis } from "./tokens.ts"

export type LiveProgress = Map<string, { owner: string; tokenizer: TokenBasis; parts: ProgressParts; cancellations: number }>
type Call = Parameters<RpcHandlers<typeof ContextManager>["inspect"]>[1]

// Keep native objects and undefined fields out of the transport, and use the
// same declared error for every rejected RPC.
async function respond<T>(call: Call, run: () => Promise<T>): Promise<T> {
  try {
    call.signal.throwIfAborted()
    return JSON.parse(JSON.stringify(await run())) as T
  } catch (error) {
    throw call.error("rejected", errorMessage(error), null)
  }
}

export async function registerControl(
  ctx: PluginContext, adapter: ReturnType<typeof pluginHost>, auto: Autocompaction,
  config: Settings, store: Storage, progress: LiveProgress, signal: AbortSignal,
) {
  const { host, metadataSession } = adapter
  async function eligible(sessionID: string) {
    const current = await metadataSession(sessionID)
    requireNoUndo(current)
    const { pause } = await auto.state(sessionID, sessionView(current))
    return pause ? pause.phase === "manual" : host.idle(sessionID)
  }
  async function ownJob(sessionID: string, jobID: string, forRemoval = false) {
    await metadataSession(sessionID)
    if (!adapter.owns(jobID, sessionID, forRemoval)) throw new Error("Helper does not belong to this session or plugin generation")
  }
  async function remove(jobID: string) {
    progress.delete(jobID)
    await host.remove(jobID)
  }

  // Observation bypasses lazy initialization, revert repair and live gate validation.
  async function observeSession(sessionID: string) {
    signal.throwIfAborted()
    const current = await ctx.session.get({ sessionID })
    signal.throwIfAborted()
    if (current.location.directory !== ctx.location.directory) throw new Error("Session location changed; reopen the observer")
    return current
  }
  async function observe(sessionID: string, call: Call) {
    const current = await observeSession(sessionID)
    if (current.metadata?.context_manager_job) throw new Error("Internal compaction helpers are not subagents")
    readPolicy(current)
    const [native, models, runtime, idle] = await Promise.all([
      ctx.session.context({ sessionID }), host.models(), store.capture(sessionID), host.idle(sessionID),
    ])
    const latest = await observeSession(sessionID)
    const identity = (value: typeof latest) => hash({ policy: value.metadata?.[KEY], revert: value.revert, location: value.location })
    if (identity(current) !== identity(latest)) throw new Error("Context changed during observation; refresh for the latest snapshot")
    call.signal.throwIfAborted()
    const session = sessionView(latest)
    return { session, messages: transcriptView(latest, native), models, runtime, idle, auto: auto.observe(session) }
  }
  async function inspect(sessionID: string) {
    const [session, messages, models, runtime] = await Promise.all([
      host.session(sessionID), host.messages(sessionID), host.models(), store.capture(sessionID),
    ])
    const state = await auto.state(sessionID, session)
    return { session, messages, models, runtime, auto: state }
  }
  const response = { version: VERSION, settings: config }
  // Fast paths that bypass a new view still belong to the same inspector.
  const settingsHash = hash(config)
  function compatible(input: { version?: string; settingsHash?: string }) {
    if (input.version !== undefined && input.version !== VERSION)
      throw new Error("Server/TUI plugin versions differ. Reload the plugin and reconnect the terminal.")
    if (input.settingsHash !== undefined && input.settingsHash !== settingsHash)
      throw new Error("Context manager settings changed. Reopen the inspector.")
  }
  function display(snapshot: SessionSnapshot) {
    return { ...response, view: projectInspection(loadInspection(snapshot, config)) }
  }
  const rpc = await ctx.rpc.register(ContextManager, {
    observe: ({ sessionID }, call) => respond(call, async () => ({ ...response, ...await observe(sessionID, call) })),
    inspect: ({ sessionID }, call) => respond(call, async () => ({ ...response, ...await inspect(sessionID) })),
    observeView: ({ sessionID }, call) => respond(call, async () => display(await observe(sessionID, call))),
    inspectView: ({ sessionID }, call) => respond(call, async () => display(await inspect(sessionID))),
    models: (input, call) => respond(call, async () => {
      compatible(input)
      await observeSession(input.sessionID)
      return host.models()
    }),
    children: ({ sessionID, cursor }, call) => respond(call, async () => {
      const parent = await observeSession(sessionID)
      const limit = 50
      const page = await ctx.session.list({ parentID: sessionID, limit, order: "desc", ...(cursor ? { cursor } : {}) })
      const children = page.data.filter(child => child.parentID === sessionID && !child.metadata?.context_manager_job)
      const items = await Promise.all(children.map(async child => {
        const pause = auto.observe(sessionView(child)).pause
        let status = "Running / busy"
        if (pause) status = pause.phase === "auto" ? "Compacting" : "Paused"
        else if (await host.idle(child.id)) status = child.outcome === "failed" ? "Failed" : child.outcome === "interrupted" ? "Interrupted" : "Idle"
        return {
          id: child.id, title: child.title ?? child.id, agent: child.agent ?? "unknown", status,
          model: child.model ? `${child.model.providerID}/${child.model.id}` : "unselected",
        }
      }))
      await observeSession(sessionID)
      call.signal.throwIfAborted()
      return { version: VERSION, title: parent.title ?? parent.id, items, ...(page.data.length === limit && page.cursor.next ? { next: page.cursor.next } : {}) }
    }),
    idle: ({ sessionID }, call) => respond(call, () => eligible(sessionID)),
    state: ({ sessionID }, call) => respond(call, async () => auto.state(sessionID, sessionView(await metadataSession(sessionID)))),
    commit: ({ sessionID, policy, expected }, call) => respond(call, async () => {
      await metadataSession(sessionID)
      await auto.commit(sessionID, { [KEY]: policy }, expected, () => call.signal.throwIfAborted())
      await rpc.events.emit("changed", { sessionID })
      return null
    }),
    command: ({ sessionID, command }, call) => respond(call, async () => {
      await metadataSession(sessionID)
      call.signal.throwIfAborted()
      const state = await auto.command(sessionID, command, () => call.signal.throwIfAborted())
      await rpc.events.emit("changed", { sessionID })
      return state
    }),
    createJob: ({ sessionID, purpose }, call) => respond(call, async () => {
      if (!await eligible(sessionID)) throw new Error("Wait for the main session or a live manual suspension")
      call.signal.throwIfAborted()
      const id = await host.createJob(purpose, sessionID, "manual")
      if (call.signal.aborted || signal.aborted) {
        await host.remove(id)
        throw new Error("Helper creation cancelled")
      }
      progress.set(id, { owner: sessionID, tokenizer: FALLBACK_BASIS, parts: new Map(), cancellations: 0 })
      return id
    }),
    jobHistory: ({ sessionID, jobID }, call) => respond(call, async () => {
      await ownJob(sessionID, jobID)
      return host.messages(jobID)
    }),
    jobProgress: ({ sessionID, jobID }, call) => respond(call, async () => {
      await ownJob(sessionID, jobID)
      const [messages, models] = await Promise.all([host.messages(jobID), host.models()])
      return summaryProgress(messages, message => {
        const choice = message.info.role === "assistant" ? message.info : message.info.model
        const model = models.find(model => model.id === choice.modelID && model.providerID === choice.providerID)
        return tokenBasis(choice, model, config.tokenizer)
      }, progress.get(jobID)?.parts)
    }),
    generate: ({ sessionID, jobID, model, text, purpose }, call) => respond(call, async () => {
      // abortJob can arrive while these reads are pending, before the native
      // adapter has a request to interrupt. Later retries get a fresh epoch.
      const live = progress.get(jobID)
      const cancellations = live?.cancellations
      await ownJob(sessionID, jobID)
      if (!await eligible(sessionID)) throw new Error("Main session is no longer available for context maintenance")
      const selected = (await host.models()).find(entry => entry.providerID === model.providerID && entry.id === model.modelID)
      if (!selected) throw new Error("Summary model is unavailable")
      call.signal.throwIfAborted()
      if (!live || progress.get(jobID) !== live || live.cancellations !== cancellations) throw new Error("Summary cancelled")
      live.tokenizer = tokenBasis(model, selected, config.tokenizer)
      const abort = () => { void host.abort(jobID).catch(() => {}) }
      call.signal.addEventListener("abort", abort, { once: true })
      try { return await host.generate(jobID, model, text, purpose) }
      finally {
        call.signal.removeEventListener("abort", abort)
        if (call.signal.aborted) await remove(jobID).catch(() => {})
      }
    }),
    abortJob: ({ sessionID, jobID }, call) => respond(call, async () => {
      await ownJob(sessionID, jobID)
      const live = progress.get(jobID)
      if (live) live.cancellations++
      await host.abort(jobID)
      return null
    }),
    removeJob: ({ sessionID, jobID }, call) => respond(call, async () => {
      await ownJob(sessionID, jobID, true)
      await remove(jobID)
      return null
    }),
    dump: (input, call) => respond(call, async () => {
      compatible(input)
      await metadataSession(input.sessionID)
      return new Controller(host, input.sessionID, config, store).dump(ctx.app.version)
    }),
  })
  return rpc
}
