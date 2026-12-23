import type { OpenCodeClient } from "@opencode/client"
import { ContextManager, errorMessage, type Inspection, type InspectorResponse, type Observation } from "./rpc.ts"
import type { Host } from "./host-contract.ts"
import type { Artifacts } from "./storage.ts"
import { KEY, VERSION } from "./config.ts"
import { hash } from "./fingerprint.ts"
import type { Policy } from "./context.ts"

export function remoteHost(source: OpenCodeClient | (() => OpenCodeClient), sessionID: string, readOnly = false) {
  let pending: Promise<Inspection> | undefined
  let pendingView: Promise<InspectorResponse> | undefined
  let settingsHash: string | undefined
  let closed = false
  const jobs = new Set<string>()
  const creates = new Set<Promise<string>>()
  const removals = new Map<string, Promise<void>>()
  // The terminal can reconnect with a new client. Resolve the location and
  // the RPC on the same connection, never mix an old lookup with a new call.
  const connect = async () => {
    const client = typeof source === "function" ? source() : source
    const { location } = await client.session.get({ sessionID })
    return { rpc: client.rpc(ContextManager), options: { location } }
  }
  const call = async <T>(run: (connection: Awaited<ReturnType<typeof connect>>) => Promise<T>) => {
    try { return await run(await connect()) }
    catch (error) { throw new Error(errorMessage(error)) }
  }
  const load = () => {
    pending ??= call(async ({ rpc, options }) => {
      const snapshot = await (readOnly ? rpc.observe({ sessionID }, options) : rpc.inspect({ sessionID }, options))
      if (snapshot.version !== VERSION) throw new Error("Server/TUI plugin versions differ. Reload the plugin and reconnect the terminal.")
      return snapshot
    }).finally(() => { pending = undefined })
    return pending
  }
  const view = () => {
    pendingView ??= call(async ({ rpc, options }) => {
      const snapshot = await (readOnly ? rpc.observeView({ sessionID }, options) : rpc.inspectView({ sessionID }, options))
      if (snapshot.version !== VERSION) throw new Error("Server/TUI plugin versions differ. Reload the plugin and reconnect the terminal.")
      const signature = hash(snapshot.settings)
      if (settingsHash && signature !== settingsHash) throw new Error("Context manager settings changed. Reopen the inspector.")
      settingsHash = signature
      return snapshot
    }).finally(() => { pendingView = undefined })
    return pendingView
  }
  const writable = () => { if (readOnly) throw new Error("This context observer is read-only") }
  const checked = () => ({ sessionID, version: VERSION, settingsHash })
  const dump = async () => { writable(); return call(({ rpc, options }) => rpc.dump(checked(), options)) }
  const auto = {
    state: async (_id: string) => readOnly ? (await load()).auto : call(({ rpc, options }) => rpc.state({ sessionID }, options)),
    command: async (_id: string, command: Parameters<NonNullable<Host["auto"]>["command"]>[1]) => { writable(); return call(({ rpc, options }) => rpc.command({ sessionID, command }, options)) },
    commit: async (_id: string, metadata: Record<string, unknown>, expected: Parameters<NonNullable<Host["auto"]>["commit"]>[2], guard?: () => void) => {
      writable()
      await call(({ rpc, options }) => {
        if (closed) throw new Error("Inspector is closed")
        guard?.()
        return rpc.commit({ sessionID, policy: metadata[KEY] as Policy, expected }, options)
      })
    },
  }
  const host: Host = {
    readOnly,
    auto,
    inspect: load,
    view: async () => (await view()).view,
    dump,
    session: async () => (await load()).session,
    messages: async (id) => { if (id === sessionID) return (await load()).messages; writable(); return call(({ rpc, options }) => rpc.jobHistory({ sessionID, jobID: id }, options)) },
    progress: async (jobID) => { writable(); return call(({ rpc, options }) => rpc.jobProgress({ sessionID, jobID }, options)) },
    models: () => call(({ rpc, options }) => rpc.models(checked(), options)),
    idle: async () => readOnly ? (await load() as Observation).idle : call(({ rpc, options }) => rpc.idle({ sessionID }, options)),
    // The following idle RPC checks live eligibility at the current location.
    configured: async () => !closed,
    update: async (_id, metadata, expected, guard) => {
      if (!expected) throw new Error("Missing maintenance source check")
      await auto.commit(sessionID, metadata, expected, guard)
    },
    createJob: (purpose = "summary") => {
      writable()
      if (closed) return Promise.reject(new Error("Inspector is closed"))
      const request = call(({ rpc, options }) => rpc.createJob({ sessionID, purpose }, options)).then(async (id) => {
        jobs.add(id)
        if (closed) { await host.remove(id); throw new Error("Inspector closed during helper creation") }
        return id
      })
      creates.add(request)
      void request.finally(() => creates.delete(request)).catch(() => {})
      return request
    },
    generate: (jobID, model, text, purpose = "summary") => { writable(); return call(({ rpc, options }) => rpc.generate({ sessionID, jobID, model, text, purpose }, options)) },
    abort: async (jobID) => { if (jobs.has(jobID) && !removals.has(jobID)) await call(({ rpc, options }) => rpc.abortJob({ sessionID, jobID }, options)) },
    remove: async (jobID) => {
      const pending = removals.get(jobID)
      if (pending) return pending
      if (!jobs.has(jobID)) return
      const removal = call(({ rpc, options }) => rpc.removeJob({ sessionID, jobID }, options)).then(() => { jobs.delete(jobID) }).finally(() => { removals.delete(jobID) })
      removals.set(jobID, removal)
      return removal
    },
  }
  const artifacts: Artifacts = {
    capture: async () => (await load()).runtime,
    write: dump,
  }
  return { host, artifacts, load, view, children: (cursor?: string) => call(({ rpc, options }) => rpc.children({ sessionID, cursor }, options)), close: async () => {
    closed = true
    await Promise.allSettled([...creates])
    const results = await Promise.allSettled([...jobs].map((id) => host.remove(id)))
    if (results.some((result) => result.status === "rejected")) throw new Error("Some helper cleanup failed; reopen the inspector or restart the plugin")
  } }
}
