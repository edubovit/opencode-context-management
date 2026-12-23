import type { Plugin } from "@opencode/plugin"
import { Activity } from "./activity.ts"
import type { Host } from "./host-contract.ts"
import { ownedHelpers } from "./host-helpers.ts"
import { nativeSessions } from "./host-sessions.ts"
import { modelView, sessionView } from "./normalize.ts"

export type PluginContext = Parameters<Plugin.Plugin["setup"]>[0]

export function pluginHost(ctx: PluginContext) {
  const stop = new AbortController()
  const activity = new Activity((sessionID, signal) => ctx.session.wait({ sessionID }, { signal }))
  const sessions = nativeSessions(ctx, stop.signal)
  const models = async () => (await ctx.model.list()).data.map(modelView)
  const helpers = ownedHelpers(ctx.session, sessions, models, stop.signal)
  const host: Host = {
    session: async id => sessionView(await sessions.nativeSession(id)),
    messages: sessions.messages,
    idle: id => activity.idle(id),
    configured: async () => !stop.signal.aborted,
    models,
    update: sessions.update,
    createJob: helpers.createJob,
    generate: helpers.generate,
    abort: async id => {
      // The AUTO controller can also interrupt a suspended main session.
      helpers.cancel(id)
      await sessions.nativeSession(id)
      await ctx.session.interrupt({ sessionID: id, resume: false })
    },
    remove: helpers.remove,
  }
  return {
    host,
    nativeSession: sessions.nativeSession,
    metadataSession: sessions.metadataSession,
    requestSession: sessions.requestSession,
    recheck: sessions.recheck,
    owns: helpers.owns,
    dispatchHelper: helpers.dispatchHelper,
    moved: helpers.moved,
    deleted: helpers.deleted,
    close: async () => {
      stop.abort(new Error("Context manager has been unloaded"))
      activity.close()
      await Promise.all([sessions.drain(), helpers.drain()])
      await helpers.removeAll()
    },
  }
}
