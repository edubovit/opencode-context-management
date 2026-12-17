import { splitAfter, terminalToolBatch, turns, type Block } from "./blocks.ts"
import { Replay } from "./context.ts"
import { hash } from "./fingerprint.ts"
import { emptyPolicy, type Operation, type Policy } from "./ledger.ts"
import type { Envelope } from "./model.ts"
import { operation } from "./operations.ts"
import { resolveRanges } from "./ranges.ts"
import { FALLBACK_BASIS } from "./tokens.ts"

function leaves(blocks: Block[]): Block[] {
  return blocks.flatMap(block => {
    const children = block.previous ?? block.segments
    return children ? leaves(children) : [block]
  })
}

// Forks and committed reverts rebuild the retained tree from the leaves up.
// A frozen endpoint is not proof of a split: ordinary background continuations
// must stay ordinary even when another turn in the ledger was partitioned.
function topology(raw: Envelope[], inherited: Block[], ids: Map<string, string>, partitioned: boolean) {
  const endpoints = new Set<string>()
  const origins = new Set<string>()
  const subturnEnds = new Set<string>()
  for (const leaf of leaves(inherited)) {
    const last = leaf.sourceIDs.findLast(id => ids.has(id))
    if (!last) continue
    const end = ids.get(last)!
    endpoints.add(end)
    const origin = leaf.subturn && ids.get(leaf.subturn.originID)
    if (origin) {
      origins.add(origin)
      subturnEnds.add(end)
    }
  }
  const cuts = new Set<string>()
  if (partitioned) {
    const retained = new Set(ids.values())
    for (const block of turns(raw)) {
      const last = block.sourceIDs.findLast(id => retained.has(id))
      if (last) endpoints.delete(last)
    }
    for (const message of raw) {
      const id = message.info.id
      if (endpoints.has(id) && subturnEnds.has(id) && terminalToolBatch(message)) {
        endpoints.delete(id)
        cuts.add(id)
      }
    }
  }
  return { turnEnds: [...endpoints], subturnOrigins: [...origins], cuts }
}

export function retainPolicy(raw: Envelope[], inherited: Block[], original: Policy, ids: Map<string, string>, sessionID: string): Policy {
  const partition = original.operations.find(op => op.mode === "partition")
  const basis = partition?.tokenizer ?? original.operations[0]?.tokenizer ?? FALLBACK_BASIS
  const { turnEnds, subturnOrigins, cuts } = topology(raw, inherited, ids, !!(partition || original.subturnOrigins?.length))
  const policy: Policy = {
    ...emptyPolicy(sessionID),
    ...(turnEnds.length ? { turnEnds } : {}),
    ...(subturnOrigins.length ? { subturnOrigins } : {}),
  }
  const replay = new Replay(raw, policy)
  const save = (op: Operation) => {
    replay.apply(op)
    policy.revision = policy.operations.push(op)
  }
  const regroup = (selected: Block[], cuts: string[]) => {
    const op = operation("partition", selected, undefined, basis)
    save({ ...op, id: hash([sessionID, "partition", policy.revision, op.sourceIDs, cuts]), created: 0, cuts })
  }
  for (const block of [...replay.blocks]) {
    const ends = block.sourceIDs.filter(id => cuts.has(id))
    if (ends.length) regroup([block], ends)
  }

  const originals = new Map(original.operations.map(op => [op.id, op]))
  const revisions = new Map(original.operations.filter(op => op.mode === "revise").map(op => [op.targetID!, op]))
  const retain = (block: Block) => {
    const sourceIDs = block.sourceIDs.flatMap(id => ids.has(id) ? [ids.get(id)!] : [])
    if (!sourceIDs.length) return
    const selected = () => resolveRanges(splitAfter(replay.blocks, sourceIDs.at(-1)!), [sourceIDs])[0]
    if (block.segments) {
      block.segments.forEach(retain)
      const current = selected()
      if (current.length > 1) regroup(current, [])
      return
    }
    if (block.kind === "turn") {
      for (const layer of block.pruning ?? []) {
        const prior = originals.get(layer.operationID)!
        save({
          ...operation(prior.mode, selected(), prior.rule, prior.tokenizer),
          id: hash([sessionID, prior.id, sourceIDs]), created: prior.created,
          ...(prior.pruneReason ? { pruneReason: true as const } : {}),
        })
      }
      return
    }
    if (!block.previous) throw new Error("Retained transformation has no restoration state")
    block.previous.forEach(retain)
    if (sourceIDs.length !== block.sourceIDs.length) return
    const prior = originals.get((block.summaryID ?? block.deletionID)!)!
    // Rebuilding collapses revisions into one operation. Keep the text and renderer together.
    const { summary, summaryFormat } = revisions.get(prior.id) ?? prior
    const { summaryFormat: _default, ...rebuilt } = operation(prior.mode, selected(), undefined, prior.tokenizer)
    save({
      ...rebuilt,
      id: hash([sessionID, prior.id, sourceIDs]), created: prior.created,
      ...(summary !== undefined ? { summary } : {}),
      ...(summaryFormat !== undefined ? { summaryFormat } : {}),
    })
  }
  inherited.forEach(retain)
  return policy
}
