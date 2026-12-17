import type { Operation } from "../ledger.ts"

export type SummaryReview = "too large" | "too small"

export function reviewPrompt(op: Operation, after: number, reason: SummaryReview) {
  const direction = reason === "too large"
    ? "The previous summary was too long by the soft guide. Remove repetition, incidental chronology and redundant examples before dropping useful facts."
    : "The previous summary was too short by the soft guide. Recover consequential details that were lost. Keep it short if the source is repetitive or has little information."
  return `Initial selected range size: ${op.beforeTokens} tokens.
Your complete replacement size: ${after} tokens (including the introduction and summary wrapper).
Reduction: x${(op.beforeTokens / Math.max(1, after)).toFixed(2)} (rounded; local ${op.tokenizer.encoding} counts).

${direction}
The 2x and 20x bounds are soft review guides, not targets or requirements. Never pad to meet them.
Check the draft against selected_range_${op.id} in the original request. Correct unsupported claims, background leakage, stale decisions, mistaken completion status and missing requirements. Verify exact references, uncertain results and unresolved work, including details from earlier summaries. Prefer fidelity over length. Return the complete corrected replacement alone.`
}
