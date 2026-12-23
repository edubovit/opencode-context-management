import { randomUUID } from "node:crypto"
import { blockMessages, isTurnPrompt, ordinaryLeaves, sharedSubturn, summaryRangeStart, summaryStart, terminalToolBatch, type Block } from "./blocks.ts"
import { KEY, type Settings } from "./config.ts"
import { hash, historyHash, sameIDs } from "./fingerprint.ts"
import { isSummaryMode, type Operation } from "./ledger.ts"
import { contentTokens } from "./metrics.ts"
import { visibleParts, type Envelope, type Message, type Part } from "./model.ts"
import { planSubturns } from "./subturn-plan.ts"
import { chars, toolText, type PruneRule } from "./text.ts"
import { FALLBACK_BASIS, type TokenBasis } from "./tokens.ts"

export function serialize(messages: Envelope[]) {
  return messages.map(message => [
    `[${message.info.role} ${message.info.id}]`,
    ...visibleParts(message).flatMap(part => {
      if (part.type === "text") return [part.text]
      if (part.type === "reasoning") return [`[Visible reasoning]\n${part.text}`]
      if (part.type === "file") return [`[Attachment ${part.mime}: ${part.filename ?? part.id}]`]
      if (part.type === "context") return [`[${part.category} context]\n${part.text}`]
      const attachments = part.state.status === "completed" || part.state.status === "error" ? part.state.attachments : undefined
      return [
        `[Tool call ${part.callID}: ${part.tool}]\n${JSON.stringify(part.state.input)}`,
        `[Tool result: ${part.state.status}]\n${toolText(part)}`,
        ...(attachments ?? []).map(file => `[Attachment ${file.mime}: ${file.filename ?? file.id}]`),
      ]
    }),
  ].join("\n")).join("\n\n")
}

export function operation(mode: Operation["mode"], selected: Block[], rule?: PruneRule, tokenizer: TokenBasis = FALLBACK_BASIS): Operation {
  const messages = blockMessages(selected)
  return {
    id: randomUUID(), mode, sourceIDs: selected.flatMap(block => block.sourceIDs),
    beforeHash: historyHash(messages), beforeChars: chars(serialize(messages)), beforeTokens: contentTokens(messages, tokenizer),
    tokenizer: { ...tokenizer }, created: Date.now(),
    ...(isSummaryMode(mode) ? { summaryFormat: 2 } : {}),
    ...(rule ? { rule } : {}),
    ...(mode === "expand" ? restorationTargets(selected) : {}),
  }
}

export function pruningTargets(block: Block) {
  return block.restorePruning ?? ordinaryLeaves(block).flatMap(leaf => {
    const layer = leaf.pruning?.at(-1)
    return layer ? [{ operationID: layer.operationID, sourceIDs: [...leaf.sourceIDs] }] : []
  })
}

function restorationTargets(selected: Block[]) {
  const summaryIDs = selected.flatMap(block => block.summaryID ? [block.summaryID] : [])
  const deletedIDs = selected.flatMap(block => block.deletionID ? [block.deletionID] : [])
  const pruneTargets = selected.flatMap(pruningTargets)
  return {
    ...(summaryIDs.length ? { summaryIDs } : {}),
    ...(deletedIDs.length ? { deletedIDs } : {}),
    ...(pruneTargets.length ? { pruneTargets } : {}),
  }
}

function requireSplitSource(block: Block) {
  const first = block.messages[0]?.info
  if (block.kind !== "turn" || (!block.subturn && !isTurnPrompt(first)))
    throw new Error("Select one ordinary original USER turn or subturn to split")
}

export function requireSiblings(selected: Block[]) {
  const originID = selected[0]?.subturn?.originID
  if (selected.length < 2 || !originID || selected.some(block => block.kind !== "turn" || block.subturn?.originID !== originID))
    throw new Error("Select at least two ordinary sibling subturns from the same original USER turn; expand summaries or deleted ranges first")
}

export function splitOperation(block: Block, requested: number, basis: TokenBasis, limits: Settings["subturns"]) {
  requireSplitSource(block)
  const plan = planSubturns(block.messages, requested, basis, limits.minTokens, limits.minSplitTokens)
  return { operation: { ...operation("partition", [block], undefined, basis), cuts: plan.ends }, parts: plan.sizes.length }
}

// Admission checks apply to new edits only. Saved partitions replay at their original boundaries.
export function validatePartition(op: Operation, blocks: Block[], basis: TokenBasis, limits: Settings["subturns"]) {
  if (op.mode !== "partition" || !op.cuts) throw new Error("Expected a structural partition operation")
  if (op.summary || op.rule || op.summaryIDs || op.targetID || op.pruneReason || op.checkpoint || op.pruneTargets || op.deletedIDs)
    throw new Error("Structural partitions cannot change content or restoration layers")
  const start = blocks.findIndex(block => block.sourceIDs[0] === op.sourceIDs[0])
  const end = blocks.findIndex(block => block.sourceIDs.at(-1) === op.sourceIDs.at(-1))
  if (start < 0 || end < start) throw new Error("Partition selection changed; refresh and select again")
  const selected = blocks.slice(start, end + 1)
  const messages = blockMessages(selected)
  if (!sameIDs(selected.flatMap(block => block.sourceIDs), op.sourceIDs) || historyHash(messages) !== op.beforeHash)
    throw new Error("Partition source content changed")
  if (hash(op.tokenizer) !== hash(basis) || op.beforeTokens !== contentTokens(messages, basis) || op.beforeChars !== chars(serialize(messages)))
    throw new Error("Partition must use the current main-session token basis and source size")
  if (!op.cuts.length) {
    requireSiblings(selected)
    return []
  }
  if (selected.length !== 1) throw new Error("Select exactly one ordinary original USER turn or subturn to split")
  requireSplitSource(selected[0])
  const plan = planSubturns(messages, op.cuts.length + 1, basis, limits.minTokens, limits.minSplitTokens)
  if (sameIDs(op.cuts, plan.ends)) return plan.ends

  // Give a precise error for unsafe custom cuts, even if a different plan is feasible.
  let from = 0
  const checkSize = (end: number) => {
    if (contentTokens(messages.slice(from, end), basis) < limits.minTokens)
      throw new Error(`Each new subturn requires at least ${limits.minTokens} content tokens`)
  }
  for (const cut of op.cuts) {
    const index = op.sourceIDs.indexOf(cut, from)
    if (index < from || index >= messages.length - 1 || !terminalToolBatch(messages[index]))
      throw new Error("Subturn cuts require ordered completed native assistant tool batches")
    checkSize(index + 1)
    from = index + 1
  }
  checkSize(messages.length)
  return plan.ends
}

export function summaryText(op: Operation, text = op.summary ?? "") {
  return `[Context manager ${op.mode} summary of ${op.sourceIDs.length} original messages]\n${text.trim()}\n[End summary]`
}

export function resolveRevision(op: Operation, selected: Block[]): Operation {
  const block = selected[0]
  if (selected.length !== 1 || (block.kind !== "compact" && block.kind !== "brief") || !block.summaryID || block.summaryID !== op.targetID)
    throw new Error("Summary revision target is no longer visible")
  return { ...op, id: block.summaryID, mode: block.kind }
}

export function replacement(input: Operation, selected: Block[]): Block {
  const op = input.mode === "revise" ? resolveRevision(input, selected) : input
  if (!summaryRangeStart(selected)) throw new Error("Summary range must start with a visible user message, settled shell input or verified subturn")
  // Later operations fingerprint the exact introduction rendered by each saved summary or revision.
  const introduction = op.summaryFormat === 2
    ? "Summary of earlier conversation. It may omit details. Distinguish user requests from reported actions and results."
    : "Earlier conversation range, replaced with an approved summary:"
  const messages = blockMessages(selected)
  const first = messages[0].info
  const last = messages.at(-1)!.info
  const continuation = !summaryStart(messages)
  const user: Message = first.role === "user" ? first : {
    id: continuation ? `msg_cm_${op.id}_user` : first.id, sessionID: first.sessionID, kind: "user", role: "user",
    agent: first.agent, time: first.time, model: { providerID: first.providerID, modelID: first.modelID },
  }
  const assistant: Message = last.role === "assistant" ? {
    ...last, id: continuation ? `msg_cm_${op.id}_assistant` : last.id === user.id ? `msg_cm_${op.id}` : last.id,
    error: undefined, finish: "stop", time: { ...last.time, completed: last.time.completed ?? op.created },
  } : {
    id: `msg_cm_${op.id}`, sessionID: last.sessionID, role: "assistant", kind: "assistant",
    providerID: last.model.providerID, modelID: last.model.modelID, agent: last.agent,
    time: { created: op.created, completed: op.created }, finish: "stop",
    cost: 0, tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  }
  const part = (message: Message, text: string): Part => ({
    id: `prt_cm_${op.id}_${message.role}`, sessionID: message.sessionID, messageID: message.id,
    type: "text", text, synthetic: true, metadata: { [KEY]: { mode: op.mode, operationID: op.id } },
  })
  return {
    kind: op.mode === "brief" ? "brief" : "compact", sourceIDs: op.sourceIDs, closed: true, summaryID: op.id,
    ...sharedSubturn(selected),
    messages: [
      { info: user, parts: [part(user, introduction)] },
      { info: assistant, parts: [part(assistant, summaryText(op))] },
    ],
  }
}

export function replacementTokens(op: Operation, selected: Block[]) {
  return contentTokens(replacement(op, selected).messages, op.tokenizer)
}
