import type { SessionInfo, SessionMessageInfo } from "@opencode/client"
import { KEY } from "./config.ts"
import { readPolicy, type Policy } from "./ledger.ts"
import type { Envelope } from "./model.ts"

export function isTaskInput(message: SessionMessageInfo): message is
  Extract<SessionMessageInfo, { type: "user" }> |
  Extract<SessionMessageInfo, { type: "synthetic" }> & { metadata: { source: "automation" | "goal" } } {
  if (message.type !== "synthetic") return message.type === "user"
  const { metadata, description } = message
  // Only the kickoff has a description. A reviewer's continuation, a
  // resume, or a post-checkpoint reminder is not another user objective.
  return metadata?.source === "automation" || (metadata?.source === "goal" &&
    typeof metadata.goalID === "string" && !!metadata.goalID && !!description && metadata.reminder !== true)
}

// Old ledgers can span a goal kickoff inside another turn, or freeze a
// boundary at a failed compaction. Preserve that grouping for those IDs.
// This is a layout hint only; replay still requires exact source hashes.
export function savedContextIDs(session: SessionInfo, layout?: Pick<Policy, "sources">) {
  const ledger = session.metadata?.[KEY]
  if (!layout && ledger && typeof ledger === "object" && !Array.isArray(ledger) && ledger.sessionID === session.id)
    layout = readPolicy(session)
  return new Set(layout?.sources?.filter(source => !source.user).map(source => source.id))
}

// OpenCode records these before a step, then sends them as chronological
// system instructions. Never let a task or an ordinary synthetic steer opt out.
export function isPersistentReminder(message: SessionMessageInfo) {
  if (message.type !== "synthetic" || message.metadata?.source !== undefined) return false
  const marker = message.metadata?.["openai.persistent-reminder"]
  return !!marker && typeof marker === "object" && "clock" in marker && typeof marker.clock === "number"
}

export function protectedMessages(messages: readonly SessionMessageInfo[]): ReadonlySet<string> {
  const boundary = messages.findLastIndex((message) => message.type === "idle")
  const tail = messages.slice(boundary + 1).filter(message => !isPersistentReminder(message))
  const start = tail.some(isTaskInput)
    ? tail.findIndex(message => message.type === "user" || message.type === "synthetic")
    : 0
  return new Set(tail.slice(start).map(message => message.id))
}

// Older plugins represented automation tasks as ordinary synthetic context.
// Only an original prompt has this text part ID; summary replacements do not.
export function legacyAutomationSource(message: Envelope): Envelope {
  const { info, parts } = message
  const part = parts[0]
  if (info.role !== "user" || info.kind !== "synthetic" || !info.sourceHash || parts.length !== 1 ||
      part.type !== "text" || part.id !== `${info.id}:text` || part.synthetic) return message
  const { model, ...base } = info
  return {
    info: {
      ...base, role: "assistant", providerID: model.providerID, modelID: model.modelID,
      cost: 0, tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    },
    parts: [{ ...part, id: `${info.id}:context`, type: "context", category: "synthetic" }],
  }
}
