import { createMemo, createSignal } from "solid-js"
import type { Settings } from "./config.ts"
import { activeMessages, blockMessages, type Block } from "./blocks.ts"
import type { createInspectorSession } from "./inspector-session.ts"
import { budgetView, compactCount } from "./inspector-view.ts"
import { distribution } from "./metrics.ts"
import { serialize } from "./operations.ts"
import { rangePreview, rangeToolStats } from "./range-rows.ts"
import { rangeTag, selectedBlocks, visibleRanges } from "./ranges.ts"
import { rangeLabel, toolStatus, turnIndex } from "./status.ts"
import { bindPruneRule } from "./text.ts"
import { FALLBACK_BASIS, tokenLabel } from "./tokens.ts"

const views = ["Overview", "Details", "Content", "Runtime"] as const

function kind(block: Block) {
  if (block.kind === "deleted") return "DELETED"
  if (block.kind !== "turn") return "SUMMARY"
  const first = block.messages[0]?.info
  if (first?.role === "user") return "USER"
  if (first?.kind === "shell") return "SHELL"
  if (first?.kind === "assistant") return "CONTINUATION"
  return "HOST CONTEXT"
}

function limited(text: string, readOnly: boolean) {
  if (text.length <= 120000) return text
  const hint = readOnly ? "Select a smaller range." : "Select a smaller range or export the full effective snapshot."
  return `${text.slice(0, 120000)}\n[Display limited to 120,000 UTF-16 units. ${hint}]`
}

export function createInspectorContent(session: ReturnType<typeof createInspectorSession>, config: Settings) {
  const { loaded, updated, selection, cursor, blocks, auto, readOnly } = session
  const [view, setView] = createSignal<typeof views[number]>("Overview")
  const [unit, setUnit] = createSignal<"tokens" | "characters">("tokens")
  const nextView = () => setView(views[(views.indexOf(view()) + 1) % views.length])
  const toggleUnit = () => setUnit(unit() === "tokens" ? "characters" : "tokens")
  const unitLabel = () => unit() === "tokens" ? "tokens" : "chars"
  const shortSize = (value: number) => `${unit() === "tokens" ? "≈" : ""}${compactCount(value)}`
  const basis = () => loaded()?.tokenizer ?? FALLBACK_BASIS
  const rule = () => loaded()?.pruneRule ?? bindPruneRule(config.prune, basis())
  const sourceTurns = createMemo(() => {
    const data = loaded()
    if (!data) return new Map<string, number>()
    return "raw" in data ? turnIndex(activeMessages(data.raw, data.session.revert)) : new Map(data.sourceTurns)
  })
  const labels = createMemo(() => {
    const siblings = new Map<string, number>()
    return blocks().map(block => {
      const origin = block.subturn?.originID
      if (!origin) return rangeLabel(block.sourceIDs, sourceTurns())
      const ordinal = (siblings.get(origin) ?? 0) + 1
      siblings.set(origin, ordinal)
      return `${rangeLabel([origin], sourceTurns())}.${ordinal}`
    })
  })

  // Moving the cursor only changes the selected content while a range is open.
  const ranges = createMemo(() => selection().anchor === undefined ? selection().ranges : visibleRanges(selection(), cursor()))
  const hasSelection = () => ranges().length > 0
  const inspected = createMemo(() => selectedBlocks(blocks(), ranges()))
  const localCounts = createMemo(() => distribution(blocks(), loaded()?.runtime, basis(), unit()))
  const selectedCounts = createMemo(() => distribution(inspected(), undefined, basis(), unit()))
  const counts = () => hasSelection() ? selectedCounts() : localCounts()
  const selectionLabel = () => `${selection().ranges.length}${selection().anchor !== undefined ? " + open" : ""}`
  const localTotal = () => loaded() ? `${shortSize(localCounts().total)} ${unitLabel()}` : "unavailable"
  const selectedTotal = () => hasSelection() ? `Selected (${selectionLabel()})  ${shortSize(selectedCounts().total)} ${unitLabel()}` : "No selection"
  const headroom = config.autocompaction.headroom
  const budget = createMemo(() => budgetView(loaded(), auto(), headroom))

  const details = createMemo(() => blocks().map(block => ({
    status: block.kind === "turn" ? rangeToolStats(toolStatus([block], rule(), basis())) : "",
    size: shortSize(distribution([block], undefined, basis(), unit()).total),
    preview: readOnly && block.kind === "deleted" ? "Removed from effective context." : rangePreview(block, loaded()!.policy),
  })))
  const pause = createMemo(() => auto().pause)
  const rows = createMemo(() => {
    const held = pause()
    const protectedIDs = held && new Set(held.protectedIDs ?? [held.userID])
    const selected = selection()
    const endpoint = selected.anchor === undefined ? 0 : cursor()
    return blocks().map((block, index) => {
      const tag = rangeTag(selected, endpoint, index)
      const detail = details()[index]
      const protectedTurn = protectedIDs && block.sourceIDs.some(id => protectedIDs.has(id))
      const state = protectedTurn ? "PROTECTED" : !block.closed ? "Unfinished" : ""
      return {
        title: `${tag ? `● ${tag} ·` : "○"} ${labels()[index]} · ${kind(block)}`,
        size: detail.size,
        stats: [state, detail.status].filter(Boolean).join(" · ") || undefined,
        preview: detail.preview,
      }
    })
  })

  function stats(selected: boolean) {
    const data = selected ? selectedCounts() : localCounts()
    const status = toolStatus(selected ? inspected() : blocks(), rule(), basis())
    const delta = unit() === "tokens" ? status.pruneDelta : status.pruneCharDelta
    const value = (key: string) => data.unavailableCategories.includes(key) ? "unavailable" : data.counts[key].toLocaleString()
    return [
      selected ? `SELECTED RANGES (${selectionLabel()})` : "LOCAL CONTEXT",
      `Total categorized content: ${unit() === "tokens" ? "≈" : ""}${data.total.toLocaleString()} ${unitLabel()}`,
      rangeToolStats(status),
      `User: ${value("user")} · Assistant: ${value("assistant")} · Summaries: ${value("summaries")}`,
      `Reasoning: ${value("reasoning")} · Tool inputs: ${value("toolInputs")}`,
      `Tool outputs: ${value("toolOutputs")} · Loaded skills: ${value("loadedSkills")}`,
      ...(!selected ? [`System: ${value("systemPrompts")} · Skill list: ${value("advertisedSkills")}`, `Tool schemas: ${value("capturedToolDefinitions")}`] : []),
      `Attachments: ${data.attachments} (token cost unknown) · Prune delta: ${delta >= 0 ? "+" : ""}${delta.toLocaleString()}`,
    ].join("\n")
  }
  const globalStats = createMemo(() => view() === "Details" && loaded() ? stats(false) : "LOCAL CONTEXT\nUnavailable: session history not loaded")
  const selectionStats = createMemo(() => view() === "Details" && hasSelection() ? stats(true) : "")
  const diagnostics = () => {
    const data = loaded()
    if (view() === "Runtime") return limited(JSON.stringify(data?.runtime ?? { unavailable: "No runtime capture yet. Send a normal session message first." }, null, 2), readOnly)
    if (view() === "Content") return limited(serialize(blockMessages(hasSelection() ? inspected() : blocks())), readOnly)
    const usage = data?.usage
    const held = pause()
    const reading = held ? held.accounting : data?.runtime?.budget
    const target = data?.runtime?.model
    const limits = held ?? data?.runtime?.limits
    return [
      globalStats(),
      ...(unit() === "tokens" && localCounts().counts.reasoning ? ["Local totals use reported usage to estimate retained encrypted reasoning when available."] : []),
      "",
      ...(selectionStats() ? [selectionStats(), ""] : []),
      `Session: ${data?.session.id ?? "?"} · revision ${data?.policy.revision ?? "?"}`,
      ...(readOnly ? [
        `Observed: ${updated() ? new Date(updated()!).toISOString() : "unavailable"}`,
        `Request capture: ${data?.runtime ? new Date(data.runtime.time).toISOString() : "unavailable"}`,
        "Snapshot of effective context, not live streamed output or exact provider wire.",
      ] : []),
      `Context tokenizer: ${tokenLabel(basis())}`,
      `Auto: ${auto().strategy} · headroom ${headroom.toLocaleString()} tokens`,
      `Limits: >${rule().threshold} tokens; retain up to ${rule().head} head + ${rule().tail} tail (notice/link extra).`,
      ...selection().ranges.map((range, index) => `R${index + 1}: ${rangeLabel(blocks().slice(range.start, range.end + 1).flatMap(block => block.sourceIDs), sourceTurns())}`),
      "Runtime inventory may be stale/incomplete; missing is not zero. Session overhead is not assigned to selected ranges.",
      usage ? `Last reported usage: ${usage.total.toLocaleString()} tokens · ${usage.providerID}/${usage.modelID}` : "Last reported usage: unavailable",
      ...(target ? [`Captured model: ${target.providerID}/${target.modelID} · ${target.variant ?? data?.runtime?.variant ?? "default"}`] : []),
      ...(limits ? [`Guard capacity: ${limits.inputLimit.toLocaleString()}${limits.derived ? " (derived)" : ""} · threshold ${limits.threshold.toLocaleString()}`] : []),
      ...(reading ? [`${budget().label}: ≈${reading.tokens.toLocaleString()}`,
        `Source: ${reading.source}`, `Guard local: ≈${reading.local.toLocaleString()}`,
        ...(budget().note ? [budget().note] : []),
        ...(reading.reported ? ["Provider baseline:", `Input+cache: ${reading.reported.input.toLocaleString()}`, `Output+reasoning: ${reading.reported.output.toLocaleString()}`, "Provider savings can differ from local token reductions."]
          : ["No matching provider usage. The guard uses the local estimate."])] : []),
      `Historical usage is not a recount. Large = eligible under current rules; file previews are separate.${readOnly ? "" : " Ctrl+E restores one layer."}`,
    ].join("\n")
  }
  return {
    rows, labels, sourceTurns, inspected, hasSelection, localTotal, selectedTotal, unitLabel, toggleUnit,
    view, nextView, diagnostics, counts, budget,
  }
}
