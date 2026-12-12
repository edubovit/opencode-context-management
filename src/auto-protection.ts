import type { Settings } from "./config.ts"
import { Replay, activeMessages, blockMessages, project, splitAfter, validatePartition, type Block, type Envelope, type Operation, type Policy } from "./context.ts"
import type { Loaded } from "./controller.ts"
import { hash, historyHash, sameIDs } from "./fingerprint.ts"
import type { lastResortRange } from "./last-resort.ts"

export type Protection = {
  // Only the last USER's suffix can be narrowed to a subturn. Earlier steered
  // groups in ids stay protected even when the last turn is split.
  activeIDs: ReadonlySet<string>
  ids: string[]
  hash: string
}

// Replay groups a synthetic notice with the preceding USER turn. A summary can
// end at its closed answer without persisting a new partition or taking the notice.
export function separateSyntheticInput(blocks: Block[], firstID: string) {
  const index = blocks.findIndex(block => block.kind === "turn" && block.sourceIDs.includes(firstID))
  if (index < 0) return blocks
  const block = blocks[index]
  const start = block.sourceIDs.indexOf(firstID)
  if (!start || block.messages[start].info.kind !== "synthetic") return blocks
  const divided = splitAfter(blocks, block.sourceIDs[start - 1])
  return divided[index].closed ? divided : blocks
}

function covering(blocks: Block[], ids: string[]) {
  const protectedIDs = new Set(ids)
  return blocks.filter(block => block.sourceIDs.some(id => protectedIDs.has(id)))
}

export function initialProtection(raw: Envelope[], policy: Policy, userID: string, ids: string[]): Protection {
  const start = raw.findIndex(message => message.info.id === userID)
  if (start < 0) throw new Error("Active USER turn unavailable for context suspension")
  const activeIDs = new Set(raw.slice(start).map(message => message.info.id))
  let blocks = project(activeMessages(raw), policy)
  if (!activeIDs.has(ids[0])) blocks = separateSyntheticInput(blocks, ids[0])
  let selected = covering(blocks, ids)
  if (!selected.length) throw new Error("Active USER turn unavailable for context suspension")
  const inActiveTurn = (block: Block) => block.sourceIDs.every(id => activeIDs.has(id))
  const tail = blocks.findLast(inActiveTurn)
  if (tail?.subturn && selected.some(inActiveTurn)) {
    selected = [...selected.filter(block => !inActiveTurn(block)), tail]
  }
  return { activeIDs, ids: selected.flatMap(block => block.sourceIDs), hash: historyHash(blockMessages(selected)) }
}

function protectedBlocks(blocks: Block[], ids: string[]) {
  return covering(separateSyntheticInput(blocks, ids[0]), ids)
}

export function matchesProtection(blocks: Block[], protection: Protection) {
  const selected = protectedBlocks(blocks, protection.ids)
  return selected.length > 0 && historyHash(blockMessages(selected)) === protection.hash
}

export function maintenanceChanges(before: Policy, next: Policy, checkpoint: boolean, protection?: Protection) {
  if (next.sessionID !== before.sessionID) throw new Error("Invalid maintenance policy identity")
  if (hash(before.turnEnds) !== hash(next.turnEnds)) throw new Error("Fork turn boundaries cannot be changed by maintenance")
  if (hash(before.subturnOrigins) !== hash(next.subturnOrigins)) throw new Error("Subturn provenance cannot be changed by maintenance")
  if (before.epoch !== next.epoch || hash(before.sources) !== hash(next.sources)) throw new Error("Revert provenance cannot be changed by maintenance")
  const operations = next.operations.slice(before.operations.length)
  if (!operations.length || next.revision !== before.revision + operations.length ||
      hash(before.operations) !== hash(next.operations.slice(0, before.operations.length))) throw new Error("Maintenance must append operations; existing history cannot be rewritten")
  const structural = operations.every(op => op.mode === "partition")
  if (!structural && operations.some(op => op.mode === "partition")) throw new Error("Structural maintenance cannot be combined with content edits")
  if (checkpoint && (operations.length !== 1 || !operations[0].checkpoint)) throw new Error("Invalid last-resort authority")
  if (!checkpoint && operations.some(op => op.checkpoint)) throw new Error("Last-resort checkpoints require the live automatic controller")
  if (!checkpoint && !structural && protection && operations.some(op => op.sourceIDs.some(id => protection.ids.includes(id))))
    throw new Error("The active USER input or final subturn is protected until this run ends")
  return { operations, structural }
}

export function checkpointProtection(range: ReturnType<typeof lastResortRange>, projected: Block[], op: Operation, protection: Protection): Protection {
  if (!sameIDs(op.sourceIDs, range.selected.flatMap(block => block.sourceIDs)) ||
      historyHash(blockMessages(projected.slice(1))) !== historyHash(blockMessages(range.tail)))
    throw new Error("Last-resort range or exempt tail changed")
  return { ...protection, hash: historyHash(blockMessages(protectedBlocks(projected, protection.ids))) }
}

export function structuralProtection(
  current: Pick<Loaded, "raw" | "policy" | "blocks" | "tokenizer">,
  operations: Operation[], limits: Settings["subturns"], protection?: Protection,
): Protection | undefined {
  const replay = new Replay(activeMessages(current.raw), current.policy)
  for (const saved of current.policy.operations) replay.apply(saved)
  const content = historyHash(blockMessages(current.blocks))
  const sources = current.blocks.flatMap(block => block.sourceIDs)
  let ids = protection?.ids ?? []
  let protectedTurn: Block[] = []
  for (const op of operations) {
    const planned = validatePartition(op, replay.blocks, current.tokenizer, limits)
    if (!op.cuts || !sameIDs(planned, op.cuts)) throw new Error("Split boundaries do not match the safe subturn plan")
    replay.apply(op)
    if (historyHash(blockMessages(replay.blocks)) !== content || !sameIDs(replay.blocks.flatMap(block => block.sourceIDs), sources))
      throw new Error("Structural maintenance cannot change context content or sources")
    if (!protection) continue
    const affected = new Set(op.sourceIDs)
    if (planned.length && ids.some(id => affected.has(id)) && op.sourceIDs.every(id => protection.activeIDs.has(id))) {
      const tail = replay.blocks.findLast(block => block.sourceIDs.some(id => affected.has(id)))!
      ids = [...ids.filter(id => !affected.has(id)), ...tail.sourceIDs]
    }
    protectedTurn = protectedBlocks(replay.blocks, ids)
    ids = protectedTurn.flatMap(block => block.sourceIDs)
  }
  if (!protection) return
  if (!ids.length) throw new Error("Structural maintenance cannot remove active protection")
  return { ...protection, ids, hash: historyHash(blockMessages(protectedTurn)) }
}
