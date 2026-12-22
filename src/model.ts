import type { ModelInfo, SessionInfo, SessionMessageInfo } from "@opencode/client"
import type { Settings } from "./config.ts"

export type ModelChoice = { providerID: string; modelID: string; variant?: string }
export type Usage = { input: number; output: number; reasoning: number; cache: { read: number; write: number } }
export type Model = Pick<ModelInfo, "id" | "providerID" | "canonical" | "modelID" | "name" | "package" | "limit"> & {
  variants: { id: string }[]
  defaultVariant?: string
  persistentVariant?: true
}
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

// Core always treats openai/persistent as a session mode. Other providers
// can use the same name for an ordinary variant, so consult the catalog.
export function persistentMode(model: Pick<Model, "providerID" | "persistentVariant">, variant?: string) {
  return variant === "persistent" && (model.providerID === "openai" || model.persistentVariant === true)
}

export function summaryModel(main: ModelChoice | undefined, helper: Settings["summarizer"], model: Model | undefined): ModelChoice | undefined {
  if (helper.providerID && helper.modelID) return { providerID: helper.providerID, modelID: helper.modelID, variant: helper.variant }
  if (!main) return
  return { ...main, variant: helper.variant ?? (persistentMode(model ?? main, main.variant) ? "default" : main.variant) }
}

export function requireHelperModel(choice: ModelChoice, models: Model[]) {
  if (!choice.providerID || !choice.modelID) throw new Error("Choose a compaction model first")
  const model = models.find(m => m.id === choice.modelID && m.providerID === choice.providerID)
  if (persistentMode(model ?? choice, choice.variant))
    throw new Error("Persistent mode adds extra input to summary helpers. Choose the default effort or another variant.")
  if (!model) throw new Error("Summarizer model is unavailable; select a connected provider/model")
  if (choice.variant && choice.variant !== "default" && !model.variants.some(variant => variant.id === choice.variant))
    throw new Error(`Unsupported reasoning variant: ${choice.variant}`)
  return model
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
