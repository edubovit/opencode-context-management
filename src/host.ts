import type { Plugin } from "@opencode/plugin"
import type { SessionInfo } from "@opencode/client"
import { AGENT, EDIT_AGENT, KEY } from "./config.ts"
import { AUTO_KEY, strategy } from "./auto-state.ts"
import type { HelperTrigger, Host } from "./host-contract.ts"
import { Activity } from "./activity.ts"
import { modelView, sessionView, transcriptView } from "./normalize.ts"
import { emptyPolicy, hash, historyHash, readPolicy, type Policy } from "./context.ts"
import { validateNativePolicy } from "./projection.ts"
import { inheritFork } from "./fork.ts"
import { rememberPolicy, revertPolicy } from "./revert.ts"

export type PluginContext = Parameters<Plugin.Plugin["setup"]>[0]

export function pluginHost(ctx: PluginContext) {
  const activity = new Activity((sessionID, signal) => ctx.session.wait({ sessionID }, { signal }))
  const jobs = new Map<string, { owner: string; purpose: "summary" | "edit"; trigger: HelperTrigger; running: boolean; cancelled: boolean; retired?: boolean; removing?: Promise<void>; budgetError?: string }>()
  const creating = new Set<Promise<string>>()
  const loading = new Map<string, Promise<SessionInfo>>()
  let closed = false
  const inherited = async (target: SessionInfo, policy: Policy, seen = new Set<string>()): Promise<Policy> => {
    if (!target.fork || seen.has(target.id)) throw new Error("Fork ledger does not belong to a verified ancestor")
    seen.add(target.id)
    const source = await ctx.session.get({ sessionID: target.fork.sessionID })
    if (seen.has(source.id)) throw new Error("Fork ledger does not belong to a verified ancestor")
    const prior = policy.sessionID === source.id ? policy : await inherited(source, policy, seen)
    const [native, copied] = await Promise.all([ctx.session.context({ sessionID: source.id }), ctx.session.context({ sessionID: target.id })])
    return inheritFork(source, native, target, copied, prior)
  }
  const loadSession = async (sessionID: string, retry = true): Promise<SessionInfo> => {
    if (closed) throw new Error("Context manager has been unloaded")
    const value = await ctx.session.get({ sessionID })
    if (value.location.directory !== ctx.location.directory)
      throw new Error("Session location changed. Reopen the context manager in its current location.")
    const saved = value.metadata?.[KEY]
    if (value.fork && (!saved || typeof saved !== "object" || !("sessionID" in saved) || saved.sessionID !== value.id)) {
      const owner = saved && typeof saved === "object" && "sessionID" in saved ? saved.sessionID : undefined
      if (saved !== undefined && typeof owner !== "string") throw new Error("Invalid copied fork ledger")
      let policy = saved === undefined ? emptyPolicy(value.id) : await inherited(value, readPolicy({ id: owner as string, metadata: { [KEY]: saved } }))
      const current = await ctx.session.get({ sessionID })
      if (closed) throw new Error("Context manager unloaded before fork initialization")
      if (hash(current.fork) !== hash(value.fork) || hash(current.metadata?.[KEY]) !== hash(saved) || current.location.directory !== value.location.directory)
        throw new Error("Fork changed before context initialization; reopen it")
       const native = await ctx.session.context({ sessionID })
       const raw = transcriptView(current, native)
       validateNativePolicy(native, raw, policy)
       policy = rememberPolicy(raw, policy)
      const metadata: NonNullable<SessionInfo["metadata"]> = JSON.parse(JSON.stringify({ ...current.metadata, [KEY]: policy, [AUTO_KEY]: { strategy: strategy(sessionView(current)) } }))
      if (closed) throw new Error("Context manager unloaded before fork initialization")
      await ctx.session.update({ sessionID, metadata })
      return { ...current, metadata }
    }
    if (value.parentID && !value.fork && !value.metadata?.context_manager_job) {
      const saved = value.metadata?.[KEY]
      const owner = saved && typeof saved === "object" && "sessionID" in saved ? saved.sessionID : undefined
      if (saved !== undefined && owner !== value.id) {
        if (typeof owner !== "string") throw new Error("Invalid inherited context-manager state")
        readPolicy({ ...sessionView(value), id: owner })
        let ancestor: string | undefined = value.parentID
        while (ancestor && ancestor !== owner) ancestor = (await ctx.session.get({ sessionID: ancestor })).parentID
        if (!ancestor) throw new Error("Context-manager ledger does not belong to this child or its ancestors")
      }
      if (saved === undefined || owner !== value.id) {
        const metadata: NonNullable<SessionInfo["metadata"]> = JSON.parse(JSON.stringify({ ...value.metadata, [KEY]: emptyPolicy(value.id), [AUTO_KEY]: { strategy: strategy(sessionView(value)) } }))
        if (closed) throw new Error("Context manager unloaded before child initialization")
        await ctx.session.update({ sessionID, metadata })
        return { ...value, metadata }
      }
    }
    if (saved !== undefined) {
      const before = readPolicy(sessionView(value))
      const raw = transcriptView(value, await ctx.session.context({ sessionID }))
      let next = value.revert ? before : revertPolicy(raw, before)
      if ((!next.sources || next.sources.some((source) => source.created === undefined)) && (next.operations.length || next.turnEnds?.length)) next = rememberPolicy(raw, next)
      if (hash(next) !== hash(before)) {
        const current = await ctx.session.get({ sessionID })
        if (closed) throw new Error("Context manager unloaded before revert reconciliation")
        if (hash(current.metadata?.[KEY]) !== hash(saved) || hash(current.revert) !== hash(value.revert) || current.location.directory !== value.location.directory)
          throw new Error("Session changed before revert reconciliation; reopen it")
        const native = await ctx.session.context({ sessionID })
        const currentRaw = transcriptView(current, native)
        const checked = current.revert ? before : revertPolicy(currentRaw, before)
        if (hash(rememberPolicy(currentRaw, checked)) !== hash(next)) throw new Error("History changed before revert reconciliation")
        validateNativePolicy(native, currentRaw, next)
        const metadata: NonNullable<SessionInfo["metadata"]> = JSON.parse(JSON.stringify({ ...current.metadata, [KEY]: next,
          ...(before.epoch !== next.epoch ? { [AUTO_KEY]: { strategy: strategy(sessionView(current)) } } : {}),
        }))
        if (closed) throw new Error("Context manager unloaded before revert reconciliation")
        await ctx.session.update({ sessionID, metadata })
        return { ...current, metadata }
      }
      const current = await ctx.session.get({ sessionID })
      if (hash(current.revert) !== hash(value.revert) || hash(current.metadata?.[KEY]) !== hash(saved)) {
        if (!retry) throw new Error("Session changed during context inspection; retry after native revert settles")
        return loadSession(sessionID, false)
      }
      if (current.location.directory !== value.location.directory) throw new Error("Session location changed during context inspection")
      if (closed) throw new Error("Context manager unloaded during context inspection")
      return current
    }
    return value
  }
  const nativeSession = (sessionID: string): Promise<SessionInfo> => {
    const pending = loading.get(sessionID)
    if (pending) return pending
    const next = loadSession(sessionID).finally(() => { loading.delete(sessionID) })
    loading.set(sessionID, next)
    return next
  }
  const removeJob = async (id: string) => {
    const job = jobs.get(id)
    if (!job) throw new Error("Only owned summary helpers can be removed")
    job.cancelled = job.retired = true
    return job.removing ??= ctx.session.remove({ sessionID: id }).then(() => { jobs.delete(id) }).finally(() => { delete job.removing })
  }
  const removeOwned = (owner: string) => Promise.all([...jobs].filter(([, job]) => job.owner === owner).map(([id]) => removeJob(id)))
  const createJob: Host["createJob"] = async (purpose = "summary", ownerID, trigger = "auto") => {
    if (!ownerID) throw new Error("Summary job owner is required")
    await nativeSession(ownerID)
    if (closed) throw new Error("Context manager unloaded before creating a helper")
    const job = await ctx.session.create({
      title: purpose === "edit" ? "Context manager summary edit" : "Context manager summary job",
      agent: purpose === "edit" ? EDIT_AGENT : AGENT,
      metadata: { context_manager_job: true, context_manager_edit: purpose === "edit" },
      permissions: [{ action: "*", resource: "*", effect: "deny" }],
    })
    jobs.set(job.id, { owner: ownerID, purpose, trigger, running: false, cancelled: false })
    try {
      await nativeSession(ownerID)
      if (closed || !jobs.has(job.id) || jobs.get(job.id)?.retired) throw new Error("Helper creation cancelled")
      return job.id
    } catch (error) {
      if (jobs.has(job.id)) await removeJob(job.id)
      throw error
    }
  }
  const host: Host = {
    session: async (id) => sessionView(await nativeSession(id)),
    messages: async (id) => {
      const value = await nativeSession(id)
      return transcriptView(value, await ctx.session.context({ sessionID: id }))
    },
    idle: (id) => activity.idle(id),
    configured: async () => !closed,
    models: async () => (await ctx.model.list()).data.map(modelView),
    update: async (id, metadata, expected, guard) => {
      const session = await nativeSession(id)
      const native = await ctx.session.context({ sessionID: id })
      const current = await ctx.session.get({ sessionID: id })
      if (current.location.directory !== ctx.location.directory) throw new Error("Session location changed before context maintenance")
      const raw = transcriptView(current, native)
      if (expected) {
        if (current.revert) throw new Error("Finish native undo/unrevert before context maintenance")
        const before = readPolicy(sessionView(current))
        if (before.revision !== expected.revision || historyHash(raw) !== expected.fingerprint || hash(before) !== hash(readPolicy(sessionView(session))))
          throw new Error("Session or policy changed before native maintenance commit")
      }
      const saved = metadata[KEY] === undefined ? current.metadata?.[KEY] : metadata[KEY]
      const policy = readPolicy({ id, metadata: { [KEY]: saved } })
      validateNativePolicy(native, raw, policy)
      const next = JSON.parse(JSON.stringify({ ...current.metadata,
        ...(metadata[AUTO_KEY] !== undefined ? { [AUTO_KEY]: metadata[AUTO_KEY] } : {}),
        ...(saved !== undefined ? { [KEY]: rememberPolicy(raw, policy) } : {}),
      }))
      if (closed) throw new Error("Context manager unloaded before native maintenance commit")
      guard?.()
      await ctx.session.update({ sessionID: id, metadata: next })
    },
    createJob: async (...args) => {
      const pending = createJob(...args)
      creating.add(pending)
      try { return await pending } finally { creating.delete(pending) }
    },
    generate: async (id, choice, text, purpose = "summary") => {
      const job = jobs.get(id)
      if (closed || !job || job.retired || job.purpose !== purpose) throw new Error("Summary helper is not owned by this plugin generation")
      if (job.running) throw new Error("Summary helper already has a pending request")
      job.running = true
      job.cancelled = false
      job.budgetError = undefined
      try {
        await nativeSession(id)
        await ctx.session.switchModel({ sessionID: id, model: { providerID: choice.providerID, id: choice.modelID, variant: choice.variant ?? "default" } })
        if (closed || !jobs.has(id) || job.cancelled) throw new Error("Summary cancelled")
        const admitted = await ctx.session.prompt({ sessionID: id, text })
        if (closed || !jobs.has(id) || job.cancelled) await ctx.session.interrupt({ sessionID: id, resume: false })
        await ctx.session.wait({ sessionID: id })
        if (closed || !jobs.has(id) || job.cancelled) throw new Error("Summary cancelled")
        if (job.budgetError) throw new Error(job.budgetError)
        const current = await nativeSession(id)
        const messages = await ctx.session.context({ sessionID: id })
        if (closed || !jobs.has(id) || job.cancelled) throw new Error("Summary cancelled")
        const start = messages.findIndex((message) => message.id === admitted.id && message.type === "user")
        if (start < 0) throw new Error("Summary input was not delivered")
        const response = messages.slice(start + 1)
        const replies = response.filter((message) => message.type === "assistant")
        const reply = replies.at(-1)
        if (current.outcome !== "succeeded" || !reply || reply.error)
          throw new Error(`Summarizer failed: ${reply?.error ? `${reply.error.type}: ${reply.error.message}` : current.outcome ?? "no completed response"}`)
        for (const part of replies) {
          if (part.finish === "length") throw new Error("Summarizer reached the host/provider output limit; incomplete draft rejected")
          if (part.error) throw new Error(`Summarizer failed: ${part.error.type}: ${part.error.message}`)
          if (part.finish !== "stop" || !part.time.completed) throw new Error(`Summarizer did not finish successfully (${part.finish ?? "unfinished"})`)
        }
        const lastIdle = messages.slice(0, start).findLastIndex((message) => message.type === "idle")
        if (messages.slice(lastIdle + 1).some((message) => message.id !== admitted.id && (message.type === "user" || message.type === "synthetic")))
          throw new Error("Summary helper received another input before result extraction")
        return reply.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n\n")
      } finally { job.running = false }
    },
    abort: async (id) => { const job = jobs.get(id); if (job) job.cancelled = true; await nativeSession(id); await ctx.session.interrupt({ sessionID: id, resume: false }) },
    remove: removeJob,
  }
  return {
    host, nativeSession,
    owns: (id: string, owner: string, forRemoval = false) => {
      const job = jobs.get(id)
      return job?.owner === owner && (forRemoval || !job.retired)
    },
    manualJob: (id: string) => jobs.get(id)?.trigger === "manual" && !jobs.get(id)?.retired,
    budgetFailure: (id: string, message: string) => { const job = jobs.get(id); if (job) job.budgetError = message },
    moved: removeOwned,
    deleted: async (id: string) => {
      jobs.delete(id)
      await removeOwned(id)
    },
    close: async () => {
      closed = true
      activity.close()
      await Promise.allSettled([...loading.values(), ...creating])
      const results = await Promise.allSettled([...jobs.keys()].map(removeJob))
      if (results.some((result) => result.status === "rejected")) throw new Error("Some owned helpers could not be removed during plugin cleanup")
    },
  }
}
