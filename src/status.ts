import { hash, toolText, turns, type Block, type Envelope } from "./context.ts"
import { visibleParts } from "./model.ts"
import { chars, pruneText, type PruneRule } from "./text.ts"
import { FALLBACK_BASIS, tokenCount, type TokenBasis } from "./tokens.ts"

export function toolStatus(blocks: Block[], rule: PruneRule, basis: TokenBasis = FALLBACK_BASIS) {
  const users = blocks.filter((block) => block.kind === "turn")
  const result = { total: 0, pruned: 0, eligible: 0, pending: 0, fileBacked: 0, summaries: 0, prunings: 0, deletions: 0, pruneDelta: 0, pruneCharDelta: 0,
    noReason: users.length > 0 && users.every((block) => block.reasonPruned),
    noTools: users.length > 0 && users.every((block) => block.toolsDeleted),
    allPruned: users.length > 0 && users.every((block) => block.allToolsPruned) }
  const signature = hash(rule)
  for (const block of blocks) {
    if (block.summaryID) result.summaries++
    if (block.kind === "deleted") result.deletions++
    if (block.kind === "turn" && (block.pruning?.length || block.restorePruning?.length)) result.prunings++
    for (const message of block.messages) for (const part of visibleParts(message)) {
      if (part.type !== "tool") continue
      result.total++
      const prior = block.pruned && Object.hasOwn(block.pruned, part.id) ? block.pruned[part.id] : undefined
      if (prior) result.pruned++
      if (part.state.status === "pending" || part.state.status === "running") { result.pending++; continue }
      const outputPath = typeof part.state.metadata?.outputPath === "string" ? part.state.metadata.outputPath : undefined
      if (outputPath) result.fileBacked++
      const before = toolText(part)
      const after = prior === signature || prior === "all" ? before : pruneText(before, rule, outputPath)
      if (before !== after) {
        result.eligible++
        result.pruneDelta += tokenCount(after, basis.encoding, basis.library) - tokenCount(before, basis.encoding, basis.library)
        result.pruneCharDelta += chars(after) - chars(before)
      }
    }
  }
  return result
}

export function turnIndex(active: Envelope[]) {
  return new Map(turns(active).flatMap((block, index) => block.sourceIDs.map((id) => [id, index + 1] as const)))
}

export function rangeLabel(sourceIDs: string[], index: ReadonlyMap<string, number>) {
  const numbers = sourceIDs.flatMap((id) => index.has(id) ? [index.get(id)!] : [])
  if (!numbers.length) return `${sourceIDs.length} messages`
  const first = Math.min(...numbers)
  const last = Math.max(...numbers)
  return first === last ? `Turn ${first}` : `Turns ${first}–${last}`
}
