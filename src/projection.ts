import { Message, TextPart, type AssistantMessage, type ToolResultPart } from "@opencode/ai"
import type { SessionMessageInfo } from "@opencode/client"
import type { SessionRequestMessage } from "@opencode/plugin/promise/session"
import { hash, activeMessages, project, replacement, type Block, type Envelope, type Operation, type Policy } from "./context.ts"
import { pruneResult } from "./tool-result.ts"
import { omittedContent, retainsReasoning, type ReplayTarget } from "./normalize.ts"
import { isTaskInput } from "./history.ts"

type Assistant = Extract<SessionMessageInfo, { type: "assistant" }>
type Tool = Extract<Assistant["content"][number], { type: "tool" }>
type Entry = { message: SessionRequestMessage; sourceIDs: string[]; anchor: number; slot: number; summaryID?: string; rules: Map<string, string> }

// Hooks expose providerMetadata; AI constructors and earlier hooks can supply native.
function hasProviderState(value: object) {
  return ("native" in value && !!value.native) || ("providerMetadata" in value && !!value.providerMetadata)
}

export function projectRequest(native: readonly SessionMessageInfo[], raw: Envelope[], incoming: readonly SessionRequestMessage[], policy: Policy, target?: ReplayTarget): SessionRequestMessage[] {
  if (!policy.operations.length) return [...incoming]
  return projectContext(native, raw, incoming, policy, target).messages
}

// The request guard needs both the normalized fingerprint and canonical messages.
// Validate and replay the ledger once against this hook's own pre-images.
export function projectContext(native: readonly SessionMessageInfo[], raw: Envelope[], incoming: readonly SessionRequestMessage[], policy: Policy, target?: ReplayTarget) {
  const active = activeMessages(raw)
  if (policy.operations.every(op => op.mode === "partition"))
    return { blocks: project(active, policy), messages: [...incoming] }
  const { initial, tools, validate, omittedAnchor } = indexRequest(native, active, incoming, policy, target)
  let entries = initial
  const saved = new Map<string, Entry[]>()
  const selectedEntries = (ids: readonly string[]) => {
    const selected = new Set(ids)
    return entries.filter(entry => entry.sourceIDs.length && entry.sourceIDs.every(id => selected.has(id)))
  }
  const removeEntries = (removed: Entry[]) => {
    const selected = new Set(removed)
    entries = entries.filter(entry => !selected.has(entry))
  }
  const replace = (op: Operation, selected: Block[], summaryID = op.id) => {
    const removed = selectedEntries(op.sourceIDs)
    // A previous tool deletion may have emptied the entire subturn. Its
    // original incoming wrappers still prove the slot, but are not restored.
    const anchor = removed.length ? removed.reduce((min, entry) => Math.min(min, entry.anchor), Infinity) : omittedAnchor(selected)
    const normalized = replacement({ ...op, id: summaryID }, selected)
    removeEntries(removed)
    entries.push(...normalized.messages.map((message, slot): Entry => ({
      message: Message.make({ id: message.info.id, role: message.info.role, content: message.parts.flatMap(part => part.type === "text" ? [TextPart.make(part.text)] : []) }),
      sourceIDs: op.sourceIDs, anchor, slot, summaryID, rules: new Map(),
    })))
    return removed
  }
  const blocks = project(active, policy, (op, selected) => {
    if (op.mode === "partition") return
    validate(op, selected)
    if (op.mode === "compact" || op.mode === "brief") { saved.set(op.id, replace(op, selected)); return }
    if (op.mode === "delete") {
      const removed = selectedEntries(op.sourceIDs)
      saved.set(op.id, removed)
      removeEntries(removed)
      return
    }
    if (op.mode === "revise") {
      const block = selected[0]
      replace({ ...op, mode: block.kind === "brief" ? "brief" : "compact" }, selected, block.summaryID)
      return
    }
    if (op.mode === "expand") {
      entries = restoreEntries(entries, saved, op, selected)
      return
    }
    const ids = selected.filter(block => block.kind === "turn").flatMap(block => block.sourceIDs)
    saved.set(op.id, selectedEntries(ids))
    entries = pruneEntries(entries, op, new Set(ids), tools)
  })
  const messages = entries.sort((a, b) => a.anchor - b.anchor || a.slot - b.slot).map(entry => entry.message)
  return { blocks, messages }
}

function indexRequest(native: readonly SessionMessageInfo[], active: Envelope[], incoming: readonly SessionRequestMessage[], policy: Policy, target?: ReplayTarget) {
  const selectable = new Set(active.map((message) => message.info.id))
  const edited = new Set(policy.operations.filter(op => op.mode !== "partition").flatMap((op) => op.sourceIDs))
  const originals = new Map(native.map((message) => [message.id, message]))
  const tools = new Map<string, { calls: Map<string, Tool>; retainReasoning: boolean }>()
  for (const message of native) if (message.type === "assistant") {
    const owned = new Map<string, Tool>()
    for (const part of message.content) if (part.type === "tool") {
      if (owned.has(part.id)) throw new Error("Duplicate tool identity inside one assistant message")
      owned.set(part.id, part)
    }
    tools.set(message.id, { calls: owned, retainReasoning: !!(message.error || !message.finish) && retainsReasoning(message) })
  }
  const calls = new Map<string, { owner?: string; name: string }>()
  const observed = new Set<string>()
  const seenCalls = new Set<string>()
  const seenResults = new Set<string>()
  const unpairedResults = new Set<string>()
  const initial: Entry[] = incoming.map((message, anchor) => {
    let owner = message.id && selectable.has(message.id) ? message.id : undefined
    if (owner && edited.has(owner)) {
      const source = originals.get(owner)!
      if (message.role === "system" || (source.type === "assistant" && message.role !== "assistant") || (isTaskInput(source) && message.role !== "user"))
        throw new Error("Request role does not match transcript message")
    }
    for (const part of message.content) if (part.type === "tool-call") {
      if (owner && tools.get(owner)?.calls.get(part.id)?.name !== part.name) throw new Error("Model context contains an unexpected tool call")
      if (owner) {
        const key = `${owner}:${part.id}`
        if (seenCalls.has(key)) throw new Error("Duplicate selected tool call in model context")
        seenCalls.add(key)
      }
      calls.set(part.id, { owner, name: part.name })
    }
    if (!message.id && message.role === "tool") {
      const resultOwners = new Set(message.content.flatMap(part => {
        const source = calls.get(part.id)?.owner
        return source ? [source] : []
      }))
      if (resultOwners.size > 1) throw new Error("Merged tool results have ambiguous source ownership")
      owner = [...resultOwners][0]
    }
    for (const part of message.content) if (part.type === "tool-result") {
      const call = calls.get(part.id)
      if (!call || call.owner !== owner || call.name !== part.name) unpairedResults.add(part.id)
      // A complete earlier-hook pair can reuse an ID without belonging to the
      // edited assistant. It proves only this result, never a later duplicate.
      if (!owner) {
        calls.delete(part.id)
        continue
      }
      if (tools.get(owner)?.calls.get(part.id)?.name !== part.name) throw new Error("Tool result identity does not match its call")
      if (part.running) {
        if (edited.has(owner)) throw new Error("A provisional tool result cannot be edited before its final result")
        continue
      }
      const key = `${owner}:${part.id}`
      if (seenResults.has(key)) throw new Error("Duplicate selected tool result in model context")
      seenResults.add(key)
    }
    if (owner) observed.add(owner)
    return { message, sourceIDs: owner ? [owner] : [], anchor, slot: 0, rules: new Map() }
  })
  const omittedAnchor = (selected: Block[]) => {
    const ids = selected.filter(block => block.kind === "turn").flatMap(block => block.sourceIDs)
    const sources = new Set(ids)
    const original = initial.find(entry => sources.has(entry.sourceIDs[0]))
    if (original) return original.anchor
    const positions = new Map(native.map((source, index) => [source.id, index]))
    if (!ids.length || positions.size !== native.length || !ids.every(id => {
      const source = originals.get(id)
      return source?.type === "assistant" && omittedContent(source, target).size === source.content.length && !observed.has(id)
    })) throw new Error("Selected summary range is absent from model context")
    const first = positions.get(ids[0])!, last = positions.get(ids.at(-1)!)!
    let before = -1, after = initial.length
    for (const entry of initial) {
      const position = positions.get(entry.sourceIDs[0] ?? entry.message.id ?? "")
      if (position === undefined) continue
      if (position < first) before = Math.max(before, entry.anchor)
      else if (position > last) after = Math.min(after, entry.anchor)
      else throw new Error("Ambiguous model context boundary for omitted summary range")
    }
    if (!initial.length || after !== before + 1) throw new Error("Ambiguous model context boundary for omitted summary range")
    return before + (first + 1) / (native.length + 1)
  }
  const validate = (op: Operation, selected: Block[]) => {
    for (const block of selected) if (block.kind === "turn") {
      for (const message of block.messages) {
        const source = originals.get(message.info.id)
        const omittedShell = source?.type === "shell" && source.metadata?.background === true
        const omitted = source?.type === "assistant" ? omittedContent(source, target) : undefined
        const omittedAssistant = source?.type === "assistant" && omitted?.size === source.content.length
        if (!observed.has(message.info.id) && !omittedShell && !omittedAssistant && message.parts.some((part) =>
          part.type === "reasoning" ? !!part.text || part.metadata !== undefined : part.type === "text" ? !!part.text : part.type === "tool" || part.type === "file" || part.type === "context"))
          throw new Error(`Saved source is absent from this model's context; refusing to resurrect or discard history (${message.info.id}, ${source?.type ?? "unknown"}, ${op.mode})`)
        for (const [id, tool] of tools.get(message.info.id)?.calls ?? []) {
          const key = `${message.info.id}:${id}`
          if (omitted?.has(tool) && !seenCalls.has(key) && !seenResults.has(key) && !unpairedResults.has(id)) continue
          if (unpairedResults.has(id) || !seenCalls.has(key) || (["completed", "error"].includes(tool.state.status) && !seenResults.has(key)))
            throw new Error("Saved tool call/result pair is absent from model context")
        }
      }
      if (block.messages.some((message) => message.info.kind === "compaction")) throw new Error("Native checkpoints cannot be edited as plugin turns")
    }
  }
  return { initial, tools, validate, omittedAnchor }
}

function restoreEntries(entries: Entry[], saved: Map<string, Entry[]>, op: Operation, selected: Block[]) {
  const restored: Entry[] = []
  for (const id of op.deletedIDs ?? []) {
    const previous = saved.get(id)
    if (!previous || !selected.some(block => block.deletionID === id)) throw new Error("Deletion expansion layer unavailable")
    restored.push(...previous)
  }
  const summaries = new Set(op.summaryIDs)
  for (const id of summaries) {
    const previous = saved.get(id)
    if (!previous || !entries.some(entry => entry.summaryID === id)) throw new Error("Summary expansion layer unavailable")
    restored.push(...previous)
  }
  const sources = new Set<string>()
  const byOperation = new Map<string, Set<string>>()
  for (const target of op.pruneTargets ?? []) {
    const ids = byOperation.get(target.operationID) ?? new Set<string>()
    for (const id of target.sourceIDs) { ids.add(id); sources.add(id) }
    byOperation.set(target.operationID, ids)
  }
  for (const [id, ids] of byOperation) {
    const previous = saved.get(id)
    if (!previous) throw new Error("Pruning restoration layer unavailable")
    for (const entry of previous) if (entry.sourceIDs.length && entry.sourceIDs.every(source => ids.has(source))) restored.push(entry)
  }
  return entries.filter(entry => !(entry.summaryID && summaries.has(entry.summaryID)) && !entry.sourceIDs.some(id => sources.has(id))).concat(restored)
}

function pruneEntries(entries: Entry[], op: Operation, sources: Set<string>, tools: ReturnType<typeof indexRequest>["tools"]) {
  const reason = op.pruneReason || op.mode === "prune-reason"
  const signature = op.mode === "tool-prune" ? hash(op.rule) : "all"
  return entries.flatMap((entry): Entry[] => {
    if (entry.summaryID || !sources.has(entry.sourceIDs[0])) return [entry]
    const message = entry.message
    if (hasProviderState(message)) throw new Error("Opaque message-level provider state cannot be safely edited")
    if (message.role !== "assistant" && message.role !== "tool") return [entry]
    const original = tools.get(entry.sourceIDs[0])
    const removeReasoning = reason && !original?.retainReasoning
    const rules = new Map(entry.rules)
    const keep = (part: AssistantMessage["content"][number]) => {
      if (part.type !== "tool-call" && part.type !== "tool-result") return !(part.type === "reasoning" && removeReasoning)
      const tool = original?.calls.get(part.id)
      if (!tool || tool.name !== part.name) throw new Error("Selected tool identity changed before projection")
      return op.mode !== "tool-delete"
    }
    const result = (part: ToolResultPart) => {
      if (!["tool-prune", "tool-prune-all"].includes(op.mode) || rules.get(part.id) === "all" || rules.get(part.id) === signature) return part
      if (part.providerExecuted && hasProviderState(part)) throw new Error("Opaque provider-executed tool results cannot be pruned safely; delete the complete call with reasoning instead")
      const next = pruneResult(part, op.mode === "tool-prune" ? "large" : "all", op.rule, original!.calls.get(part.id)!)
      if (next !== part) rules.set(part.id, signature)
      return next
    }
    const edited = message.role === "tool" ? { ...message, content: message.content.filter(keep).map(result) } :
      { ...message, content: message.content.filter(keep).map(part => part.type === "tool-result" ? result(part) : part) }
    if (!edited.content.length) return []
    if (edited.content.length === message.content.length && edited.content.every((part, index) => part === message.content[index])) return [entry]
    return [{ ...entry, rules, message: edited }]
  })
}

export function validateNativePolicy(native: readonly SessionMessageInfo[], raw: Envelope[], policy: Policy) {
  const source = new Map(native.map((message) => [message.id, message]))
  const active = activeMessages(raw)
  project(active, policy, (op, selected) => {
    if (op.mode === "partition") return
    for (const block of selected) {
      if (block.kind !== "turn") continue
      for (const id of block.sourceIDs) {
        const message = source.get(id)
        if (message?.type === "shell" && (message.status === "running" || message.time.completed === undefined)) throw new Error("The host must settle shell input before editing this historical turn")
        if (message?.type === "compaction") throw new Error("Native checkpoints are read-only; select later USER turns")
        if (message?.type !== "assistant") continue
        if (message.content.some((part) => part.type === "tool" && ["streaming", "running"].includes(part.state.status)))
          throw new Error("The host must settle unfinished tool calls before editing this historical turn")
        if (["tool-prune", "tool-prune-all"].includes(op.mode) && message.content.some((part) => part.type === "tool" && part.executed && part.native))
          throw new Error("Opaque provider-executed results cannot be pruned; summarize or delete the complete calls with reasoning")
      }
    }
  })
}
