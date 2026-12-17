import type { SessionMessageInfo } from "@opencode/client"
import type { Envelope } from "./model.ts"

export function isTaskInput(message: SessionMessageInfo): message is
  Extract<SessionMessageInfo, { type: "user" }> |
  Extract<SessionMessageInfo, { type: "synthetic" }> & { metadata: { source: "automation" } } {
  return message.type === "user" || (message.type === "synthetic" && message.metadata?.source === "automation")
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
