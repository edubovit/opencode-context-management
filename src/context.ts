import { blockMessages, isTurnPrompt, joinOrdinary, sharedSubturn, sliceOrdinary, terminalToolBatch, turns, type Block } from "./blocks.ts"
import { historyHash, sameIDs } from "./fingerprint.ts"
import { legacyAutomationSource } from "./history.ts"
import type { Operation, Policy } from "./ledger.ts"
import type { Envelope } from "./model.ts"
import { replacement } from "./operations.ts"
import { expandBlocks, pruneBlocks } from "./pruning.ts"

export { activeMessages, blockMessages, select, splitAfter, summaryRangeStart, summaryStart, turns, type Block } from "./blocks.ts"
export { hash, historyHash } from "./fingerprint.ts"
export { append, emptyPolicy, readPolicy, POLICY_VERSION, type Mode, type Operation, type Policy } from "./ledger.ts"
export type { Envelope } from "./model.ts"
export { operation, replacement, replacementTokens, serialize, splitOperation, summaryText, validatePartition } from "./operations.ts"
export { TOOL_OUTPUT_PRUNED } from "./pruning.ts"
export { toolText } from "./text.ts"

type Observer = (op: Operation, selected: Block[]) => void

export function project(active: Envelope[], policy: Policy, observe?: Observer, unavailable?: ReadonlySet<string>) {
  const replay = new Replay(active, policy, unavailable)
  for (const op of policy.operations) replay.apply(op, observe)
  return replay.blocks
}

// One detached history per replay. Keep the pre-images immutable: a later
// expansion can expose the very same blocks seen by a projection observer.
export class Replay {
  blocks: Block[]
  private readonly originals: Map<string, Envelope>
  private readonly origins = new Map<string, string>()
  private readonly unavailablePrunes = new Map<string, Set<string>>()

  constructor(active: Envelope[], policy: Policy, private readonly unavailable?: ReadonlySet<string>) {
    this.originals = new Map(active.map(message => [message.info.id, message]))
    const boundaries = new Set(policy.turnEnds)
    const retained = new Set(policy.subturnOrigins)
    this.blocks = turns(structuredClone(active)).flatMap(block => {
      const first = block.messages[0].info
      if (isTurnPrompt(first)) {
        for (const id of block.sourceIDs) this.origins.set(id, first.id)
        if (retained.delete(first.id)) block.subturn = { originID: first.id }
      }
      if (!boundaries.size) return [block]
      const parts: Block[] = []
      let start = 0
      for (const [index, id] of block.sourceIDs.entries()) {
        if (!boundaries.delete(id)) continue
        parts.push(sliceOrdinary(block, start, index + 1))
        start = index + 1
      }
      if (start < block.sourceIDs.length) parts.push(sliceOrdinary(block, start))
      return parts
    })
    if (retained.size) throw new Error("Saved subturn origin is not an original native USER turn")
    if (boundaries.size) throw new Error("Saved fork turn boundary no longer exists")
    if (unavailable?.size) {
      const manifest = new Set(policy.sources?.map(source => source.id))
      for (const id of unavailable) if (!manifest.has(id)) throw new Error("Missing source is outside the saved revert manifest")
      // Cold revert has no tool bytes for the discarded suffix. An explicit
      // restoration target proves that the original prune had a layer there.
      // Rebuild it in operation order so a newer layer still blocks expansion.
      for (const op of policy.operations) for (const target of op.pruneTargets ?? []) {
        const missing = this.unavailablePrunes.get(target.operationID) ?? new Set<string>()
        for (const id of target.sourceIDs) if (unavailable.has(id)) missing.add(id)
        if (missing.size) this.unavailablePrunes.set(target.operationID, missing)
      }
    }
  }

  apply(op: Operation, observe?: Observer) {
    const last = op.sourceIDs.at(-1)!
    const start = this.blocks.findIndex(block => block.sourceIDs[0] === op.sourceIDs[0])
    const end = this.blocks.findIndex(block => block.sourceIDs.includes(last))
    if (start < 0 || end < start) {
      if (op.mode === "partition") throw new Error("Saved partition range no longer exists")
      throw new Error("Saved range no longer exists. Restore the original host history before continuing.")
    }
    const selected = this.blocks.slice(start, end + 1)
    if (op.mode === "partition") {
      this.partition(op, selected, start, observe)
      return
    }
    // A background completion may extend an ordinary turn after an edit was
    // saved. Expose its old endpoint at this step, never before earlier edits.
    const final = selected.at(-1)!
    const cut = final.sourceIDs.indexOf(last) + 1
    const suffix: Block[] = []
    if (cut < final.sourceIDs.length) {
      if (final.kind !== "turn") throw new Error("Saved range no longer exists. Restore the original host history before continuing.")
      selected[selected.length - 1] = sliceOrdinary(final, 0, cut)
      suffix.push(sliceOrdinary(final, cut))
    }
    this.verify(op, selected)
    observe?.(op, selected)
    const changed = this.edit(op, selected, !!this.unavailable?.has(last))
    this.blocks.splice(start, selected.length, ...changed, ...suffix)
  }

  private verify(op: Operation, selected: Block[]) {
    if (sameIDs(selected.flatMap(block => block.sourceIDs), op.sourceIDs)) {
      const messages = blockMessages(selected)
      if (historyHash(messages) === op.beforeHash || op.sourceIDs.some(id => this.unavailable?.has(id))) return
      const legacy = messages.map(legacyAutomationSource)
      if (legacy.some((message, i) => message !== messages[i]) && historyHash(legacy) === op.beforeHash) return
    }
    throw new Error("Saved range content changed. Restore the original host history before continuing.")
  }

  private edit(op: Operation, selected: Block[], missingEnd: boolean): Block[] {
    switch (op.mode) {
      case "expand":
        return expandBlocks(selected, op)
      case "revise": {
        const block = selected[0]
        if (selected.length !== 1 || (block.kind !== "compact" && block.kind !== "brief") || !block.summaryID || block.summaryID !== op.targetID)
          throw new Error("Summary revision target is no longer visible")
        if (missingEnd) return selected
        const revised = replacement({ ...op, id: block.summaryID, mode: block.kind }, selected)
        return [{ ...block, messages: revised.messages }]
      }
      case "delete":
        if (selected.every(block => block.kind === "deleted")) throw new Error("Selected range is already deleted")
        return [{
          kind: "deleted", sourceIDs: [...op.sourceIDs], messages: [], closed: true, deletionID: op.id,
          ...sharedSubturn(selected), pruned: {}, previous: selected,
        }]
      case "brief":
      case "compact": {
        // A summary reaching a verified reverted suffix will be opened or
        // discarded. Keep its topology without inventing user or shell input.
        const summary: Block = missingEnd
          ? { kind: op.mode, sourceIDs: op.sourceIDs, messages: [], closed: true, summaryID: op.id }
          : replacement(op, selected)
        return [{ ...summary, pruned: {}, previous: selected }]
      }
      case "partition":
        throw new Error("Structural partitions must be replayed as grouping changes")
      default:
        return pruneBlocks(selected, op, this.unavailablePrunes.get(op.id))
    }
  }

  private partition(op: Operation, selected: Block[], start: number, observe?: Observer) {
    const originID = this.origins.get(op.sourceIDs[0])
    if (!originID || selected.some(block => block.kind !== "turn" || block.sourceIDs.some(id => this.origins.get(id) !== originID)))
      throw new Error("Partition requires ordinary siblings from one original USER turn; expand summaries or deleted ranges first")
    // The fingerprint covers the saved prefix. Appended work grows the final part.
    const final = selected.at(-1)!
    const prefix = selected.with(-1, sliceOrdinary(final, 0, final.sourceIDs.indexOf(op.sourceIDs.at(-1)!) + 1))
    this.verify(op, prefix)
    if (!op.cuts || (!op.cuts.length && selected.length < 2)) throw new Error("Select at least two sibling subturns to merge")
    const merged = joinOrdinary(selected, { originID })
    const parts: Block[] = []
    let from = 0
    for (const cut of op.cuts) {
      const index = op.sourceIDs.indexOf(cut, from)
      if (index < from || index >= op.sourceIDs.length - 1) throw new Error("Partition cuts must be ordered internal source endpoints")
      const message = this.originals.get(cut)
      if (!this.unavailable?.has(cut) && (!message || !terminalToolBatch(message)))
        throw new Error("Subturn cuts require a completed native assistant tool batch")
      parts.push({ ...sliceOrdinary(merged, from, index + 1), closed: true })
      from = index + 1
    }
    parts.push(sliceOrdinary(merged, from))
    observe?.(op, prefix)
    this.blocks.splice(start, selected.length, ...parts)
    this.blocks = markOrigin(this.blocks, originID, this.origins)
  }
}

function markOrigin(blocks: Block[], originID: string, origins: ReadonlyMap<string, string>): Block[] {
  return blocks.map(block => ({
    ...block,
    ...(block.sourceIDs.every(id => origins.get(id) === originID) ? { subturn: { originID } } : {}),
    ...(block.previous ? { previous: markOrigin(block.previous, originID, origins) } : {}),
    ...(block.segments ? { segments: markOrigin(block.segments, originID, origins) } : {}),
  }))
}
