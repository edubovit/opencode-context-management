/** @jsxImportSource @opentui/solid */
import type { OpenCodeClient } from "@opencode/client"
import { useKeyboard } from "@opentui/solid"
import { createSignal, onCleanup, onMount, Show } from "solid-js"
import { settings, VERSION } from "./config.ts"
import { remoteHost } from "./control.ts"
import { Controller, type Loaded } from "./controller.ts"
import { Inspector } from "./inspector.tsx"
import { inputBlocked, type InspectorUI } from "./ui.ts"

type Remote = ReturnType<typeof remoteHost>
type Route = { api: InspectorUI; client: OpenCodeClient; sessionID: string } & (
  | { readOnly: true; back(): void; subagents(): void }
  | { readOnly?: false; remotes: Set<Remote> }
)

export function InspectorRoute(props: Route) {
  const { api, client, sessionID } = props
  const back = props.readOnly ? props.back : () => api.ui.router.navigate({ type: "session", sessionID })
  const subagents = props.readOnly ? props.subagents : undefined
  const remotes = props.readOnly ? undefined : props.remotes
  const [controller, setController] = createSignal<Controller>()
  const [error, setError] = createSignal("")
  let remote: Remote | undefined
  let initial: Loaded | undefined
  let loading = false
  let closed = false

  async function load() {
    if (loading || closed) return
    loading = true
    setError("")
    try {
      if (!sessionID) throw new Error("Open a session first")
      remote ??= remoteHost(client, sessionID, props.readOnly)
      remotes?.add(remote)
      const snapshot = await remote.load()
      if (closed) return
      if (snapshot.version !== VERSION) throw new Error("Server/TUI plugin versions differ. Reload the plugin and reconnect the terminal.")
      const current = new Controller(remote.host, sessionID, settings(snapshot.settings), remote.artifacts)
      initial = current.fromSnapshot(snapshot)
      setController(current)
    } catch (error) {
      if (!closed) setError(error instanceof Error ? error.message : String(error))
    } finally { loading = false }
  }
  onMount(() => void load())
  onCleanup(() => {
    closed = true
    const current = remote
    if (!current) return
    void current.close().catch(error => api.ui.toast.show({ message: String(error), variant: "warning" }))
      .finally(() => remotes?.delete(current))
  })
  useKeyboard(key => {
    if (key.defaultPrevented || inputBlocked(api) || controller() || key.ctrl || key.meta) return
    if (key.name === "escape") { key.preventDefault(); back() }
    if (props.readOnly && key.name === "f") { key.preventDefault(); void load() }
  })
  const loadingText = props.readOnly ? "Loading subagent context…" : "Loading context manager…"
  return <Show when={controller()} keyed fallback={<text>{error() || loadingText}{props.readOnly ? " · f retry" : ""} · Esc back</text>}>
    {value => <Inspector api={api} sessionID={sessionID} controller={value} back={back} subagents={subagents}
      takeInitial={() => {
        const snapshot = initial
        initial = undefined
        return snapshot
      }} />}
  </Show>
}
