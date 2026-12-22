import { applySummary } from "../test/fixtures.ts"
import { isSessionNotFoundError } from "@opencode/client"
import assert from "node:assert/strict"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { Controller } from "../src/controller.ts"
import { SummaryBatch } from "../src/batch.ts"
import { SummaryEditor } from "../src/summary-editor.ts"
import { remoteHost } from "../src/control.ts"
import { settings, KEY, VERSION } from "../src/config.ts"
import { POLICY_VERSION } from "../src/ledger.ts"
import { fixture } from "./host-fixture.ts"
import { atLeast26 } from "../src/host-version.ts"
import { ContextManager } from "../src/rpc.ts"
import { verifyInspector } from "./host-tui.ts"
import { SUMMARIZER_SYSTEM } from "../src/summarize.ts"

const arguments_ = process.argv.slice(2).filter((value) => !value.startsWith("--"))
const test = await fixture(arguments_[0], arguments_[1])
const checks: string[] = []
const sessions: string[] = []
let passed = false
const make = async () => {
  const session = await test.client.session.create({ location: { directory: test.project }, model: { providerID: "fixture", id: "fixture" }, title: "Context manager production smoke", metadata: { unrelated: "keep" } })
  sessions.push(session.id)
  const remote = remoteHost(test.client, session.id)
  const loaded = await remote.load()
  assert.equal(loaded.version, VERSION)
  await remote.host.auto!.command(session.id, { action: "strategy", strategy: "MANUAL" })
  return new Controller(remote.host, session.id, settings(loaded.settings), remote.artifacts)
}
const send = async (controller: Controller, text: string) => {
  await test.client.session.prompt({ sessionID: controller.sessionID, text })
  await test.client.experimental.session.wait({ sessionID: controller.sessionID })
  const info = await test.client.session.get({ sessionID: controller.sessionID })
  assert.equal(info.outcome, "succeeded", JSON.stringify(await test.client.session.context({ sessionID: controller.sessionID })))
}
const waitForPlugin = async (directory: string) => {
  const plugin = await test.waitForPlugin("context-manager", directory)
  assert.ok(plugin.features.tui, "The active plugin must expose its terminal entrypoint")
}
try {
  await waitForPlugin(test.project)
  checks.push("production V2 server and automatic TUI discovery")
  const guard = await make()
  await send(guard, "Nonempty context for manual native compaction")
  const guarded = { sessionID: guard.sessionID }
  const guardSource = await test.client.session.context(guarded)
  const guardCalls = test.requests.length
  const admitted = await test.client.session.compact(guarded)
  assert.equal(admitted.type, "compaction")
  await test.client.experimental.session.wait(guarded, { signal: AbortSignal.timeout(45000) })
  const afterGuard = await test.client.session.context(guarded)
  const attempts = afterGuard.filter(message => message.type === "compaction")
  assert.equal(attempts.length, 1)
  const [attempt] = attempts
  assert.ok(attempt.id === admitted.id && attempt.reason === "manual" && attempt.status === "failed")
  assert.match(attempt.error.message, /Context manager owns compaction/)
  assert.deepEqual(afterGuard.slice(0, guardSource.length), guardSource)
  assert.equal(test.requests.length, guardCalls)
  const beforeFailed = (await guard.load()).blocks
  assert.equal(beforeFailed.length, 1)
  assert.ok(!beforeFailed[0].sourceIDs.includes(attempt.id))
  await guard.deleteRanges([beforeFailed[0].sourceIDs])
  await test.client.session.generate({ ...guarded, prompt: "Check after refused compaction" })
  assert.doesNotMatch(JSON.stringify(test.requests.at(-1)?.messages), /Nonempty context for manual native compaction/)
  await guard.restoreRanges([beforeFailed[0].sourceIDs])
  await test.client.session.generate({ ...guarded, prompt: "Check restoration after refused compaction" })
  assert.match(JSON.stringify(test.requests.at(-1)?.messages), /Nonempty context for manual native compaction/)
  assert.deepEqual(await test.client.session.context(guarded), afterGuard)
  await guard.dispose()
  checks.push("manual native compact fails without dispatch or a checkpoint; the preceding turn remains editable and restorable")
  for (const options of [{ reasoning: true }, { reasoning: false, tools: "large" as const }, { reasoning: true, tools: "large" as const }, { reasoning: false, tools: "all" as const }, { reasoning: true, tools: "all" as const }, { reasoning: true, tools: "delete" as const }]) {
    const controller = await make()
    await send(controller, "ROOT_FACT EXERCISE_TOOL")
    await test.client.session.shell({ sessionID: controller.sessionID, command: "printf 'BACKGROUND_SHELL_RESULT'" })
    await send(controller, "Deliver the background shell completion before editing")
    const original = await test.client.session.context({ sessionID: controller.sessionID })
    const shell = original.find((message) => message.type === "shell")!
    assert.equal(shell.metadata?.background, true)
    assert.ok(original.some((message) => message.type === "synthetic" && message.text.includes("BACKGROUND_SHELL_RESULT")))
    const loaded = await controller.load()
    assert.ok(loaded.blocks[0].sourceIDs.includes(shell.id))
    assert.ok(loaded.runtime?.tools?.some((tool) => tool.id === "fixture_tool"))
    assert.ok(JSON.stringify(loaded.raw).includes("HEAD_FIXTURE") && JSON.stringify(loaded.raw).includes("TAIL_FIXTURE"))
    await controller.prune(loaded.blocks[0].sourceIDs, options)
    assert.equal((await controller.load()).policy.version, POLICY_VERSION)
    await send(controller, "Immediate next request after context edit")
    const request = JSON.stringify(test.requests.at(-1)?.messages)
    assert.ok(request.includes("BACKGROUND_SHELL_RESULT"))
    assert.equal((request.match(/The following shell command was executed by the user/g) ?? []).length, 1)
    assert.ok(!request.includes("\\n\\nCommand:"))
    assert.equal(request.includes("REASONING_FIXTURE"), !options.reasoning)
    if (options.tools === "large") assert.match(request, /HEAD_FIXTURE[\s\S]*middle omitted[\s\S]*TAIL_FIXTURE/)
    if (options.tools === "all") { assert.match(request, /Tool output pruned/); assert.ok(!request.includes("HEAD_FIXTURE")) }
    if (options.tools === "delete") { assert.ok(!request.includes("HEAD_FIXTURE")); assert.ok(!request.includes("call_fixture")) }
    const stored = await test.client.session.context({ sessionID: controller.sessionID })
    assert.deepEqual(stored.filter((message) => original.some((before) => before.id === message.id)), original)
    assert.equal((await test.client.session.get({ sessionID: controller.sessionID })).metadata?.unrelated, "keep")
    checks.push(`actual RPC/controller ${JSON.stringify(options)} with omitted background shell; unchanged stored transcript`)
    const requestsBeforeRestore = test.requests.length
    await controller.restoreRanges([loaded.blocks[0].sourceIDs])
    assert.equal(test.requests.length, requestsBeforeRestore, "Pruning restoration must not invoke a model")
    assert.deepEqual((await controller.load()).blocks[0].messages, loaded.blocks[0].messages)
    await send(controller, "Immediate next same-model request after restoring pruning")
    const restoredRequest = JSON.stringify(test.requests.at(-1)?.messages)
    assert.ok(restoredRequest.includes("REASONING_FIXTURE") && restoredRequest.includes("HEAD_FIXTURE") && restoredRequest.includes("TAIL_FIXTURE"))
    assert.ok(restoredRequest.includes("call_fixture") && restoredRequest.includes("BACKGROUND_SHELL_RESULT"))
    assert.ok(!restoredRequest.includes("Tool output pruned") && !restoredRequest.includes("middle omitted from tool output"))
    checks.push(`one-layer restoration ${JSON.stringify(options)}; original content and calls on the next request`)
  }
  const interrupted = await make()
  test.respond(() => ({ tool: { name: "fixture_wait", input: {}, reasoning: "INTERRUPTED_PREFIX_FIXTURE" } }))
  await test.client.session.prompt({ sessionID: interrupted.sessionID, text: "Synthetic failed reasoning attempt" })
  await test.until(async () => (await test.client.session.context({ sessionID: interrupted.sessionID })).some((message) => message.type === "assistant" && message.content.some((part) => part.type === "tool" && part.state.status === "running")), "reasoning-bearing attempt awaiting interruption")
  await test.client.session.interrupt({ sessionID: interrupted.sessionID, resume: false })
  await test.client.experimental.session.wait({ sessionID: interrupted.sessionID })
  let retriedTool = false
  test.respond(() => {
    if (retriedTool) return undefined
    retriedTool = true
    return { tool: { name: "fixture_tool", input: {} } }
  })
  await send(interrupted, "Successful later turn EXERCISE_TOOL")
  test.respond(() => undefined)
  const retryView = await interrupted.load()
  assert.ok(retryView.raw.some((message) => message.info.role === "assistant" && message.info.retainReasoning))
  const markers = (texts: string[]) => texts.filter(text => ["INTERRUPTED_PREFIX_FIXTURE", "REASONING_FIXTURE"].includes(text))
  assert.deepEqual(markers(retryView.raw.flatMap(message => message.parts.flatMap(part => part.type === "reasoning" ? [part.text] : []))), ["INTERRUPTED_PREFIX_FIXTURE", "REASONING_FIXTURE"])
  const retrySource = await test.client.session.context({ sessionID: interrupted.sessionID })
  const wireReasoning = () => JSON.stringify(test.requests.at(-1)!.messages).match(/INTERRUPTED_PREFIX_FIXTURE|REASONING_FIXTURE/g) ?? []
  assert.deepEqual(wireReasoning(), ["INTERRUPTED_PREFIX_FIXTURE", "REASONING_FIXTURE"], "The host replays reasoning before the interrupted tool and the later successful tool")
  const retryIDs = retryView.blocks.flatMap((block) => block.sourceIDs)
  const beforePruning = test.requests.length
  await interrupted.prune(retryIDs, { reasoning: true, tools: "all" })
  assert.equal(test.requests.length, beforePruning)
  assert.ok((await interrupted.load()).blocks.every((block) => block.reasonPruned))
  await send(interrupted, "Check retained failed reasoning and pruned successful reasoning")
  const retainedWire = test.requests.at(-1)!.messages
  assert.deepEqual(wireReasoning(), ["INTERRUPTED_PREFIX_FIXTURE"], "Pruning removes only the successful reasoning, not the protected interrupted prefix")
  assert.doesNotMatch(JSON.stringify(retainedWire), /HEAD_FIXTURE/)
  assert.deepEqual((await test.client.session.context({ sessionID: interrupted.sessionID })).filter((message) => retrySource.some((original) => original.id === message.id)), retrySource)
  await interrupted.restoreRanges([retryIDs])
  await send(interrupted, "Check restored successful reasoning")
  assert.deepEqual(wireReasoning(), ["INTERRUPTED_PREFIX_FIXTURE", "REASONING_FIXTURE"])
  await interrupted.dispose()
  checks.push("safe reasoning/tool outputs prune without changing host-visible failed-attempt content; next same-model request and restoration preserve native history")
  let deleting = await make()
  await send(deleting, "DELETE_SOURCE_FACT EXERCISE_TOOL")
  await send(deleting, "DELETE_SUMMARY_SOURCE")
  await send(deleting, "KEEP_UNSELECTED_FACT")
  let deletionView = await deleting.load()
  await deleting.prune(deletionView.blocks[0].sourceIDs, { reasoning: true, tools: "all" })
  const savedSummary = await deleting.summarize("brief", deletionView.blocks[1].sourceIDs)
  await applySummary(deleting, savedSummary, "SAVED_DELETE_SUMMARY")
  deletionView = await deleting.load()
  const priorDeletedRange = deletionView.blocks.slice(0, 2)
  const deletionIDs = priorDeletedRange.flatMap((block) => block.sourceIDs)
  const deletionSource = await test.client.session.context({ sessionID: deleting.sessionID })
  const deletionCalls = test.requests.length
  await deleting.deleteRanges([deletionIDs])
  assert.equal(test.requests.length, deletionCalls)
  assert.equal((await deleting.load()).blocks[0].kind, "deleted")
  assert.deepEqual((await deleting.load()).blocks[0].messages, [])
  assert.deepEqual(await test.client.session.context({ sessionID: deleting.sessionID }), deletionSource)
  await send(deleting, "CHECK_AFTER_RANGE_REMOVAL")
  let deletionWire = JSON.stringify(test.requests.at(-1)?.messages)
  assert.doesNotMatch(deletionWire, /DELETE_SOURCE_FACT|DELETE_SUMMARY_SOURCE|SAVED_DELETE_SUMMARY|call_fixture|HEAD_FIXTURE|REASONING_FIXTURE|DELETED/)
  assert.match(deletionWire, /KEEP_UNSELECTED_FACT/)
  checks.push("range deletion removes prompts, summaries and complete tool pairs on the next request; no helper or transcript mutation")
  await deleting.dispose()
  await test.restart()
  const deletionRemote = remoteHost(test.client, deleting.sessionID)
  deleting = new Controller(deletionRemote.host, deleting.sessionID, deleting.config, deletionRemote.artifacts)
  await test.until(async () => { try { return (await deleting.load()).blocks[0].kind === "deleted" } catch { return false } }, "deleted range after restart")
  const deletionRestoreCalls = test.requests.length
  await deleting.restoreRanges([deletionIDs])
  assert.equal(test.requests.length, deletionRestoreCalls)
  assert.deepEqual((await deleting.load()).blocks.slice(0, 2), priorDeletedRange)
  await send(deleting, "CHECK_RESTORED_RANGE")
  deletionWire = JSON.stringify(test.requests.at(-1)?.messages)
  assert.match(deletionWire, /DELETE_SOURCE_FACT/)
  assert.match(deletionWire, /SAVED_DELETE_SUMMARY/)
  assert.match(deletionWire, /Tool output pruned/)
  assert.doesNotMatch(deletionWire, /HEAD_FIXTURE|REASONING_FIXTURE|DELETE_SUMMARY_SOURCE/)
  const innerRestore = await deleting.prepareRestore(priorDeletedRange.map((block) => block.sourceIDs))
  await deleting.applyOperations(innerRestore.operations, innerRestore)
  await send(deleting, "CHECK_INNER_RESTORATION")
  deletionWire = JSON.stringify(test.requests.at(-1)?.messages)
  assert.match(deletionWire, /HEAD_FIXTURE/)
  assert.match(deletionWire, /REASONING_FIXTURE/)
  assert.match(deletionWire, /DELETE_SUMMARY_SOURCE/)
  assert.equal((await test.client.session.get({ sessionID: deleting.sessionID })).metadata?.unrelated, "keep")
  checks.push("deleted range survives restart and expands to prior summary/pruning, then those layers restore independently")
  await deleting.dispose()

  const controller = await make()
  await send(controller, "ROOT_FACT " + "Selected information. ".repeat(400) + " EXERCISE_TOOL")
  await send(controller, "SECOND_FACT " + "Independent information. ".repeat(400))
  await send(controller, "THIRD_FACT " + "More independent information. ".repeat(400))
  let loaded = await controller.load()
  await controller.prune(loaded.blocks[0].sourceIDs)
  loaded = await controller.load()
  const before = structuredClone(loaded.blocks[0])
  if (!/^2\.(4\.|5\.0$)/.test(test.hostVersion)) {
    const start = test.calls.length
    test.respond(() => ({ text: "PARTIAL_DRAFT", refusal: "STRUCTURED_REFUSAL", finish: "stop" }))
    await assert.rejects(controller.summarize("brief", before.sourceIDs), /content-filter|blocked the response/i)
    test.respond(() => undefined)
    assert.equal(test.calls.length, start + 1)
    const refused = test.calls[start].scope.sessionID
    assert.notEqual(refused, controller.sessionID)
    await assert.rejects(test.client.session.get({ sessionID: refused }), isSessionNotFoundError)
    assert.deepEqual((await controller.load()).policy, loaded.policy)
    checks.push("structured refusal despite stop rejects the entire draft, removes the helper and leaves owner policy intact")
  }
  const startSummary = test.calls.length
  const draft = await controller.summarize("compact", loaded.blocks[0].sourceIDs)
  assert.ok(draft.attempts >= 1 && draft.attempts <= 2)
  const helpers = test.calls.slice(startSummary)
  assert.equal(helpers.length, draft.attempts)
  for (const { wire } of helpers) {
    assert.equal(wire.messages.filter(message => message.role === "system" && message.content === SUMMARIZER_SYSTEM).length, 1)
    assert.ok(wire.messages.filter(message => message.role === "user").every(message => !String(message.content).includes(SUMMARIZER_SYSTEM)))
  }
  await applySummary(controller, draft)
  await send(controller, "Observe compact summary now")
  assert.match(JSON.stringify(test.requests.at(-1)?.messages), /Summary of earlier conversation/)
  assert.doesNotMatch(JSON.stringify(test.requests.at(-1)?.messages), /approved summary/)
  assert.match(JSON.stringify(test.requests.at(-1)?.messages), /Context manager compact summary/)
  assert.doesNotMatch(JSON.stringify(test.requests.at(-1)?.messages), /PARTIAL_DRAFT|STRUCTURED_REFUSAL/)
  const summary = (await controller.load()).blocks[0]
  const view = await controller.summary(summary.summaryID!)
  await controller.editSummary(view, "MANUAL_KEEP ROOT_FACT")
  await send(controller, "Observe edited summary now")
  assert.match(JSON.stringify(test.requests.at(-1)?.messages), /MANUAL_KEEP/)
  await controller.restoreRanges([summary.sourceIDs])
  assert.deepEqual((await controller.load()).blocks[0], before)
  await send(controller, "Observe expanded previously pruned context")
  assert.match(JSON.stringify(test.requests.at(-1)?.messages), /middle omitted/)
  checks.push("summary, revision, exact expansion with prior pruning; immediate provider requests")

  loaded = await controller.load()
  const batch = new SummaryBatch(controller)
  await batch.start("brief", [loaded.blocks[0].sourceIDs, loaded.blocks[2].sourceIDs])
  const batchStart = test.requests.length
  const barrier = test.parallel(2)
  await batch.generate()
  assert.ok(batch.ready, JSON.stringify(batch.entries.map((entry) => entry.error)))
  assert.equal(barrier.count(), 2)
  for (const request of test.requests.slice(batchStart)) {
    const text = JSON.stringify(request.messages)
    for (const fact of ["ROOT_FACT", "SECOND_FACT", "THIRD_FACT"]) assert.ok(text.includes(fact))
    assert.ok(!text.includes("Retained selected facts:"), "A sibling summary leaked into an initial frozen request")
  }
  barrier.release()
  const revision = (await controller.load()).policy.revision
  await batch.apply()
  assert.equal((await controller.load()).policy.revision, revision + 2)
  checks.push("parallel helpers see frozen background; complete batch applies")
  await send(controller, "Observe parallel summaries")
  assert.equal((JSON.stringify(test.requests.at(-1)?.messages).match(/Context manager brief summary/g) ?? []).length, 2)
  const editor = new SummaryEditor(controller, await controller.summary((await controller.load()).blocks[0].summaryID!))
  const count = test.requests.length
  await editor.request("Clarify this saved summary", { providerID: "fixture", modelID: "fixture" })
  assert.equal(editor.draft, "EDIT_ONE: clarified saved summary")
  const editing = JSON.stringify(test.requests[count])
  assert.ok(!editing.includes("SECOND_FACT") && !editing.includes("EXERCISE_TOOL"))
  await editor.request("Correct the proposal", { providerID: "fixture", modelID: "fixture", variant: "high" })
  await editor.apply()
  assert.match((await controller.load()).blocks[0].messages.map((message) => JSON.stringify(message.parts)).join(""), /EDIT_TWO/)
  await editor.dispose()
  checks.push("summary-only editing, continued proposal, variant switch, explicit apply")
  const dump = JSON.parse(await readFile(await controller.dump(test.hostVersion), "utf8"))
  assert.equal(dump.pluginVersion, VERSION)
  assert.equal(dump.hostVersion, test.hostVersion)
  assert.equal(dump.schemaVersion, 9)
  assert.ok(!JSON.stringify(dump.blocks).includes('"previous"'))
  assert.ok(!JSON.stringify(dump.blocks).includes('"pruning"'))
  checks.push("server-owned effective export excludes expansion layers")

  for (const strategy of ["MANUAL", "AUTO_PER_TURN", "AUTO_SESSION"] as const) {
    const auto = await make()
    await send(auto, "EARLIER_ROOT " + "Useful previous facts. ".repeat(4500))
    await send(auto, "EARLIER_SECOND " + "Other previous facts. ".repeat(1000))
    await auto.host.auto!.command(auto.sessionID, { action: "strategy", strategy })
    await test.client.session.switchModel({ sessionID: auto.sessionID, model: { providerID: "fixture", id: "small" } })
    const beforeUsers = (await test.client.session.context({ sessionID: auto.sessionID })).filter((message) => message.type === "user").length
    await test.client.session.prompt({ sessionID: auto.sessionID, text: "ACTIVE_PROTECTED follow up" })
    if (strategy === "MANUAL") {
      const state = await test.until(async () => (await auto.host.auto!.state(auto.sessionID)).pause, "MANUAL suspension")
      const current = await auto.load()
      await assert.rejects(auto.prune(current.blocks.at(-1)!.sourceIDs, { reasoning: true, tools: "delete" }), /protected/)
      await assert.rejects(auto.deleteRanges([current.blocks.at(-1)!.sourceIDs]), /protected/)
      const next = await auto.summarize("brief", current.blocks[0].sourceIDs)
      await applySummary(auto, next)
      await auto.host.auto!.command(auto.sessionID, { action: "resume", pauseID: state.id })
    }
    await test.client.experimental.session.wait({ sessionID: auto.sessionID })
    assert.equal((await test.client.session.get({ sessionID: auto.sessionID })).outcome, "succeeded")
    assert.equal((await test.client.session.context({ sessionID: auto.sessionID })).filter((message) => message.type === "user").length, beforeUsers + 1)
    assert.ok((await auto.load()).policy.operations.length > 0)
    checks.push(`${strategy} actual near-limit reduction and same-loop resume`)
  }
  const broken = await make()
  await test.client.session.update({ sessionID: broken.sessionID, metadata: { [KEY]: { version: 6, operations: [] }, unrelated: "keep" } })
  await assert.rejects(broken.load(), /ledger/)
  checks.push("legacy ledger blocked without mutation")
  const rpc = test.client.rpc(ContextManager)
  const first = await make()
  const second = await make()
  const job = await rpc.createJob({ sessionID: first.sessionID, purpose: "summary" }, { location: { directory: test.project } })
  await assert.rejects(rpc.removeJob({ sessionID: second.sessionID, jobID: job }, { location: { directory: test.project } }))
  await assert.rejects(rpc.jobProgress({ sessionID: second.sessionID, jobID: job }, { location: { directory: test.project } }))
  assert.deepEqual(await rpc.jobProgress({ sessionID: first.sessionID, jobID: job }, { location: { directory: test.project } }), { output: 0, reasoning: 0, requests: 0 })
  await rpc.removeJob({ sessionID: first.sessionID, jobID: job }, { location: { directory: test.project } })
  checks.push("helper ownership enforced by server RPC")

  const partial = await make()
  await send(partial, "SUCCESS_RANGE synthetic source")
  await send(partial, "FAIL_RANGE synthetic source")
  const partialBatch = new SummaryBatch(partial)
  const partialSource = await partial.load()
  const partialMetadata = (await test.client.session.get({ sessionID: partial.sessionID })).metadata
  const partialHistory = await test.client.session.context({ sessionID: partial.sessionID })
  await partialBatch.start("brief", partialSource.blocks.map((block) => block.sourceIDs))
  let failed = false
  let truncatedJob: string | undefined
  let continuations = 0
  test.respond((wire, scope) => {
    if (scope.sessionID === truncatedJob) { continuations++; return { text: "CONTINUATION_TAIL_ONLY", finish: "stop" } }
    const message = wire.messages.findLast((message) => message.role === "user")
    const text = typeof message?.content === "string" ? message.content : JSON.stringify(message?.content)
    const selected = /<selected_range_[^>]+>([\s\S]*?)<\/selected_range_[^>]+>/.exec(text)?.[1]
    if (!failed && selected?.includes("FAIL_RANGE")) { failed = true; truncatedJob = scope.sessionID; return { text: "TRUNCATED_BEGINNING", finish: "length" } }
    if (selected) return { text: `COMPLETE_BEGINNING ${selected.includes("FAIL_RANGE") ? "RETRIED" : "READY"} COMPLETE_END`, finish: "stop" }
    return undefined
  })
  await partialBatch.generate()
  assert.equal(partialBatch.ready, false)
  assert.equal(partialBatch.entries.filter((entry) => entry.status === "ready").length, 1)
  assert.equal((await partial.load()).policy.operations.length, 0)
  assert.match(partialBatch.entries.find((entry) => entry.status === "error")!.error!, /output limit/)
  assert.equal(continuations, 0, "A continuation cannot repair a truncated helper answer")
  assert.deepEqual((await test.client.session.get({ sessionID: partial.sessionID })).metadata, partialMetadata)
  assert.deepEqual(await test.client.session.context({ sessionID: partial.sessionID }), partialHistory)
  await assert.rejects(partialBatch.apply(), /Every range/)
  const readyJob = partialBatch.entries.find((entry) => entry.status === "ready")!.draft!.jobID
  const retryStart = test.requests.length
  await partialBatch.generate()
  assert.equal(test.requests.length, retryStart + 1)
  assert.ok(partialBatch.entries.some((entry) => entry.draft?.jobID === readyJob))
  await partialBatch.apply()
  test.respond(() => undefined)
  assert.equal((await partial.load()).policy.operations.length, 2)
  await send(partial, "Immediate same-model request after accepted retry")
  const retryWire = JSON.stringify(test.requests.at(-1)!.messages)
  assert.ok(retryWire.includes("COMPLETE_BEGINNING READY COMPLETE_END"))
  assert.ok(retryWire.includes("COMPLETE_BEGINNING RETRIED COMPLETE_END"))
  assert.ok(!retryWire.includes("CONTINUATION_TAIL_ONLY") && !retryWire.includes("TRUNCATED_BEGINNING"))
  checks.push("truncated sibling stops before continuation and blocks partial application; retry only failed helper, complete beginnings/endings on next request")

  const cancelEditor = new SummaryEditor(partial, await partial.summary((await partial.load()).blocks[0].summaryID!))
  const release = test.hold()
  const cancelRevision = (await partial.load()).policy.revision
  const cancelStart = test.requests.length
  const cancelled = cancelEditor.request("HOLD_FIXTURE do not apply a late answer", { providerID: "fixture", modelID: "fixture" }).catch((error: unknown) => error)
  await test.until(() => test.requests.length > cancelStart, "pending edit provider request")
  const editID = test.calls[cancelStart].scope.sessionID
  const editJob = await test.client.session.get({ sessionID: editID })
  assert.ok(editID !== partial.sessionID && !editJob.parentID && editJob.metadata?.context_manager_edit === true)
  await cancelEditor.cancel()
  assert.ok(await cancelled instanceof Error)
  release()
  await cancelEditor.dispose()
  assert.equal((await partial.load()).policy.revision, cancelRevision)
  await assert.rejects(test.client.session.get({ sessionID: editID }), isSessionNotFoundError)
  assert.equal((await test.client.session.list({ parentID: partial.sessionID })).data.length, 0)
  checks.push("cancelled editor cannot apply late output; owned helpers removed")

  const queued = await make()
  await send(queued, "EARLIER_CONTEXT " + "Earlier useful facts. ".repeat(4500))
  await test.client.session.switchModel({ sessionID: queued.sessionID, model: { providerID: "fixture", id: "small" } })
  await test.client.session.prompt({ sessionID: queued.sessionID, text: "ACTIVE_BEFORE_STEER" })
  const queuePause = await test.until(async () => (await queued.host.auto!.state(queued.sessionID)).pause, "pause before steering")
  await test.client.session.prompt({ sessionID: queued.sessionID, text: "STEER_WHILE_PAUSED", delivery: "steer" })
  await test.client.session.prompt({ sessionID: queued.sessionID, text: "QUEUE_WHILE_PAUSED", delivery: "queue" })
  const queueView = await queued.load()
  const queueDraft = await queued.summarize("brief", queueView.blocks[0].sourceIDs)
  await applySummary(queued, queueDraft)
  await queued.host.auto!.command(queued.sessionID, { action: "resume", pauseID: queuePause.id })
  await test.client.experimental.session.wait({ sessionID: queued.sessionID })
  const queueHistory = await test.client.session.context({ sessionID: queued.sessionID })
  for (const text of ["ACTIVE_BEFORE_STEER", "STEER_WHILE_PAUSED", "QUEUE_WHILE_PAUSED"]) assert.equal(queueHistory.filter((message) => message.type === "user" && message.text === text).length, 1)
  assert.equal(queueHistory.filter((message) => message.type === "user").length, 4)
  checks.push("steered/queued inputs during pause delivered exactly once; no fabricated continuation")

  const handoff = await make()
  const interruptedID = handoff.sessionID
  const control = handoff.host.auto!
  await send(handoff, "OLDER_HISTORY " + " fact".repeat(13000))
  await test.client.session.switchModel({ sessionID: interruptedID, model: { providerID: "fixture", id: "small" } })
  const requestsBeforeStop = test.calls.length
  await test.client.session.prompt({ sessionID: interruptedID, text: "STOP_BEFORE_STEER" })
  const old = await test.until(async () => (await control.state(interruptedID)).pause, "first held request")
  await test.client.session.prompt({ sessionID: interruptedID, text: "PARKED_QUEUE", delivery: "queue" })
  await test.client.session.prompt({ sessionID: interruptedID, text: "NEXT_STEER", delivery: "steer" })
  await test.client.session.interrupt({ sessionID: interruptedID, resume: true })
  const successor = await test.until(async () => {
    const pause = (await control.state(interruptedID)).pause
    return pause?.id !== old.id ? pause : undefined
  }, "successor owns a new suspension")
  assert.equal(successor.phase, "manual")
  await assert.rejects(control.command(interruptedID, { action: "resume", pauseID: old.id }), /no longer active/)
  assert.equal(test.calls.length, requestsBeforeStop)
  const held = await handoff.load()
  const steer = held.raw.find(message => message.parts.some(part => part.type === "text" && part.text === "NEXT_STEER"))!
  assert.ok(successor.protectedIDs?.includes(steer.info.id))
  await applySummary(handoff, await handoff.summarize("brief", held.blocks[0].sourceIDs))
  await control.command(interruptedID, { action: "resume", pauseID: successor.id })
  await test.client.experimental.session.wait({ sessionID: interruptedID }, { signal: AbortSignal.timeout(45000) })
  const resumed = test.calls.slice(requestsBeforeStop).filter(call => call.scope.sessionID === interruptedID)
  // The durable inbox (2.6.5+) drains queued work after a pending steer has
  // woken the successor. The interrupted request itself must never dispatch.
  const drainsQueue = atLeast26(test.hostVersion, 5)
  assert.equal(resumed.length, drainsQueue ? 2 : 1)
  const resumedWire = JSON.stringify(resumed[0].wire.messages)
  assert.equal(resumedWire.match(/NEXT_STEER/g)?.length, 1)
  assert.doesNotMatch(resumedWire, /PARKED_QUEUE|OLDER_HISTORY/)
  if (drainsQueue) {
    const queuedWire = JSON.stringify(resumed[1].wire.messages)
    assert.match(queuedWire, /NEXT_STEER[\s\S]+Fixture final response[\s\S]+PARKED_QUEUE/)
    assert.equal(queuedWire.match(/PARKED_QUEUE/g)?.length, 1)
    assert.doesNotMatch(queuedWire, /OLDER_HISTORY/)
  }
  await send(handoff, "NORMAL_WAKE")
  const history = await test.client.session.context({ sessionID: interruptedID })
  for (const text of ["STOP_BEFORE_STEER", "NEXT_STEER", "PARKED_QUEUE", "NORMAL_WAKE"])
    assert.equal(history.filter(message => message.type === "user" && message.text === text).length, 1)
  checks.push("Stop hands the steer to a fresh gate; queued input follows it exactly once and stale Resume is rejected")

  const stopped = await make()
  await send(stopped, "OVER_BUDGET " + "Earlier useful facts. ".repeat(4500))
  await test.client.session.switchModel({ sessionID: stopped.sessionID, model: { providerID: "fixture", id: "small" } })
  let stopCalls = test.requests.length
  await test.client.session.prompt({ sessionID: stopped.sessionID, text: "NATIVE_STOP" })
  await test.until(async () => (await stopped.host.auto!.state(stopped.sessionID)).pause, "native stop gate")
  await test.client.session.interrupt({ sessionID: stopped.sessionID, resume: false })
  await test.client.experimental.session.wait({ sessionID: stopped.sessionID })
  await test.until(async () => !(await stopped.host.auto!.state(stopped.sessionID)).pause, "native stop release")
  assert.equal(test.requests.length, stopCalls)
  await test.client.session.prompt({ sessionID: stopped.sessionID, text: "RPC_ABORT" })
  const abortPause = await test.until(async () => (await stopped.host.auto!.state(stopped.sessionID)).pause, "RPC abort gate")
  await stopped.host.auto!.command(stopped.sessionID, { action: "abort", pauseID: abortPause.id })
  await test.client.experimental.session.wait({ sessionID: stopped.sessionID })
  assert.equal(test.requests.length, stopCalls)
  checks.push("native Stop and RPC abort revoke actual autocompaction gates without dispatch")
  await test.client.session.switchModel({ sessionID: stopped.sessionID, model: { providerID: "fixture", id: "fixture" } })
  const unfinished = (await stopped.load()).blocks.find((block) => block.messages[0].parts.some((part) => part.type === "text" && part.text === "NATIVE_STOP"))!
  assert.equal(unfinished.closed, false)
  const unfinishedDraft = await stopped.summarize("brief", unfinished.sourceIDs)
  await applySummary(stopped, unfinishedDraft)
  await send(stopped, "Observe user-only summary after an interrupted turn")
  assert.match(JSON.stringify(test.requests.at(-1)?.messages), /Context manager brief summary/)
  await stopped.restoreRanges([unfinished.sourceIDs])
  checks.push("interrupted user-only turn summarizes with valid distinct assistant and expands")
  await test.client.session.switchModel({ sessionID: stopped.sessionID, model: { providerID: "fixture", id: "small" } })

  const moved = await make()
  await send(moved, "MOVE_ROOT EXERCISE_TOOL")
  await moved.prune((await moved.load()).blocks[0].sourceIDs, { reasoning: true })
  const orphanCandidate = await rpc.createJob({ sessionID: moved.sessionID, purpose: "summary" }, { location: { directory: test.project } })
  const child = await test.client.session.create({ parentID: moved.sessionID, metadata: { unrelated: "child-value" } })
  await test.client.session.prompt({ sessionID: child.id, text: "MOVE_CHILD_SOURCE" })
  await test.client.experimental.session.wait({ sessionID: child.id }, { signal: AbortSignal.timeout(45000) })
  const observer = remoteHost(test.client, child.id, true)
  const beforeMove = await observer.load()
  assert.ok(beforeMove.messages.some(m => m.parts.some(p => p.type === "text" && p.text === "MOVE_CHILD_SOURCE")))
  const childCalls = () => test.calls.filter(call => call.scope.sessionID === child.id).length
  const callsBeforeMove = childCalls()
  const destination = path.join(test.root, "moved")
  await mkdir(destination)
  await test.client.session.move({ sessionID: moved.sessionID, directory: destination })
  for (const sessionID of [moved.sessionID, child.id]) {
    await test.client.experimental.session.wait({ sessionID }, { signal: AbortSignal.timeout(45000) })
    await test.until(async () => (await test.client.session.get({ sessionID })).location.directory === destination, "session family move")
  }
  await assert.rejects(rpc.observe({ sessionID: child.id }, { location: { directory: test.project } }), { type: "rejected", message: "Session location changed; reopen the observer" })
  await waitForPlugin(destination)
  const afterMove = await observer.load()
  assert.deepEqual(afterMove.session.metadata, beforeMove.session.metadata)
  assert.deepEqual(afterMove.messages.slice(0, beforeMove.messages.length), beforeMove.messages)
  const moveRecords = afterMove.messages.slice(beforeMove.messages.length).map(m => m.info.kind)
  // Since 2.4.5 an idle session moves directly, without a new execution.
  assert.deepEqual(moveRecords, /^2\.4\.[34]$/.test(test.hostVersion) ? ["location-switched", "idle"] : ["location-switched"])
  assert.equal(childCalls(), callsBeforeMove)
  assert.equal((await test.client.session.get({ sessionID: child.id })).parentID, moved.sessionID)
  await observer.close()
  await test.until(async () => test.client.session.get({ sessionID: orphanCandidate }).then(() => false, error => {
    if (!isSessionNotFoundError(error)) throw error
    return true
  }), "moved helper cleanup")
  await send(moved, "Request after moving the session")
  assert.ok(!JSON.stringify(test.requests.at(-1)?.messages).includes("REASONING_FIXTURE"))
  checks.push("session family move preserves policy and child history, reroutes the observer, rejects the stale location and cleans old helpers")

  await test.client.session.prompt({ sessionID: stopped.sessionID, text: "RELOAD_WHILE_PAUSED" })
  const oldPause = await test.until(async () => (await stopped.host.auto!.state(stopped.sessionID)).pause, "reload gate")
  stopCalls = test.requests.length
  const altered = { ...test.config, plugins: ["-opencode.provider.*", { package: path.join(test.repo, "src"), options: { autocompaction: { headroom: 2001 }, summarizer: { providerID: "fixture", modelID: "fixture" } } }, path.join(test.repo, "test/host-fixture")] }
  await writeFile(test.configPath, JSON.stringify(altered))
  await test.until(async () => { try { return (await rpc.inspect({ sessionID: stopped.sessionID }, { location: { directory: test.project } })).settings.autocompaction.headroom === 2001 } catch { return false } }, "production plugin reload")
  await test.client.experimental.session.wait({ sessionID: stopped.sessionID })
  assert.equal((await stopped.host.auto!.state(stopped.sessionID)).pause, undefined)
  await assert.rejects(stopped.host.auto!.command(stopped.sessionID, { action: "resume", pauseID: oldPause.id }), /no longer active/)
  assert.equal(test.requests.length, stopCalls)
  await writeFile(test.configPath, JSON.stringify(test.config))
  await test.until(async () => { try { return (await rpc.inspect({ sessionID: stopped.sessionID }, { location: { directory: test.project } })).settings.autocompaction.headroom === 2000 } catch { return false } }, "original options restored")
  checks.push("production reload cancels a suspended request; stale persisted notice never grants resume")
  const unauthorized = await fetch(`${test.url}/api/rpc/context-manager/inspect`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ input: { sessionID: first.sessionID } }) })
  assert.equal(unauthorized.status, 401)
  checks.push("native RPC authentication rejects unauthenticated control")
  const synthetic = await make()
  await test.client.session.switchModel({ sessionID: synthetic.sessionID, model: { providerID: "fixture", id: "small" } })
  const syntheticCalls = test.requests.length
  await test.client.session.synthetic({ sessionID: synthetic.sessionID, text: "Synthetic-only large context. ".repeat(5000) })
  await test.client.experimental.session.wait({ sessionID: synthetic.sessionID })
  assert.equal(test.requests.length, syntheticCalls)
  assert.equal((await test.client.session.get({ sessionID: synthetic.sessionID })).outcome, "failed")
  checks.push("oversized synthetic-only context fails safely instead of bypassing the budget gate")
  if (process.argv.includes("--tui")) {
    const ui = await make()
    await send(ui, "ROOT_FACT EXERCISE_TOOL")
    await send(ui, "Second UI turn")
    await verifyInspector(test, ui, arguments_[0] ?? "opencode")
    checks.push("real production inspector: ranges, pruning, native dialog focus, readers, summarization, model editing/apply, expansion and resize")
  }
  await batch.dispose()
  await controller.dispose()
  await test.client.session.prompt({ sessionID: stopped.sessionID, text: "SERVER_RESTART_WHILE_PAUSED" })
  const restartPause = await test.until(async () => (await stopped.host.auto!.state(stopped.sessionID)).pause, "server restart gate")
  const restartCalls = test.requests.length
  await test.restart()
  const fresh = remoteHost(test.client, stopped.sessionID)
  await test.until(async () => { try { return await fresh.load() } catch { return undefined } }, "plugin after server restart")
  await assert.rejects(fresh.host.auto!.command(stopped.sessionID, { action: "resume", pauseID: restartPause.id }), /no longer active/)
  if (!(await fresh.host.auto!.state(stopped.sessionID)).pause) await test.client.session.prompt({ sessionID: stopped.sessionID, text: "Explicit new input after restart" })
  const newPause = await test.until(async () => (await fresh.host.auto!.state(stopped.sessionID)).pause, "new live pause after restart")
  assert.notEqual(newPause.id, restartPause.id)
  assert.equal(test.requests.length, restartCalls)
  await fresh.host.auto!.command(stopped.sessionID, { action: "abort", pauseID: newPause.id })
  await test.client.experimental.session.wait({ sessionID: stopped.sessionID })
  checks.push("real server restart preserves ledger/strategy but replaces pause authority; no raw-context dispatch")
  passed = true
} finally {
  for (const sessionID of sessions) await test.client.session.remove({ sessionID }).catch(() => {})
  await test.close({ passed, checks })
  console.log(JSON.stringify({ root: test.root, passed, checks: checks.length }))
}
