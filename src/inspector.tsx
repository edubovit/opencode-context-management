/** @jsxImportSource @opentui/solid */
import type { KeyEvent, ScrollBoxRenderable } from "@opentui/core"
import { useKeyboard, useTerminalDimensions } from "@opentui/solid"
import { createSignal, Match, onCleanup, Show, Switch } from "solid-js"
import type { Strategy } from "./auto-state.ts"
import { SummaryBatch, type BatchEntry } from "./batch.ts"
import { BatchProgress } from "./batch-progress.tsx"
import { sharedSubturn, type Block } from "./blocks.ts"
import { COMPACTION_MODES, selectedModes, toggleMode, type Compaction } from "./compaction.ts"
import { CompactionMenu, SplitCount } from "./compaction-menu.tsx"
import { ContextOverview } from "./context-overview.tsx"
import type { Controller, Loaded } from "./controller.ts"
import { createInspectorContent } from "./inspector-content.ts"
import { ModelPicker, PauseExit, StrategyPicker, type Picker } from "./inspector-dialogs.tsx"
import { createInspectorSession } from "./inspector-session.ts"
import type { ModelChoice } from "./model.ts"
import { RangeList } from "./range-list.tsx"
import { pressSpace, rangeIDs } from "./ranges.ts"
import { SummaryEditor } from "./summary-editor.ts"
import { SummaryReader } from "./summary-reader.tsx"
import { helpText, Hotkeys, inspectorHints, observerHelp } from "./tui-help.tsx"
import { TurnReader } from "./turn-reader.tsx"
import { inputBlocked, type InspectorUI } from "./ui.ts"

type Reader = { kind: "summary"; editor: SummaryEditor } | { kind: "turn"; block: Block; label: string }

export function Inspector(props: {
  api: InspectorUI; sessionID: string; controller: Controller; back?: () => void; subagents?: () => void; takeInitial?: () => Loaded | undefined
}) {
  const { api, controller, sessionID } = props
  const back = () => props.back ? props.back() : api.ui.router.navigate({ type: "session", sessionID })
  const subagents = () => props.subagents ? props.subagents() : api.ui.router.navigate({ type: "plugin", name: "context-manager-agents", data: { sessionID } })
  const [reader, setReader] = createSignal<Reader>()
  const [help, setHelp] = createSignal(false)
  const [dialog, setDialog] = createSignal<Picker | "strategy" | "exit">()
  const [pane, setPane] = createSignal<"list" | "content">("list")
  const [compaction, setCompaction] = createSignal<Compaction>({ kind: "summary", mode: "compact" })
  const [modeIndex, setModeIndex] = createSignal<number>()
  const [split, setSplit] = createSignal<{ ids: string[]; count: string }>()
  const [entries, setEntries] = createSignal<BatchEntry[]>()
  const summaries = new SummaryBatch(controller)
  const session = createInspectorSession(controller, back, () => !!reader() || help(), props.takeInitial)
  const { readOnly, loaded, blocks, cursor, selection, auto, choice, busy, notice, notify, run, refresh } = session
  const content = createInspectorContent(session, controller.config)
  const automatic = () => !readOnly && auto().pause?.phase === "auto"
  const configuring = () => modeIndex() !== undefined
  const interactive = () => !busy() && !automatic() && !dialog() && !inputBlocked(api)
  const selectedIDs = () => rangeIDs(blocks(), selection())
  const dimensions = useTerminalDimensions()
  const narrow = () => dimensions().width < 80
  const sidebarWidth = () => narrow() ? dimensions().width - 2 : Math.min(48, Math.max(30, Math.floor((dimensions().width - 3) * 0.4)))
  let detailsScroll: ScrollBoxRenderable | undefined
  const popMode = api.keymap.mode.push("context-manager")
  onCleanup(() => {
    popMode()
    void Promise.all([summaries.dispose(), controller.dispose()])
      .catch(error => api.ui.toast.show({ message: String(error), variant: "warning" }))
  })

  const closeDialog = () => setDialog(undefined)
  const openPicker = (kind: Picker) => {
    if (busy() || readOnly) return
    if (kind === "effort" && !choice()) { notify("Choose a summary model first with m."); return }
    setDialog(kind)
  }
  const chooseModel = (value: ModelChoice) => {
    session.setChoice(value)
    for (const entry of summaries.entries) if (!entry.draft) entry.choice = { ...value }
    closeDialog()
  }
  const saveStrategy = (strategy: Strategy) => run(async () => {
    await session.command({ action: "strategy", strategy })
    closeDialog()
    notify(loaded()?.session.parentID && strategy === "MANUAL"
      ? "Subagents use AUTO_PER_TURN instead of MANUAL."
      : "Strategy saved for this session. While paused, press g to run the selected AUTO strategy.")
  })
  const autoCommand = (action: "run" | "resume" | "abort") => run(async () => {
    const pause = auto().pause
    if (!pause) throw new Error("There is no live suspended run")
    await session.command({ action, pauseID: pause.id, ...(action === "run" ? { model: choice() } : {}) })
    closeDialog()
  })

  const updateBatch = () => setEntries([...summaries.entries])
  async function generate() {
    await summaries.generate(updateBatch)
    if (!summaries.ready) {
      notify("Batch incomplete or cancelled. No changes applied. Retry failed ranges or discard the batch.")
      return
    }
    const ids = summaries.entries.map(entry => entry.ids)
    const warning = await summaries.apply()
    setEntries(undefined)
    await refresh(ids)
    notify(warning ?? "Summaries applied automatically. Focus a summary and press Enter to read or edit it.")
  }
  async function discard() {
    await summaries.discard()
    setEntries(undefined)
    notify("Batch discarded; context unchanged.")
  }
  function openCompaction() {
    try { selectedIDs() }
    catch (error) { notify(error instanceof Error ? error.message : String(error), true); return }
    setPane("list")
    setModeIndex(selectedModes(compaction())[0] ?? 0)
  }
  async function runCompaction() {
    if (readOnly || automatic()) return
    const value = compaction()
    if (!selectedModes(value).length) throw new Error("Select at least one compaction mode")
    const ids = selectedIDs()
    const selected = content.inspected()
    if (value.kind === "split") {
      if (ids.length !== 1 || selected.length !== 1 || selected[0].kind !== "turn")
        throw new Error("Select exactly one ordinary turn or subturn to split")
      setSplit({ ids: ids[0], count: "" })
      return
    }
    if (value.kind === "merge" && (ids.length !== 1 || selected.length < 2 || !sharedSubturn(selected).subturn))
      throw new Error("Select one contiguous range of sibling subturns to merge")
    setModeIndex(undefined)
    if (value.kind === "summary") {
      await summaries.start(value.mode, ids, choice(), value.isolation)
      session.showSnapshot(summaries.snapshot!, "current")
      updateBatch()
      notify(value.isolation === "total" ? "Selected ranges only" : value.isolation === "head" ? "Background: earlier turns" : "Full background")
      await generate()
      return
    }
    let message: string
    if (value.kind === "merge") {
      await controller.mergeSubturns(ids[0])
      message = "Subturns merged. No model call; stored history is unchanged."
    } else if (value.kind === "delete") {
      await controller.deleteRanges(ids)
      message = "Ranges deleted from effective context. Ctrl+E restores them. Stored history is unchanged."
    } else {
      await controller.pruneRanges(ids, value)
      message = "Pruning applied. Ctrl+E restores one layer. Stored history is unchanged."
    }
    await refresh(ids)
    notify(message)
  }
  async function splitTurn() {
    const input = split()
    if (!input || readOnly || automatic()) return
    const value = input.count.trim()
    const requested = Number(value)
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(requested) || requested < 2)
      throw new Error("Enter a whole subturn count of at least 2")
    const actual = await controller.splitTurn(input.ids, requested)
    setSplit(undefined)
    setModeIndex(undefined)
    await refresh([input.ids])
    notify(actual < requested
      ? `Split into ${actual} subturns; requested ${requested}. Count reduced to respect tool boundaries and minimum sizes.`
      : `Split into ${actual} subturns. No model call; stored history is unchanged.`)
  }
  async function restore() {
    const ids = selectedIDs()
    await controller.restoreRanges(ids)
    await refresh(ids)
    notify("Selected context layers restored. Unselected history is unchanged.")
  }
  async function openReader() {
    const block = blocks()[cursor()]
    if (!block) throw new Error("No turn or summary to read.")
    if (block.kind === "deleted") {
      notify(`This range is deleted from effective context.${readOnly ? "" : " Select it and press Ctrl+E to restore."}`)
    } else if (block.summaryID) {
      const view = await controller.summary(block.summaryID)
      setReader({ kind: "summary", editor: new SummaryEditor(controller, view) })
    } else {
      setReader({ kind: "turn", block, label: content.labels()[cursor()] })
    }
  }
  async function closeSummary() {
    const current = reader()
    if (current?.kind !== "summary") return
    await current.editor.dispose()
    await run(async () => {
      setReader(undefined)
      await refresh("current")
    })
  }

  const toggle = (index: number) => {
    if (interactive() && !readOnly) setCompaction(toggleMode(compaction(), index))
  }
  function configure(key: KeyEvent, index: number) {
    key.preventDefault()
    if (busy() || key.ctrl || key.meta) return
    if (key.name === "escape") setModeIndex(undefined)
    if (automatic()) return
    if (key.name === "up" || key.name === "k") setModeIndex(Math.max(0, index - 1))
    if (key.name === "down" || key.name === "j") setModeIndex(Math.min(COMPACTION_MODES.length - 1, index + 1))
    if (key.name === "home") setModeIndex(0)
    if (key.name === "end") setModeIndex(COMPACTION_MODES.length - 1)
    if (key.name === "space") toggle(index)
    if (key.name === "return") void run(runCompaction)
    if (key.name === "m") openPicker("model")
    if (key.name === "t") openPicker("effort")
  }
  function escape() {
    if (readOnly) { back(); return }
    if (busy()) { void summaries.cancel().catch(error => notify(String(error), true)); return }
    if (entries()) { void run(discard); return }
    if (selection().anchor !== undefined) { session.setSelection({ ranges: selection().ranges }); return }
    if (auto().pause) setDialog("exit")
    else back()
  }
  const actions: Record<string, () => void> = {
    return: () => run(openReader),
    "?": () => setHelp(true),
    space: () => {
      if (pane() !== "list") return
      try { session.setSelection(pressSpace(selection(), cursor(), blocks())) }
      catch (error) { notify(String(error), true) }
    },
    tab: () => setPane(pane() === "list" ? "content" : "list"),
    f: () => run(refresh),
    v: () => {
      content.nextView()
      if (!narrow() || pane() === "content") detailsScroll?.scrollTo(0)
      if (narrow()) setPane("content")
    },
    n: content.toggleUnit,
    s: subagents,
  }
  const edits: Record<string, () => void> = {
    a: () => {
      if (controller.host.auto) setDialog("strategy")
      else notify("Context controls unavailable; reload the plugin and reconnect")
    },
    g: () => autoCommand("run"),
    c: openCompaction,
    o: () => run(async () => { notify(`Snapshot saved: ${await controller.dump(api.app.version)}`) }),
    m: () => openPicker("model"),
    t: () => openPicker("effort"),
  }
  useKeyboard(key => {
    if (key.defaultPrevented || inputBlocked(api) || dialog() || reader()) return
    if (help()) {
      if (key.name === "escape" || key.name === "?") { key.preventDefault(); setHelp(false) }
      return
    }
    if (split()) {
      if (busy()) { key.preventDefault(); return }
      if (key.name === "escape") {
        key.preventDefault()
        setSplit(undefined)
        notify("Split cancelled; context unchanged.")
      }
      if (key.name === "return") { key.preventDefault(); void run(splitTurn) }
      return
    }
    const index = modeIndex()
    if (index !== undefined) return configure(key, index)
    if (key.name === "escape") { key.preventDefault(); escape(); return }
    if (busy() || automatic()) return
    if (entries()) {
      if (key.ctrl || key.meta) return
      if (key.name === "g") { key.preventDefault(); void run(generate) }
      if (key.name === "m" || key.name === "t") { key.preventDefault(); edits[key.name]() }
      return
    }
    if (key.ctrl && key.name === "e") { key.preventDefault(); if (!readOnly) void run(restore); return }
    if (key.ctrl || key.meta) return
    const action = actions[key.name] ?? edits[key.name]
    if (!action) return
    key.preventDefault()
    if (readOnly && edits[key.name]) notify("Read-only observer; context and execution controls are disabled.")
    else action()
  })

  const hints = () => {
    const modal = dialog()
    if (modal) return modal === "strategy" || modal === "exit" ? inspectorHints[modal] : inspectorHints.picker
    if (help()) return inspectorHints.help
    if (readOnly) return inspectorHints.observer
    if (automatic()) return inspectorHints.automatic
    if (split()) return busy() ? inspectorHints.splitting : inspectorHints.split
    if (entries()) return busy() ? inspectorHints.generating : inspectorHints.batch
    if (busy()) return inspectorHints.working
    if (configuring()) return inspectorHints.configure
    return narrow() ? inspectorHints.narrow : inspectorHints.main
  }
  const subtitle = () => {
    if (readOnly) {
      const idle = loaded()?.idle
      return `${idle === undefined ? "Loading" : idle ? "Idle" : "Running / busy"} · ${loaded()?.session.title ?? sessionID}`
    }
    const model = choice()
    return `Summary  ${model ? `${model.providerID}/${model.modelID}` : "choose a model with m"} · Effort: ${model?.variant ?? "default"}`
  }
  return <box width="100%" height="100%" flexDirection="column" overflow="hidden">
    <Show when={reader()} keyed fallback={
      <box width="100%" height="100%" flexDirection="column" padding={1} overflow="hidden">
        <box height={1} flexShrink={0} flexDirection="row" justifyContent="space-between">
          <text fg={api.theme.text.base}><b>Context manager</b>{readOnly ? " · READ-ONLY" : busy() ? " · working" : ""}</text>
          <text fg={api.theme.text.muted}>{auto().strategy === "MANUAL" ? "Manual" : auto().strategy === "AUTO_PER_TURN" ? "Auto / turn" : "Auto / session"}</text>
        </box>
        <box height={narrow() ? 2 : 1} flexShrink={0} flexDirection={narrow() ? "column" : "row"} gap={narrow() ? 0 : 2}>
          <text id="cm-context-total" height={1} flexGrow={1} minWidth={0} wrapMode="none" truncate fg={api.theme.text.base}>{`Local total  ${content.localTotal()}`}</text>
          <text id="cm-selected-total" height={1} flexShrink={0} wrapMode="none" truncate
            fg={content.hasSelection() ? api.theme.text.formfield.selected : api.theme.text.muted}>{content.selectedTotal()}</text>
        </box>
        <text height={1} flexShrink={0} wrapMode="none" truncate fg={api.theme.text.muted}>{subtitle()}</text>
        <Show when={auto().pause}>{pause =>
          <text height={2} flexShrink={0} overflow="hidden" fg={api.theme.text.feedback.warning.base}>
            {`PAUSED (${pause().phase}) ≈${pause().tokens.toLocaleString()} / ${pause().threshold.toLocaleString()} tokens · input limit ${pause().derived ? "derived" : "advertised"}\n${pause().message}`}
          </text>
        }</Show>
        <Show when={!help()} fallback={<scrollbox flexGrow={1} minHeight={0} focused={!inputBlocked(api)}><text>{readOnly ? observerHelp : helpText}</text></scrollbox>}>
          <box flexDirection="row" flexGrow={1} minHeight={0} gap={1} overflow="hidden">
            <Show when={entries() || !narrow() || pane() === "list"}>
              <box id="cm-conversation-panel" flexGrow={1} flexBasis={0} minWidth={0} flexDirection="column" minHeight={0} overflow="hidden"
                border borderStyle="rounded" borderColor={pane() === "list" ? api.theme.text.formfield.focused : api.theme.border.base}
                title={entries() ? "Summaries" : `Conversation · ${content.unitLabel()}`} paddingLeft={1} paddingRight={1}>
                <Switch fallback={<RangeList api={api} rows={content.rows()} maxLines={controller.config.ui.maxLinesPerTurn}
                  selectedIndex={cursor()} onChange={session.setCursor} focused={interactive() && pane() === "list"} />}>
                  <Match when={entries()}>{items =>
                    <BatchProgress api={api} batch={summaries} entries={items()} turns={content.sourceTurns()} focused={interactive()} changed={updateBatch} />
                  }</Match>
                  <Match when={split()}>{input =>
                    <SplitCount api={api} value={input().count} change={count => setSplit({ ...input(), count })} focused={interactive()}
                      minimum={controller.config.subturns.minTokens} sourceMinimum={controller.config.subturns.minSplitTokens} />
                  }</Match>
                  <Match when={configuring()}>
                    <CompactionMenu api={api} value={compaction()} index={modeIndex()!} toggle={toggle} />
                  </Match>
                </Switch>
              </box>
            </Show>
            <Show when={!entries() && (!narrow() || pane() === "content")}>
              <box id="cm-context-panel" width={narrow() ? "100%" : sidebarWidth()} flexShrink={0} flexDirection="column" minHeight={0} overflow="hidden"
                border borderStyle="rounded" borderColor={pane() === "content" ? api.theme.text.formfield.focused : api.theme.border.base}
                title={content.view()} paddingLeft={1} paddingRight={1}>
                <scrollbox id="cm-context-scroll" ref={value => { detailsScroll = value }} flexGrow={1} minHeight={0}
                  focused={interactive() && !configuring() && pane() === "content"}>
                  <Show when={content.view() === "Overview"} fallback={<text id="cm-diagnostics" selectable>{content.diagnostics()}</text>}>
                    <Show when={loaded()} fallback={<text fg={api.theme.text.muted}>Context unavailable.</text>}>
                      <ContextOverview api={api} budget={content.budget()} counts={content.counts()} selected={content.hasSelection()} width={sidebarWidth() - 4} />
                    </Show>
                  </Show>
                </scrollbox>
              </box>
            </Show>
          </box>
        </Show>
        <text id="cm-notice" height={notice().message === "Ready." ? 1 : 2} flexShrink={0} overflow="hidden"
          fg={notice().error ? api.theme.text.feedback.error.base : api.theme.text.muted}>{notice().message}</text>
        <Hotkeys api={api} lines={hints()} />
      </box>
    }>{value => value.kind === "summary"
      ? <SummaryReader api={api} sessionID={sessionID} editor={value.editor} choice={choice} modalOpen={() => !!dialog()} pick={openPicker} close={closeSummary} readOnly={readOnly} />
      : <TurnReader api={api} block={value.block} label={value.label} close={() => setReader(undefined)} />}</Show>
    <Show when={dialog()} keyed>{kind => {
      if (kind === "strategy")
        return <StrategyPicker api={api} busy={busy()} current={auto().strategy} save={saveStrategy} close={closeDialog} />
      if (kind === "exit")
        return <Show when={auto().pause}>{pause => <PauseExit api={api} busy={busy()} pause={pause()} exit={autoCommand} close={closeDialog} />}</Show>
      return <ModelPicker api={api} busy={busy()} kind={kind} models={loaded()?.models ?? []} choice={choice()} wide={!!reader() || narrow()} choose={chooseModel} close={closeDialog} />
    }}</Show>
  </box>
}
