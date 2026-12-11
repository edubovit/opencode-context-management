import { Message, TextPart, type AssistantMessage, type ToolResultPart } from "@opencode/ai"
import type { SessionMessageInfo } from "@opencode/client"
import type { SessionRequestMessage } from "@opencode/plugin/promise/session"
import { hash, activeMessages, project, replacement, type Block, type Envelope, type Operation, type Policy } from "./context.ts"
import { pruneResult } from "./tool-result.ts"
import { omittedContent, retainsReasoning } from "./normalize.ts"

type Assistant = Extract<SessionMessageInfo, { type: "assistant" }>
type Tool = Extract<Assistant["content"][number], { type: "tool" }>
type Entry = { message: SessionRequestMessage; sourceIDs: string[]; anchor: number; slot: number; summaryID?: string; rules: Map<string, string> }

// Hooks expose providerMetadata; AI constructors and earlier hooks can supply native.
function hasProviderState(value: object) {
  return ("native" in value && !!value.native) || ("providerMetadata" in value && !!value.providerMetadata)
}

export function projectRequest(native: readonly SessionMessageInfo[], raw: Envelope[], incoming: readonly SessionRequestMessage[], policy: Policy, target?: Assistant["model"]): SessionRequestMessage[] {
  if (!policy.operations.length) return [...incoming]
  if (policy.operations.every(op => op.mode === "partition")) {
    project(activeMessages(raw), policy)
    return [...incoming]
  }
  const active = activeMessages(raw)
  const selectable = new Set(active.map((message) => message.info.id))
  const edited = new Set(policy.operations.filter(op => op.mode !== "partition").flatMap((op) => op.sourceIDs))
  const originals = new Map(native.map((message) => [message.id, message]))
  const tools = new Map<string, Map<string, Tool>>()
  for (const message of native) if (message.type === "assistant") {
    const owned = new Map<string, Tool>()
    for (const part of message.content) if (part.type === "tool") {
      if (owned.has(part.id)) throw new Error("Duplicate tool identity inside one assistant message")
      owned.set(part.id, part)
    }
    tools.set(message.id, owned)
  }
  const calls = new Map<string, string | undefined>()
  const observed = new Set<string>()
  const seenCalls = new Set<string>()
  const seenResults = new Set<string>()
  const unpairedResults = new Set<string>()
  let entries: Entry[] = incoming.map((message, anchor) => {
    let owner = message.id && selectable.has(message.id) ? message.id : undefined
    if (owner && edited.has(owner)) {
      const source = originals.get(owner)!
      if ((source.type === "assistant" && message.role !== "assistant") || (source.type === "user" && message.role !== "user"))
        throw new Error("Request role does not match transcript message")
    }
    for (const part of message.content) if (part.type === "tool-call") {
      if (owner && tools.get(owner)?.get(part.id)?.name !== part.name) throw new Error("Model context contains an unexpected tool call")
      if (owner) {
        const key = `${owner}:${part.id}`
        if (seenCalls.has(key)) throw new Error("Duplicate selected tool call in model context")
        seenCalls.add(key)
      }
      calls.set(part.id, owner)
    }
    for (const part of message.content) if (part.type === "tool-result" && !calls.has(part.id)) unpairedResults.add(part.id)
    if (!message.id && message.role === "tool") {
      const resultOwners = new Set(message.content.flatMap((part) => part.type === "tool-result" && calls.get(part.id) ? [calls.get(part.id)!] : []))
      if (resultOwners.size > 1) throw new Error("Merged tool results have ambiguous source ownership")
      owner = [...resultOwners][0]
    }
    if (owner) for (const part of message.content) if (part.type === "tool-result") {
      if (tools.get(owner)?.get(part.id)?.name !== part.name) throw new Error("Tool result identity does not match its call")
      const key = `${owner}:${part.id}`
      if (seenResults.has(key)) throw new Error("Duplicate selected tool result in model context")
      seenResults.add(key)
    }
    if (owner) observed.add(owner)
    return { message, sourceIDs: owner ? [owner] : [], anchor, slot: 0, rules: new Map() }
  })
  const initial = entries
  const omittedAnchor = (ids: string[]) => {
    const positions = new Map(native.map((source, index) => [source.id, index]))
    if (positions.size !== native.length || !ids.every(id => {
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
  const saved = new Map<string, Entry[]>()
  const selectedEntries = (ids: readonly string[]) => {
    const selected = new Set(ids)
    return entries.filter((entry) => entry.sourceIDs.length && entry.sourceIDs.every((id) => selected.has(id)))
  }
  const removeEntries = (removed: Entry[]) => {
    const selected = new Set(removed)
    entries = entries.filter(entry => !selected.has(entry))
  }
  const replace = (op: Operation, selected: Block[], summaryID = op.id) => {
    const removed = selectedEntries(op.sourceIDs)
    const anchor = removed.length ? Math.min(...removed.map((entry) => entry.anchor)) : omittedAnchor(op.sourceIDs)
    const normalized = replacement({ ...op, id: summaryID }, selected)
    removeEntries(removed)
    entries.push(...normalized.messages.map((message, slot): Entry => ({
      message: Message.make({ id: message.info.id, role: message.info.role, content: message.parts.flatMap((part) => part.type === "text" ? [TextPart.make(part.text)] : []) }),
      sourceIDs: [...op.sourceIDs], anchor, slot, summaryID, rules: new Map(),
    })))
    return removed
  }
  project(active, policy, (op, selected) => {
    if (op.mode === "partition") return
    for (const block of selected) if (block.kind === "turn") {
      for (const message of block.messages) {
        const source = originals.get(message.info.id)
        const omittedShell = source?.type === "shell" && source.metadata?.background === true
        const omitted = source?.type === "assistant" ? omittedContent(source, target) : undefined
        const omittedAssistant = source?.type === "assistant" && omitted?.size === source.content.length
        if (!observed.has(message.info.id) && !omittedShell && !omittedAssistant && message.parts.some((part) =>
          part.type === "reasoning" ? !!part.text || part.metadata !== undefined : part.type === "text" ? !!part.text : part.type === "tool" || part.type === "file" || part.type === "context"))
          throw new Error(`Saved source is absent from this model's context; refusing to resurrect or discard history (${message.info.id}, ${source?.type ?? "unknown"}, ${op.mode})`)
        for (const [id, tool] of tools.get(message.info.id) ?? []) {
          const key = `${message.info.id}:${id}`
          if (omitted?.has(tool) && !seenCalls.has(key) && !seenResults.has(key) && !unpairedResults.has(id)) continue
          if (!seenCalls.has(key) || (["completed", "error"].includes(tool.state.status) && !seenResults.has(key)))
            throw new Error("Saved tool call/result pair is absent from model context")
        }
      }
      if (block.messages.some((message) => message.info.kind === "compaction")) throw new Error("Native checkpoints cannot be edited as plugin turns")
    }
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
      for (const id of op.deletedIDs ?? []) {
        const previous = saved.get(id)
        if (!previous || !selected.some((block) => block.deletionID === id)) throw new Error("Deletion expansion layer unavailable")
        entries.push(...previous)
      }
      for (const id of op.summaryIDs ?? []) {
        const previous = saved.get(id)
        if (!previous || !entries.some((entry) => entry.summaryID === id)) throw new Error("Summary expansion layer unavailable")
        entries = entries.filter((entry) => entry.summaryID !== id)
        entries.push(...previous)
      }
      for (const target of op.pruneTargets ?? []) {
        const previous = saved.get(target.operationID)
        if (!previous) throw new Error("Pruning restoration layer unavailable")
        const ids = new Set(target.sourceIDs)
        entries = entries.filter((entry) => !entry.sourceIDs.some((id) => ids.has(id)))
        entries.push(...previous.filter((entry) => entry.sourceIDs.length && entry.sourceIDs.every((id) => ids.has(id))))
      }
      return
    }
    const ids = selected.filter((block) => block.kind === "turn").flatMap((block) => block.sourceIDs)
    const sources = new Set(ids)
    saved.set(op.id, selectedEntries(ids))
    const reason = op.pruneReason || op.mode === "prune-reason"
    const signature = op.mode === "tool-prune" ? hash(op.rule) : "all"
    entries = entries.flatMap((entry): Entry[] => {
      if (entry.summaryID || !entry.sourceIDs.some((id) => sources.has(id))) return [entry]
      const message = entry.message
      if (hasProviderState(message)) throw new Error("Opaque message-level provider state cannot be safely edited")
      if (message.role !== "assistant" && message.role !== "tool") return [entry]
      const owner = entry.sourceIDs[0]
      const original = originals.get(owner)
      const removeReasoning = reason && !(original?.type === "assistant" && (original.error || !original.finish) && retainsReasoning(original))
      const rules = new Map(entry.rules)
      const keep = (part: AssistantMessage["content"][number]) => {
        if (part.type !== "tool-call" && part.type !== "tool-result") return !(part.type === "reasoning" && removeReasoning)
        const tool = tools.get(owner)?.get(part.id)
        if (!tool || tool.name !== part.name) throw new Error("Selected tool identity changed before projection")
        return op.mode !== "tool-delete"
      }
      const result = (part: ToolResultPart) => {
        if (!["tool-prune", "tool-prune-all"].includes(op.mode) || rules.get(part.id) === "all" || rules.get(part.id) === signature) return part
        if (part.providerExecuted && hasProviderState(part)) throw new Error("Opaque provider-executed tool results cannot be pruned safely; delete the complete call with reasoning instead")
        const next = pruneResult(part, op.mode === "tool-prune" ? "large" : "all", op.rule, tools.get(owner)!.get(part.id)!)
        if (next !== part) rules.set(part.id, signature)
        return next
      }
      const edited = message.role === "tool" ? { ...message, content: message.content.filter(keep).map(result) } :
        { ...message, content: message.content.filter(keep).map(part => part.type === "tool-result" ? result(part) : part) }
      if (!edited.content.length) return []
      if (edited.content.length === message.content.length && edited.content.every((part, index) => part === message.content[index])) return [entry]
      return [{ ...entry, rules, message: edited }]
    })
  })
  return entries.sort((a, b) => a.anchor - b.anchor || a.slot - b.slot).map((entry) => entry.message)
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
