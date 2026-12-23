import { test } from "node:test"
import assert from "node:assert/strict"
import { rpcCall as call, serverFixture as setup } from "./server-fixture.ts"
import { Autocompaction } from "../src/autocompaction.ts"
import { KEY, settings, VERSION } from "../src/config.ts"
import { AUTO_KEY } from "../src/auto-state.ts"
import { activeMessages, append, blockMessages, emptyPolicy, hash, historyHash, operation, project, readPolicy, splitOperation } from "../src/context.ts"
import { rememberPolicy } from "../src/revert.ts"
import { transcriptView } from "../src/normalize.ts"
import { turnIndex, toolStatus } from "../src/status.ts"
import { FALLBACK_BASIS } from "../src/tokens.ts"
import { nativeFixture, nativeSession } from "./native-fixtures.ts"
import { remoteHost } from "../src/control.ts"
import { Controller } from "../src/controller.ts"
import type { OpenCodeClient } from "@opencode/client"

test("observation reads running context without initialization, gate validation or writes", async t => {
  const mock = await setup(t), { native } = nativeFixture()
  const session = mock.sessions.get("ses_native")!
  session.parentID = "ses_parent"
  session.metadata = { unrelated: { keep: true }, [AUTO_KEY]: { strategy: "AUTO_PER_TURN", pause: { id: "old", phase: "auto" } } }
  mock.messages.set(session.id, native)
  t.mock.method(Autocompaction.prototype, "state", async () => { throw new Error("Must not validate a gate") })
  t.mock.method(mock.context.session, "update", async () => { throw new Error("Must not write") })
  let finish!: () => void
  t.mock.method(mock.context.session, "wait", () => new Promise<void>(resolve => { finish = resolve }))
  const before = hash({ session, native })
  const observed = await mock.rpc.observe({ sessionID: session.id }, call)
  assert.ok("messages" in observed)
  assert.equal(observed.idle, false)
  assert.equal(observed.auto.pause, undefined)
  assert.equal(observed.messages.length, native.length)
  assert.equal(hash({ session, native }), before)
  assert.deepEqual(mock.state.created, [])
  assert.deepEqual(mock.state.interrupted, [])
  finish()
})

test("observation refuses foreign ledgers, changed snapshots, moved sessions and unload without repair", async t => {
  const mock = await setup(t), session = mock.sessions.get("ses_native")!
  session.parentID = "ses_parent"
  session.metadata = { [KEY]: emptyPolicy("ses_parent") }
  const original = hash(session.metadata)
  await assert.rejects(() => mock.rpc.observe({ sessionID: session.id }, call), /belongs/)
  assert.equal(hash(session.metadata), original)
  session.metadata = { [KEY]: emptyPolicy(session.id) }
  const context = mock.context.session.context
  t.mock.method(mock.context.session, "context", async (input: { sessionID: string }) => {
    session.metadata = { [KEY]: { ...emptyPolicy(session.id), epoch: "changed" } }
    return context(input)
  })
  await assert.rejects(() => mock.rpc.observe({ sessionID: session.id }, call), /changed/)
  session.location = { directory: "/elsewhere" }
  await assert.rejects(() => mock.rpc.observe({ sessionID: session.id }, call), /location/)
  await mock.close()
  await assert.rejects(() => mock.rpc.observe({ sessionID: session.id }, call), /unloaded/)
})

test("child browser pages direct children, excludes helpers and does not trust cursor filters", async t => {
  const mock = await setup(t)
  const child = { ...nativeSession("ses_child"), parentID: "ses_native", title: "Worker" }
  const helper = { ...nativeSession("ses_helper"), parentID: "ses_native", metadata: { context_manager_job: true } }
  const unrelated = { ...nativeSession("ses_other"), parentID: "ses_other_parent" }
  t.mock.method(mock.context.session, "list", async (input?: { parentID?: string | null; cursor?: string }) => {
    assert.equal(input?.parentID, "ses_native")
    return { data: input?.cursor ? [child] : [child, ...Array.from({ length: 48 }, () => helper), unrelated], cursor: { next: "next-page" } }
  })
  const page = await mock.rpc.children({ sessionID: "ses_native" }, call)
  assert.ok("items" in page)
  assert.deepEqual(page.items.map(item => item.id), [child.id])
  assert.equal(page.next, "next-page")
  assert.equal(page.items[0].status, "Idle")
  const last = await mock.rpc.children({ sessionID: "ses_native", cursor: page.next }, call)
  assert.ok("items" in last)
  assert.equal(last.next, undefined)
  assert.deepEqual(mock.state.created, [])
})

async function connected(t: Parameters<typeof setup>[0], readOnly: boolean) {
  const mock = await setup(t)
  mock.messages.set("ses_native", nativeFixture().native)
  const calls: string[] = []
  const client = { session: mock.context.session, rpc: () => new Proxy({}, { get: (_target, method: string) => async (input: unknown, options: { location: unknown }) => {
    calls.push(method)
    assert.deepEqual(options.location, { directory: "/fixture" })
    return (mock.rpc as unknown as Record<string, (input: unknown, call: unknown) => Promise<unknown>>)[method](input, call)
  } }) } as unknown as OpenCodeClient
  const remote = remoteHost(client, "ses_native", readOnly)
  const controller = new Controller(remote.host, "ses_native", settings(), remote.artifacts)
  return { mock, calls, remote, controller }
}

test("reconnected inspectors resolve the current client and recheck the plugin version on refresh", async () => {
  const calls: string[] = []
  const connect = (directory: string, version: string) => ({
    session: { get: async () => ({ location: { directory } }) },
    rpc: () => ({ inspect: async (_: unknown, options: { location: { directory: string } }) => {
      assert.equal(options.location.directory, directory)
      calls.push(directory)
      return { version }
    } }),
  }) as unknown as OpenCodeClient
  let client = connect("first", VERSION)
  const remote = remoteHost(() => client, "ses_native")
  await remote.load()
  client = connect("second", "old")
  await assert.rejects(remote.load(), /versions differ/)
  client = connect("reloaded", VERSION)
  await Promise.all([remote.load(), remote.load()])
  assert.deepEqual(calls, ["first", "second", "reloaded"])
  await remote.close()
})

test("the writable inspector gets history and AUTO state from the same response, with fresh checks for edits", async t => {
  const { calls, controller, remote, mock } = await connected(t, false)
  const loaded = await controller.load()
  assert.deepEqual(calls, ["inspect"])
  assert.equal(loaded.auto?.strategy, "AUTO_PER_TURN")
  mock.sessions.get("ses_native")!.metadata![AUTO_KEY] = { strategy: "MANUAL" }
  assert.equal((await remote.host.auto!.state("ses_native")).strategy, "MANUAL")
  assert.equal((await controller.load()).auto?.strategy, "MANUAL")
  calls.length = 0
  await controller.requireIdle()
  assert.deepEqual(calls, ["idle"])
  await remote.close()
  await assert.rejects(controller.requireIdle(), /not active|closed/)
})

test("read-only remote coalesces snapshots and rejects every mutation without RPC side effects", async t => {
  const { mock, calls, controller, remote } = await connected(t, true)
  const loaded = await controller.load()
  assert.deepEqual(calls, ["observe"])
  assert.equal(loaded.idle, true)
  for (const run of [
    () => controller.pruneRanges([loaded.blocks[0].sourceIDs]),
    () => controller.restoreRanges([loaded.blocks[0].sourceIDs]),
    () => controller.summarize("brief", loaded.blocks[0].sourceIDs),
    () => remote.host.createJob(),
    () => remote.host.messages("ses_job"),
    () => remote.host.progress!("ses_job"),
    () => remote.host.generate("ses_job", { providerID: "fixture", modelID: "model" }, "Do not send"),
    () => remote.host.update("ses_native", {}, { revision: 0, fingerprint: "unchanged" }),
    () => remote.host.auto!.command("ses_native", { action: "abort", pauseID: "unused" }),
    () => remote.artifacts.write("unused", {}),
  ]) await assert.rejects(async () => run(), /read-only/)
  await controller.dispose()
  await remote.close()
  assert.deepEqual(calls, ["observe"])
  assert.deepEqual(mock.state.created, [])
  assert.deepEqual(mock.state.interrupted, [])
})

test("the projected observer stays passive and uses the retained turn index during staged undo", async t => {
  const { mock, calls, controller, remote } = await connected(t, true)
  const session = mock.sessions.get("ses_native")!
  session.revert = { messageID: "msg_u2" }
  session.parentID = "ses_parent"
  const initial = hash(session)
  t.mock.method(Autocompaction.prototype, "state", async () => { throw new Error("Cannot validate a gate") })
  const update = t.mock.method(mock.context.session, "update")
  const [a, b] = await Promise.all([controller.view(), controller.view()])
  assert.equal(a, b)
  assert.ok("sourceTurns" in a)
  assert.equal(a.idle, true)
  assert.equal(a.blocks.length, 2)
  assert.deepEqual(a.sourceTurns, [...turnIndex(activeMessages(transcriptView(session, mock.messages.get(session.id)!), session.revert))])
  await assert.rejects(controller.deleteRanges([a.blocks[0].sourceIDs]), /read-only/)
  await assert.rejects(controller.dump("fixture"), /read-only/)
  assert.deepEqual(calls, ["observeView"])
  assert.equal(hash(session), initial)
  assert.equal(update.mock.callCount(), 0)
  await remote.close()
})

test("projected inspection keeps summarized and pruned attachments server-side and restores exact originals", async t => {
  const { mock, calls, controller, remote } = await connected(t, false)
  const session = mock.sessions.get("ses_native")!
  const native = mock.messages.get(session.id)!
  for (const m of native) if (m.type === "assistant" && m.id !== "msg_a2") {
    const tool = m.content.find(p => p.type === "tool")!
    assert.ok(tool.state.status === "completed")
    tool.state.content.push({ type: "file", mime: "image/png", uri: `data:image/png;base64,${"YWJj".repeat(30000)}` })
  }
  const original = hash(native)
  const raw = transcriptView(session, native)
  const empty = emptyPolicy(session.id)
  const [first, second] = project(activeMessages(raw), empty)
  const policy = append(append(empty, { ...operation("compact", [first]), summary: "Earlier result" }), operation("tool-prune-all", [second]))
  session.metadata = { [KEY]: rememberPolicy(raw, policy), unrelated: "Keep locally" }
  const reads = t.mock.method(mock.context.session, "context")
  const view = await controller.view()
  assert.ok("sourceTurns" in view)
  assert.equal(reads.mock.callCount(), 1)
  assert.equal(view.fingerprint, historyHash(raw))
  assert.deepEqual(view.sourceTurns, [...turnIndex(activeMessages(raw))])
  assert.doesNotMatch(JSON.stringify(view), /data:image|HEAD_0|HEAD_1|Keep locally|"previous"|"pruning"|"segments"/)
  const full = await controller.load()
  assert.deepEqual(blockMessages(view.blocks), JSON.parse(JSON.stringify(blockMessages(full.blocks))))
  assert.deepEqual(view.policy, full.policy)
  assert.deepEqual(toolStatus(view.blocks, view.pruneRule), toolStatus(full.blocks, full.pruneRule))
  assert.deepEqual(controller.defaultModel(view), controller.defaultModel(full))
  const n = reads.mock.callCount()
  calls.length = 0
  await remote.host.auto!.state(session.id)
  await controller.requireIdle()
  await remote.host.models()
  assert.equal(reads.mock.callCount(), n)
  await controller.deleteRanges([view.blocks[2].sourceIDs])
  assert.equal(reads.mock.callCount() - n, 4, "one view and independent server admission, recheck and persistence reads")
  assert.deepEqual(calls, ["state", "idle", "models", "idle", "inspectView", "commit"])
  await controller.restoreRanges(view.blocks.map(b => b.sourceIDs))
  const after = await controller.view()
  assert.equal(after.fingerprint, view.fingerprint)
  assert.deepEqual(blockMessages(after.blocks), JSON.parse(JSON.stringify(activeMessages(raw))))
  assert.equal(hash(native), original)
  assert.equal(session.metadata.unrelated, "Keep locally")
  await remote.close()
})

test("projected merged siblings retain distinct top pruning targets without transporting layer bodies", async t => {
  const { mock, controller, remote } = await connected(t, false)
  const session = mock.sessions.get("ses_native")!
  const native = mock.messages.get(session.id)!.filter(m => m.type === "assistant" || m.id === "msg_u0")
  mock.messages.set(session.id, native)
  const raw = transcriptView(session, native)
  let policy = emptyPolicy(session.id)
  const blocks = () => project(raw, policy)
  const split = splitOperation(blocks()[0], 3, FALLBACK_BASIS, { minSplitTokens: 2, minTokens: 1 })
  policy = append(policy, split.operation)
  policy = append(policy, operation("prune-reason", [blocks()[0]]))
  const earlier = blockMessages(blocks())
  for (const index of [0, 2]) policy = append(policy, operation("tool-prune-all", [blocks()[index]]))
  policy = append(policy, { ...operation("partition", blocks()), cuts: [] })
  session.metadata = { [KEY]: rememberPolicy(raw, policy) }
  const view = await controller.view()
  assert.equal(view.blocks.length, 1)
  assert.equal(view.blocks[0].restorePruning?.length, 2)
  assert.doesNotMatch(JSON.stringify(view), /HEAD_0|HEAD_2|"previous"|"pruning"|"segments"/)
  const ids = [view.blocks[0].sourceIDs]
  await controller.restoreRanges(ids)
  assert.deepEqual(blockMessages((await controller.view()).blocks), JSON.parse(JSON.stringify(earlier)))
  await controller.restoreRanges(ids)
  assert.deepEqual(blockMessages((await controller.view()).blocks), JSON.parse(JSON.stringify(raw)))
  await remote.close()
})

test("mutating an unselected source after a projected preview prevents commit", async t => {
  const { mock, controller, remote } = await connected(t, false)
  const session = mock.sessions.get("ses_native")!
  const update = remote.host.update
  const native = mock.messages.get(session.id)!
  const user = native.findLast(m => m.type === "user")!
  remote.host.update = async (...args) => {
    user.text = "Changed before RPC"
    await update(...args)
  }
  const { blocks } = await controller.view()
  await assert.rejects(controller.deleteRanges([blocks[0].sourceIDs]), /changed/)
  assert.equal(readPolicy(session).revision, 0)
  await remote.close()
})

test("lightweight catalog and dump calls refuse version or settings drift before reading history", async t => {
  const { mock, controller, remote } = await connected(t, false)
  await controller.view()
  const reads = t.mock.method(mock.context.session, "context")
  const write = t.mock.method(mock.store, "write")
  for (const method of [mock.rpc.models, mock.rpc.dump]) {
    await assert.rejects(method({ sessionID: "ses_native", version: "older" }, call), /versions differ/)
    await assert.rejects(method({ sessionID: "ses_native", settingsHash: "older" }, call), /settings changed/)
  }
  assert.equal(reads.mock.callCount(), 0)
  assert.equal(write.mock.callCount(), 0)
  await controller.dump("fixture")
  assert.equal(reads.mock.callCount(), 1)
  assert.equal(write.mock.callCount(), 1)
  await remote.close()
})
