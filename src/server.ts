import { Plugin } from "@opencode/plugin/effect"
import { fromPromise } from "@opencode/plugin/promise/adapter"
import { Effect } from "effect"
import { Autocompaction } from "./autocompaction.ts"
import type { AutoWarning } from "./auto-state.ts"
import { AGENT, EDIT_AGENT, settings, type Settings } from "./config.ts"
import { pluginHost, type PluginContext } from "./host.ts"
import { withHistoryContext } from "./host-runtime.ts"
import { atLeast26 } from "./host-version.ts"
import { requestHooks } from "./request-hook.ts"
import { errorMessage } from "./rpc.ts"
import { registerControl, type LiveProgress } from "./server-rpc.ts"
import { Storage } from "./storage.ts"
import { SUMMARIZER_SYSTEM, SUMMARY_EDIT_SYSTEM } from "./summarize.ts"
import { updateProgress } from "./summary-progress.ts"
import { spills, spillPreview } from "./text.ts"

export async function setupServer(
  ctx: PluginContext,
  store = new Storage(ctx.location.directory),
  logWarning: (warning: AutoWarning) => void | Promise<void> = warning => { console.warn("Context manager last resort:", JSON.stringify(warning)) },
) {
  const config = settings(ctx.options)
  const stop = new AbortController()
  const adapter = pluginHost(ctx)
  const progress: LiveProgress = new Map()
  const cleanups = new Set<Promise<unknown>>()
  const auto = new Autocompaction(adapter.host, config, store, async warning => {
    await logWarning(warning)
    await rpc.events.emit("warning", warning)
  })
  const rpc = await registerControl(ctx, adapter, auto, config, store, progress, stop.signal)
  const requests = requestHooks(ctx, adapter, auto, config, store)
  await ctx.agent.transform(agents => {
    for (const [id, system] of [[AGENT, SUMMARIZER_SYSTEM], [EDIT_AGENT, SUMMARY_EDIT_SYSTEM]]) agents.update(id, agent => {
      agent.description = "Internal context-manager helper"
      agent.mode = "subagent"
      agent.hidden = true
      agent.system = system
      agent.permissions = [{ action: "*", resource: "*", effect: "deny" }]
      delete agent.steps
    })
  })
  await ctx.session.hook("context", requests.primary)
  await ctx.session.hook("generate", requests.generate)
  await ctx.session.hook("compaction", () => {
    throw new Error("Context manager owns compaction. Set compaction.auto to false and use /context-manager, not native /compact.")
  })
  await ctx.session.hook("fork", async ({ sessionID }) => {
    try { await adapter.nativeSession(sessionID) }
    catch (error) { if (!stop.signal.aborted) console.error("Context manager fork initialization:", errorMessage(error)) }
  })
  // Since 2.6.4 the runner keeps both ends and saves the full text after
  // nested calls have returned. Avoid reading the whole session per tool,
  // and let the user's native tool_output limits take effect.
  if (ctx.options.spill !== undefined || !atLeast26(ctx.app.version, 4))
    await registerSpill(ctx, store, config.spill, stop.signal)
  await store.cleanupOutputs()

  async function listen() {
    for await (const event of ctx.event.subscribe({ signal: stop.signal })) {
      if (stop.signal.aborted) return
      switch (event.type) {
        case "session.text.delta":
        case "session.reasoning.delta":
        case "session.text.ended":
        case "session.reasoning.ended": {
          const live = progress.get(event.data.sessionID)
          if (!live) break
          const { assistantMessageID, ordinal } = event.data
          const kind = event.type.startsWith("session.text.") ? "text" : "reasoning"
          const text = "delta" in event.data ? event.data.delta : event.data.text
          updateProgress(live.parts, assistantMessageID, kind, ordinal, text, live.tokenizer, "text" in event.data)
          break
        }
        case "session.execution.interrupted":
        case "session.execution.failed":
        case "session.execution.succeeded":
          auto.cancel(event.data.sessionID, event.created)
          break
        case "session.moved":
        case "session.deleted": {
          const { sessionID } = event.data
          auto.cancel(sessionID)
          // Revoke ownership now. Slow removals must not hold up the next Stop.
          const cleanup = event.type === "session.moved" ? adapter.moved(sessionID) : adapter.deleted(sessionID)
          cleanups.add(cleanup)
          void cleanup.catch(error => console.error("Context manager helper cleanup:", errorMessage(error))).finally(() => cleanups.delete(cleanup))
          for (const [id, live] of progress) if (id === sessionID || live.owner === sessionID) progress.delete(id)
          break
        }
      }
    }
    if (!stop.signal.aborted) throw new Error("Subscription ended")
  }

  let closing: Promise<void> | undefined
  function revoke() {
    if (closing) return closing
    auto.close()
    stop.abort(new Error("Context manager was unloaded; reopen the inspector"))
    progress.clear()
    // Cancel pending helper admissions and native writes before awaiting any
    // cleanup, including when the subscription ends without an unload callback.
    closing = adapter.close()
    return closing
  }
  const listening = listen().catch(error => {
    if (stop.signal.aborted) return
    const cleanup = revoke()
    console.error("Context manager event stream stopped; reload required:", errorMessage(error))
    return cleanup.catch(error => console.error("Context manager helper cleanup:", errorMessage(error)))
  })
  return async () => {
    const cleanup = revoke()
    await Promise.all([listening, requests.drain(), Promise.allSettled(cleanups), cleanup])
  }
}

function registerSpill(ctx: PluginContext, store: Storage, limits: Settings["spill"], signal: AbortSignal) {
  return ctx.tool.hook("execute.after", async event => {
    if (event.status !== "completed" || event.result.metadata?.truncated === true) return
    const { content, output, metadata } = event.result
    const parts = typeof content === "string" ? [{ type: "text" as const, text: content }] : content ?? []
    const texts = parts.filter(part => part.type === "text")
    if (!texts.length) return
    // The host can synthesize content from structured output. Leave that conversion to it.
    if (output !== undefined && parts.length === 1) {
      try { if (texts[0].text === (typeof output === "string" ? output : JSON.stringify(output) ?? String(output))) return }
      catch { return }
    }
    const text = texts.map(part => part.text).join("\n\n")
    const spill = spills(text, limits)
    if (!spill && metadata?.truncated === false) return
    // A nested tool call returns an intermediate value, not conversation output.
    const native = await ctx.session.context({ sessionID: event.sessionID }, { signal }).catch(() => [])
    const owner = native.find(message => message.id === event.messageID)
    if (owner?.type !== "assistant" || !owner.content.some(part =>
      part.type === "tool" && part.id === event.id && !part.executed && part.state.status === "running")) return
    if (!spill) {
      event.result = { ...event.result, metadata: { ...metadata, truncated: false } }
      return
    }
    const outputPath = await store.spill(text)
    const preview = spillPreview(text, limits, outputPath)
    const first = parts.indexOf(texts[0])
    event.result = {
      ...event.result,
      content: parts.map((part, index) => index === first ? { ...part, text: preview } : part)
        .filter((part, index) => index === first || part.type !== "text"),
      metadata: { ...metadata, truncated: true, outputPath },
    }
  })
}

export default Plugin.define({
  id: "context-manager",
  effect: ctx => Effect.gen(function* () {
    const runtime = yield* Effect.context()
    yield* fromPromise({
      id: "context-manager",
      setup: context => setupServer(context, undefined, warning => Effect.runPromiseWith(runtime)(Effect.logWarning("Context manager last resort:", warning))),
    }).effect(withHistoryContext(ctx))
  }),
})
