import { Plugin } from "@opencode/plugin/effect"
import { fromPromise } from "@opencode/plugin/promise/adapter"
import { Effect } from "effect"
import { AGENT, EDIT_AGENT, KEY, VERSION, settings } from "./config.ts"
import { blockMessages, hash, historyHash, activeMessages, project, readPolicy } from "./context.ts"
import { Controller } from "./controller.ts"
import { Storage, type RuntimeCapture } from "./storage.ts"
import { spills, spillPreview } from "./text.ts"
import { SUMMARIZER_SYSTEM, SUMMARY_EDIT_SYSTEM } from "./summarize.ts"
import { Autocompaction, type RequestOwner } from "./autocompaction.ts"
import { ContextManager, errorMessage } from "./rpc.ts"
import { pluginHost, type PluginContext } from "./host.ts"
import { modelView, sessionView, transcriptView } from "./normalize.ts"
import { protectedMessages } from "./history.ts"
import { projectRequest } from "./projection.ts"
import { FALLBACK_BASIS, tokenBasis, type TokenBasis } from "./tokens.ts"
import { budgetScope, budgetUnits, estimateBudget, prepareBudget, recordRequest } from "./budget.ts"
import { inputBudget, unavailableLimits, type AutoWarning } from "./auto-state.ts"
import { summaryProgress, updateProgress, type ProgressParts } from "./summary-progress.ts"

export async function setupServer(ctx: PluginContext, store = new Storage(ctx.location.directory), logWarning: (warning: AutoWarning) => void | Promise<void> = warning => { console.warn("Context manager last resort:", JSON.stringify(warning)) }) {
  const config = settings(ctx.options)
  const adapter = pluginHost(ctx)
  const host = adapter.host
  const auto = new Autocompaction(host, config, store, async warning => {
    await logWarning(warning)
    await rpc.events.emit("warning", warning)
  })
  let closed = false
  const requestWrites = new Map<string, Promise<string>>()
  const cleanups = new Set<Promise<unknown>>()
  const progress = new Map<string, { owner: string; tokenizer: TokenBasis; parts: ProgressParts }>()
  const persist = async (id: string, write: Promise<string>) => {
    requestWrites.set(id, write)
    try { await write } finally { requestWrites.delete(id) }
  }
  const stop = new AbortController()
  const requireSession = async (sessionID: string) => {
    if (closed) throw new Error("Context manager was unloaded; reopen the inspector")
    const value = await adapter.nativeSession(sessionID)
    readPolicy(sessionView(value))
    return value
  }
  const eligible = async (sessionID: string) => {
    if ((await requireSession(sessionID)).revert) throw new Error("Finish native undo/unrevert before context maintenance")
    const state = await auto.state(sessionID)
    return state.pause ? state.pause.phase === "manual" : host.idle(sessionID)
  }
  const ownJob = async (sessionID: string, jobID: string, forRemoval = false) => {
    await requireSession(sessionID)
    if (!adapter.owns(jobID, sessionID, forRemoval)) throw new Error("Helper does not belong to this session or plugin generation")
  }
  const attempt = async <T>(reject: (message: string) => unknown, run: () => Promise<T>): Promise<T> => {
    try { return JSON.parse(JSON.stringify(await run())) as T }
    catch (error) { throw reject(errorMessage(error)) }
  }
  const observeSession = async (sessionID: string) => {
    if (closed) throw new Error("Context manager was unloaded; reopen the observer")
    const session = await ctx.session.get({ sessionID })
    if (session.location.directory !== ctx.location.directory) throw new Error("Session location changed; reopen the observer")
    return session
  }
  const rpc = await ctx.rpc.register(ContextManager, {
    observe: ({ sessionID }, call) => attempt((message) => call.error("rejected", message, null), async () => {
      const current = await observeSession(sessionID)
      if (current.metadata?.context_manager_job) throw new Error("Internal compaction helpers are not subagents")
      readPolicy(sessionView(current))
      const [native, models, runtime, idle] = await Promise.all([ctx.session.context({ sessionID }), host.models(), store.capture(sessionID), host.idle(sessionID)])
      const latest = await observeSession(sessionID)
      if (hash([current.metadata?.[KEY], current.revert]) !== hash([latest.metadata?.[KEY], latest.revert]))
        throw new Error("Context changed during observation; refresh for the latest snapshot")
      call.signal.throwIfAborted()
      return { version: VERSION, settings: config, session: sessionView(latest), messages: transcriptView(latest, native), models, runtime, idle, auto: auto.observe(sessionView(latest)) }
    }),
    children: ({ sessionID, cursor }, call) => attempt((message) => call.error("rejected", message, null), async () => {
      const parent = await observeSession(sessionID)
      const page = await ctx.session.list({ parentID: sessionID, limit: 50, order: "desc", ...(cursor ? { cursor } : {}) })
      const items = await Promise.all(page.data.filter(child => child.parentID === sessionID && !child.metadata?.context_manager_job).map(async child => {
        const pause = auto.observe(sessionView(child)).pause
        const idle = await host.idle(child.id)
        return { id: child.id, title: child.title ?? child.id, agent: child.agent ?? "unknown", model: child.model ? `${child.model.providerID}/${child.model.id}` : "unselected",
          status: pause ? pause.phase === "auto" ? "Compacting" : "Paused" : idle ? child.outcome === "failed" ? "Failed" : child.outcome === "interrupted" ? "Interrupted" : "Idle" : "Running / busy" }
      }))
      await observeSession(sessionID)
      call.signal.throwIfAborted()
      return { version: VERSION, title: parent.title ?? parent.id, items, ...(page.data.length === 50 && page.cursor.next ? { next: page.cursor.next } : {}) }
    }),
    inspect: ({ sessionID }, call) => attempt((message) => call.error("rejected", message, null), async () => {
      const current = await requireSession(sessionID)
      const [native, models, runtime, state] = await Promise.all([ctx.session.context({ sessionID }), host.models(), store.capture(sessionID), auto.state(sessionID)])
      return { version: VERSION, settings: config, session: sessionView(current), messages: transcriptView(current, native), models, runtime, auto: state }
    }),
    idle: ({ sessionID }, call) => attempt((message) => call.error("rejected", message, null), () => eligible(sessionID)),
    state: ({ sessionID }, call) => attempt((message) => call.error("rejected", message, null), async () => { await requireSession(sessionID); return auto.state(sessionID) }),
    commit: ({ sessionID, policy, expected }, call) => attempt((message) => call.error("rejected", message, null), async () => {
      await requireSession(sessionID)
      call.signal.throwIfAborted()
      await auto.commit(sessionID, { [KEY]: policy }, expected)
      await rpc.events.emit("changed", { sessionID })
      return null
    }),
    command: ({ sessionID, command }, call) => attempt((message) => call.error("rejected", message, null), async () => {
      await requireSession(sessionID)
      call.signal.throwIfAborted()
      const state = await auto.command(sessionID, command)
      await rpc.events.emit("changed", { sessionID })
      return state
    }),
    createJob: ({ sessionID, purpose }, call) => attempt((message) => call.error("rejected", message, null), async () => {
      if (!await eligible(sessionID)) throw new Error("Wait for the main session or a live manual suspension")
      call.signal.throwIfAborted()
      const id = await host.createJob(purpose, sessionID, "manual")
      if (call.signal.aborted || closed) { await host.remove(id); throw new Error("Helper creation cancelled") }
      progress.set(id, { owner: sessionID, tokenizer: FALLBACK_BASIS, parts: new Map() })
      return id
    }),
    jobHistory: ({ sessionID, jobID }, call) => attempt((message) => call.error("rejected", message, null), async () => { await ownJob(sessionID, jobID); return host.messages(jobID) }),
    jobProgress: ({ sessionID, jobID }, call) => attempt((message) => call.error("rejected", message, null), async () => {
      await ownJob(sessionID, jobID)
      const [messages, models] = await Promise.all([host.messages(jobID), host.models()])
      return summaryProgress(messages, message => {
        const choice = message.info.role === "assistant" ? { providerID: message.info.providerID, modelID: message.info.modelID } : message.info.model
        return tokenBasis(choice, models.find(model => model.id === choice.modelID && model.providerID === choice.providerID), config.tokenizer)
      }, progress.get(jobID)?.parts)
    }),
    generate: ({ sessionID, jobID, model, text, purpose }, call) => attempt((message) => call.error("rejected", message, null), async () => {
      await ownJob(sessionID, jobID)
      if (!await eligible(sessionID)) throw new Error("Main session is no longer available for context maintenance")
      const selected = (await host.models()).find((entry) => entry.providerID === model.providerID && entry.id === model.modelID)
      if (!selected) throw new Error("Summary model is unavailable")
      call.signal.throwIfAborted()
      const live = progress.get(jobID)
      if (live) live.tokenizer = tokenBasis(model, selected, config.tokenizer)
      const abort = () => { void host.abort(jobID).catch(() => {}) }
      call.signal.addEventListener("abort", abort, { once: true })
      try { return await host.generate(jobID, model, text, purpose) }
      finally { call.signal.removeEventListener("abort", abort); if (call.signal.aborted) await host.remove(jobID).catch(() => {}) }
    }),
    abortJob: ({ sessionID, jobID }, call) => attempt((message) => call.error("rejected", message, null), async () => { await ownJob(sessionID, jobID); await host.abort(jobID); return null }),
    removeJob: ({ sessionID, jobID }, call) => attempt((message) => call.error("rejected", message, null), async () => { await ownJob(sessionID, jobID, true); await host.remove(jobID); progress.delete(jobID); return null }),
    dump: ({ sessionID }, call) => attempt((message) => call.error("rejected", message, null), async () => { await requireSession(sessionID); return new Controller(host, sessionID, config, store).dump(ctx.app.version) }),
  })
  await ctx.agent.transform((agents) => {
    for (const [id, system] of [[AGENT, SUMMARIZER_SYSTEM], [EDIT_AGENT, SUMMARY_EDIT_SYSTEM]]) agents.update(id, (agent) => {
      agent.description = "Internal context-manager helper"
      agent.mode = "subagent"
      agent.hidden = true
      agent.system = system
      agent.permissions = [{ action: "*", resource: "*", effect: "deny" }]
      delete agent.steps
    })
  })
  const context = async (event: import("@opencode/plugin/promise/session").SessionContext, owner?: RequestOwner) => {
    const current = await requireSession(event.sessionID)
    owner?.check()
    if (owner) owner.busySince = current.time.busy
    if (current.revert) throw new Error("Finish native undo/unrevert before generating context")
    const currentPolicy = readPolicy(sessionView(current))
    const helper = [AGENT, EDIT_AGENT].includes(event.agent) && current.metadata?.context_manager_job === true
    if (helper) {
      event.system = [{ type: "text", text: event.agent === EDIT_AGENT ? SUMMARY_EDIT_SYSTEM : SUMMARIZER_SYSTEM }]
      event.tools = {}
      event.messages = event.messages.flatMap<typeof event.messages[number]>(message => {
        if (message.role !== "system" || !message.tools) return [message]
        const { tools: _, ...rest } = message
        return rest.content.length || rest.metadata !== undefined || rest.id !== undefined ? [rest] : []
      })
    }
    const native = await ctx.session.context({ sessionID: event.sessionID })
    const raw = transcriptView(current, native, event.model)
    const incoming = [...event.messages]
    owner?.check()
    if (!owner || (helper && adapter.manualJob(event.sessionID))) {
      event.messages = projectRequest(native, raw, incoming, currentPolicy, event.model)
      return
    }
    const lookup = async () => (await ctx.model.list()).data.find((entry) => entry.id === event.model.id && entry.providerID === event.model.providerID)
    const model = await lookup()
    const choice = { providerID: event.model.providerID, modelID: event.model.id, variant: event.model.variant }
    const effectiveModel = model && modelView(model)
    const basis = tokenBasis(choice, effectiveModel, config.tokenizer)
    const provider = (await ctx.provider.get({ providerID: event.model.providerID })).data
    const changes = incoming.flatMap((message, index) => message.role === "system" && message.tools ? [[index, message.tools]] : [])
    const toolUpdates = changes.length ? hash({ changes, tools: event.tools }) : undefined
    const effortUpdates = incoming.flatMap((message, index) => message.role === "system" && message.content.length === 1 && message.content[0].type === "effort" ? [[index, message.content[0]]] : [])
    const definition = (value: { canonical?: string; package?: string; settings?: unknown; headers?: unknown; body?: unknown; compatibility?: unknown } | undefined) => value && ({ canonical: value.canonical, package: value.package, settings: value.settings, headers: value.headers, body: value.body, compatibility: value.compatibility })
    const requestScope = (selected: typeof model, configured: typeof provider) => budgetScope({ model: event.model, agent: event.agent }, basis, {
      hostVersion: ctx.app.version, historyEpoch: currentPolicy.epoch, toolUpdates, effortUpdates: effortUpdates.length ? effortUpdates : undefined,
      provider: { ...definition(configured), integrationID: configured.integrationID, identity: configured.experimental?.identity },
      model: { ...definition(selected), modelID: selected?.modelID, capabilities: selected?.capabilities, variant: selected?.variants.find((variant) => variant.id !== "default" && variant.id === event.model.variant) },
      overrides: Object.fromEntries(Object.entries(event.options).filter(([key]) => key !== "maxTokens")),
    })
    const scope = requestScope(model, provider)
    const selection = (session: typeof current) => hash([session.agent, session.model?.providerID, session.model?.id, session.model?.variant ?? "default"])
    const initialSelection = selection(current)
    const valid = async () => {
      if (selection(await ctx.session.get({ sessionID: event.sessionID })) !== initialSelection) return false
      const selected = await lookup()
      if (!selected) return false
      const configured = (await ctx.provider.get({ providerID: event.model.providerID })).data
      return requestScope(selected, configured) === scope && hash(selected?.limit) === hash(model?.limit)
    }
    // A stopped hook may already have admitted a write. Let it settle before reading the next baseline.
    const pending = requestWrites.get(event.sessionID)
    if (pending) await pending.catch(() => {})
    const previous = await store.budget(event.sessionID) ?? (current.fork || currentPolicy.epoch ? { version: 2 as const, scope, excludedReports: native.filter((message) => message.type === "assistant").map((message) => message.id) } : undefined)
    owner.check()
    let projected: { key: string; messages: ReturnType<typeof projectRequest>; units?: ReturnType<typeof budgetUnits>; history?: string } | undefined
    const request = (policy: ReturnType<typeof readPolicy>) => {
      const key = hash(policy)
      if (projected?.key !== key) projected = { key, messages: projectRequest(native, raw, incoming, policy, event.model) }
      return projected
    }
    const effectiveHash = (policy: ReturnType<typeof readPolicy>) => {
      const current = request(policy)
      return current.history ??= historyHash(blockMessages(project(activeMessages(raw), policy)))
    }
    const state = prepareBudget({ scope, model: event.model, agent: event.agent }, native, request(currentPolicy).messages, event.system, event.tools, basis, hash(currentPolicy), previous, (response) => {
      const position = native.findIndex((message) => message.id === response.id)
      const future = new Set(native.slice(position).map((message) => message.id))
      const changed = currentPolicy.operations.findIndex((op) => op.created >= response.time.created || op.sourceIDs.some((id) => future.has(id)))
      const historical = changed < 0 ? currentPolicy : { ...currentPolicy, revision: changed, operations: currentPolicy.operations.slice(0, changed) }
      const projected = request(historical)
      return { messages: projected.messages, policy: projected.key }
    })
    if (model) await persist(event.sessionID, store.saveBudget(event.sessionID, state))
    owner.check()
    const units = (policy: ReturnType<typeof readPolicy>) => {
      const current = request(policy)
      return current.units ??= budgetUnits(current.messages, event.system, event.tools, basis)
    }
    const estimate = (policy: ReturnType<typeof readPolicy>) => estimateBudget(units(policy), state, config.autocompaction.estimateMultiplier)
    const capture: RuntimeCapture = {
      sessionID: event.sessionID, time: Date.now(), model: choice, variant: event.model.variant, agent: event.agent,
      historyHash: effectiveHash(currentPolicy),
      system: [...event.system.map((part) => part.text), ...incoming.filter((message) => message.role === "system").map((message) => message.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n"))],
      tools: Object.entries(event.tools).map(([id, tool]) => ({ id, description: tool.description, parameters: tool.input })),
      warnings: ["Captured at this plugin's context hook; later hooks, provider framing, media and opaque state are not fully counted."],
      budget: estimate(currentPolicy),
    }
    if (helper) {
      if (!effectiveModel) {
        const message = unavailableLimits(choice)
        adapter.budgetFailure(event.sessionID, message)
        throw new Error(message)
      }
      const budget = inputBudget(effectiveModel, 0)
      if (capture.budget!.tokens > budget.inputLimit) {
        const message = `Summary request budget ${capture.budget!.tokens} exceeds helper input capacity ${budget.inputLimit}; choose a larger model or prune first`
        adapter.budgetFailure(event.sessionID, message)
        throw new Error(message)
      }
    } else {
      if (model) await persist(event.sessionID, store.saveCapture(capture))
      owner.check()
      await auto.beforeRequest(raw, { model: choice, effectiveModel: effectiveModel ?? null, protectedIDs: [...protectedMessages(native)], estimate, valid }, owner)
    }
    const latest = await requireSession(event.sessionID)
    owner.check()
    if (latest.revert) throw new Error("Finish native undo/unrevert before generating context")
    const policy = readPolicy(sessionView(latest))
    event.messages = request(policy).messages
    capture.historyHash = effectiveHash(policy)
    capture.time = Date.now()
    capture.budget = estimate(policy)
    await persist(event.sessionID, store.saveBudget(event.sessionID, recordRequest(state, native, units(policy), hash(policy))))
    owner.check()
    if (!helper) await persist(event.sessionID, store.saveCapture(capture))
    owner.check()
  }
  await ctx.session.hook("context", async event => {
    const owner = auto.beginRequest(event.sessionID)
    try { await context(event, owner) } finally { owner.release() }
  })
  await ctx.session.hook("fork", async ({ sessionID }) => {
    try { await adapter.nativeSession(sessionID) }
    catch (error) { if (!closed) console.error("Context manager fork initialization:", errorMessage(error)) }
  })
  await ctx.session.hook("generate", event => context(event))
  await ctx.session.hook("compaction", () => { throw new Error("Context manager owns compaction. Set compaction.auto to false and use /context-manager, not native /compact.") })
  await ctx.tool.hook("execute.after", async (event) => {
    if (event.status !== "completed" || event.result.metadata?.truncated === true) return
    const content = typeof event.result.content === "string" ? [{ type: "text" as const, text: event.result.content }] : event.result.content ?? []
    const parts = content.filter(part => part.type === "text")
    if (!parts.length) return
    const output = event.result.output
    if (output !== undefined && content.length === 1) {
      try { if (parts[0].text === (typeof output === "string" ? output : JSON.stringify(output) ?? String(output))) return }
      catch { return }
    }
    const text = parts.map(part => part.text).join("\n\n")
    const spill = spills(text, config.spill)
    if (!spill && event.result.metadata?.truncated === false) return
    const native = await ctx.session.context({ sessionID: event.sessionID }, { signal: stop.signal }).catch(() => [])
    const owner = native.find(message => message.id === event.messageID)
    if (owner?.type !== "assistant" || !owner.content.some(part => part.type === "tool" && part.id === event.id && !part.executed && part.state.status === "running")) return
    if (!spill) {
      event.result = { ...event.result, metadata: { ...event.result.metadata, truncated: false } }
      return
    }
    const outputPath = await store.spill(text)
    event.result = { ...event.result, content: [{ type: "text", text: spillPreview(text, config.spill, outputPath) }, ...content.filter((part) => part.type !== "text")], metadata: { ...event.result.metadata, truncated: true, outputPath } }
  })
  await store.cleanupOutputs()
  const listening = (async () => {
    for await (const event of ctx.event.subscribe({ signal: stop.signal })) {
      if (event.type === "session.text.delta" || event.type === "session.reasoning.delta" || event.type === "session.text.ended" || event.type === "session.reasoning.ended") {
        const live = progress.get(event.data.sessionID)
        if (live) updateProgress(live.parts, event.data.assistantMessageID, event.type.startsWith("session.text.") ? "text" : "reasoning",
          event.data.ordinal, "delta" in event.data ? event.data.delta : event.data.text, live.tokenizer, "text" in event.data)
      }
      if (event.type === "session.viewed" && event.location?.directory === ctx.location.directory)
        void adapter.nativeSession(event.data.sessionID).catch((error: unknown) => { if (!closed) console.error("Context manager revert reconciliation:", errorMessage(error)) })
      if (event.type === "session.execution.interrupted" || event.type === "session.execution.failed" || event.type === "session.execution.succeeded")
        auto.cancel(event.data.sessionID, event.created)
      if (event.type === "session.moved" || event.type === "session.deleted") {
        const { sessionID } = event.data
        auto.cancel(sessionID)
        const cleanup = event.type === "session.moved" ? adapter.moved(sessionID) : adapter.deleted(sessionID)
        cleanups.add(cleanup)
        void cleanup.catch(error => console.error("Context manager helper cleanup:", errorMessage(error))).finally(() => cleanups.delete(cleanup))
        for (const [id, live] of progress) if (id === sessionID || live.owner === sessionID) progress.delete(id)
      }
    }
  })().catch((error: unknown) => { if (!stop.signal.aborted) { closed = true; auto.close(); console.error("Context manager event stream stopped; reload required:", errorMessage(error)) } })
  return async () => {
    closed = true
    auto.close()
    stop.abort()
    await listening
    await Promise.allSettled([...requestWrites.values(), ...cleanups])
    await adapter.close()
    progress.clear()
  }
}

export default Plugin.define({
  id: "context-manager",
  effect: ctx => Effect.gen(function* () {
    const runtime = yield* Effect.context()
    yield* fromPromise({
      id: "context-manager",
      setup: context => setupServer(context, undefined, warning => Effect.runPromiseWith(runtime)(Effect.logWarning("Context manager last resort:", warning))),
    }).effect(ctx)
  }),
})
