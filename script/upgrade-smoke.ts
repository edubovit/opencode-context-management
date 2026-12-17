import assert from "node:assert/strict"
import path from "node:path"
import { writeFile } from "node:fs/promises"
import { pathToFileURL } from "node:url"
import { mediaHashFromUri, withMediaRefs, type SessionMessageInfo } from "@opencode/client"
import { fixture } from "./host-fixture.ts"
import { Controller } from "../src/controller.ts"
import { remoteHost } from "../src/control.ts"
import { KEY, settings } from "../src/config.ts"
import { POLICY_VERSION, readPolicy } from "../src/ledger.ts"
import { hash, historyHash } from "../src/context.ts"
import { nativeFixture } from "../test/native-fixtures.ts"
import { syntheticImage } from "../test/media-fixture.ts"
import { preparePartitionUpgrade } from "./partition-upgrade-smoke.ts"

const [oldHost, newHost, baseline] = process.argv.slice(2)
if (!oldHost || !newHost || !baseline) throw new Error("Supply baseline/current host executables and an installed baseline source directory; use the same executable for a plugin-only upgrade")
const original = await import(pathToFileURL(path.resolve(baseline, "context.ts")).href)
const normalize = await import(pathToFileURL(path.resolve(baseline, "normalize.ts")).href)
const { rememberPolicy } = await import(pathToFileURL(path.resolve(baseline, "revert.ts")).href)
const { FALLBACK_BASIS } = await import(pathToFileURL(path.resolve(baseline, "tokens.ts")).href)
const test = await fixture(oldHost, undefined, { plugin: path.resolve(baseline) })
const checks: string[] = []

async function prepareForkUpgrade() {
  const parent = await test.client.session.create({ location: { directory: test.project }, title: "Fork upgrade", model: { providerID: "fixture", id: "fixture" } })
  const sessionID = parent.id
  const instructions = (value: string) => test.client.experimental.session.instructions.entry.put({ sessionID, key: "fork", value })
  const prompt = async (id: string, text: string) => {
    const start = test.calls.length
    await test.client.session.prompt({ sessionID: id, text })
    await test.client.experimental.session.wait({ sessionID: id }, { signal: AbortSignal.timeout(45000) })
    assert.equal((await test.client.session.get({ sessionID: id })).outcome, "succeeded")
    const calls = test.calls.slice(start).filter(call => call.scope.sessionID === id)
    assert.ok(calls.length)
    return JSON.stringify(calls[0].wire.messages)
  }
  await prompt(sessionID, "EXERCISE_TOOL FORK_FIRST")
  await instructions("FORK_OLD_INSTRUCTIONS")
  await prompt(sessionID, "FORK_RETAINED")
  await prompt(sessionID, "FORK_CUTOFF")
  const native = await test.client.session.context({ sessionID })
  const raw = normalize.transcriptView(parent, native)
  const [first, ...later] = original.turns(original.activeMessages(raw))
  const pruned = original.append(original.emptyPolicy(sessionID), original.operation("tool-prune-all", [first]))
  const policy = rememberPolicy(raw, original.append(pruned, { ...original.operation("brief", later), summary: "FORK_CROSSING_SUMMARY" }))
  await test.client.session.update({ sessionID, metadata: { [KEY]: policy } })
  const cutoff = native.findIndex(message => message.type === "user" && message.text === "FORK_CUTOFF")
  assert.ok(cutoff > 0)
  const prefix = native.slice(0, cutoff)
  const notice = (message: SessionMessageInfo) => message.type === "system" && message.metadata?.notice === "instructions"
  const previous = prefix.find(notice)
  assert.ok(previous)
  const payloads = (messages: SessionMessageInfo[]) => messages.map(({ id: _id, ...payload }) => payload)
  return async () => {
    await instructions("FORK_CURRENT_INSTRUCTIONS")
    assert.match(await prompt(sessionID, "FORK_AFTER_UPGRADE"), /FORK_CROSSING_SUMMARY/)
    const latest = (await test.client.session.context({ sessionID })).slice(cutoff).find(notice)
    assert.ok(latest)
    const retired = previous.metadata?.instructionDelta === undefined && latest.metadata?.instructionDelta !== undefined
    for (const committed of [false, true]) {
      if (committed) {
        await test.client.session.revert.stage({ sessionID, messageID: native[cutoff].id, files: false })
        await test.client.session.revert.commit({ sessionID })
      }
      const source = await test.client.session.context({ sessionID })
      const metadata = (await test.client.session.get({ sessionID })).metadata
      assert.deepEqual(metadata?.[KEY], policy)
      const child = await test.client.session.fork({ sessionID, ...(!committed && { before: native[cutoff].id }) })
      const saved = readPolicy(await test.client.session.get({ sessionID: child.id }))
      assert.deepEqual(saved.operations.map(op => op.mode), ["tool-prune-all"], "The fork hook must own the retained reduction before inspection")
      const stored = await test.client.message.list({ sessionID: child.id, order: "asc" })
      assert.deepEqual(payloads(stored.data), payloads(prefix))
      const copied = await test.client.session.context({ sessionID: child.id })
      const visible = committed ? source : retired ? prefix.filter(message => !notice(message)) : prefix
      assert.deepEqual(payloads(copied), payloads(visible))
      const wire = await prompt(child.id, "Verify fork pruning")
      assert.match(wire, /FORK_RETAINED/)
      assert.match(wire, /Tool output pruned/)
      assert.match(wire, /FORK_CURRENT_INSTRUCTIONS/)
      assert.doesNotMatch(wire, /HEAD_FIXTURE|FORK_CROSSING_SUMMARY|FORK_CUTOFF|FORK_AFTER_UPGRADE/)
      if (retired) assert.doesNotMatch(wire, /FORK_OLD_INSTRUCTIONS/)
      const remote = remoteHost(test.client, child.id)
      const controller = new Controller(remote.host, child.id, settings((await remote.load()).settings), remote.artifacts)
      await controller.restoreRanges([saved.operations[0].sourceIDs])
      assert.match(await prompt(child.id, "Verify fork restoration"), /HEAD_FIXTURE/)
      await controller.dispose()
      await remote.close()
      assert.deepEqual((await test.client.session.get({ sessionID })).metadata, metadata)
      assert.deepEqual(await test.client.session.context({ sessionID }), source)
    }
    checks.push(`partial fork (${retired ? "superseded" : "retained"} instruction notices) and immediate post-commit fork independently restore saved pruning without a parent write`)
  }
}

let passed = false
try {
  const source = await test.client.session.create({ location: { directory: test.project }, model: { providerID: "fixture", id: "fixture" } })
  const messages: SessionMessageInfo[] = nativeFixture().native.map(message => {
    if (message.type !== "assistant") return message
    return { ...message, model: source.model!, providerState: { step: "native-step" }, content: message.content.map(part => {
      if (part.type === "tool") return { ...part, providerState: { call: "native-call" }, state: { ...part.state, content: [{ type: "text" as const, text: "HEAD_0 ".repeat(50) + "x\uFEFFword\n".repeat(300) + " TAIL_0".repeat(50) }] } }
      const { native, ...rest } = part
      return { ...rest, state: native ?? { phase: "native-text" } }
    }) }
  })
  const firstUser = messages.find(message => message.type === "user")!
  if (firstUser.type !== "user") throw new Error("Missing fixture user")
  firstUser.files = [{ mime: "image/png", name: "synthetic.png", data: syntheticImage.uri.split(",")[1], source: { type: "uri", uri: "fixture:synthetic.png" } }]
  const assistant = messages.find(message => message.type === "assistant")!
  if (assistant.type !== "assistant") throw new Error("Missing fixture assistant")
  const tool = assistant.content.find(part => part.type === "tool")!
  if (tool.type !== "tool" || tool.state.status !== "completed") throw new Error("Missing fixture tool")
  tool.state.content.push(syntheticImage)
  messages.splice(messages.indexOf(assistant), 0,
    { ...assistant, id: "msg_failed_reasoning", error: { type: "aborted", message: "Synthetic failure" }, content: [{ type: "reasoning", text: "FAILED_REASONING_MUST_STAY_OMITTED", time: { created: 2, completed: 3 } }] },
    { ...assistant, id: "msg_interrupted_reasoning", finish: undefined, content: [{ type: "reasoning", text: "INTERRUPTED_REASONING_MUST_STAY_OMITTED", time: { created: 2 } }] },
    { ...assistant, id: "msg_finished_reasoning", content: [{ type: "reasoning", text: "FINISHED_WITH_OPEN_PART_CLOCK", time: { created: 2 } }, { type: "text", text: "Finished reply" }] },
    { ...assistant, id: "msg_only_reasoning", content: [{ type: "reasoning", text: "FINISHED_REASONING_ONLY", time: { created: 2, completed: 3 } }] },
    { ...assistant, id: "msg_failed_text", error: { type: "unknown", message: "Synthetic failed stream" }, content: [{ type: "text", text: "CUT_TEXT_MUST_STAY_OMITTED" }, { ...tool, id: "call_unrun_omitted", state: { status: "error", input: {}, error: { type: "tool.cancelled", message: "Cancelled before running" } } }] })
  await test.client.session.remove({ sessionID: source.id })
  const session = await test.client.experimental.session.import({ info: source, messages: JSON.parse(JSON.stringify(messages)), location: { directory: test.project } })
  const before = await test.client.session.context({ sessionID: session.id })
  const raw = normalize.transcriptView(session, before)
  let policy = original.emptyPolicy(session.id)
  const blocks = () => original.project(original.activeMessages(raw), policy)
  const rule = { unit: "tokens", threshold: 100, head: 12, tail: 12, encoding: "o200k_base", library: FALLBACK_BASIS.library }
  policy = original.append(policy, { ...original.operation("tool-prune", [blocks()[0]], rule), pruneReason: true })
  const prunedMessages = historyHash(blocks()[0].messages)
  const savedOutput = blocks()[0].messages.flatMap((message: { parts: { callID?: string; state?: { output?: string } }[] }) => message.parts).find((part: { callID?: string }) => part.callID === tool.id)?.state?.output
  assert.equal(typeof savedOutput, "string")
  policy = original.append(policy, { ...original.operation("compact", blocks().slice(0, 2)), summary: "UPGRADE_SAVED_SUMMARY" })
  policy = rememberPolicy(raw, policy)
  await test.client.session.update({ sessionID: session.id, metadata: JSON.parse(JSON.stringify({ ...session.metadata, [KEY]: policy })) })
  checks.push(`saved reductions with signed synthetic native data created on ${test.hostVersion}`)
  const continued = await test.client.session.create({ location: { directory: test.project }, model: source.model })
  await test.client.session.prompt({ sessionID: continued.id, text: "EXERCISE_TOOL before background continuation" })
  await test.client.experimental.session.wait({ sessionID: continued.id }, { signal: AbortSignal.timeout(45000) })
  const continuedNative = await test.client.session.context({ sessionID: continued.id })
  const continuedRaw = normalize.transcriptView(continued, continuedNative)
  const continuedPolicy = rememberPolicy(continuedRaw, original.append(original.emptyPolicy(continued.id), original.operation("tool-prune-all", original.turns(original.activeMessages(continuedRaw)))))
  await test.client.session.update({ sessionID: continued.id, metadata: JSON.parse(JSON.stringify({ [KEY]: continuedPolicy })) })
  await test.client.session.synthetic({ sessionID: continued.id, text: "BACKGROUND_RESULT_BEFORE_UPGRADE" })
  await test.client.experimental.session.wait({ sessionID: continued.id }, { signal: AbortSignal.timeout(45000) })
  const previousOutcome = (await test.client.session.get({ sessionID: continued.id })).outcome
  const verifyFork = await prepareForkUpgrade()
  const verifyPartition = await preparePartitionUpgrade(test, baseline)
  for (const entry of test.config.plugins) if (typeof entry !== "string") entry.package = path.join(test.repo, "src")
  Object.assign(test.config, { experimental: { ...test.config.experimental, media_blob: true } })
  await writeFile(test.configPath, JSON.stringify(test.config))
  await test.restart(newHost)
  await verifyFork()
  if (verifyPartition) {
    await verifyPartition()
    checks.push("baseline partition, pruned middle sibling and layered summary preserve exact wire requests and native history across upgrade and restoration")
  }
  const continuedRemote = remoteHost(test.client, continued.id)
  const continuedInitial = await continuedRemote.load()
  const continuedController = new Controller(continuedRemote.host, continued.id, settings(continuedInitial.settings), continuedRemote.artifacts)
  assert.deepEqual((await continuedController.load()).policy, { ...continuedPolicy, version: POLICY_VERSION })
  assert.deepEqual((await test.client.session.get({ sessionID: continued.id })).metadata?.[KEY], continuedPolicy, "Reading an older ledger must not rewrite its saved operations or envelope")
  await test.client.session.synthetic({ sessionID: continued.id, text: "CONTINUE_AFTER_UPGRADE" })
  await test.client.experimental.session.wait({ sessionID: continued.id }, { signal: AbortSignal.timeout(45000) })
  assert.equal((await test.client.session.get({ sessionID: continued.id })).outcome, "succeeded")
  assert.match(JSON.stringify(test.requests.at(-1)), /BACKGROUND_RESULT_BEFORE_UPGRADE/)
  assert.match(JSON.stringify(test.requests.at(-1)), /Tool output pruned/)
  await continuedController.restoreRanges([continuedPolicy.operations[0].sourceIDs])
  await test.client.session.synthetic({ sessionID: continued.id, text: "VERIFY_RESTORED_PREFIX" })
  await test.client.experimental.session.wait({ sessionID: continued.id }, { signal: AbortSignal.timeout(45000) })
  assert.equal((await test.client.session.get({ sessionID: continued.id })).outcome, "succeeded")
  assert.match(JSON.stringify(test.requests.at(-1)), /HEAD_FIXTURE/)
  assert.match(JSON.stringify(test.requests.at(-1)), /BACKGROUND_RESULT_BEFORE_UPGRADE/)
  assert.equal(hash((await test.client.session.context({ sessionID: continued.id })).slice(0, continuedNative.length)), hash(continuedNative))
  await continuedController.dispose()
  await continuedRemote.close()
  checks.push(`saved final-turn pruning followed by synthetic continuation (${previousOutcome} on baseline) survives upgrade without ledger repair; next request and restoration preserve the result`)
  const remote = remoteHost(test.client, session.id)
  const inspected = await remote.load()
  const controller = new Controller(remote.host, session.id, settings(inspected.settings), remote.artifacts)
  const loaded = await controller.load()
  assert.equal(loaded.blocks[0].kind, "compact")
  assert.deepEqual(loaded.policy, { ...policy, version: POLICY_VERSION })
  assert.deepEqual((await test.client.session.get({ sessionID: session.id })).metadata?.[KEY], policy)
  assert.equal(historyHash(normalize.transcriptView(session, before)), historyHash(loaded.raw))
  const forked = await test.client.session.fork({ sessionID: session.id })
  assert.equal(readPolicy(await test.client.session.get({ sessionID: forked.id })).sessionID, forked.id,
    "The fork hook must verify the hydrated media before any inspector read")
  const forkRemote = remoteHost(test.client, forked.id)
  const forkInitial = await forkRemote.load()
  const forkController = new Controller(forkRemote.host, forked.id, settings(forkInitial.settings), forkRemote.artifacts)
  const forkView = await forkController.load()
  assert.equal(forkView.blocks[0].kind, "compact")
  await forkController.restoreRanges([forkView.blocks[0].sourceIDs])
  const forkExpanded = await forkController.load()
  assert.equal(forkExpanded.blocks[0].reasonPruned, true)
  assert.equal((await test.client.session.context({ sessionID: forked.id })).filter(message => message.type === "user").flatMap(message => message.files ?? [])[0].data, firstUser.files[0].data)
  const refs = (await withMediaRefs(test.client).message.list({ sessionID: forked.id })).data
  const toolRef = refs.flatMap(message => message.type === "assistant" ? message.content : []).flatMap(part => part.type === "tool" && part.state.status === "completed" ? part.state.content : []).find(part => part.type === "file")
  const mediaHash = toolRef?.type === "file" && mediaHashFromUri(toolRef.uri)
  assert.ok(mediaHash, "Forked tool media must be backed by an actual media: blob reference")
  assert.equal(Buffer.from(await test.client.experimental.media.get({ hash: mediaHash })).toString("base64"), firstUser.files[0].data)
  await test.client.session.prompt({ sessionID: forked.id, text: "Verify blob-backed fork media after expansion" })
  await test.client.experimental.session.wait({ sessionID: forked.id }, { signal: AbortSignal.timeout(45000) })
  assert.equal((await test.client.session.get({ sessionID: forked.id })).outcome, "succeeded")
  const forkWire = JSON.stringify(test.requests.at(-1)!.messages)
  assert.equal(forkWire.split(syntheticImage.uri).length - 1, 2, "Both hydrated user and tool media must reach the fork's provider")
  assert.doesNotMatch(forkWire, /(?:FAILED|INTERRUPTED)_REASONING_MUST_STAY_OMITTED/)
  assert.doesNotMatch(forkWire, /CUT_TEXT_MUST_STAY_OMITTED|call_unrun_omitted/)
  assert.doesNotMatch(forkWire, /FINISHED_WITH_OPEN_PART_CLOCK|FINISHED_REASONING_ONLY/, "Summary expansion keeps the saved reasoning prune in effect")
  assert.deepEqual((await controller.load()).policy, { ...policy, version: POLICY_VERSION })
  assert.deepEqual((await test.client.session.get({ sessionID: session.id })).metadata?.[KEY], policy)
  await forkController.dispose()
  await forkRemote.close()
  const send = async (text: string) => {
    await test.client.session.prompt({ sessionID: session.id, text })
    await test.client.experimental.session.wait({ sessionID: session.id }, { signal: AbortSignal.timeout(45000) })
    assert.equal((await test.client.session.get({ sessionID: session.id })).outcome, "succeeded")
    const wire = JSON.stringify(test.requests.at(-1))
    assert.doesNotMatch(wire, /(?:FAILED|INTERRUPTED)_REASONING_MUST_STAY_OMITTED/)
    assert.doesNotMatch(wire, /CUT_TEXT_MUST_STAY_OMITTED|call_unrun_omitted/)
    return wire
  }
  assert.match(await send("First request after upgrade"), /UPGRADE_SAVED_SUMMARY/)
  await controller.restoreRanges([loaded.blocks[0].sourceIDs])
  const pruned = await controller.load()
  assert.equal(pruned.blocks[0].reasonPruned, true)
  assert.equal(historyHash(pruned.blocks[0].messages), prunedMessages)
  const wire = await send("First request after summary expansion")
  assert.doesNotMatch(wire, /FINISHED_WITH_OPEN_PART_CLOCK/, "The saved reasoning prune also hides newly replayable finished reasoning on the original session")
  assert.ok(!wire.includes("UPGRADE_SAVED_SUMMARY") && !wire.includes("REASON_0") && wire.includes(JSON.stringify(savedOutput).slice(1, -1)))
  await controller.restoreRanges([pruned.blocks[0].sourceIDs])
  const restored = await send("First request after pruning restoration")
  assert.ok(restored.includes("REASON_0") && restored.includes("HEAD_0") && restored.includes("data:image/png;base64,"))
  assert.equal(restored.match(/FINISHED_WITH_OPEN_PART_CLOCK/g)?.length, 1, "Restoring pruning returns exactly the finished reasoning now replayed by the host")
  // OpenAI Chat 2.6 skips reasoning-only messages *after* the canonical hook.
  assert.equal(restored.match(/FINISHED_REASONING_ONLY/g)?.length ?? 0, /^2\.[45]\./.test(test.hostVersion) ? 1 : 0)
  assert.match(JSON.stringify((await controller.load()).blocks[0].messages), /FINISHED_REASONING_ONLY/)
  const current = await test.client.session.context({ sessionID: session.id })
  assert.equal(historyHash(normalize.transcriptView(session, before)), historyHash((await controller.load()).raw.slice(0, before.length)))
  const snapshot = hash(current)
  await remote.close()
  await test.restart()
  assert.equal(hash(await test.client.session.context({ sessionID: session.id })), snapshot)
  const cold = remoteHost(test.client, forked.id)
  const restoredFork = await cold.load()
  assert.equal(restoredFork.messages[0].parts.find(part => part.type === "file")?.url, syntheticImage.uri,
    "A cold RPC read must hydrate the fork without a prior context hook")
  assert.ok(restoredFork.messages.some(message => message.parts.some(part => part.type === "tool" &&
    part.state.status === "completed" && part.state.attachments?.some(file => file.url === syntheticImage.uri))))
  await cold.close()
  checks.push(`unchanged ledger fingerprints, omitted failed reasoning, blob-backed fork media, same-model continuation, layered restoration and restart on ${test.hostVersion}`)
  passed = true
} finally {
  await test.close({ passed, checks })
  console.log(JSON.stringify({ root: test.root, passed, checks: checks.length }))
}
