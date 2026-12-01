import type { SessionInfo, SessionMessageInfo } from "@opencode/client"
import { activeMessages, emptyPolicy, hash, project, type Policy } from "./context.ts"
import { transcriptView } from "./normalize.ts"
import { retainPolicy } from "./retention.ts"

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
  const prefix = native.slice(0, boundary + (target.fork.boundary.type === "through" ? 1 : 0)).filter((message) =>
    message.type === "assistant" ? message.time.completed !== undefined : message.type === "shell" || message.type === "compaction" ? message.status !== "running" : true)
  const ids = new Map<string, string>()
  for (const [index, message] of prefix.entries()) {
    if (!copied[index] || !copiedMessage(message, copied[index], ids))
      throw new Error("Fork history differs from its source; original data is preserved")
    ids.set(message.id, copied[index].id)
  }
  const inherited = project(activeMessages(transcriptView(source, native)), original)
  const raw = activeMessages(transcriptView(target, copied))
  return retainPolicy(raw, inherited, original, ids, target.id)
}
