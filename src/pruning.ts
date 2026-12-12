import { joinOrdinary, ordinaryLeaves, type Block, type PruningLayer } from "./blocks.ts"
import { hash, sameIDs } from "./fingerprint.ts"
import type { Operation } from "./ledger.ts"
import type { Envelope, Part, ToolPart } from "./model.ts"
import { pruneText, toolText } from "./text.ts"

export const TOOL_OUTPUT_PRUNED = "[Tool output pruned]"

function pruneTool(part: ToolPart, op: Operation, signature: string, pruned: Map<string, string>): ToolPart[] {
  if (op.mode === "tool-delete") {
    pruned.delete(part.id)
    return []
  }
  const prior = pruned.get(part.id)
  const state = part.state
  if (op.mode === "prune-reason" || prior === "all" || prior === signature ||
      (state.status !== "completed" && state.status !== "error")) return [part]

  const all = op.mode === "tool-prune-all"
  const outputPath = typeof state.metadata?.outputPath === "string" ? state.metadata.outputPath : undefined
  const original = toolText(part)
  const text = all ? TOOL_OUTPUT_PRUNED : pruneText(original, op.rule!, outputPath)
  if (!all && text === original) return [part]
  pruned.set(part.id, signature)
  const attachments = all ? { attachments: [] } : {}
  if (state.status === "completed") return [{ ...part, state: { ...state, output: text, ...attachments } }]
  return [{ ...part, state: {
    ...state, error: text, ...attachments,
    ...(typeof state.metadata?.output === "string" ? { metadata: { ...state.metadata, output: text } } : {}),
  } }]
}

function pruneMessage(message: Envelope, op: Operation, reason: boolean, signature: string, pruned: Map<string, string>) {
  const { info } = message
  const retained = info.role === "assistant" && info.retainReasoning
  const parts = message.parts.flatMap((part): Part[] => {
    if (part.type === "reasoning" && reason && !retained) return []
    if (part.type === "tool") return pruneTool(part, op, signature, pruned)
    return [part]
  })
  // Keep the historical hash pre-image when a finished step's reasoning has
  // become replayable on a newer host. Only its effective visibility changes.
  if (reason && retained && !info.error && info.finish) {
    const omitted = new Set(info.omittedPartIDs)
    const size = omitted.size
    for (const part of parts) if (part.type === "reasoning") omitted.add(part.id)
    if (omitted.size !== size) return { info: { ...info, omittedPartIDs: [...omitted] }, parts }
  }
  if (parts.length === message.parts.length && parts.every((part, index) => part === message.parts[index])) return message
  return { ...message, parts }
}

function pruneLeaf(block: Block, op: Operation, signature: string, missing?: ReadonlySet<string>): Block {
  const reason = !!op.pruneReason || op.mode === "prune-reason"
  const pruned = new Map(Object.entries(block.pruned ?? {}))
  const messages = block.messages.map(message => pruneMessage(message, op, reason, signature, pruned))
  const { reasonPruned, toolsDeleted, allToolsPruned } = block
  const changed = (reason && !reasonPruned) || (op.mode === "tool-delete" && !toolsDeleted) ||
    (op.mode === "tool-prune-all" && !toolsDeleted && !allToolsPruned)
  const discardedLayer = missing && op.mode === "tool-prune" && !toolsDeleted && !allToolsPruned && block.sourceIDs.some(id => missing.has(id))
  if (!changed && !discardedLayer && messages.every((message, index) => message === block.messages[index])) return block
  const before = {
    messages: block.messages, pruned: block.pruned,
    ...(reasonPruned && { reasonPruned }), ...(toolsDeleted && { toolsDeleted }), ...(allToolsPruned && { allToolsPruned }),
  }
  const result = {
    ...block, messages, pruned: Object.fromEntries(pruned),
    pruning: [...(block.pruning ?? []), { operationID: op.id, before }],
  }
  if (reason) result.reasonPruned = true
  if (op.mode === "tool-delete") {
    result.toolsDeleted = true
    delete result.allToolsPruned
  }
  if (op.mode === "tool-prune-all" && !toolsDeleted) result.allToolsPruned = true
  return result
}

function mapLeaves(block: Block, transform: (leaf: Block) => Block): Block {
  if (block.kind !== "turn") return block
  if (!block.segments) return transform(block)
  return { ...joinOrdinary(ordinaryLeaves(block).map(transform), block.subturn), closed: block.closed }
}

// Each leaf owns both its tool signatures and its immutable restoration stack.
// Previews and ledger replay use the same transformation, never modifying a selection.
export function pruneBlocks(selected: Block[], op: Operation, missing?: ReadonlySet<string>) {
  const signature = op.mode === "tool-prune" ? hash(op.rule) : "all"
  return selected.map(block => mapLeaves(block, leaf => pruneLeaf(leaf, op, signature, missing)))
}

function restoreLeaf(block: Block, layer: PruningLayer): Block {
  if (!sameIDs(layer.before.messages.map(message => message.info.id), block.sourceIDs))
    throw new Error("Pruning restoration source changed")
  const { pruning, reasonPruned: _reason, toolsDeleted: _tools, allToolsPruned: _all, ...rest } = block
  const earlier = pruning!.slice(0, -1)
  return { ...rest, ...layer.before, ...(earlier.length ? { pruning: earlier } : {}) }
}

export function expandBlocks(selected: Block[], op: Operation) {
  const summaries = new Set(op.summaryIDs)
  const deletions = new Set(op.deletedIDs)
  const targets = new Map(op.pruneTargets?.map(target => [target.sourceIDs[0], target]))
  if (!summaries.size && !deletions.size && !targets.size) throw new Error("Selected summary is no longer available for expansion")
  const invalid = "Selected pruning layer is no longer available for restoration"
  if (targets.size !== (op.pruneTargets?.length ?? 0)) throw new Error(invalid)
  const restore = (leaf: Block) => {
    const first = leaf.sourceIDs[0]
    const target = targets.get(first)
    if (!target) return leaf
    targets.delete(first)
    if (!sameIDs(target.sourceIDs, leaf.sourceIDs)) throw new Error(invalid)
    const layer = leaf.pruning?.at(-1)
    if (layer?.operationID !== target.operationID) throw new Error(invalid)
    return restoreLeaf(leaf, layer)
  }
  const expanded = selected.flatMap(block => {
    if (block.kind === "turn") return [mapLeaves(block, restore)]
    const open = (block.summaryID && summaries.delete(block.summaryID)) || (block.deletionID && deletions.delete(block.deletionID))
    if (!open) return [block]
    if (!block.previous) throw new Error("Selected range has no pre-compaction state")
    return block.previous
  })
  if (summaries.size) throw new Error("Selected summary is no longer available for expansion")
  if (deletions.size) throw new Error("Selected deletion is no longer available for expansion")
  if (targets.size) throw new Error(invalid)
  return expanded
}
