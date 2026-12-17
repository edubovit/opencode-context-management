import { replacementTokens, serialize, type Block, type Envelope, type Operation } from "./context.ts"
import { sameIDs } from "./fingerprint.ts"
import { contentTokens } from "./metrics.ts"
import { FALLBACK_BASIS, tokenCount, type TokenBasis } from "./tokens.ts"
import type { Isolation } from "./compaction.ts"
import { BRIEF } from "./prompts/brief.ts"
import { DETAILED } from "./prompts/detailed.ts"
import { reviewPrompt, type SummaryReview } from "./prompts/review.ts"
import { SUMMARIZER_SYSTEM } from "./prompts/system.ts"

export { SUMMARIZER_SYSTEM }
export { SUMMARY_EDIT_SYSTEM, summaryEditPrompt } from "./prompts/edit.ts"
export type { SummaryReview }

const backgroundInfo = {
  off: "Before, after and any runtime background appear first. Block numbers give the original order.",
  head: "Only preceding background is supplied. Later conversation and runtime background are omitted.",
  total: "Only the selected range is supplied. All background is omitted.",
}

export function summaryPrompt(op: Operation, all: Block[], runtime?: string, isolation: Isolation = "off") {
  if (!Object.hasOwn(backgroundInfo, isolation)) throw new Error("Unknown summary isolation option")
  if (op.mode !== "compact" && op.mode !== "brief") throw new Error("Only compact/brief modes can summarize a selected range")
  if (!op.sourceIDs.length) throw new Error("Selected summary range is empty")
  const first = op.sourceIDs[0]
  const last = op.sourceIDs.at(-1)
  const start = all.findIndex(block => block.sourceIDs[0] === first)
  const end = all.findIndex(block => block.sourceIDs.at(-1) === last)
  const selected = all.slice(start, end + 1)
  if (start < 0 || end < start || !sameIDs(selected.flatMap(block => block.sourceIDs), op.sourceIDs))
    throw new Error("Selected summary range does not match contiguous effective blocks; refresh the selection")

  const render = (blocks: Block[], offset: number, scope: string) => blocks.flatMap((block, index) => block.kind === "deleted" ? [] :
    [`[${scope} effective block ${offset + index + 1}/${all.length}; ${block.kind}${block.subturn ? "; subturn" : ""}${block.closed ? "" : "; unfinished snapshot"}]\n${serialize(block.messages)}`]).join("\n\n") || "(none)"
  const marker = `selected_range_${op.id}`
  // The host supplies SUMMARIZER_SYSTEM once, separately from this user message.
  return [
    op.mode === "brief" ? BRIEF : DETAILED,
    `Selected effective blocks: ${start + 1}–${end + 1} of ${all.length}. Inclusive source boundaries: ${first} through ${last}. ${backgroundInfo[isolation]}`,
    ...(isolation !== "total" ? [`<background_before_${op.id}>\n${render(all.slice(0, start), 0, "UNSELECTED BACKGROUND BEFORE")}\n</background_before_${op.id}>`] : []),
    ...(isolation === "off" ? [`<background_after_${op.id}>\n${render(all.slice(end + 1), end + 1, "UNSELECTED BACKGROUND AFTER")}\n</background_after_${op.id}>`] : []),
    ...(runtime && isolation === "off" ? [`<runtime_background_${op.id}>\nPossibly stale runtime context, for reference only.\n${runtime}\n</runtime_background_${op.id}>`] : []),
    ...(selected.some(block => !block.closed || block.subturn) ? ["This excerpt can start or end mid-task; do not invent missing responses, tool results or completion."] : []),
    "SELECTED SOURCE — summarize only this section:",
    `<${marker}>\n${render(selected, start, "SELECTED")}\n</${marker}>`,
    `Only the selected range ${marker} belongs in the replacement. Return the summary alone.`,
  ].join("\n\n")
}

export async function generateSummary(op: Operation, all: Block[], selected: Block[], generate: (prompt: string) => Promise<string>, runtime?: string, isolation: Isolation = "off", onReview?: (reason: SummaryReview) => void) {
  const prompt = summaryPrompt(op, all, runtime, isolation)
  const first = (await generate(prompt)).trim()
  if (!first) throw new Error("Summarizer returned an empty result")
  const initial = { ...op, summary: first }
  if (op.mode !== "compact") return { operation: initial, attempts: 1 }
  const after = replacementTokens(initial, selected)
  if (after <= op.beforeTokens / 2 && after >= op.beforeTokens / 20)
    return { operation: initial, attempts: 1 }
  const reason = after > op.beforeTokens / 2 ? "too large" : "too small"
  onReview?.(reason)
  const second = (await generate(reviewPrompt(op, after, reason))).trim()
  if (!second) throw new Error("Summarizer returned an empty revision")
  return { operation: { ...op, summary: second }, attempts: 2 }
}

export function inputEstimate(prompt: string, basis: TokenBasis = FALLBACK_BASIS, history: Envelope[] = [], system = SUMMARIZER_SYSTEM) {
  return contentTokens(history, basis) + tokenCount(prompt, basis.encoding, basis.library) + tokenCount(system, basis.encoding, basis.library) + 2048
}
