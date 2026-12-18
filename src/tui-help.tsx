/** @jsxImportSource @opentui/solid */
import type { InspectorUI } from "./ui.ts"
import { For } from "solid-js"

export type HotkeyLine = (string | { key: string; label: string })[]

export function Hotkeys(props: { api: InspectorUI; lines: HotkeyLine[] }) {
  return <box id="cm-hotkeys" flexDirection="column" height={props.lines.length + 1} flexShrink={0} paddingTop={1} overflow="hidden">
    <For each={props.lines}>{(line) => <text height={1} width="100%" wrapMode="none" truncate fg={props.api.theme.text.muted}>
      <For each={line}>{(hint, index) => <>
        {index() > 0 ? " · " : ""}
        {typeof hint === "string" ? hint : <><span style={{ fg: props.api.theme.text.action.primary.base }}>{hint.key}</span>{` ${hint.label}`}</>}
      </>}</For>
    </text>}</For>
  </box>
}

export const inspectorHints = {
  observer: [
    [{ key: "Enter", label: "read" }, { key: "Space", label: "select" }, { key: "v", label: "views" }, { key: "Tab", label: "pane" }],
    [{ key: "f", label: "refresh" }, { key: "n", label: "units" }, { key: "s", label: "subagents" }, { key: "Esc", label: "back" }],
  ],
  exit: [[{ key: "s/Esc", label: "stay" }, { key: "r", label: "resume if within budget" }, { key: "a", label: "abort and exit" }]],
  strategy: [[{ key: "Up/Down", label: "strategy" }, { key: "Enter", label: "save only" }, { key: "Esc", label: "cancel" }]],
  automatic: [["Automatic compaction in progress"], [{ key: "Esc", label: "exit choices / abort run" }]],
  picker: [[{ key: "Up/Down", label: "select" }, { key: "Enter", label: "confirm" }, { key: "Esc", label: "cancel" }, "type to filter"]],
  help: [[{ key: "Esc", label: "close help" }]],
  splitting: [["Splitting subturns…"]],
  split: [[{ key: "Enter", label: "split" }, { key: "Esc", label: "cancel" }, "type a count ≥2"]],
  working: [["Working…"]],
  generating: [[{ key: "Esc", label: "cancel agents" }]],
  batch: [[{ key: "g", label: "retry failed" }, { key: "m/t", label: "model/effort" }, { key: "Esc", label: "discard" }]],
  configure: [
    [{ key: "Up/Down", label: "mode" }, { key: "Space", label: "toggle" }, { key: "Enter", label: "run" }],
    [{ key: "m/t", label: "model/effort" }, { key: "Esc", label: "cancel" }],
  ],
  narrow: [
    [{ key: "Space", label: "select" }, { key: "c", label: "actions" }, { key: "Enter", label: "read" }],
    [{ key: "Ctrl+E", label: "restore" }, { key: "v", label: "details" }, { key: "Tab", label: "pane" }],
    [{ key: "a", label: "auto" }, { key: "s", label: "subagents" }, { key: "?", label: "help" }, { key: "Esc", label: "back" }],
  ],
  main: [
    [{ key: "Space", label: "select" }, { key: "c", label: "actions" }, { key: "Enter", label: "read" }, { key: "Ctrl+E", label: "restore" }],
    [{ key: "v", label: "details" }, { key: "Tab", label: "pane" }, { key: "a", label: "auto" }, { key: "s", label: "subagents" }, { key: "?", label: "help" }, { key: "Esc", label: "back" }],
  ],
} satisfies Record<string, HotkeyLine[]>

export const observerHelp = `READ-ONLY CONTEXT

Enter opens a reader snapshot. Space selects ranges for counts.
v cycles Overview, Details, Content and Runtime. Content includes reasoning and tools.
n switches between tokens and characters. Tab switches panes.
f refreshes now. s lists subagents. Esc returns without stopping the agent.

The context refreshes every two seconds. Readers stay frozen until closed.
Provider usage and request captures are historical. Editing, model requests and execution controls are disabled.`

export const helpText = `RANGE MENU HOTKEYS

SELECT & CHANGE
Space starts/finishes a range; inside a closed range, removes it.
Arrows move the cursor. Esc cancels an open range, then returns.
c configures actions for selected ranges.
In configuration: arrows choose, Space toggles, Enter runs.
m/t selects the summary model/effort, also from the main view.
Reasoning combines with one tool mode. Tool deletion requires reasoning removal.
Reasoning pruning skips protected reasoning in failed/interrupted attempts.
Some of that reasoning can still reach the model after pruning.
Summaries and Delete are standalone modes. Parallel summaries apply together.
Summary options: Isolated (head included) sends preceding context + selection;
Isolated (total) sends selection only. Both omit runtime/later background.
Isolation defaults off; toggle one option with Space after choosing a summary mode.
Delete removes each selected range entirely, leaving a zero-content DELETED row.
No model call for deletion/pruning. Stored history is unchanged.
Split into subturns: select one ordinary turn/subturn, then enter a count ≥2.
Tool boundaries and configured minimum sizes may reduce the count. Esc cancels.
Merge subturns: select one contiguous range of siblings from the same original turn.
Split/merge make no model calls. Turn 3.1/3.2 share original Turn 3.

READ & EXPAND
Enter opens the focused turn or summary in a full-screen reader.
Ctrl+E immediately restores one layer for each selected item; no confirmation.
Summaries expand first, retaining their prior pruning. Pruned turns restore
their latest pruning action; earlier layers stay applied. Combined tool/reasoning
pruning restores together. This also restores deleted calls and results.
DELETED ranges restore their prior turns, summaries and pruning in one step.
Restoration makes no model call and can increase context; resume stays budget-checked.
Readers: arrows move 10 lines; PageUp/PageDown: one screen.
Summary reader: e edits manually; r requests a model edit; Ctrl+S applies.
Model edits remain proposals until applied.

VIEWS & COUNTS
v cycles Overview → Details → Content → Runtime.
Details has full counts, tokenizer/model identity, usage and warnings.
n switches local token/character counts. The guard always uses tokens.
Tab switches panes; below 80 columns, shows one pane at a time.
The overview meter compares a request estimate to the cleanup threshold.
Last request is historical, not a recount. Live guard is a held request.
Local total, provider usage and guard forecasts are different measures.
Counts are estimates; media and opaque overhead are not fully known.
f refreshes. o exports effective context. Exports can contain private data.
s browses subagents in a read-only observer; /context-agents opens it from a session.
The observer refreshes automatically. Esc leaves without stopping or resuming work.

AUTOMATIC CLEANUP
a saves a strategy without running it. g runs AUTO while paused.
Paused exit: s/Esc stays; r resumes at or below the threshold; a aborts.
Splitting may include the active turn; after splitting, only its final subturn is protected.
Other manual edits protect the active turn. AUTO last resort may summarize its prefix,
preserving the configured recent tail. Subagents cannot use MANUAL.
Incomplete batch: g retries failed ranges; m/t changes model/effort; Esc discards.
There is no global Undo/Redo or ledger rewind.`
