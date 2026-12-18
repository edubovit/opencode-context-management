import { VERSION } from "./config.ts"
import { blockMessages, historyHash, serialize, type Block, type Policy } from "./context.ts"
import { distribution, type lastReportedUsage } from "./metrics.ts"
import { FALLBACK_BASIS, type TokenBasis } from "./tokens.ts"
import type { RuntimeCapture } from "./storage.ts"
import { effectiveMessages } from "./model.ts"

export function snapshot(sessionID: string, hostVersion: string, blocks: Block[], policy: Policy, runtime?: RuntimeCapture,
  tokenizer: TokenBasis = FALLBACK_BASIS, usage?: ReturnType<typeof lastReportedUsage>) {
  const messages = blockMessages(blocks)
  const fingerprint = historyHash(messages)
  return {
    schemaVersion: 9, pluginVersion: VERSION, hostVersion, sessionID, created: new Date().toISOString(),
    kind: "current-effective-context", stage: "effective normalized transcript, not canonical hook messages or a provider request",
    historyHash: fingerprint, policy, runtime: runtime ?? null, tokenizer, lastReportedUsage: usage ?? null,
    warnings: [
      "Local totals estimate retained encrypted reasoning from reported generation usage when available. Actual replay can differ. Content totals exclude provider framing and media.",
      ...(tokenizer.source === "fallback" ? ["No verified tokenizer mapping for this model; an explicit fallback encoding is being used."] : []),
      "Not an exact provider request. Later hooks, permission filtering and provider conversion can change context.",
      "Tool inventory is a hook-stage observation, not complete final/MCP schemas. Missing is not zero.",
      runtime ? "Runtime data is the latest observation; config/model/agent changes may make it stale." : "Runtime prompts and tool inventory unavailable: no capture found.",
      ...(runtime && runtime.historyHash !== fingerprint ? ["History differs from the last runtime capture."] : []),
      ...(runtime?.warnings ?? []),
    ],
    distribution: distribution(blocks, runtime, tokenizer),
    characterDistribution: distribution(blocks, runtime, tokenizer, "characters"),
    blocks: blocks.map(({ previous: _previous, pruning: _pruning, segments: _segments, ...visible }) => ({ ...visible, messages: effectiveMessages(visible.messages) })), text: serialize(messages),
  }
}
