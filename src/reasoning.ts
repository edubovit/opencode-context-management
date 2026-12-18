import type { Envelope, Part } from "./model.ts"
import { tokenCount, type TokenBasis } from "./tokens.ts"

// OpenAI reports generated reasoning for a whole response. Several visible
// summaries (even several with the same item ID) can describe that one total.
export function encryptedContent(value: unknown) {
  if (!value || typeof value !== "object" || !("reasoningEncryptedContent" in value)) return
  const content = value.reasoningEncryptedContent
  return typeof content === "string" && content.length ? content : undefined
}

export function reasoningRemainder(reported: number | undefined, visible: number) {
  return reported !== undefined && Number.isSafeInteger(reported) && reported > visible ? reported - visible : 0
}

export function extraReasoning(message: Envelope, parts: readonly Part[], basis: TokenBasis) {
  const { info } = message
  if (info.role !== "assistant" || !info.tokens.reasoning) return 0
  // A different model can receive the readable summary without its proof.
  if ((basis.providerID && basis.providerID !== info.providerID) || (basis.modelID && basis.modelID !== info.modelID)) return 0
  const reasoning = parts.filter(part => part.type === "reasoning")
  if (!reasoning.some(part => encryptedContent(part.metadata))) return 0
  const visible = reasoning.reduce((sum, part) => sum + tokenCount(part.text, basis.encoding, basis.library), 0)
  return reasoningRemainder(info.tokens.reasoning, visible)
}
