/** @jsxImportSource @opentui/solid */
import { onCleanup, onMount } from "solid-js"
import type { BatchEntry, SummaryBatch } from "./batch.ts"
import { rangeLabel } from "./status.ts"
import { tokenBasis, tokenCount } from "./tokens.ts"
import type { InspectorUI } from "./ui.ts"

export function BatchProgress(props: {
  api: InspectorUI; batch: SummaryBatch; entries: BatchEntry[]; turns: ReadonlyMap<string, number>
  focused: boolean; changed(): void
}) {
  onMount(() => {
    let closed = false
    const timer = setInterval(() => {
      if (!props.entries.some(entry => entry.status === "running")) return
      props.changed()
      void props.batch.pollProgress().then(() => { if (!closed) props.changed() })
    }, 1000)
    onCleanup(() => { closed = true; clearInterval(timer) })
  })

  function detail(entry: BatchEntry) {
    if (entry.status === "ready" && entry.draft) {
      const { model, operation } = entry.draft
      const helper = props.batch.snapshot?.models.find(item => item.providerID === model.providerID && item.id === model.modelID)
      const basis = tokenBasis(model, helper, entry.worker.config.tokenizer)
      return `≈${tokenCount(operation.summary!, basis.encoding, basis.library).toLocaleString()} tokens`
    }
    if (entry.status !== "running") return
    if (entry.progressUnavailable) return "Progress unavailable"
    const progress = entry.progress
    if (!progress || (!progress.output && !progress.reasoning)) return "Waiting for output"
    const prompts = progress.requests > 1 ? ` · ${progress.requests} prompts` : ""
    return `≈${progress.output.toLocaleString()} output · ≈${progress.reasoning.toLocaleString()} reasoning tokens${prompts}`
  }
  function status(entry: BatchEntry) {
    const heading = [rangeLabel(entry.ids, props.turns), entry.status]
    if (entry.status === "running" && entry.review) heading.push(`revising: ${entry.review}`)
    if (entry.started !== undefined) {
      const seconds = Math.floor(((entry.finished ?? Date.now()) - entry.started) / 1000)
      heading.push(`${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`)
    }
    return [heading.join(" · "), detail(entry), entry.error].filter(Boolean).join("\n")
  }
  const ready = () => props.entries.filter(entry => entry.status === "ready").length
  return <>
    <text height={1} fg={props.api.theme.text.base}>{`Compacting · ${ready()}/${props.entries.length} ready`}</text>
    <scrollbox flexGrow={1} minHeight={0} focused={props.focused}>
      <text id="cm-batch-status">{props.entries.map(status).join("\n\n")}</text>
    </scrollbox>
  </>
}
