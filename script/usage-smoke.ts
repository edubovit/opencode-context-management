import { applySummary } from "../test/fixtures.ts"
import assert from "node:assert/strict"
import { readFile, writeFile, unlink } from "node:fs/promises"
import path from "node:path"
import { Storage } from "../src/storage.ts"
import { hash, operation } from "../src/context.ts"
import { Controller } from "../src/controller.ts"
import { remoteHost } from "../src/control.ts"
import { AGENT, settings } from "../src/config.ts"
import { fixture } from "./host-fixture.ts"
import { atLeast26 } from "../src/host-version.ts"
import { SummaryBatch } from "../src/batch.ts"
import { inputEstimate, summaryPrompt } from "../src/summarize.ts"
import { Message } from "@opencode/ai"
import { budgetUnits } from "../src/budget.ts"
import { FALLBACK_BASIS, tokenCount } from "../src/tokens.ts"

const test = await fixture(process.argv[2])
const checks: string[] = []
const sessions: string[] = []
let passed = false
const make = async (strategy: "MANUAL" | "AUTO_PER_TURN" | "AUTO_SESSION" = "MANUAL") => {
  const session = await test.client.session.create({ location: { directory: test.project }, title: "Provider budget smoke", model: { providerID: "fixture", id: "small" } })
  sessions.push(session.id)
  const remote = remoteHost(test.client, session.id)
  const initial = await remote.load()
  const controller = new Controller(remote.host, session.id, settings(initial.settings), remote.artifacts)
  await remote.host.auto!.command(session.id, { action: "strategy", strategy })
  return { controller, remote }
}
const send = async (id: string, text: string) => {
  await test.client.session.prompt({ sessionID: id, text })
  await test.client.experimental.session.wait({ sessionID: id }, { signal: AbortSignal.timeout(45000) })
}
const accounting = async (controller: Controller) => (await controller.load()).runtime?.budget
const noHelpers = (input: { messages: unknown }) => /<selected_range_|Only the supplied summary/.test(JSON.stringify(input.messages))
const verifySummaryJob = async (sessionID: string) => {
  const job = await test.client.session.get({ sessionID })
  assert.equal(job.parentID, undefined)
  assert.equal(job.agent, AGENT)
  assert.equal(job.metadata?.context_manager_job, true)
  assert.equal(job.metadata?.context_manager_edit, false)
}
try {
  for (const strategy of ["MANUAL", "AUTO_PER_TURN", "AUTO_SESSION"] as const) {
    test.usage((wire) => noHelpers(wire) ? undefined : { input: 10000, cached: 6000, written: 1000, output: 800, reasoning: 700 })
    const { controller } = await make(strategy)
    await send(controller.sessionID, "USAGE_BASE " + "Earlier useful facts. ".repeat(1200))
    const fallback = await accounting(controller)
    assert.equal(fallback?.source, "local-fallback")
    assert.equal(fallback?.tokens, fallback?.local)
    assert.ok(fallback!.tokens <= 10000)
    const first = await test.client.session.context({ sessionID: controller.sessionID })
    const response = first.findLast((message) => message.type === "assistant")!
    assert.equal(response.type, "assistant")
    assert.deepEqual(response.tokens, { input: 3000, cache: { read: 6000, write: 1000 }, output: 100, reasoning: 700 })
    const start = test.requests.length
    await test.client.session.prompt({ sessionID: controller.sessionID, text: "NEXT_USAGE_REQUEST" })
    if (strategy === "MANUAL") {
      const pause = await test.until(async () => (await controller.host.auto!.state(controller.sessionID)).pause, "provider-based manual pause")
      assert.ok(pause.accounting!.local < pause.threshold && pause.tokens > pause.threshold)
      assert.equal(pause.accounting?.source, "provider-matched")
      assert.deepEqual(pause.accounting?.reported, { messageID: response.id, input: 10000, output: 800 })
      assert.equal(test.requests.length, start, "Local undercount must not dispatch the next request")
      await assert.rejects(controller.host.auto!.command(controller.sessionID, { action: "resume", pauseID: pause.id }), /Resume blocked/)
      const loaded = await controller.load()
      const draft = await controller.summarize("brief", loaded.blocks[0].sourceIDs)
      await applySummary(controller, draft)
      const reduced = (await controller.host.auto!.state(controller.sessionID)).pause!
      assert.ok(reduced.tokens < reduced.threshold)
      assert.equal(reduced.accounting?.reported?.messageID, response.id, "Helper reports cannot replace the parent's frozen usage anchor")
      await controller.host.auto!.command(controller.sessionID, { action: "resume", pauseID: pause.id })
    }
    await test.client.experimental.session.wait({ sessionID: controller.sessionID })
    assert.equal((await test.client.session.get({ sessionID: controller.sessionID })).outcome, "succeeded")
    assert.ok((await controller.load()).policy.operations.length > 0)
    const snapshot = JSON.parse(await readFile(await controller.dump(test.hostVersion), "utf8"))
    assert.equal(snapshot.runtime.budget.source, "provider-matched")
    checks.push(`${strategy}: lower local count cannot bypass high provider usage; same-loop reduction/resume and accounting export`)
  }

  const { controller: forkParent } = await make()
  await send(forkParent.sessionID, "FORK_USAGE_SOURCE " + "Earlier useful facts. ".repeat(1200))
  const forkDraft = await forkParent.summarize("brief", (await forkParent.load()).blocks[0].sourceIDs)
  await applySummary(forkParent, forkDraft)
  const fork = await test.client.session.fork({ sessionID: forkParent.sessionID })
  sessions.push(fork.id)
  const forkRemote = remoteHost(test.client, fork.id)
  const forkLoaded = await forkRemote.load()
  const forkController = new Controller(forkRemote.host, fork.id, settings(forkLoaded.settings), forkRemote.artifacts)
  test.usage((_wire, scope) => scope.sessionID === fork.id ? { input: 1000, output: 20 } : undefined)
  await send(fork.id, "FORK_FIRST_OWN_REQUEST")
  assert.equal((await test.client.session.get({ sessionID: fork.id })).outcome, "succeeded")
  assert.equal((await accounting(forkController))?.source, "local-fallback")
  await send(fork.id, "FORK_SECOND_OWN_REQUEST")
  assert.equal((await accounting(forkController))?.source, "provider-matched")
  assert.equal((await accounting(forkController))?.reported?.input, 1000)
  checks.push("forks exclude copied parent usage, continue with compacted context, then match their own provider reports")

  let reports = 0
  test.usage((wire) => noHelpers(wire) ? undefined : ++reports === 1 ? { input: 8000, output: 100, cached: 5000 } : { input: 9500, output: 700, cached: 5000, reasoning: 600 })
  const { controller: pruning } = await make()
  await send(pruning.sessionID, "USAGE_TOOL EXERCISE_TOOL " + "Earlier useful facts. ".repeat(1200))
  await test.client.session.prompt({ sessionID: pruning.sessionID, text: "PAUSE_THEN_PRUNE" })
  const prunePause = await test.until(async () => (await pruning.host.auto!.state(pruning.sessionID)).pause, "provider pause before large-output pruning")
  assert.equal(prunePause.accounting?.source, "provider-matched")
  assert.ok(prunePause.accounting!.local < prunePause.threshold)
  const pruneIDs = (await pruning.load()).blocks[0].sourceIDs
  await pruning.prune(pruneIDs, { reasoning: false, tools: "large" })
  const pruned = (await pruning.host.auto!.state(pruning.sessionID)).pause!
  assert.ok(pruned.tokens < pruned.threshold, JSON.stringify(pruned))
  assert.ok(pruned.accounting!.removed > 0 && pruned.accounting!.added > 0)
  const heldRequests = test.requests.length
  await pruning.restoreRanges([pruneIDs])
  const restored = (await pruning.host.auto!.state(pruning.sessionID)).pause!
  assert.equal(restored.tokens, prunePause.tokens)
  assert.deepEqual(restored.accounting?.reported, prunePause.accounting?.reported)
  assert.ok(restored.tokens > restored.threshold)
  await assert.rejects(pruning.host.auto!.command(pruning.sessionID, { action: "resume", pauseID: prunePause.id }), /Resume blocked/)
  assert.equal(test.requests.length, heldRequests, "Restoring pruning cannot dispatch a model or bypass the held gate")
  await pruning.prune(pruneIDs, { reasoning: false, tools: "large" })
  await pruning.host.auto!.command(pruning.sessionID, { action: "resume", pauseID: prunePause.id })
  await test.client.experimental.session.wait({ sessionID: pruning.sessionID })
  assert.match(JSON.stringify(test.requests.at(-1)?.messages), /middle omitted/)
  checks.push("large-output pruning lowers a provider-based pause enough to resume without a stale-usage floor")
  checks.push("pruning restoration returns to the same provider anchor, blocks oversized resume, and makes no model request")

  test.usage((wire) => noHelpers(wire) ? undefined : { input: 10000, output: 800, cached: 6000, reasoning: 700 })
  const { controller: deleting } = await make()
  await send(deleting.sessionID, "DELETE_USAGE_SOURCE " + "Earlier useful facts. ".repeat(1200))
  const deletionSource = await test.client.session.context({ sessionID: deleting.sessionID })
  const deletionRequests = test.requests.length
  await test.client.session.prompt({ sessionID: deleting.sessionID, text: "PAUSE_THEN_DELETE" })
  const deletionPause = await test.until(async () => (await deleting.host.auto!.state(deleting.sessionID)).pause, "provider pause before range deletion")
  const deletionIDs = (await deleting.load()).blocks[0].sourceIDs
  await deleting.deleteRanges([deletionIDs])
  const deletedPause = (await deleting.host.auto!.state(deleting.sessionID)).pause!
  assert.ok(deletedPause.tokens < deletedPause.threshold)
  assert.deepEqual(deletedPause.accounting?.reported, deletionPause.accounting?.reported)
  await deleting.restoreRanges([deletionIDs])
  const expandedPause = (await deleting.host.auto!.state(deleting.sessionID)).pause!
  assert.equal(expandedPause.tokens, deletionPause.tokens)
  await assert.rejects(deleting.host.auto!.command(deleting.sessionID, { action: "resume", pauseID: deletionPause.id }), /Resume blocked/)
  assert.equal(test.requests.length, deletionRequests)
  await deleting.deleteRanges([deletionIDs])
  await deleting.host.auto!.command(deleting.sessionID, { action: "resume", pauseID: deletionPause.id })
  await test.client.experimental.session.wait({ sessionID: deleting.sessionID })
  assert.equal((await test.client.session.get({ sessionID: deleting.sessionID })).outcome, "succeeded")
  assert.doesNotMatch(JSON.stringify(test.requests.at(-1)?.messages), /DELETE_USAGE_SOURCE/)
  const deletionStored = await test.client.session.context({ sessionID: deleting.sessionID })
  assert.deepEqual(deletionStored.filter((message) => deletionSource.some((prior) => prior.id === message.id)), deletionSource)
  checks.push("deletion lowers a provider-anchored gate, expansion restores its original forecast and blocks resume, then re-deletion resumes the same request")

  test.usage((wire) => noHelpers(wire) ? undefined : { input: 10000, output: 800, cached: 6000, reasoning: 700 })
  const { controller: legacy } = await make()
  await send(legacy.sessionID, "EXISTING_SESSION " + "Earlier useful facts. ".repeat(1200))
  const old = await legacy.load()
  const oldDraft = await legacy.summarize("brief", old.blocks[0].sourceIDs)
  await applySummary(legacy, oldDraft)
  const storage = new Storage(test.project, path.join(test.root, "home/.local/state/opencode-context-manager"))
  await unlink(path.join(storage.root, `budget-${hash(legacy.sessionID)}.json`))
  test.usage(() => ({ input: 2000, output: 100 }))
  await send(legacy.sessionID, "Next request after pre-upgrade cleanup")
  const bootstrapped = await accounting(legacy)
  assert.equal(bootstrapped?.source, "provider-unpaired")
  assert.ok(bootstrapped!.tokens < 10000)
  await send(legacy.sessionID, "Recalibrate using the new successful reduced request")
  assert.equal((await accounting(legacy))?.source, "provider-matched")
  assert.equal((await accounting(legacy))?.reported?.input, 2000)
  checks.push("existing already-edited sessions bootstrap conservatively and then acquire a fresh matched report")

  let phase = 0
  test.usage((wire) => noHelpers(wire) ? undefined : phase === 0 ? { input: 9300, output: 100, cached: 5000 } : { input: 9800, output: 100, cached: 5000 })
  const { controller: tools } = await make()
  await send(tools.sessionID, "USAGE_BASE " + "Earlier useful facts. ".repeat(1200))
  phase = 1
  const beforeTool = test.requests.length
  await test.client.session.prompt({ sessionID: tools.sessionID, text: "USAGE_TOOL EXERCISE_TOOL" })
  const toolPause = await test.until(async () => (await tools.host.auto!.state(tools.sessionID)).pause, "post-tool-result budget pause")
  assert.equal(test.requests.length, beforeTool + 1, "Exactly the tool-call request, not its continuation, should reach the provider")
  assert.equal(toolPause.accounting?.reported?.input, 9800)
  assert.ok(toolPause.accounting!.added > 0)
  assert.ok(toolPause.accounting!.local < toolPause.threshold && toolPause.tokens > toolPause.threshold)
  await tools.host.auto!.command(tools.sessionID, { action: "abort", pauseID: toolPause.id })
  await test.client.experimental.session.wait({ sessionID: tools.sessionID })
  checks.push("tool continuation includes new local results that previous provider usage did not measure")

  test.usage((wire) => noHelpers(wire) ? undefined : { input: 10000, output: 800, cached: 6000, written: 1000, reasoning: 700 })
  const { controller: restart } = await make()
  await send(restart.sessionID, "USAGE_RESTART " + "Earlier useful facts. ".repeat(1200))
  await test.restart()
  const fresh = remoteHost(test.client, restart.sessionID)
  await test.until(async () => { try { return await fresh.load() } catch { return undefined } }, "restarted accounting plugin")
  await test.client.session.prompt({ sessionID: restart.sessionID, text: "NEXT_AFTER_RESTART" })
  const persisted = await test.until(async () => (await fresh.host.auto!.state(restart.sessionID)).pause, "persisted matched request observation")
  assert.equal(persisted.accounting?.source, "provider-matched")
  assert.equal(persisted.accounting?.reported?.input, 10000)
  await fresh.host.auto!.command(restart.sessionID, { action: "abort", pauseID: persisted.id })
  await test.client.experimental.session.wait({ sessionID: restart.sessionID })
  checks.push("request-to-report matching survives actual service restart")

  await test.client.session.switchModel({ sessionID: restart.sessionID, model: { providerID: "fixture", id: "fixture" } })
  test.usage(() => undefined)
  await send(restart.sessionID, "Different model must not use the old smaller-model anchor")
  assert.equal((await fresh.load()).runtime?.budget?.source, "local-fallback")
  checks.push("model switch invalidates incompatible reported usage")

  const { controller: endpoint } = await make()
  test.usage(() => ({ input: 10000, output: 800, cached: 6000, reasoning: 700 }))
  await send(endpoint.sessionID, "USAGE_ENDPOINT " + "Earlier useful facts. ".repeat(1200))
  await test.client.session.prompt({ sessionID: endpoint.sessionID, text: "WAIT_FOR_ENDPOINT_CHANGE" })
  const oldEndpointPause = await test.until(async () => (await endpoint.host.auto!.state(endpoint.sessionID)).pause, "pause before route change")
  const endpointCalls = test.requests.length
  const baseURL = test.config.providers.fixture.settings.baseURL.replace("/v1", "/different-route/v1")
  const changed = { ...test.config, providers: { fixture: { ...test.config.providers.fixture, settings: { ...test.config.providers.fixture.settings, baseURL } } } }
  await writeFile(test.configPath, JSON.stringify(changed))
  await test.until(async () => (await test.client.provider.get({ providerID: "fixture", location: { directory: test.project } })).data.settings?.baseURL === baseURL, "new configured endpoint")
  const invalidated = (await endpoint.host.auto!.state(endpoint.sessionID)).pause
  assert.ok(!invalidated || invalidated.phase === "invalid")
  await assert.rejects(endpoint.host.auto!.command(endpoint.sessionID, { action: "resume", pauseID: oldEndpointPause.id }))
  if (invalidated) await endpoint.host.auto!.command(endpoint.sessionID, { action: "abort", pauseID: invalidated.id })
  await test.client.experimental.session.wait({ sessionID: endpoint.sessionID })
  assert.equal(test.requests.length, endpointCalls)
  test.usage(() => undefined)
  await send(endpoint.sessionID, "New endpoint; no compatible report yet")
  assert.equal((await accounting(endpoint))?.source, "local-fallback")
  checks.push("configured endpoint change invalidates a live gate and discards incompatible usage")

  for (const target of ["provider", "model"] as const) {
    const { controller } = await make()
    test.usage(() => ({ input: 10000, output: 800 }))
    await send(controller.sessionID, "COMPATIBILITY_BASE " + "Earlier useful facts. ".repeat(1200))
    await test.client.session.prompt({ sessionID: controller.sessionID, text: "WAIT_FOR_COMPATIBILITY_CHANGE" })
    const pause = await test.until(async () => (await controller.host.auto!.state(controller.sessionID)).pause, "pause before compatibility change")
    const calls = test.requests.length
    const provider = changed.providers.fixture
    const compatibility = { requireReasoning: true }
    const configured = target === "provider" ? { ...provider, compatibility }
      : { ...provider, models: { ...provider.models, small: { ...provider.models.small, compatibility } } }
    const active = async () => target === "provider"
      ? (await test.client.provider.get({ providerID: "fixture", location: { directory: test.project } })).data.compatibility?.requireReasoning
      : (await test.client.model.list({ location: { directory: test.project } })).data.find((model) => model.id === "small")?.compatibility?.requireReasoning
    await writeFile(test.configPath, JSON.stringify({ ...changed, providers: { fixture: configured } }))
    await test.until(async () => await active() === true, "new compatibility configuration")
    const invalidated = (await controller.host.auto!.state(controller.sessionID)).pause
    assert.ok(!invalidated || invalidated.phase === "invalid")
    await assert.rejects(controller.host.auto!.command(controller.sessionID, { action: "resume", pauseID: pause.id }))
    if (invalidated) await controller.host.auto!.command(controller.sessionID, { action: "abort", pauseID: invalidated.id })
    await test.client.experimental.session.wait({ sessionID: controller.sessionID })
    assert.equal(test.requests.length, calls)
    test.usage(() => ({ input: 1000, output: 20 }))
    await send(controller.sessionID, "First request under new compatibility")
    assert.equal((await test.client.session.get({ sessionID: controller.sessionID })).outcome, "succeeded")
    assert.equal((await accounting(controller))?.source, "local-fallback")
    const assistants = test.requests.at(-1)!.messages.filter((message) => message.role === "assistant")
    assert.ok(assistants.length)
    assert.ok(assistants.every((message) => "reasoning_content" in message && typeof message.reasoning_content === "string"))
    await send(controller.sessionID, "Match only the new compatibility report")
    assert.equal((await accounting(controller))?.source, "provider-matched")
    assert.equal((await accounting(controller))?.reported?.input, 1000)
    await writeFile(test.configPath, JSON.stringify(changed))
    await test.until(async () => await active() === undefined, "restore compatibility configuration")
    checks.push(`${target} compatibility changes invalidate a held gate and old usage; actual wire lowering changes and new reports match independently`)
  }

  const { controller: parent, remote } = await make()
  const editing = new Controller(remote.host, parent.sessionID, parent.config, remote.artifacts, "edit")
  test.usage((wire) => noHelpers(wire) ? { input: 167500, output: 1000, cached: 100000, reasoning: 900 } : undefined)
  await editing.rewrite("Saved summary", "First edit", { providerID: "fixture", modelID: "fixture" })
  const helperCalls = test.requests.length
  await editing.rewrite("Saved summary", "Second edit", { providerID: "fixture", modelID: "fixture" })
  assert.equal(test.requests.length, helperCalls + 1)
  assert.equal((await parent.load()).auto?.pause, undefined)
  await editing.dispose()
  checks.push("manual editing follow-ups reach the provider despite an over-capacity historical usage estimate; parent accounting stays isolated")

  test.usage(() => undefined)
  const { controller: manual } = await make("AUTO_PER_TURN")
  await test.client.session.switchModel({ sessionID: manual.sessionID, model: { providerID: "fixture", id: "fixture" } })
  await send(manual.sessionID, "MANUAL_FIRST " + "Full history must remain available. ".repeat(2500))
  await send(manual.sessionID, "MANUAL_SECOND " + "Later context must remain available. ".repeat(2500))
  const loaded = await manual.load()
  const original = await test.client.session.context({ sessionID: manual.sessionID })
  const small = { providerID: "fixture", modelID: "small" }
  assert.ok(inputEstimate(summaryPrompt(operation("brief", [loaded.blocks[0]]), loaded.blocks, JSON.stringify(loaded.runtime))) > 12000)
  const batch = new SummaryBatch(manual)
  try {
    await batch.start("brief", loaded.blocks.map((block) => block.sourceIDs), small)
    const start = test.calls.length
    await batch.generate()
    assert.ok(batch.ready, JSON.stringify(batch.entries.map((entry) => entry.error)))
    const jobs = batch.entries.map(entry => entry.draft!.jobID)
    assert.equal(new Set(jobs).size, 2)
    await Promise.all(jobs.map(verifySummaryJob))
    const sent = test.calls.slice(start)
    assert.deepEqual(sent.map(call => call.scope.sessionID).sort(), jobs.sort())
    for (const { wire } of sent) {
      assert.equal(wire.model, "small")
      const content = JSON.stringify(wire.messages)
      assert.match(content, /MANUAL_FIRST/)
      assert.match(content, /MANUAL_SECOND/)
      assert.equal(wire.tools, undefined)
    }
    assert.equal((await manual.load()).policy.operations.length, 0)
  } finally { await batch.dispose() }
  checks.push("manual multi-range summaries in an AUTO session send full frozen requests above the selected model's local input limit")

  test.respond((wire) => noHelpers(wire) ? { error: { status: 400, code: "context_length_exceeded", message: "Fixture provider rejected the oversized summary input" } } : undefined)
  const rejectedStart = test.calls.length
  const rejectedBarrier = test.parallel(1000)
  const rejection = assert.rejects(manual.summarize("brief", loaded.blocks[0].sourceIDs, small), /Fixture provider rejected the oversized summary input/)
  try {
    await test.until(() => rejectedBarrier.count() === 1, "oversized manual helper reaches provider")
    const call = test.calls[rejectedStart]
    await verifySummaryJob(call.scope.sessionID)
    assert.match(JSON.stringify(call.wire.messages), /MANUAL_FIRST/)
  } finally { rejectedBarrier.release(); await rejection }
  assert.equal(test.calls.length, rejectedStart + 1)
  assert.equal((await manual.load()).policy.operations.length, 0)
  assert.deepEqual(await test.client.session.context({ sessionID: manual.sessionID }), original)
  assert.equal((await manual.load()).auto?.pause, undefined)
  test.respond(() => undefined)
  checks.push("actual provider input rejection is surfaced without retries, partial writes, main-history changes or automatic fallback")

  const { controller: automatic } = await make("AUTO_PER_TURN")
  test.usage((wire) => noHelpers(wire) ? { input: 167500, output: 1000, cached: 100000, reasoning: 900 } : { input: 10000, output: 800 })
  await send(automatic.sessionID, "AUTOMATIC_CAPACITY " + "Earlier useful facts. ".repeat(1200))
  const autoStart = test.calls.length
  const autoBarrier = test.parallel(1000)
  await test.client.session.prompt({ sessionID: automatic.sessionID, text: "TRIGGER_AUTOMATIC_CAPACITY_CHECK" })
  try {
    await test.until(() => autoBarrier.count() === 1, "automatic helper reaches provider")
    const call = test.calls[autoStart]
    await verifySummaryJob(call.scope.sessionID)
    assert.match(JSON.stringify(call.wire.messages), /AUTOMATIC_CAPACITY/)
  } finally { autoBarrier.release() }
  await test.client.experimental.session.wait({ sessionID: automatic.sessionID }, { signal: AbortSignal.timeout(45000) })
  assert.equal((await test.client.session.get({ sessionID: automatic.sessionID })).outcome, "failed")
  const autoCalls = test.calls.slice(autoStart)
  assert.equal(autoCalls.length, 1, "Neither the over-capacity automatic helper follow-up nor the held main request may reach the provider")
  assert.equal((await automatic.load()).policy.operations.length, 0)
  checks.push("automatic helpers still reject provider-anchored oversized follow-ups and never release an oversized main request")

  const supportsMediaRecovery = !/^2\.4\.[345]$/.test(test.hostVersion)
  if (supportsMediaRecovery) {
    const { controller } = await make()
    const { sessionID } = controller
    test.respond(() => undefined)
    test.usage(() => undefined)
    // Five seconds of silent 16 kHz, mono, signed 16-bit PCM.
    const wav = Buffer.alloc(44 + 160000)
    wav.write("RIFF")
    wav.writeUInt32LE(wav.length - 8, 4)
    wav.write("WAVEfmt ", 8)
    wav.writeUInt32LE(16, 16)
    wav.writeUInt16LE(1, 20)
    wav.writeUInt16LE(1, 22)
    wav.writeUInt32LE(16000, 24)
    wav.writeUInt32LE(32000, 28)
    wav.writeUInt16LE(2, 32)
    wav.writeUInt16LE(16, 34)
    wav.write("data", 36)
    wav.writeUInt32LE(wav.length - 44, 40)
    const data = wav.toString("base64")
    const file = { uri: `data:audio/wav;base64,${data}`, name: "clip.wav", source: { type: "inline" as const } }
    const files = [0, 10].map(start => ({ ...file, mention: { start, end: start + 9, text: "@clip.wav" } }))
    await test.client.session.prompt({ sessionID, text: "@clip.wav @clip.wav", files })
    await test.client.experimental.session.wait({ sessionID }, { signal: AbortSignal.timeout(45000) })
    const original = await test.client.session.context({ sessionID })
    const stored = original.find(message => message.type === "user")!
    assert.equal(stored.files?.length, 2)
    const checkClip = async () => {
      const units = (await storage.budget(sessionID))!.pending!.units
      assert.equal(units.filter(unit => unit.tokens === Math.ceil(data.length / 650)).length, 1)
      const wire = JSON.stringify(test.calls.at(-1)!.wire.messages)
      assert.equal(wire.match(/Attached file: clip\.wav/g)?.length, 1)
      assert.equal(wire.match(/does not support audio input/g)?.length, 1)
      assert.ok(!wire.includes(data))
    }
    await checkClip()
    const ids = (await controller.load()).blocks[0].sourceIDs
    await controller.deleteRanges([ids])
    await send(sessionID, "CHECK_REMOVED_CLIP")
    assert.doesNotMatch(JSON.stringify(test.calls.at(-1)!.wire.messages), /clip\.wav|does not support audio input/)
    await controller.restoreRanges([ids])
    await send(sessionID, "CHECK_RESTORED_CLIP")
    await checkClip()
    assert.deepEqual((await test.client.session.context({ sessionID })).slice(0, original.length), original)
    checks.push("duplicate inline audio is counted once before host filtering, removed and restored with its label on the next request")
  }

  for (const reported of [false, true]) {
    const { controller: media } = await make("AUTO_PER_TURN")
    await test.client.session.switchModel({ sessionID: media.sessionID, model: { providerID: "fixture", id: "fixture" } })
    test.usage(() => reported ? { input: 26959, output: 53, cached: 24704 } : undefined)
    test.respond((wire, scope) => scope.sessionID === media.sessionID && !wire.messages.some((message) => message.role === "tool")
      ? { tool: { name: "fixture_tool", input: { image: true } } } : undefined)
    const start = test.calls.length
    await send(media.sessionID, "MEDIA_BUDGET_IMAGE " + "Earlier useful facts. ".repeat(6000))
    assert.equal((await test.client.session.get({ sessionID: media.sessionID })).outcome, "succeeded")
    const calls = test.calls.slice(start)
    assert.equal(calls.length, 2, "Only the initial call and its image-bearing continuation may run; no compaction helpers")
    assert.ok(calls.every((call) => call.scope.sessionID === media.sessionID))
    const native = await test.client.session.context({ sessionID: media.sessionID })
    const tool = native.flatMap((message) => message.type === "assistant" ? message.content.filter((part) => part.type === "tool") : []).find((part) => part.name === "fixture_tool")!
    assert.equal(tool.state.status, "completed")
    if (tool.state.status !== "completed") throw new Error("Missing screenshot result")
    const image = tool.state.content.find((part) => part.type === "file")
    assert.ok(image?.type === "file")
    assert.ok(image.mime === "image/png" || image.mime === "image/jpeg")
    assert.ok(image.uri.startsWith(`data:${image.mime};base64,`))
    const result = { type: "content" as const, value: tool.state.content }
    const legacyCount = tokenCount(JSON.stringify(result))
    assert.ok(legacyCount > test.config.providers.fixture.models.fixture.limit.input, "Counting image bytes as text must exceed the fixture input limit")
    assert.ok(JSON.stringify(calls[1].wire.messages).includes(image.uri), "Stored image bytes must reach the provider unchanged")
    if (atLeast26(test.hostVersion, 4)) {
      assert.equal(image.name, "fixture-screenshot.png")
      assert.equal(JSON.stringify(calls[1].wire.messages).split(image.name).length, 2, "one hoisted image label")
    }
    const measured = await accounting(media)
    assert.equal(measured?.source, reported ? "provider-matched" : "local-fallback")
    assert.ok(measured!.tokens < 50000, JSON.stringify(measured))
    assert.ok(measured!.local < 40000)
    assert.equal((await media.load()).policy.operations.length, 0)
    checks.push(`large tool image reaches the next request intact without false AUTO or tail failure (${reported ? "provider-matched" : "local-fallback"})`)

    if (!reported && supportsMediaRecovery) {
      await media.prune((await media.load()).blocks[0].sourceIDs, { reasoning: true })
      const saved = (await media.load()).policy
      const retryStart = test.calls.length
      test.respond(() => test.calls.length === retryStart + 1
        ? { error: { status: 413, code: "request_too_large", message: "Request body too large" } }
        : undefined)
      await send(media.sessionID, "RETRY_WITHOUT_SCREENSHOT")
      const retry = test.calls.slice(retryStart)
      assert.equal(retry.length, 2)
      assert.ok(JSON.stringify(retry[0].wire.messages).includes(image.uri))
      assert.ok(!JSON.stringify(retry[1].wire.messages).includes(image.uri))
      assert.match(JSON.stringify(retry[1].wire.messages), /image was removed to reduce the request size/)
      for (const call of retry) {
        assert.equal(call.scope.sessionID, media.sessionID)
        const messages = JSON.stringify(call.wire.messages)
        assert.equal(messages.split("RETRY_WITHOUT_SCREENSHOT").length, 2)
        assert.doesNotMatch(messages, /REASONING_FIXTURE/)
      }
      const after = await test.client.session.context({ sessionID: media.sessionID })
      assert.equal((await test.client.session.get({ sessionID: media.sessionID })).outcome, "succeeded")
      assert.deepEqual(after.slice(0, native.length), native)
      assert.ok(!after.some(message => message.type === "compaction"))
      assert.deepEqual((await media.load()).policy, saved)
      checks.push("payload recovery retries without inline media, preserving the saved prune, native history and a single prompt")
    }

    if (reported) {
      const state = (await storage.budget(media.sessionID))!
      const imageUnit = budgetUnits([Message.tool({ id: tool.id, name: tool.name, result })], [], {}, FALLBACK_BASIS).at(-1)!
      assert.ok(state.pending?.units.some((unit) => unit.key === imageUnit.key))
      const oldUnits = state.pending!.units.map((unit) => unit.key === imageUnit.key ? { ...unit, tokens: tokenCount(JSON.stringify(result)) } : unit)
      assert.ok(oldUnits.some((unit) => unit.tokens === legacyCount))
      await storage.write(`budget-${hash(media.sessionID)}.json`, { ...state, version: 1, pending: { ...state.pending, units: oldUnits } })
      test.respond(() => undefined)
      await test.restart()
      const remote = remoteHost(test.client, media.sessionID)
      const current = await test.until(async () => { try { return await remote.load() } catch { return undefined } }, "media cache upgrade after restart")
      const controller = new Controller(remote.host, media.sessionID, settings(current.settings), remote.artifacts)
      await send(media.sessionID, "Continue with the same screenshot after the counting upgrade")
      const migrated = await accounting(controller)
      assert.equal(migrated?.source, "provider-unpaired")
      assert.equal(migrated?.reported?.input, 26959)
      assert.ok(migrated!.tokens >= 27012 && migrated!.tokens < 50000, JSON.stringify(migrated))
      assert.equal((await storage.read<{ version: number }>(`budget-${hash(media.sessionID)}.json`))?.version, 3)
      assert.equal((await controller.load()).policy.operations.length, 0)
      await send(media.sessionID, "Pair a fresh request using the corrected image count")
      assert.equal((await accounting(controller))?.source, "provider-matched")
      checks.push("version-1 image count cache is rebuilt after restart without false removal credit, retaining usage and regaining matched accounting")
    }
  }
  passed = true
} finally {
  for (const sessionID of sessions) await test.client.session.remove({ sessionID }).catch(() => {})
  await test.close({ passed, checks })
  console.log(JSON.stringify({ root: test.root, passed, checks: checks.length }))
}
