/** @jsxImportSource @opentui/solid */
import { Plugin } from "@opencode/plugin/tui"
import type { Context } from "@opencode/plugin/tui/context"
import { inputBlocked, type InspectorUI } from "./ui.ts"
import { InspectorRoute } from "./inspector-route.tsx"
import { Subagents } from "./subagents.tsx"
import { remoteHost } from "./control.ts"
import { AUTO_KEY, type AutoControl, type AutoState } from "./auto-state.ts"
import { ContextManager } from "./rpc.ts"

export default Plugin.define({
  id: "context-manager",
  setup(api) {
    const remotes = new Set<ReturnType<typeof remoteHost>>()
    const unregisterAgents = api.ui.router.register({
      name: "context-manager-agents",
      render: ({ data }) => typeof data?.sessionID === "string"
        ? <Subagents api={api} client={api.client} sessionID={data.sessionID} /> : <text>Open a session first</text>,
    })
    const unregister = api.ui.router.register({
      name: "context-manager",
      render: ({ data }) => <InspectorRoute api={api} client={api.client} remotes={remotes}
        sessionID={typeof data?.sessionID === "string" ? data.sessionID : ""} />,
    })
    const open = (name: string) => {
      const current = api.ui.router.current()
      if (current.type !== "session") {
        api.ui.toast.show({ message: "Open a session first", variant: "warning" })
        return
      }
      api.ui.dialog.clear()
      api.ui.router.navigate({ type: "plugin", name, data: { sessionID: current.sessionID } })
    }
    api.keymap.layer(() => ({ mode: "global", commands: [{
      id: "context-manager.open", title: "Context manager", group: "Session", palette: true, slash: { name: "context-manager" },
      run: () => open("context-manager"),
    }, {
      id: "context-manager.agents", title: "Subagent contexts", group: "Session", palette: true, slash: { name: "context-agents" },
      run: () => open("context-manager-agents"),
    }] }))
    const unsubscribe = watchSuspensions(api, async (id) => remoteHost(api.client, id).host.auto)
    const unwarn = watchWarnings(api)
    return async () => {
      unsubscribe()
      unwarn()
      unregister()
      unregisterAgents()
      await Promise.allSettled([...remotes].map(remote => remote.close()))
      remotes.clear()
    }
  },
})

export function watchWarnings(api: Pick<Context, "client" | "data" | "ui">) {
  const seen = new Set<string>()
  let closed = false
  let generation = 0
  let off = () => {}
  const subscribe = () => {
    if (closed) return
    off()
    const current = ++generation
    off = api.client.rpc(ContextManager).events.on("warning", event => {
      const warning = event.data
      const key = `${warning.sessionID}:${warning.pauseID}`
      if (closed || generation !== current || seen.has(key)) return
      seen.add(key)
      api.ui.toast.show({ title: "Last-resort context cleanup", message: warning.message, sessionID: warning.sessionID, variant: "warning" })
    })
  }
  subscribe()
  const reconnect = api.data.on("server.connected", subscribe)
  return () => { closed = true; off(); reconnect(); seen.clear() }
}

export function watchSuspensions(api: InspectorUI, control: (sessionID: string) => Promise<AutoControl | undefined>) {
  // Object identity distinguishes a new notice from a revoked check for the same pause.
  const notices = new Map<string, { id: string }>()
  let closed = false
  const off = api.data.on("session.metadata.updated", async (event) => {
    if (closed) return
    const { sessionID, metadata } = event.data
    const notice = (metadata?.[AUTO_KEY] as AutoState | undefined)?.pause
    if (!notice || !["manual", "invalid"].includes(notice.phase)) {
      notices.delete(sessionID)
      return
    }
    if (notices.get(sessionID)?.id === notice.id) return
    const check = { id: notice.id }
    notices.set(sessionID, check)
    try {
      const auto = await control(sessionID)
      if (notices.get(sessionID) !== check) return
      const pause = (await auto?.state(sessionID))?.pause
      if (notices.get(sessionID) !== check) return
      if (!pause || pause.id !== check.id || !["manual", "invalid"].includes(pause.phase)) {
        notices.delete(sessionID)
        return
      }
      const current = api.ui.router.current()
      if (current.type === "session" && current.sessionID === sessionID && !inputBlocked(api))
        api.ui.router.navigate({ type: "plugin", name: "context-manager", data: { sessionID } })
      else if (current.type !== "plugin" || current.name !== "context-manager" || current.data?.sessionID !== sessionID)
        api.ui.toast.show({ message: `Session paused for context reduction: ${sessionID}. Open /context-manager in that session.`, variant: "warning" })
    } catch {
      if (notices.get(sessionID) === check) notices.delete(sessionID)
    }
  })
  return () => { closed = true; off(); notices.clear() }
}
