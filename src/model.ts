import type { ModelInfo, SessionInfo, SessionMessageInfo } from "@opencode/client"
import type { Settings } from "./config.ts"

export type ModelChoice = { providerID: string; modelID: string; variant?: string }
export type Usage = { input: number; output: number; reasoning: number; cache: { read: number; write: number } }
export type Model = Pick<ModelInfo, "id" | "providerID" | "canonical" | "modelID" | "name" | "package" | "limit"> & { variants: { id: string }[]; defaultVariant?: string }
export type Session = Pick<SessionInfo, "id" | "parentID" | "model" | "revert" | "location" | "title" | "time"> & { metadata?: Record<string, unknown> }
type MessageBase = {
  id: string; sessionID: string; agent: string; time: { created: number; completed?: number }
  kind: SessionMessageInfo["type"]; sourceHash?: string
}
export type UserMessage = MessageBase & { role: "user"; model: ModelChoice }
export type AssistantMessage = MessageBase & {
  role: "assistant"; providerID: string; modelID: string; variant?: string
  finish?: string; error?: unknown; retainReasoning?: true; omittedPartIDs?: string[]; stripNativePartID?: string; shell?: { settled: boolean; background: boolean }; tokens: Usage; cost: number
}
export type Message = UserMessage | AssistantMessage
export type Envelope = { info: Message; parts: Part[] }

// Persistent is a session mode: its extra step prompts would invalidate
// a helper's single admitted input. Only inherit ordinary variants.
export function persistentMode(providerID: string, variant?: string) {
  return providerID === "openai" && variant === "persistent"
}

export function summaryModel(main: ModelChoice | undefined, helper: Settings["summarizer"]): ModelChoice | undefined {
  if (helper.providerID && helper.modelID) return { providerID: helper.providerID, modelID: helper.modelID, variant: helper.variant }
  if (!main) return
  return { ...main, variant: helper.variant ?? (persistentMode(main.providerID, main.variant) ? "default" : main.variant) }
}

export function requireHelperModel(choice: ModelChoice) {
  if (persistentMode(choice.providerID, choice.variant))
    throw new Error("OpenAI Persistent adds extra input to summary helpers. Choose the default effort or another variant.")
}

export function requireNoUndo(session: Pick<Session, "revert">) {
  if (session.revert) throw new Error("Undo is pending. Use /redo to restore the conversation or submit your edited prompt first.")
}

type PartBase = { id: string; sessionID: string; messageID: string; metadata?: Record<string, unknown> }
export type FilePart = PartBase & { type: "file"; mime: string; filename?: string; url: string }
export type ToolPart = PartBase & {
  type: "tool"; callID: string; tool: string
  state:
    | { status: "pending" | "running"; input: Record<string, unknown>; metadata?: Record<string, unknown> }
    | { status: "completed"; input: Record<string, unknown>; output: string; metadata: Record<string, unknown>; attachments?: FilePart[]; time: { start: number; end: number } }
    | { status: "error"; input: Record<string, unknown>; error: string; metadata?: Record<string, unknown>; attachments?: FilePart[] }
}
export type Part = ToolPart | FilePart
  | (PartBase & { type: "text"; text: string; synthetic?: boolean })
  | (PartBase & { type: "reasoning"; text: string })
  | (PartBase & { type: "context"; text: string; category: "system" | "skill" | "synthetic" | "shell" | "control" })

export function visibleParts(message: Envelope) {
  if (message.info.role !== "assistant") return message.parts
  const { omittedPartIDs, stripNativePartID } = message.info
  if (!omittedPartIDs && !stripNativePartID) return message.parts
  const omitted = new Set(omittedPartIDs)
  return message.parts.filter(part => !omitted.has(part.id)).map(part => {
    if (part.id !== stripNativePartID) return part
    const { metadata: _, ...rest } = part
    return rest
  })
}

export function effectiveMessages(messages: Envelope[]): Envelope[] {
  return messages.map(message => {
    if (message.info.role === "user") return message
    const { omittedPartIDs: _, stripNativePartID: __, ...info } = message.info
    return { info, parts: visibleParts(message) }
  })
}
