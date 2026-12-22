import type { SessionInfo, SessionMessageInfo } from "@opencode/client"
import { activeMessages, emptyPolicy, hash, project, type Policy } from "./context.ts"
import { transcriptView } from "./normalize.ts"
import { retainPolicy } from "./retention.ts"
import { rememberPolicy, revertPolicy } from "./revert.ts"

const instructionNotice = (message: SessionMessageInfo) => message.type === "system" && message.metadata?.notice === "instructions"

function copiedMessage(source: SessionMessageInfo, copy: SessionMessageInfo, ids: Map<string, string>) {
  const { id: _sourceID, ...expected } = source
  const { id: _copyID, ...actual } = copy
  if (expected.type === "compaction" && expected.metadata) {
    const keepID = expected.metadata.keepID
    if (typeof keepID === "string" && keepID.startsWith("msg_")) {
      const mapped = ids.get(keepID)
      if (mapped === undefined) return false
      expected.metadata = { ...expected.metadata, keepID: mapped }
    }
    if (!("subagents" in (actual.metadata ?? {})) && !("background" in (actual.metadata ?? {})) &&
        ("subagents" in expected.metadata || "background" in expected.metadata)) {
      const { subagents: _, background: __, ...rest } = expected.metadata
      expected.metadata = Object.keys(rest).length ? rest : undefined
    }
  }
  return hash(expected) === hash(actual)
}

export function inheritFork(source: SessionInfo, native: readonly SessionMessageInfo[], target: SessionInfo, copied: readonly SessionMessageInfo[], original: Policy): Policy {
  if (target.fork?.sessionID !== source.id || original.sessionID !== source.id) throw new Error("Fork ledger provenance does not match its source")
  const boundary = native.findIndex((message) => message.id === target.fork!.boundary.messageID)
  if (boundary < 0) throw new Error("Fork boundary is outside the source's available history")
  if (!original.operations.length && !original.turnEnds && !original.subturnOrigins && !original.sources && !original.epoch)
    return emptyPolicy(target.id)
  let prefix = native.slice(0, boundary + (target.fork.boundary.type === "through" ? 1 : 0)).filter((message) =>
    message.type === "assistant" ? message.time.completed !== undefined : message.type === "shell" || message.type === "compaction" ? message.status !== "running" : true)
  // When a later update requires replaying a pre-delta notice, 2.5.1 seeds a fresh
  // instruction baseline. The fork's context then omits every copied update.
  if (target.fork.boundary.type === "before" && copied.length < prefix.length &&
      prefix.some(message => instructionNotice(message) && message.metadata?.instructionDelta === undefined) &&
      native.slice(boundary).some(message => instructionNotice(message) && message.time.created <= target.time.created)) {
    const visible = prefix.filter(message => !instructionNotice(message))
    if (visible.length === copied.length) prefix = visible
  }
  const ids = new Map<string, string>()
  for (const [index, message] of prefix.entries()) {
    if (!copied[index] || !copiedMessage(message, copied[index], ids))
      throw new Error("Fork history differs from its source; original data is preserved")
    ids.set(message.id, copied[index].id)
  }
  // A native revert can commit before the parent next opens its saved ledger.
  // Reconcile the snapshot against the full source, never the shorter fork.
  const sourceRaw = transcriptView(source, native, source.model, original)
  const snapshot = revertPolicy(sourceRaw, original)
  const inherited = project(activeMessages(sourceRaw), snapshot)
  // Carry legacy grouping across reassigned IDs. Recompute the actual
  // manifest from the proved copy; parent hashes contain the old IDs.
  const sources = snapshot.sources?.flatMap(source => {
    const id = ids.get(source.id)
    return id ? [{ ...source, id }] : []
  })
  const raw = transcriptView(target, copied, target.model, { sources })
  return rememberPolicy(raw, retainPolicy(activeMessages(raw), inherited, snapshot, ids, target.id))
}
