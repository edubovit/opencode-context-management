import type { Settings } from "./config.ts"
import type { ToolPart } from "./model.ts"
import { TOKENIZER_LIBRARIES, tokenCount, tokenEdges, type Encoding, type TokenBasis, type TokenizerLibrary } from "./tokens.ts"

export type PruneRule = { threshold: number; head: number; tail: number; unit: "tokens"; encoding: Encoding; library: TokenizerLibrary }

export function bindPruneRule(rule: Settings["prune"], basis: TokenBasis): PruneRule {
  return { ...rule, unit: "tokens", encoding: basis.encoding, library: basis.library }
}

export function chars(value: string) {
  let count = 0
  let index = 0
  while (index < value.length) {
    index += value.codePointAt(index)! > 0xffff ? 2 : 1
    count++
  }
  return count
}

export function pruneText(value: string, rule: PruneRule, outputPath?: string) {
  if (rule.unit !== "tokens" || !TOKENIZER_LIBRARIES.includes(rule.library)) throw new Error("Saved token pruning rule is unsupported")
  const original = tokenCount(value, rule.encoding, rule.library)
  if (original <= rule.threshold) return value
  const ends = tokenEdges(value, rule.head, rule.tail, rule.encoding, rule.library)
  if (!ends.separated) return value
  const result = [
    ends.head,
    `[Context manager: middle omitted from tool output; original ${original} tokens (${rule.encoding}).]`,
    ends.tail,
    outputPath ? `[Full output: ${outputPath}]` : "",
  ].filter(Boolean).join("\n\n")
  return tokenCount(result, rule.encoding, rule.library) < original ? result : value
}

export function toolText(part: ToolPart) {
  if (part.state.status === "completed") return part.state.output
  if (part.state.status === "error") return part.state.error
  return `[${part.state.status}]`
}

export function spills(value: string, limits: Settings["spill"]) {
  if (value.length > limits.maxBytes || Buffer.byteLength(value, "utf8") > limits.maxBytes) return true
  let start = 0
  for (let line = 0; line < limits.maxLines; line++) {
    const newline = value.indexOf("\n", start)
    if (newline < 0) return false
    start = newline + 1
  }
  return true
}

export function spillPreview(value: string, limits: Settings["spill"], outputPath: string) {
  const headLines = Math.floor(limits.maxLines * limits.headShare)
  const headBytes = Math.floor(limits.maxBytes * limits.headShare)
  const head = endBudget(value, headLines, headBytes, false)
  const tail = endBudget(value, limits.maxLines - headLines, limits.maxBytes - headBytes, true)
  return [
    head,
    `[Context manager: middle omitted; full output has ${chars(value)} characters.]`,
    tail,
    `[Full output: ${outputPath}]`,
  ].filter(Boolean).join("\n\n")
}

function endBudget(value: string, lines: number, bytes: number, tail: boolean) {
  let units = 0
  while (lines > 0 && bytes > 0 && units < value.length) {
    let index = tail ? value.length - units - 1 : units
    if (tail && index > 0 && value.codePointAt(index - 1)! > 0xffff) index--
    if (value[index] === "\n" && --lines === 0) break
    const point = value.codePointAt(index)!
    bytes -= utf8Bytes(point)
    if (bytes < 0) break
    units += point > 0xffff ? 2 : 1
  }
  return tail ? value.slice(value.length - units) : value.slice(0, units)
}

function utf8Bytes(point: number) {
  if (point < 0x80) return 1
  if (point < 0x800) return 2
  return point <= 0xffff ? 3 : 4
}
