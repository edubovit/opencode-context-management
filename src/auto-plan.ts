import { separateSyntheticInput, type Protection } from "./auto-protection.ts"
import type { Strategy } from "./auto-state.ts"
import type { Settings } from "./config.ts"
import { summaryRangeStart, type Block } from "./context.ts"
import { contentTokens } from "./metrics.ts"
import type { TokenBasis } from "./tokens.ts"

export type AutoMode = Exclude<Strategy, "MANUAL">
type Attempts = { ranges: ReadonlySet<string>; splits: ReadonlySet<string>; prefix: boolean }
type Split = { kind: "split"; block: Block; requested: number }
type Summary = { kind: "range" | "prefix"; blocks: Block[]; selected: Block[] }

export function perTurnRange(earlier: Block[], attempted: ReadonlySet<string>, minimum: number, basis: TokenBasis): Block[] | undefined {
  const step = perTurnSelection(earlier, attempted, minimum, basis)
  return step?.kind === "range" ? step.selected : undefined
}

function perTurnSelection(
  earlier: Block[], attempted: ReadonlySet<string>, minimum: number, basis: TokenBasis,
  split?: (block: Block, tokens: number) => Split | undefined,
): Split | { kind: "range"; selected: Block[] } | undefined {
  let selected: Block[] = []
  let total = 0
  for (const block of earlier) {
    if (block.kind !== "turn" || block.sourceIDs.some(id => attempted.has(id))) {
      selected = []
      total = 0
      continue
    }
    if (!selected.length && !summaryRangeStart([block])) continue
    const tokens = contentTokens(block.messages, basis)
    const partition = split?.(block, tokens)
    if (partition) return partition
    selected.push(block)
    total += tokens
    if (total > minimum) return { kind: "range", selected }
  }
}

// Only inspect the active turn for splitting after exhausting eligible earlier ranges.
export function nextCleanup(
  mode: AutoMode, replay: Block[], protection: Protection, attempts: Attempts,
  basis: TokenBasis, limits: Settings["autocompaction"],
): Split | Summary | undefined {
  const blocks = separateSyntheticInput(replay, protection.ids[0])
  const protectedIDs = new Set(protection.ids)
  const stop = blocks.findIndex(block => block.sourceIDs.some(id => protectedIDs.has(id)))
  if (stop < 0) throw new Error("Protected active turn is no longer present; abort this run")
  const earlier = blocks.slice(0, stop)
  if (mode === "AUTO_PER_TURN") {
    // A summary may end at a closed answer, but a partition must take the entire replay block.
    const partial = blocks !== replay ? earlier.at(-1) : undefined
    const split = (block: Block, size?: number): Split | undefined => {
      if (block === partial || block.kind !== "turn" || block.sourceIDs.some(id => attempts.ranges.has(id) || attempts.splits.has(id))) return
      const tokens = size ?? contentTokens(block.messages, basis)
      if (tokens > limits.splitThresholdTokens)
        return { kind: "split", block, requested: Math.max(2, Math.ceil(tokens / limits.maxSubturnTokens)) }
    }
    const step = perTurnSelection(earlier, attempts.ranges, limits.minRangeTokens, basis, split)
    if (step?.kind === "split") return step
    if (step) return { ...step, blocks }
    for (const block of blocks.slice(stop)) {
      if (!block.sourceIDs.every(id => protection.activeIDs.has(id))) continue
      const partition = split(block)
      if (partition) return partition
    }
  }
  if (!attempts.prefix && earlier.length) return { kind: "prefix", blocks, selected: earlier }
}
