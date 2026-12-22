import type { ContentPart, Message, ToolEntry } from "@opencode/ai"
import type { SessionMessageInfo } from "@opencode/client"
import { hash } from "./fingerprint.ts"
import { encryptedContent, reasoningRemainder } from "./reasoning.ts"
import { mediaTokens, tokenCount, type TokenBasis } from "./tokens.ts"

export type BudgetUnit = { key: string; tokens: number }
type Assistant = Extract<SessionMessageInfo, { type: "assistant" }>

function unit(kind: string, id: string, value: unknown, text: string, basis: TokenBasis): BudgetUnit {
  return { key: hash([kind, id, value]), tokens: tokenCount(text, basis.encoding, basis.library) }
}

function partUnit(part: ContentPart, id: string, basis: TokenBasis): BudgetUnit {
  if (part.type === "text" || part.type === "reasoning") return unit(part.type, id, part.text, part.text, basis)
  if (part.type === "tool-call") return unit(part.type, id, { id: part.id, name: part.name, input: part.input }, JSON.stringify(part.input) ?? "", basis)
  if (part.type === "tool-result") return {
    key: hash([part.type, id, { id: part.id, name: part.name, result: part.result }]),
    tokens: part.result.type === "content"
      ? part.result.value.reduce((sum, item) => sum + (item.type === "text" ? tokenCount(item.text, basis.encoding, basis.library) : mediaTokens(item.mime, item.uri)), 0)
      : tokenCount(JSON.stringify(part.result), basis.encoding, basis.library),
  }
  if (part.type === "compaction") return unit(part.type, id, part, part.text ?? "", basis)
  const tokens = part.type === "media" ? mediaTokens(part.media.mediaType, part.media.source) : 0
  return { key: hash([part.type, id, part]), tokens }
}

function declaration(entry: ToolEntry): unknown {
  return entry.type === "namespace"
    ? { name: entry.name, description: entry.description, tools: entry.tools.map(declaration) }
    : { name: entry.name, description: entry.description, inputSchema: entry.inputSchema, freeform: entry.freeform }
}

// The stored part has flat metadata; the hook wraps it in a provider namespace.
// Only charge a report when its encrypted content survived the current projection.
function retained(part: object, encrypted: ReadonlySet<string>) {
  const matches = (value: unknown) => encrypted.has(encryptedContent(value) ?? "")
  const contains = (value: unknown) => !!value && typeof value === "object" && (matches(value) || Object.values(value).some(matches))
  return ("native" in part && contains(part.native)) || ("providerMetadata" in part && contains(part.providerMetadata))
}

function supplement(message: Assistant, visible: number): BudgetUnit[] {
  const tokens = reasoningRemainder(message.tokens?.reasoning, visible)
  return tokens ? [{ key: hash(["encrypted-reasoning", message.id, tokens]), tokens }] : []
}

export function budgetUnits(
  messages: readonly Message[], system: readonly { text: string }[], tools: Record<string, unknown>,
  basis: TokenBasis, native: readonly SessionMessageInfo[] = [],
): BudgetUnit[] {
  const units = [
    unit("system", "", system.map(part => part.text), system.map(part => part.text).join("\n\n"), basis),
    unit("tools", "", tools, JSON.stringify(tools), basis),
  ]
  const reasoning = new Map<string, { message: Assistant; encrypted: Set<string>; visible: number; retained: boolean }>()
  for (const message of native) {
    if (message.type !== "assistant" || !message.tokens?.reasoning) continue
    const encrypted = new Set<string>()
    for (const part of message.content) {
      const content = part.type === "reasoning" && encryptedContent(part.native)
      if (content) encrypted.add(content)
    }
    if (encrypted.size) reasoning.set(message.id, { message, encrypted, visible: 0, retained: false })
  }
  for (const message of messages) {
    const id = message.id ?? ""
    if (message.role === "system" && message.tools)
      units.push(unit("tool-update", id, message.tools, JSON.stringify({ add: message.tools.add.map(declaration), remove: message.tools.remove }), basis))
    for (const part of message.content) {
      // Chat can hoist tool media into a user message with a text label.
      // Keep labels separate so older paired samples still match the media.
      // Direct prompt labels are already text parts in the hook.
      if (part.type === "tool-result" && part.result.type === "content") {
        for (const file of part.result.value)
          if (file.type === "file" && file.name && /^(image|audio|video)\//i.test(file.mime))
            units.push(unit("tool-media-label", id, [part.id, file.name], file.name, basis))
      }
      const item = partUnit(part, id, basis)
      units.push(item)
      if (message.role !== "assistant" || part.type !== "reasoning") continue
      const report = reasoning.get(id)
      if (report) {
        report.visible += item.tokens
        if (retained(part, report.encrypted)) report.retained = true
      }
    }
  }
  for (const entry of reasoning.values()) if (entry.retained) units.push(...supplement(entry.message, entry.visible))
  return units
}

// The reply belongs to the provider measurement. Locally executed tool
// results arrive afterwards and must be charged on the next request.
export function outputUnits(message: Assistant, basis: TokenBasis) {
  let visible = 0, encrypted = false
  const units = message.content.map(part => {
    if (part.type === "tool") {
      const input = part.state.input
      return unit("tool-call", message.id, { id: part.id, name: part.name, input }, JSON.stringify(input) ?? "", basis)
    }
    const item = unit(part.type, message.id, part.text, part.text, basis)
    if (part.type === "reasoning") {
      visible += item.tokens
      encrypted ||= !!encryptedContent(part.native)
    }
    return item
  })
  if (encrypted) units.push(...supplement(message, visible))
  return units
}

export function localTokens(units: readonly BudgetUnit[]) {
  const tokens = units.reduce((sum, item) => sum + item.tokens, 0)
  if (!Number.isSafeInteger(tokens) || tokens < 0) throw new Error("Local token count is outside supported numeric bounds")
  return tokens
}
