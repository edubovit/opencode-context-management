import { randomUUID } from "node:crypto"
import { isSessionNotFoundError } from "@opencode/client"
import type { Plugin } from "@opencode/plugin"
import { AGENT, EDIT_AGENT } from "./config.ts"
import type { HelperPurpose, HelperTrigger, Host } from "./host-contract.ts"
import { helperResponse } from "./host-response.ts"
import type { nativeSessions } from "./host-sessions.ts"
import { requireHelperModel } from "./model.ts"

type HelperRequest = { promptID: string; cancelled: boolean; failure?: string; stop: AbortController }
type HelperJob = {
  owner: string
  purpose: HelperPurpose
  trigger: HelperTrigger
  phase: "creating" | "ready" | "retired"
  request?: HelperRequest
  removing?: Promise<void>
}

function retire(job: HelperJob) {
  job.phase = "retired"
  job.request?.stop.abort(new Error("Summary cancelled"))
}

export function ownedHelpers(api: Plugin.Context["session"], sessions: ReturnType<typeof nativeSessions>, models: Host["models"], signal: AbortSignal) {
  const jobs = new Map<string, HelperJob>()
  const creating = new Map<Promise<string>, HelperJob>()

  async function remove(id: string) {
    const job = jobs.get(id)
    if (!job) throw new Error("Only owned summary helpers can be removed")
    if (job.removing) return job.removing
    // Keep ownership on failure so cleanup can retry, without reviving the helper.
    retire(job)
    job.removing = api.remove({ sessionID: id }).catch(error => {
      // Another client may delete the session before the notification arrives.
      if (!isSessionNotFoundError(error) || error.sessionID !== id) throw error
    })
    try {
      await job.removing
      jobs.delete(id)
    } finally { delete job.removing }
  }

  function removeOwned(owner: string) {
    // Native creation can be in flight before a helper ID is available.
    for (const job of creating.values()) if (job.owner === owner) retire(job)
    return Promise.all([...jobs].filter(([, job]) => job.owner === owner).map(([id]) => remove(id)))
  }

  async function create(job: HelperJob) {
    const check = () => {
      if (signal.aborted) throw new Error("Context manager unloaded before creating a helper")
      if (job.phase !== "creating") throw new Error("Helper creation cancelled")
    }
    await sessions.checkOwner(job.owner)
    check()
    const edit = job.purpose === "edit"
    const { id } = await api.create({
      title: edit ? "Context manager summary edit" : "Context manager summary job",
      agent: edit ? EDIT_AGENT : AGENT,
      metadata: { context_manager_job: true, context_manager_edit: edit },
      permissions: [{ action: "*", resource: "*", effect: "deny" }],
    })
    jobs.set(id, job)
    try {
      check()
      // An unarchived root can become OpenCode's default model source across projects.
      await api.update({ sessionID: id, archived: true })
      check()
      await sessions.checkOwner(job.owner)
      check()
      job.phase = "ready"
      return id
    } catch (error) {
      if (jobs.get(id) === job) await remove(id)
      throw error
    }
  }

  const createJob: Host["createJob"] = async (purpose = "summary", owner, trigger = "auto") => {
    if (!owner) throw new Error("Summary job owner is required")
    signal.throwIfAborted()
    const job: HelperJob = { purpose, owner, trigger, phase: "creating" }
    const pending = create(job)
    creating.set(pending, job)
    try { return await pending } finally { creating.delete(pending) }
  }

  const generate: Host["generate"] = async (id, choice, text, purpose = "summary") => {
    const job = jobs.get(id)
    if (signal.aborted || job?.phase !== "ready" || job.purpose !== purpose)
      throw new Error("Summary helper is not owned by this plugin generation")
    if (job.request) throw new Error("Summary helper already has a pending request")
    // The primary hook can run before prompt() returns. Bind it to this
    // admission before handing the input to the durable inbox.
    const request: HelperRequest = { promptID: `msg_${randomUUID().replaceAll("-", "")}`, cancelled: false, stop: new AbortController() }
    const lifetime = AbortSignal.any([signal, request.stop.signal])
    job.request = request
    const check = () => {
      lifetime.throwIfAborted()
      if (request.cancelled) throw new Error("Summary cancelled")
      if (request.failure) throw new Error(request.failure)
    }
    try {
      const helper = await sessions.nativeSession(id)
      check()
      if (helper.time.archived === undefined) throw new Error("Summary helper is no longer archived")
      // Recheck the live server catalog even for callers bypassing the controller.
      if (choice.variant === "persistent") {
        const catalog = await models()
        check()
        requireHelperModel(choice, catalog)
      }
      const model = { providerID: choice.providerID, id: choice.modelID, variant: choice.variant ?? "default" }
      await api.switchModel({ sessionID: id, model })
      check()
      await sessions.checkOwner(job.owner)
      check()
      await api.prompt({ sessionID: id, id: request.promptID, text })
      // An interrupt issued during admission may have arrived before the prompt.
      lifetime.throwIfAborted()
      if (request.cancelled) await api.interrupt({ sessionID: id, resume: false })
      await api.wait({ sessionID: id }, { signal: lifetime })
      check()
      const current = await sessions.nativeSession(id)
      check()
      const messages = await api.context({ sessionID: id })
      check()
      return helperResponse(messages, request.promptID, current.outcome)
    } finally { delete job.request }
  }

  return {
    createJob, generate, remove,
    cancel(id: string) {
      const job = jobs.get(id)
      if (job?.phase === "creating") retire(job)
      if (job?.request) job.request.cancelled = true
    },
    owns(id: string, owner: string, forRemoval = false) {
      const job = jobs.get(id)
      return job?.owner === owner && (forRemoval || job.phase === "ready")
    },
    async dispatchHelper(id: string, run: (promptID: string, trigger: HelperTrigger) => Promise<void>) {
      const job = jobs.get(id)
      const request = job?.request
      if (job?.phase !== "ready" || !request || request.cancelled) throw new Error("No live request owns this summary helper")
      if (request.failure) throw new Error(request.failure)
      try {
        await run(request.promptID, job.trigger)
        if (job.request !== request || request.cancelled || request.stop.signal.aborted || signal.aborted)
          throw new Error("Summary cancelled before dispatch")
      } catch (error) {
        // A veto must reach the waiting caller even if Core stores a generic
        // execution failure. Never assign a late failure to a newer prompt.
        if (error instanceof Error) request.failure = error.message
        throw error
      }
    },
    moved: removeOwned,
    async deleted(id: string) {
      const job = jobs.get(id)
      if (job) retire(job)
      jobs.delete(id)
      await removeOwned(id)
    },
    drain: () => Promise.allSettled(creating.keys()),
    async removeAll() {
      const results = await Promise.allSettled([...jobs.keys()].map(remove))
      if (results.some(result => result.status === "rejected")) throw new Error("Some owned helpers could not be removed during plugin cleanup")
    },
  }
}
