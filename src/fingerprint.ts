import { createHash } from "node:crypto"
import type { Envelope } from "./model.ts"

export function sameIDs(left: readonly string[], right: readonly string[]) {
  return left.length === right.length && left.every((id, index) => id === right[index])
}

function canonical(value: unknown) {
  return JSON.stringify(value, (_key, item) => item && typeof item === "object" && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : item) ?? "null"
}

export function hash(value: unknown) {
  return createHash("sha256").update(canonical(value)).digest("hex")
}

// Keep the JSON array open. Only the snapshot for a requested prefix gets
// the closing bracket, so advancing never serializes earlier messages again.
export function arrayPrefixes<T>(messages: readonly T[], entry: (message: T) => unknown) {
  let state = createHash("sha256").update("[")
  let index = 0
  return (length: number) => {
    if (!Number.isInteger(length) || length < 0 || length > messages.length) throw new RangeError("Invalid prefix length")
    if (length < index) {
      state = createHash("sha256").update("[")
      index = 0
    }
    for (; index < length; index++) {
      if (index) state.update(",")
      state.update(canonical(entry(messages[index])))
    }
    return { length, hash: state.copy().update("]").digest("hex") }
  }
}

function historyEntry({ info, parts }: Envelope) {
  return {
    id: info.id, role: info.role,
    parts: parts.map((part) => part.type === "tool" ? { ...part, nativeVersion: 2 } : part),
    ...(info.sourceHash ? { sourceHash: info.sourceHash } : {}),
  }
}

export function historyHash(messages: Envelope[]) {
  // Keep the one-shot path for individual messages and short selections.
  if (messages.length < 32) return hash(messages.map(historyEntry))
  return arrayPrefixes(messages, historyEntry)(messages.length).hash
}
