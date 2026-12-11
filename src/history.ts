import type { SessionMessageInfo } from "@opencode/client"

export function protectedMessages(messages: readonly SessionMessageInfo[]): ReadonlySet<string> {
  const boundary = messages.findLastIndex((message) => message.type === "idle")
  const tail = messages.slice(boundary + 1)
  const start = tail.some(message => message.type === "user")
    ? tail.findIndex(message => message.type === "user" || message.type === "synthetic")
    : 0
  return new Set(tail.slice(start).map(message => message.id))
}
