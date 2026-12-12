import { batch, createSignal, onCleanup, onMount } from "solid-js"
import type { AutoCommand, AutoState } from "./auto-state.ts"
import type { Controller, Loaded } from "./controller.ts"
import type { ModelChoice } from "./model.ts"
import { anchorRanges, type Selection } from "./ranges.ts"

export function createInspectorSession(controller: Controller, back: () => void, reading: () => boolean, takeInitial?: () => Loaded | undefined) {
  const { host, sessionID } = controller
  const readOnly = !!host.readOnly
  const [loaded, setLoaded] = createSignal<Loaded>()
  const [updated, setUpdated] = createSignal<number>()
  const [auto, setAuto] = createSignal<AutoState>({ strategy: "AUTO_PER_TURN" })
  const [choice, setChoice] = createSignal<ModelChoice>()
  const [cursor, setCursor] = createSignal(0)
  const [selection, setSelection] = createSignal<Selection>({ ranges: [] })
  const [notice, setNotice] = createSignal({ message: "Loading active session context…", error: false })
  const [busy, setBusy] = createSignal(false)
  const blocks = () => loaded()?.blocks ?? []
  let closed = false
  let generation = 0
  let refreshing: Promise<void> | undefined
  const notify = (message: string, error = false) => setNotice({ message, error })
  const ready = () => notify(readOnly ? "Read-only · refreshes every 2s. Readers hold a snapshot." : "Ready.")

  // Capture the current endpoints *after* a background read: the user can move while it runs.
  function showSnapshot(next: Loaded, anchors: string[][] | "current") {
    const { ranges, anchor } = selection()
    const ids = anchors === "current"
      ? ranges.map(range => blocks().slice(range.start, range.end + 1).flatMap(block => block.sourceIDs))
      : anchors
    const selected = anchorRanges(next.blocks, ids)
    const locate = (index: number) => {
      const source = blocks()[index]?.sourceIDs[0]
      return source ? next.blocks.findIndex(block => block.sourceIDs.includes(source)) : -1
    }
    const open = anchors === "current" && anchor !== undefined ? locate(anchor) : -1
    const focus = anchors === "current" ? locate(cursor()) : -1
    batch(() => {
      setLoaded(next)
      if (next.auto) setAuto(next.auto)
      if (!choice()) setChoice(controller.defaultModel(next))
      setSelection(open < 0 ? selected : { ...selected, anchor: open })
      setCursor(focus >= 0 ? focus : selected.ranges[0]?.start ?? 0)
      setUpdated(Date.now())
    })
  }

  function refresh(anchors: string[][] | "current" = readOnly ? "current" : []) {
    if (closed) return Promise.resolve()
    refreshing ??= controller.load().then(next => {
      if (closed) return
      showSnapshot(next, anchors)
      ready()
    }).catch(error => {
      if (closed) return
      if (!readOnly) throw error
      notify(`${loaded() ? "Snapshot stale" : "Context unavailable"}: ${String(error)}`, true)
    }).finally(() => { refreshing = undefined })
    return refreshing
  }

  async function run(task: () => Promise<void>) {
    if (busy() || closed) return
    // An earlier state poll cannot supersede a user command, even if it finishes later.
    generation++
    setBusy(true)
    try { await task() }
    catch (error) { if (!closed) notify(error instanceof Error ? error.message : String(error), true) }
    finally { setBusy(false) }
  }

  async function command(input: AutoCommand) {
    if (!host.auto || readOnly) throw new Error("Context controls unavailable; reload the plugin and reconnect")
    const next = await host.auto.command(sessionID, input)
    if (closed) return
    setAuto(next)
    if (input.action === "resume" || input.action === "abort") back()
  }

  onCleanup(() => { closed = true })
  onMount(() => {
    const first = takeInitial?.()
    if (first) {
      showSnapshot(first, [])
      ready()
    } else void run(refresh)
    if (readOnly) {
      const timer = setInterval(() => {
        if (!busy() && !reading()) void refresh()
      }, 2000)
      onCleanup(() => clearInterval(timer))
      return
    }
    const control = host.auto
    if (!control) return
    let checking = false
    const timer = setInterval(async () => {
      if (checking || busy() || closed) return
      checking = true
      const started = generation
      try {
        const next = await control.state(sessionID)
        if (closed || started !== generation) return
        const previous = auto().pause
        setAuto(next)
        if (previous && !next.pause) back()
        else if (previous?.phase === "auto" && next.pause?.phase === "manual") await run(refresh)
      } catch (error) {
        if (!closed && started === generation)
          notify(`Context control unavailable: ${error instanceof Error ? error.message : String(error)}`, true)
      } finally { checking = false }
    }, 500)
    onCleanup(() => clearInterval(timer))
  })

  return {
    readOnly, loaded, updated, blocks, cursor, setCursor, selection, setSelection, auto, choice, setChoice,
    busy, notice, notify, run, command, refresh, showSnapshot,
  }
}
