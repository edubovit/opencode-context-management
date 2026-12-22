import type { ModelInfo, SessionInfo, SessionMessageInfo, ToolContent } from "@opencode/client"
import { hash } from "./fingerprint.ts"
import { isPersistentReminder, isTaskInput, savedContextIDs } from "./history.ts"
import type { Policy } from "./ledger.ts"
import type { Envelope, FilePart, Model, Part, Session, ToolPart, Usage } from "./model.ts"

const zero = (): Usage => ({ input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } })

type ProviderData = Record<string, unknown>

function sourceMessage(message: SessionMessageInfo) {
  if (message.type !== "assistant") return message
  const persisted = (value: { native?: ProviderData }, key: string) => {
    const { native, ...rest } = value
    return native === undefined || key in value ? value : { ...rest, [key]: native }
  }
  return { ...persisted(message, "providerState"), content: message.content.map(part => persisted(part, part.type === "tool" ? "providerState" : "state")) }
}

export function retainsReasoning(message: Extract<SessionMessageInfo, { type: "assistant" }>) {
  return message.content.some((part) => part.type === "reasoning" && (message.error || (part.time && part.time.completed === undefined)))
}

type Assistant = Extract<SessionMessageInfo, { type: "assistant" }>
export type ReplayTarget = Assistant["model"] & { credentialHash?: string }

// Visibility only; native parts and their saved replay fingerprints remain intact.
export function omittedContent(message: Assistant, model?: ReplayTarget) {
  const cut = message.error !== undefined || message.finish === undefined
  const ran = (part: Assistant["content"][number]) => part.type === "tool" && (part.time.ran !== undefined || part.state.status === "completed")
  const last = message.error && message.error.type !== "aborted"
    ? message.content.findLastIndex(part => part.type === "tool" && !part.executed && ran(part)) : message.content.length - 1
  const sameModel = !model || (message.model.providerID === model.providerID && message.model.id === model.id)
  const changedAccount = model?.credentialHash && message.credentialID && hash(message.credentialID) !== model.credentialHash
  const omitted = new Set<Assistant["content"][number]>()
  let followedByOutput = false
  for (let i = message.content.length - 1; i >= 0; i--) {
    const part = message.content[i]
    if (i > last) omitted.add(part)
    else if (part.type === "reasoning") {
      if ((cut && !followedByOutput) || (!part.text && !(sameModel && !changedAccount && part.native))) omitted.add(part)
    } else if (part.type === "text") {
      if (part.text.trim()) followedByOutput = true
      else if (cut || !part.text) omitted.add(part)
    } else if (cut && !ran(part) && !(part.state.status === "error" && part.state.error.type.startsWith("tool.input"))) omitted.add(part)
    else followedByOutput = true
  }
  return omitted
}

function assistantVisibility(message: Assistant, target?: SessionInfo["model"]) {
  const omitted = omittedContent(message, target)
  const omittedPartIDs = message.content.flatMap((part, i) => omitted.has(part) ? [`${message.id}:${part.type === "tool" ? `tool:${part.id}` : i}`] : [])
  const tail = message.content.at(-1)
  return {
    ...(omittedPartIDs.length ? { omittedPartIDs } : {}),
    ...((message.error || !message.finish) && tail?.type === "text" && tail.native ? { stripNativePartID: `${message.id}:${message.content.length - 1}` } : {}),
  }
}

export function sessionView(value: SessionInfo): Session {
  return {
    id: value.id, location: value.location, title: value.title ?? undefined,
    ...(value.parentID ? { parentID: value.parentID } : {}),
    time: { created: value.time.created, updated: value.time.updated },
    ...(value.model ? { model: { id: value.model.id, providerID: value.model.providerID, ...(value.model.variant ? { variant: value.model.variant } : {}) } } : {}),
    ...(value.metadata ? { metadata: value.metadata } : {}),
    ...(value.revert ? { revert: { messageID: value.revert.messageID } } : {}),
  }
}

export function modelView(value: ModelInfo): Model {
  return {
    id: value.id, providerID: value.providerID, name: value.name,
    modelID: value.modelID, package: value.package, ...(value.canonical ? { canonical: value.canonical } : {}),
    limit: { context: value.limit.context, output: value.limit.output, ...(value.limit.input ? { input: value.limit.input } : {}) },
    variants: value.variants.map(({ id }) => ({ id })),
    // Keep the mode discriminator, never variant settings, headers or body.
    ...(value.variants.some(v => v.id === "persistent" && v.settings?.reasoningEffort === "disabled") ? { persistentVariant: true } : {}),
    ...(value.experimental?.defaultVariant ? { defaultVariant: value.experimental.defaultVariant } : {}),
  }
}

export function transcriptView(session: SessionInfo, messages: readonly SessionMessageInfo[], target = session.model, layout?: Pick<Policy, "sources">): Envelope[] {
  let saved: Set<string> | undefined
  const legacy = (id: string) => (saved ??= savedContextIDs(session, layout)).has(id)
  return messages.map((message) => {
    const base = { id: message.id, sessionID: session.id, agent: session.agent ?? "build", kind: message.type, sourceHash: hash(sourceMessage(message)), time: { created: message.time.created } }
    const model = session.model ?? { providerID: "", id: "" }
    const partBase = (index: string | number) => ({ id: `${message.id}:${index}`, messageID: message.id, sessionID: session.id })
    if (isTaskInput(message) && !(message.type === "synthetic" && message.metadata.source === "goal" && legacy(message.id))) return {
      info: { ...base, role: "user" as const, model: { providerID: model.providerID, modelID: model.id, variant: model.variant ?? undefined } },
      parts: message.type === "synthetic" ? [{ ...partBase("text"), type: "text" as const, text: message.text }] : [
        ...(message.text ? [{ ...partBase("text"), type: "text" as const, text: message.text }] : []),
        ...(message.files ?? []).map((file, index): Part => {
          const name = file.name ?? (file.source.type === "uri" ? file.source.uri : "inline attachment")
          if (file.mime === "text/plain" || file.mime === "application/x-directory") return {
            ...partBase(`file:${index}`), type: "text",
            text: [`[Attached ${file.mime === "text/plain" ? "file" : "directory"}: ${name}]`, file.description, Buffer.from(file.data, "base64").toString("utf8")].filter((value) => value !== undefined).join("\n"),
          }
          return { ...partBase(`file:${index}`), type: "file", mime: file.mime, filename: name, url: `data:${file.mime};base64,${file.data}` }
        }),
        ...(message.skills ?? []).flatMap((skill, index): Part[] => skill.text ? [{ ...partBase(`skill:${index}`), type: "context", category: "skill", text: skill.text }] : []),
      ],
    }
    if (message.type === "assistant") return {
      info: {
        ...base, role: "assistant" as const, agent: message.agent, providerID: message.model.providerID, modelID: message.model.id,
        ...(!session.model && message.model.variant && message.model.variant !== "default" ? { variant: message.model.variant } : {}),
        time: { created: message.time.created, completed: message.time.completed ?? undefined }, finish: message.finish ?? undefined,
        error: message.error ?? undefined, tokens: message.tokens ?? zero(), cost: message.cost ?? 0,
        ...(retainsReasoning(message) ? { retainReasoning: true as const } : {}),
        ...assistantVisibility(message, target),
      },
      parts: message.content.map((content, index): Part => {
        if (content.type !== "tool") {
          const metadata = content.native
          return { ...partBase(index), type: content.type, text: content.text, ...(metadata ? { metadata } : {}) }
        }
        const key = partBase(`tool:${content.id}`)
        const metadata = content.native
        const common = { ...key, type: "tool" as const, callID: content.id, tool: content.name, ...(metadata ? { metadata } : {}) }
        if (content.state.status === "streaming") return { ...common, state: { status: "pending", input: { partial: content.state.input } } }
        if (content.state.status === "running") return { ...common, state: { status: "running", input: content.state.input, metadata: content.state.metadata } }
        if (content.state.status === "error") return {
          ...common, state: {
            status: "error", input: content.state.input, error: [content.state.error.message, contentText(content.state.content ?? [])].filter(Boolean).join("\n\n"), metadata: content.state.metadata ?? {},
            attachments: (content.state.content ?? []).flatMap((item, index): FilePart[] => item.type === "file" ? [{ ...partBase(`result:${content.id}:${index}`), type: "file", url: item.uri, mime: item.mime, filename: item.name ?? undefined }] : []),
          },
        }
        const tool: ToolPart = {
          ...common, state: {
            status: "completed", input: content.state.input, output: contentText(content.state.content), metadata: content.state.metadata ?? {},
            time: { start: content.time.created, end: content.time.completed ?? content.time.created },
            attachments: content.state.content.flatMap((item, index): FilePart[] => item.type === "file" ? [{ ...partBase(`result:${content.id}:${index}`), type: "file", url: item.uri, mime: item.mime, filename: item.name ?? undefined }] : []),
          },
        }
        return tool
      }),
    }
    const text = message.type === "skill" || message.type === "system" || message.type === "synthetic" ? message.text
      : message.type === "shell" ? `[Shell ${message.command}]\n${message.output?.output ?? ""}`
      : message.type === "compaction" ? (message.status === "completed" ? `${message.summary}\n${typeof message.metadata?.recent === "string" ? message.metadata.recent : ""}` : `[Native compaction ${message.status}]`)
      : `[${message.type}]`
    // The host sends no checkpoint for a failed /compact. Keep its source
    // fingerprint for concurrency checks without locking the previous turn.
    const control = message.type === "compaction" && message.status === "failed" && !legacy(message.id)
    const kind = control || isPersistentReminder(message) ? "system" : message.type
    return {
      info: { ...base, kind, role: "assistant" as const, providerID: model.providerID, modelID: model.id, cost: 0, tokens: zero(), ...(message.type === "shell" ? { shell: { settled: message.status !== "running" && message.time.completed !== undefined, background: message.metadata?.background === true } } : {}) },
      parts: [{ ...partBase("context"), type: "context" as const, category: kind === "skill" || kind === "shell" || kind === "synthetic" ? kind : "system" as const, text }],
    }
  })
}

export function contentText(content: readonly ToolContent[]) {
  return content.flatMap((item) => item.type === "text" ? [item.text] : []).join("\n\n")
}
