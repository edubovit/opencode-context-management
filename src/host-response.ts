import type { SessionInfo, SessionMessageInfo } from "@opencode/client"
import type { SessionRequestMessage } from "@opencode/plugin/promise/session"

// Also check before dispatch. Core can continue a length limit or an empty
// stop, but no continuation can make that draft safe to apply.
function helperTurn(messages: readonly SessionMessageInfo[], admittedID: string, dispatch = false) {
  const start = messages.findIndex(message => message.type === "user" && message.id === admittedID)
  if (start < 0) throw new Error("Summary input was not delivered")

  const replies = messages.slice(start + 1).filter(message => message.type === "assistant")
  const failure = replies.findLast(reply => reply.error)?.error
  if (failure) throw new Error(`Summarizer failed: ${failure.type}: ${failure.message}`)
  for (const reply of replies) {
    if (reply.rawFinish === "reasoning_deadline_exceeded") throw new Error("Summarizer reached its reasoning deadline; incomplete draft rejected")
    if (reply.finish === "length") throw new Error("Summarizer reached the host/provider output limit; incomplete draft rejected")
    // A pre-output retry (e.g. 429) reuses the pending assistant row.
    if (dispatch && replies.length === 1 && reply.retry && !reply.finish &&
        reply.time.completed === undefined && !reply.content.length) continue
    if (reply.finish !== "stop" || !reply.time.completed) throw new Error(`Summarizer did not finish successfully (${reply.finish ?? "unfinished"})`)
    if (!reply.content.some(part => part.type === "text" && part.text.trim())) throw new Error("Summarizer returned an empty result")
  }

  // A steer can precede the admitted prompt, and an idle hook can append another input.
  const idle = messages.findLastIndex((message, index) => index < start && message.type === "idle")
  if (messages.some((message, index) => index > idle && index !== start && (message.type === "user" || message.type === "synthetic")))
    throw new Error("Summary helper received another input before result extraction")
  return replies
}

export function requireHelperInput(messages: readonly SessionMessageInfo[], outgoing: readonly SessionRequestMessage[], promptID: string) {
  const [reply] = helperTurn(messages, promptID, true)
  if (reply?.finish) throw new Error("Summary helper already answered this prompt")
  const prompts = outgoing.filter(message => message.id === promptID)
  if (prompts.length !== 1 || prompts[0].role !== "user")
    throw new Error("Summary input is missing or ambiguous in the outgoing request")
}

export function helperResponse(messages: readonly SessionMessageInfo[], admittedID: string, outcome: SessionInfo["outcome"]) {
  const last = helperTurn(messages, admittedID).at(-1)
  if (outcome !== "succeeded") throw new Error(`Summarizer failed: ${outcome ?? "no completed response"}`)
  if (!last) throw new Error("Summarizer failed: no completed response")
  return last.content.flatMap(part => part.type === "text" ? [part.text] : []).join("\n\n")
}
