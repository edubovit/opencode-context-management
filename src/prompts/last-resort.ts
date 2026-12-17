import { randomUUID } from "node:crypto"

const evidence = `The prefix may end mid-turn. Any messages after it are retained separately and unseen.
Where supported, keep the user's goal and constraints (including permission limits), decisions and reasons, useful facts from earlier summaries, changes, checks, failures and outstanding work. Distinguish plans and attempts from verified results. Show what each later correction or result supersedes; flag unresolved conflicts.
Keep exact names, paths, commands and errors needed to continue. Omit secrets, repetitive logs and padding.`

const continuation = `Write one concise continuation summary at the prefix boundary. Preserve blockers, unanswered requests and agreed next steps where known. Leave unfinished work open.`
const partial = `Extract compact chronological notes for a later merge. Flag incomplete evidence and preserve tool names and references that link fragments. Never guess a missing speaker, action or outcome.`
const merge = `MERGE OF PARTIAL SUMMARIES. Consolidate the notes in source order. Adjacent fragments with matching run or call IDs and complementary output can establish a single result. Report that result once, clearing uncertainty caused solely by the split. Keep genuine gaps and conflicting evidence explicit. Omit chunk labels and processing details.`

const phases = {
  prefix: `ONE-SHOT PREFIX. Read the entire selected prefix in chronological order.\n${continuation}`,
  chunk: `CHUNK EXTRACTION. Only this slice of the prefix is visible. Either edge may cut through a message, tool call or tool result.\n${partial}`,
  partialMerge: `${merge} This slice may start or end inside a label or summary.\n${partial}`,
  finalMerge: `${merge}\n${continuation}`,
}

function instruction(phase: string) {
  return `LAST-RESORT PREFIX SUMMARY. Phase: ${phase}\n${evidence}`
}

// All positions are one-based. Each merge round numbers its own slices anew.
type Position = { round: number; index: number; total: number }

function frame(text: string, { round, index, total }: Position) {
  const marker = `selected_range_${randomUUID()}`
  return `\n\nRound ${round}, chronological chunk ${index}/${total}.\n<${marker}>\n${text}\n</${marker}>`
}

export function lastResortPrompt(text: string, position: Position) {
  const phase = position.round === 1
    ? position.total === 1 ? phases.prefix : phases.chunk
    : position.total === 1 ? phases.finalMerge : phases.partialMerge
  return instruction(phase) + frame(text, position)
}

export function lastResortPromptOverhead(estimate: (prompt: string) => number, rounds: number, requests: number) {
  // UUIDs tokenize differently. Bound the ASCII frame at one token per byte
  // instead of treating a sampled UUID or chunk number as the worst case.
  const framing = frame("", { round: rounds, index: requests, total: requests }).length
  return Math.max(...Object.values(phases).map(phase => estimate(instruction(phase)))) + framing
}
