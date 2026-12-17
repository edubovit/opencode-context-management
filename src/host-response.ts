import type { SessionInfo, SessionMessageInfo } from "@opencode/client"

export function helperResponse(messages: readonly SessionMessageInfo[], admittedID: string, outcome: SessionInfo["outcome"]) {
  const start = messages.findIndex(message => message.type === "user" && message.id === admittedID)
  if (start < 0) throw new Error("Summary input was not delivered")

  const replies = messages.slice(start + 1).filter(message => message.type === "assistant")
  const failure = replies.findLast(reply => reply.error)?.error
  if (failure) throw new Error(`Summarizer failed: ${failure.type}: ${failure.message}`)
  if (outcome !== "succeeded") throw new Error(`Summarizer failed: ${outcome ?? "no completed response"}`)
  const last = replies.at(-1)
  if (!last) throw new Error("Summarizer failed: no completed response")

  // A continuation that stops normally cannot repair a partial or empty draft.
  for (const reply of replies) {
    if (reply.rawFinish === "reasoning_deadline_exceeded") throw new Error("Summarizer reached its reasoning deadline; incomplete draft rejected")
    if (reply.finish === "length") throw new Error("Summarizer reached the host/provider output limit; incomplete draft rejected")
    if (reply.finish !== "stop" || !reply.time.completed) throw new Error(`Summarizer did not finish successfully (${reply.finish ?? "unfinished"})`)
    if (!reply.content.some(part => part.type === "text" && part.text.trim())) throw new Error("Summarizer returned an empty result")
  }

  // A steer can precede the admitted prompt, and an idle hook can append another input.
  const idle = messages.findLastIndex((message, index) => index < start && message.type === "idle")
  if (messages.some((message, index) => index > idle && index !== start && (message.type === "user" || message.type === "synthetic")))
    throw new Error("Summary helper received another input before result extraction")
  return last.content.flatMap(part => part.type === "text" ? [part.text] : []).join("\n\n")
}
