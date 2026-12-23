import type { Envelope, Session } from "./model.ts"

export type Block = {
  kind: "turn" | "compact" | "brief" | "deleted"
  sourceIDs: string[]
  messages: Envelope[]
  closed: boolean
  pruned?: Record<string, string>
  reasonPruned?: boolean
  toolsDeleted?: boolean
  allToolsPruned?: boolean
  summaryID?: string
  deletionID?: string
  previous?: Block[]
  pruning?: PruningLayer[]
  subturn?: { originID: string }
  segments?: Block[]
  // Projected inspector rows carry only the top restoration targets. The
  // server owns the actual pruning stacks, including those of merged leaves.
  restorePruning?: { operationID: string; sourceIDs: string[] }[]
}

export type PruningLayer = {
  operationID: string
  before: Pick<Block, "messages" | "pruned" | "reasonPruned" | "toolsDeleted" | "allToolsPruned">
}

export function activeMessages(messages: Envelope[], revert?: Session["revert"]) {
  const index = revert ? messages.findIndex(message => message.info.id === revert.messageID) : -1
  const retained = index < 0 ? messages : messages.slice(0, index)
  return retained.filter(message => !["idle", "system", "model-switched", "agent-switched", "location-switched"].includes(message.info.kind))
}

export function blockMessages(blocks: Block[]) {
  return blocks.flatMap(block => block.messages)
}

// Scheduled tasks and goal kickoffs keep their native synthetic kind.
export function isTurnPrompt(info?: Envelope["info"]) {
  return info?.role === "user" && (info.kind === "user" || info.kind === "synthetic")
}

export function turns(messages: Envelope[]): Block[] {
  const result: Block[] = []
  for (const message of messages) {
    if (message.info.role === "user" || !result.length)
      result.push({ kind: "turn", sourceIDs: [], messages: [], closed: false, pruned: {} })
    const block = result[result.length - 1]
    block.messages.push(message)
    block.sourceIDs.push(message.info.id)
  }
  for (const block of result) block.closed = segmentClosed(block.messages)
  return result
}

export function summaryStart(messages: Envelope[]) {
  const first = messages[0]?.info
  if (first?.role === "user") return true
  return first?.kind === "shell" && first.shell?.settled === true &&
    messages.every(m => m.info.kind !== "shell" || (m.info.role === "assistant" && m.info.shell?.settled === true)) &&
    (!first.shell.background || messages.some(m => m.info.kind === "synthetic" || m.info.role === "user"))
}

export function summaryRangeStart(blocks: Block[]) {
  const first = blocks.find(block => block.messages.length)
  return !!(first?.kind === "turn" && first.subturn) || summaryStart(blockMessages(blocks))
}

export function terminalToolBatch(message: Envelope) {
  const tools = message.parts.filter(part => part.type === "tool")
  return message.info.kind === "assistant" && message.info.role === "assistant" && message.info.time.completed !== undefined &&
    tools.length > 0 && tools.every(part => part.state.status === "completed" || part.state.status === "error")
}

function segmentClosed(messages: Envelope[], subturn?: Block["subturn"]) {
  const first = messages[0]?.info
  if (subturn && messages.length && terminalToolBatch(messages.at(-1)!)) return true
  if (!subturn && first?.role !== "user") {
    return first?.kind === "shell" && messages.every(m => m.info.kind === "shell" || m.info.kind === "synthetic") && summaryStart(messages)
  }
  const last = messages.findLast(message => isTurnPrompt(message.info) || message.info.kind === "assistant")?.info
  return last?.role === "assistant" && !!last.time.completed && !!last.finish && !["tool-calls", "unknown"].includes(last.finish) &&
    !messages.some(message => message.parts.some(part => part.type === "tool" && ["pending", "running"].includes(part.state.status)))
}

export function select(blocks: Block[], start: number, end: number) {
  const low = Math.min(start, end)
  const high = Math.max(start, end)
  if (!Number.isInteger(low) || !Number.isInteger(high) || low < 0 || high >= blocks.length)
    throw new Error("Choose an inclusive start and end turn")
  return blocks.slice(low, high + 1)
}

export function ordinaryLeaves(block: Block): Block[] {
  return block.kind !== "turn" ? [] : block.segments?.flatMap(ordinaryLeaves) ?? [block]
}

export function sharedSubturn(blocks: Block[]) {
  const subturn = blocks[0]?.subturn
  return subturn && blocks.every(block => block.subturn?.originID === subturn.originID) ? { subturn } : {}
}

// Merging changes the visible grouping. Leaves still own independent pruning stacks.
export function joinOrdinary(blocks: Block[], subturn = blocks[0]?.subturn): Block {
  const segments = blocks.flatMap(ordinaryLeaves)
  if (segments.length === 1) return { ...segments[0], ...(subturn ? { subturn } : {}) }
  const pruning = segments.flatMap(segment => segment.pruning ?? [])
  return {
    kind: "turn", sourceIDs: segments.flatMap(segment => segment.sourceIDs), messages: blockMessages(segments), closed: blocks.at(-1)!.closed,
    segments, ...(subturn ? { subturn } : {}), ...(pruning.length ? { pruning } : {}),
    pruned: Object.assign({}, ...segments.map(segment => segment.pruned)),
    ...(segments.every(segment => segment.reasonPruned) ? { reasonPruned: true } : {}),
    ...(segments.every(segment => segment.toolsDeleted) ? { toolsDeleted: true } : {}),
    ...(segments.every(segment => segment.allToolsPruned) ? { allToolsPruned: true } : {}),
  }
}

export function sliceOrdinary(block: Block, start: number, end = block.sourceIDs.length): Block {
  if (start === 0 && end === block.sourceIDs.length) return block
  const sourceIDs = block.sourceIDs.slice(start, end)
  const messages = block.messages.slice(start, end)
  const closed = end === block.sourceIDs.length ? block.closed : segmentClosed(messages, block.subturn)
  if (block.segments) {
    let offset = 0
    const segments = block.segments.flatMap(segment => {
      const from = Math.max(0, start - offset)
      const to = Math.min(segment.sourceIDs.length, end - offset)
      offset += segment.sourceIDs.length
      return from < to ? [sliceOrdinary(segment, from, to)] : []
    })
    return { ...joinOrdinary(segments, block.subturn), closed }
  }
  // An ordinary leaf has exactly one envelope per source, including in its pre-images.
  const sliceState = (state: PruningLayer["before"]) => {
    const messages = state.messages.slice(start, end)
    const pruned = Object.fromEntries(messages.flatMap(message => message.parts.flatMap(part =>
      part.type === "tool" && state.pruned && Object.hasOwn(state.pruned, part.id) ? [[part.id, state.pruned[part.id]]] : [])))
    return { ...state, messages, pruned }
  }
  return {
    ...block, ...sliceState(block), sourceIDs, closed,
    ...(block.pruning ? { pruning: block.pruning.map(layer => ({ ...layer, before: sliceState(layer.before) })) } : {}),
  }
}

export function splitAfter(blocks: Block[], id: string): Block[] {
  const index = blocks.findIndex(block => block.sourceIDs.includes(id))
  if (index < 0) return blocks
  const block = blocks[index]
  const cut = block.sourceIDs.indexOf(id) + 1
  if (cut === block.sourceIDs.length) return blocks
  if (block.kind !== "turn") throw new Error("Cannot split a saved summary or deleted range")
  return [...blocks.slice(0, index), sliceOrdinary(block, 0, cut), sliceOrdinary(block, cut), ...blocks.slice(index + 1)]
}
