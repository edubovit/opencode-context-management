import { test } from "node:test"
import assert from "node:assert/strict"
import { Message } from "@opencode/ai"
import type { SessionInfo, SessionMessageInfo } from "@opencode/client"
import { pluginHost } from "../src/host.ts"
import { activeMessages, append, emptyPolicy, hash, operation, project, readPolicy, splitAfter, type Policy } from "../src/context.ts"
import { transcriptView } from "../src/normalize.ts"
import { projectRequest } from "../src/projection.ts"
import { rememberPolicy } from "../src/revert.ts"
import { KEY } from "../src/config.ts"
import { AUTO_KEY } from "../src/auto-state.ts"
import { nativeFixture } from "./native-fixtures.ts"
import { mockContext } from "./host-mock.ts"
import { setupServer } from "../src/server.ts"
import { Storage } from "../src/storage.ts"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"

function setup() {
  const mock = mockContext()
  const source = nativeFixture()
  mock.sessions.set(source.session.id, source.session)
  mock.messages.set(source.session.id, source.native)
  let policy = emptyPolicy(source.session.id)
  const blocks = () => project(activeMessages(transcriptView(source.session, source.native)), policy)
  const save = (op: Policy["operations"][number]) => {
    policy = append(policy, op)
    source.session.metadata = JSON.parse(JSON.stringify({ unrelated: "keep", [KEY]: policy, [AUTO_KEY]: { strategy: "MANUAL", pause: { id: "stale" } } }))
  }
  const fork = (id: string, parent = source.session, before?: string) => {
    const native = mock.messages.get(parent.id)!
    const selected = before ? native.slice(0, native.findIndex((message) => message.id === before)) : native
    const info: SessionInfo = { ...structuredClone(parent), id, parentID: undefined, time: { created: 1000, updated: 1000 }, fork: { sessionID: parent.id, boundary: { type: before ? "before" : "through", messageID: before ?? native.at(-1)!.id } } }
    const messages = selected.map((message, index) => ({ ...structuredClone(message), id: `msg_${id}_${index}` }))
    mock.sessions.set(id, info)
    mock.messages.set(id, messages)
    return { info, messages, ids: new Map(selected.map((message, index) => [message.id, messages[index].id])) }
  }
  return { mock, source, blocks, save, fork, get policy() { return policy }, adapter: pluginHost(mock.context) }
}

test("a full fork inherits summaries, deletion and pruning as independent reversible layers", async () => {
  const f = setup()
  f.save({ ...operation("tool-prune-all", [f.blocks()[0]]), pruneReason: true })
  f.save({ ...operation("compact", f.blocks().slice(0, 2)), summary: "PARENT_SUMMARY" })
  f.save(operation("delete", [f.blocks()[1]]))
  const original = hash({ session: f.source.session, native: f.source.native })
  const fork = f.fork("ses_fork")
  const session = await f.adapter.host.session(fork.info.id)
  let policy = readPolicy(session)
  const raw = await f.adapter.host.messages(session.id)
  const blocks = () => project(activeMessages(raw), policy)
  assert.equal(policy.sessionID, session.id)
  assert.deepEqual(blocks().map((block) => block.kind), ["compact", "deleted"])
  assert.equal(session.metadata?.unrelated, "keep")
  assert.deepEqual(session.metadata?.[AUTO_KEY], { strategy: "MANUAL" })
  policy = append(policy, operation("expand", blocks()))
  assert.deepEqual(blocks().map((block) => block.kind), ["turn", "turn", "turn"])
  assert.equal(blocks()[0].allToolsPruned, true)
  policy = append(policy, operation("expand", [blocks()[0]]))
  const incoming = f.source.canonical.map((message) => message.id ? Message.make({ ...message, id: fork.ids.get(message.id) }) : message)
  assert.deepEqual(projectRequest(fork.messages, raw, incoming, policy), incoming)
  await f.adapter.host.update(session.id, { ...session.metadata, [KEY]: policy })
  assert.equal(hash({ session: f.source.session, native: f.source.native }), original)
  f.mock.sessions.delete(f.source.session.id)
  assert.equal(readPolicy(await f.adapter.host.session(session.id)).revision, policy.revision)
  await f.adapter.close()
})

test("fork before a turn retains earlier summaries and expands only a boundary-crossing summary", async () => {
  const f = setup()
  f.save({ ...operation("brief", [f.blocks()[0]]), summary: "EARLIER_SUMMARY" })
  f.save(operation("prune-reason", [f.blocks()[1]]))
  f.save({ ...operation("compact", f.blocks().slice(1)), summary: "CROSSES_CUTOFF" })
  const fork = f.fork("ses_partial", undefined, "msg_u2")
  const session = await f.adapter.host.session(fork.info.id)
  const raw = await f.adapter.host.messages(session.id)
  const policy = readPolicy(session)
  const blocks = project(activeMessages(raw), policy)
  assert.deepEqual(blocks.map((block) => block.kind), ["brief", "turn"])
  assert.equal(blocks[1].reasonPruned, true)
  assert.ok(!JSON.stringify(blocks).includes("CROSSES_CUTOFF"))
  assert.ok(!JSON.stringify(blocks).includes("QUESTION_2"))
  const restored = project(activeMessages(raw), append(policy, operation("expand", blocks)))
  assert.equal(restored[1].reasonPruned, undefined)
  assert.equal(f.blocks()[1].kind, "compact")
  await f.adapter.close()
})

for (const mode of ["tool-prune-all", "tool-delete"] as const) test(`partial forks retain ${mode} across the cutoff and restore each retained turn independently`, async () => {
  const f = setup()
  f.save({ ...operation(mode, f.blocks()), pruneReason: true })
  const original = hash({ session: f.source.session, native: f.source.native })
  const fork = f.fork("ses_pruned_prefix", undefined, "msg_u2")
  const session = await f.adapter.host.session(fork.info.id)
  const raw = await f.adapter.host.messages(session.id)
  let policy = readPolicy(session)
  const blocks = () => project(activeMessages(raw), policy)
  assert.equal(blocks().length, 2)
  assert.ok(blocks().every((block) => block.reasonPruned && block.pruning?.length === 1))
  const incoming = f.source.canonical.slice(0, f.source.canonical.findIndex((message) => message.id === "msg_u2"))
    .map((message) => message.id ? Message.make({ ...message, id: fork.ids.get(message.id) }) : message)
  assert.doesNotMatch(JSON.stringify(projectRequest(fork.messages, raw, incoming, policy)), /HEAD_0|HEAD_1|REASON_0|REASON_1/)
  policy = append(policy, operation("expand", [blocks()[0]]))
  const partial = JSON.stringify(projectRequest(fork.messages, raw, incoming, policy))
  assert.match(partial, /HEAD_0/)
  assert.match(partial, /REASON_0/)
  assert.doesNotMatch(partial, /HEAD_1|REASON_1|QUESTION_2/)
  policy = append(policy, operation("expand", [blocks()[1]]))
  assert.deepEqual(projectRequest(fork.messages, raw, incoming, policy), incoming)
  const saved = readPolicy({ id: session.id, metadata: { [KEY]: JSON.parse(JSON.stringify(policy)) } })
  assert.deepEqual(projectRequest(fork.messages, raw, incoming, saved), incoming)
  assert.equal(hash({ session: f.source.session, native: f.source.native }), original)
  await f.adapter.close()
})

test("a boundary-crossing deleted range opens only its retained content and preserves earlier pruning", async () => {
  const f = setup()
  f.save({ ...operation("brief", [f.blocks()[0]]), summary: "KEEP_EARLIER_SUMMARY" })
  f.save({ ...operation("tool-prune-all", f.blocks().slice(1)), pruneReason: true })
  f.save(operation("delete", f.blocks().slice(1)))
  const original = hash({ session: f.source.session, native: f.source.native })
  const fork = f.fork("ses_deleted_prefix", undefined, "msg_u2")
  const session = await f.adapter.host.session(fork.info.id)
  const raw = await f.adapter.host.messages(session.id)
  const policy = readPolicy(session)
  const blocks = project(activeMessages(raw), policy)
  assert.deepEqual(blocks.map((block) => block.kind), ["brief", "turn"])
  assert.equal(blocks[1].allToolsPruned, true)
  assert.equal(blocks[1].reasonPruned, true)
  assert.doesNotMatch(JSON.stringify(blocks), /QUESTION_2/)
  const restored = project(activeMessages(raw), append(policy, operation("expand", [blocks[1]])))
  assert.equal(restored[0].kind, "brief")
  assert.match(JSON.stringify(restored[1].messages), /HEAD_1/)
  assert.match(JSON.stringify(restored[1].messages), /REASON_1/)
  assert.equal(hash({ session: f.source.session, native: f.source.native }), original)
  await f.adapter.close()
})

test("forks preserve nested revisions, prior pruning, and last-resort split boundaries", async () => {
  const f = setup()
  f.save(operation("tool-prune-all", [f.blocks()[0]]))
  f.save({ ...operation("compact", splitAfter(f.blocks(), "msg_u0").slice(0, 1)), checkpoint: true, summary: "SPLIT_PREFIX" })
  f.save({ ...operation("revise", [f.blocks()[0]]), targetID: f.blocks()[0].summaryID, summary: "REVISED_PREFIX" })
  f.save({ ...operation("brief", f.blocks().slice(0, 3)), summary: "OUTER_SUMMARY" })
  const fork = f.fork("ses_checkpoint")
  const session = await f.adapter.host.session(fork.info.id)
  const raw = await f.adapter.host.messages(session.id)
  let policy = readPolicy(session)
  let blocks = project(activeMessages(raw), policy)
  policy = append(policy, operation("expand", [blocks[0]]))
  blocks = project(activeMessages(raw), policy)
  assert.equal(blocks[0].kind, "compact")
  assert.match(JSON.stringify(blocks[0].messages), /REVISED_PREFIX/)
  assert.deepEqual(blocks[1].sourceIDs, [fork.ids.get("msg_a0")])
  policy = append(policy, operation("expand", [blocks[1]]))
  blocks = project(activeMessages(raw), policy)
  assert.match(JSON.stringify(blocks[1].messages), /HEAD_0/)
  assert.ok(!JSON.stringify(blocks[1].messages).includes("QUESTION_0"))
  assert.equal(blocks[0].kind, "compact")
  await f.adapter.close()
})

test("fork initialization uses its copied snapshot, coalesces writes and leaves later input intact", async () => {
  const f = setup()
  f.save({ ...operation("brief", [f.blocks()[0]]), summary: "AT_FORK" })
  const fork = f.fork("ses_concurrent")
  f.save({ ...operation("revise", [f.blocks()[0]]), targetID: f.blocks()[0].summaryID, summary: "PARENT_CHANGED_LATER" })
  fork.messages.push({ id: "msg_new_input", type: "user", text: "FORK_ONLY", time: { created: 1001 } })
  let writes = 0
  const update = f.mock.context.session.update
  f.mock.context.session.update = async (...args) => { writes++; await update(...args) }
  const [first, second] = await Promise.all([f.adapter.host.session(fork.info.id), f.adapter.host.session(fork.info.id)])
  assert.deepEqual(first, second)
  assert.equal(writes, 1)
  const blocks = project(activeMessages(await f.adapter.host.messages(first.id)), readPolicy(first))
  assert.match(JSON.stringify(blocks[0].messages), /AT_FORK/)
  assert.doesNotMatch(JSON.stringify(blocks), /PARENT_CHANGED_LATER/)
  assert.match(JSON.stringify(blocks.at(-1)), /FORK_ONLY/)
  await f.adapter.close()
})

test("a fork of an uninitialized fork inherits the original snapshot without writing either ancestor", async () => {
  const f = setup()
  f.save({ ...operation("compact", [f.blocks()[0]]), summary: "NESTED_FORK_SUMMARY" })
  const first = f.fork("ses_first")
  const second = f.fork("ses_second", first.info)
  const original = hash([...f.mock.sessions].filter(([id]) => id !== second.info.id))
  const session = await f.adapter.host.session(second.info.id)
  const blocks = project(activeMessages(await f.adapter.host.messages(session.id)), readPolicy(session))
  assert.match(JSON.stringify(blocks[0].messages), /NESTED_FORK_SUMMARY/)
  assert.equal(hash([...f.mock.sessions].filter(([id]) => id !== second.info.id)), original)
  await f.adapter.close()
})

test("empty-boundary forks get an empty own policy without resetting malformed or foreign snapshots", async () => {
  const f = setup()
  f.save({ ...operation("brief", f.blocks()), summary: "ALL_HISTORY" })
  const fork = f.fork("ses_empty", undefined, "msg_u0")
  const session = await f.adapter.host.session(fork.info.id)
  assert.equal(readPolicy(session).sessionID, session.id)
  assert.equal(readPolicy(session).operations.length, 0)
  for (const value of [{ ...f.policy, sessionID: "ses_foreign" }, { ...f.policy, revision: -1 }]) {
    const invalid = f.fork(`ses_bad${String(value.revision)}`)
    invalid.info.metadata = JSON.parse(JSON.stringify({ [KEY]: value }))
    const before = hash(invalid.info)
    await assert.rejects(f.adapter.host.session(invalid.info.id))
    assert.equal(hash(f.mock.sessions.get(invalid.info.id)), before)
  }
  await f.adapter.close()
})

test("fork payload drift fails closed instead of rebasing onto unrelated history", async () => {
  const f = setup()
  f.save({ ...operation("brief", [f.blocks()[0]]), summary: "SAVED" })
  const fork = f.fork("ses_changed")
  const user = fork.messages[0] as Extract<SessionMessageInfo, { type: "user" }>
  user.text = "CHANGED_COPY"
  const before = hash(fork.info)
  await assert.rejects(f.adapter.host.session(fork.info.id), /fork|Fork/)
  assert.equal(hash(f.mock.sessions.get(fork.info.id)), before)
  await f.adapter.close()
})

test("a partial fork can retire all copied instruction notices only across an unreplayable legacy update", async t => {
  const f = setup()
  t.after(() => f.adapter.close())
  const notice = (id: string, created: number, legacy = false): SessionMessageInfo => ({
    id, type: "system", text: id, time: { created }, description: "Instructions updated: api/fork",
    metadata: { notice: "instructions", instructionSources: ["api/fork"], ...(!legacy && { instructionDelta: { "api/fork": hash(id) } }) },
  })
  const first = notice("msg_legacy", 10, true)
  const second = notice("msg_current", 20)
  const last = notice("msg_later", 30)
  f.source.native.splice(f.source.native.findIndex(m => m.id === "msg_u1"), 0, first)
  f.source.native.splice(f.source.native.findIndex(m => m.id === "msg_u2"), 0, second)
  f.source.native.push(last)
  f.save({ ...operation("brief", [f.blocks()[1]]), summary: "AFTER_LEGACY_NOTICE" })
  const partial = (id: string, omitted: string[]) => {
    const fork = f.fork(id, undefined, "msg_u2")
    for (const sourceID of omitted) fork.messages.splice(fork.messages.findIndex(m => m.id === fork.ids.get(sourceID)), 1)
    return fork
  }
  const all = [first.id, second.id]
  for (const fork of [partial("ses_exact", []), partial("ses_retired", all)]) {
    const saved = readPolicy(await f.adapter.host.session(fork.info.id))
    assert.equal(saved.operations[0].summary, "AFTER_LEGACY_NOTICE")
    assert.deepEqual(saved.operations[0].sourceIDs, [fork.ids.get("msg_u1"), fork.ids.get("msg_a1")])
  }
  const reject = async (fork: ReturnType<typeof partial>) => {
    const before = hash(fork.info)
    await assert.rejects(f.adapter.host.session(fork.info.id), /Fork history differs/)
    assert.equal(hash(fork.info), before)
  }
  await reject(partial("ses_one_omitted", [first.id]))
  await reject(partial("ses_other_omitted", [second.id]))
  await reject(partial("ses_ordinary_system_omitted", [...all, "msg_system"]))
  const changed = partial("ses_notice_changed", [])
  changed.messages.at(-1)!.metadata = { notice: "instructions" }
  await reject(changed)
  const shifted = partial("ses_payload_changed", all)
  shifted.messages.at(-1)!.time.created++
  await reject(shifted)
  const fake = partial("ses_notice_replaced", [first.id])
  fake.messages.at(-1)!.metadata = { notice: "other" }
  await reject(fake)
  const full = f.fork("ses_through")
  full.messages.splice(full.messages.findIndex(m => m.id === full.ids.get(first.id)), 1)
  await reject(full)
  last.time.created = 1001
  await reject(partial("ses_updated_after_fork", all))
  last.time.created = 30
  first.metadata!.instructionDelta = { "api/fork": hash(first.id) }
  await reject(partial("ses_modern_only", all))
  delete first.metadata!.instructionDelta
  f.source.native.pop()
  await reject(partial("ses_no_later_update", all))
})

test("an immediate fork after a committed revert inherits and restores the verified surviving layers without writing its parent", async t => {
  const f = setup()
  t.after(() => f.adapter.close())
  f.save({ ...operation("tool-prune-all", f.blocks()), pruneReason: true })
  f.save({ ...operation("brief", [f.blocks()[0]]), summary: "KEPT_SUMMARY" })
  f.save({ ...operation("compact", f.blocks()), summary: "REMOVED_SUFFIX" })
  f.source.session.metadata![KEY] = rememberPolicy(transcriptView(f.source.session, f.source.native), f.policy)
  f.source.native.splice(f.source.native.findIndex(message => message.id === "msg_u2"))
  const parent = hash(f.source)
  for (const before of [undefined, "msg_u1"]) {
    const fork = f.fork(`ses_reverted_${before ?? "full"}`, undefined, before)
    const session = await f.adapter.host.session(fork.info.id)
    const raw = await f.adapter.host.messages(session.id)
    let policy = readPolicy(session)
    const blocks = () => project(activeMessages(raw), policy)
    assert.deepEqual(blocks().map(block => block.kind), before ? ["brief"] : ["brief", "turn"])
    assert.equal(policy.operations.find(op => op.mode === "brief")?.summary, "KEPT_SUMMARY")
    assert.doesNotMatch(JSON.stringify(policy), /REMOVED_SUFFIX|msg_u2/)
    assert.deepEqual(policy.sources?.map(source => source.id), activeMessages(raw).map(message => message.info.id))
    policy = append(policy, operation("expand", [blocks()[0]]))
    assert.ok(blocks().every(block => block.allToolsPruned && block.reasonPruned))
    policy = append(policy, operation("expand", blocks()))
    const incoming = f.source.canonical.slice(0, f.source.canonical.findIndex(m => m.id === (before ?? "msg_u2")))
      .map(m => m.id ? Message.make({ ...m, id: fork.ids.get(m.id) }) : m)
    assert.deepEqual(projectRequest(fork.messages, raw, incoming, policy), incoming)
    await f.adapter.host.update(session.id, { ...session.metadata, [KEY]: policy })
    assert.equal(hash(f.source), parent)
  }
})

test("a committed revert cannot authorize a fork with missing proof, changed survivors, an interior hole or copy drift", async t => {
  const f = setup()
  t.after(() => f.adapter.close())
  f.save({ ...operation("brief", f.blocks()), summary: "CROSSING" })
  const saved = rememberPolicy(transcriptView(f.source.session, f.source.native), f.policy)
  f.source.native.splice(f.source.native.findIndex(m => m.id === "msg_u2"))
  for (const problem of ["no_manifest", "incomplete", "untimed", "copy", "changed", "hole"]) {
    const policy = structuredClone(saved)
    if (problem === "no_manifest") delete policy.sources
    if (problem === "incomplete") policy.sources!.pop()
    if (problem === "untimed") delete policy.sources![0].created
    f.source.session.metadata![KEY] = policy
    const retained = structuredClone(f.source.native)
    if (problem === "changed") retained[0].time.created++
    if (problem === "hole") retained.splice(retained.findIndex(m => m.id === "msg_a0"), 1)
    f.mock.messages.set(f.source.session.id, retained)
    const fork = f.fork(`ses_${problem}`)
    if (problem === "copy") fork.messages[0].time.created++
    const before = hash([f.source.session, fork.info])
    await assert.rejects(f.adapter.host.session(fork.info.id), /provenance|manifest|timestamps|Fork history|prefix/i)
    assert.equal(hash([f.source.session, fork.info]), before)
  }
})

test("the native fork hook finishes initialization before the caller can remove the source", async t => {
  const f = setup()
  const directory = await mkdtemp(path.join(tmpdir(), "cm-fork-hook-"))
  const close = await setupServer(f.mock.context, new Storage(directory, directory))
  t.after(async () => { await close(); await f.adapter.close(); await rm(directory, { recursive: true, force: true }) })
  f.save({ ...operation("brief", [f.blocks()[0]]), summary: "AT_FORK" })
  const fork = f.fork("ses_hook")
  await f.mock.hooks.get("fork")!({ sessionID: fork.info.id })
  f.mock.sessions.delete(f.source.session.id)
  assert.match(JSON.stringify(readPolicy(await f.adapter.host.session(fork.info.id)).operations), /AT_FORK/)
})

test("forked checkpoints may lose only the source's job and child lists", async () => {
  const f = setup()
  const checkpoint: Extract<SessionMessageInfo, { type: "compaction"; status: "completed" }> = {
    id: "msg_checkpoint", type: "compaction" as const, status: "completed" as const, reason: "manual" as const,
    time: { created: 0 }, summary: "NATIVE", metadata: { subagents: [{ id: "ses_old" }], background: ["job"], recent: "KEPT", custom: true },
  }
  f.source.native.unshift(checkpoint)
  f.save({ ...operation("brief", [f.blocks()[1]]), summary: "SAVED" })
  const cases: [string, NonNullable<SessionMessageInfo["metadata"]>, boolean][] = [
    ["ses_stripped", { recent: "KEPT", custom: true }, true],
    ["ses_original", checkpoint.metadata!, true],
    ["ses_partial", { recent: "KEPT", custom: true, background: ["job"] }, false],
    ["ses_changed_list", { recent: "KEPT", custom: true, background: ["other"] }, false],
    ["ses_changed_recent", { recent: "DIFFERENT", custom: true }, false],
    ["ses_missing_metadata", { recent: "KEPT" }, false],
  ]
  for (const [id, metadata, valid] of cases) {
    const fork = f.fork(id)
    fork.messages[0].metadata = structuredClone(metadata)
    if (valid) {
      const session = await f.adapter.host.session(id)
      assert.match(JSON.stringify(readPolicy(session).operations), /SAVED/)
    } else {
      const before = hash(fork.info)
      await assert.rejects(f.adapter.host.session(id), /Fork history/)
      assert.equal(hash(fork.info), before)
    }
  }
  checkpoint.metadata = { subagents: [], background: [] }
  const stripped = f.fork("ses_no_metadata")
  delete stripped.messages[0].metadata
  assert.match(JSON.stringify(readPolicy(await f.adapter.host.session(stripped.info.id)).operations), /SAVED/)
  await f.adapter.close()
})

test("only a verified empty inherited policy needs no checkpoint or topology remap", async t => {
  const f = setup()
  t.after(() => f.adapter.close())
  f.source.native.unshift({ id: "msg_checkpoint", type: "compaction", status: "completed", reason: "manual",
    summary: "Checkpoint", time: { created: 0 }, metadata: { keepID: "msg_before_window" } })
  const empty = emptyPolicy(f.source.session.id)
  for (const [label, policy] of Object.entries({
    empty, foreign: { ...empty, sessionID: "ses_unrelated" }, malformed: { ...empty, revision: 1 },
    turn: { ...empty, turnEnds: ["msg_u0"] }, subturn: { ...empty, subturnOrigins: ["msg_u0"] },
    epoch: { ...empty, epoch: "old-cutoff" }, manifest: { ...empty, sources: [{ id: "msg_u0", hash: "x".repeat(64), user: true, created: 1 }] },
  })) {
    const fork = f.fork(`ses_${label}`)
    fork.info.metadata = { [KEY]: policy }
    fork.messages[0].metadata = { keepID: `msg_outside_${label}` }
    if (label === "empty") assert.deepEqual(readPolicy(await f.adapter.host.session(fork.info.id)), emptyPolicy(fork.info.id))
    else {
      const before = hash(fork.info)
      await assert.rejects(f.adapter.host.session(fork.info.id))
      assert.equal(hash(fork.info), before)
    }
  }
})

test("a failed fork initialization logs without blocking the next hook and context still fails closed", async t => {
  const f = setup()
  const directory = await mkdtemp(path.join(tmpdir(), "cm-fork-hook-"))
  const close = await setupServer(f.mock.context, new Storage(directory, directory))
  t.after(async () => { await close(); await f.adapter.close(); await rm(directory, { recursive: true, force: true }) })
  f.save({ ...operation("brief", [f.blocks()[0]]), summary: "SAVED" })
  const fork = f.fork("ses_failed_hook")
  fork.messages.shift()
  const before = hash(fork.info)
  const logged = t.mock.method(console, "error", () => {})
  await f.mock.hooks.get("fork")!({ sessionID: fork.info.id })
  assert.equal(logged.mock.callCount(), 1)
  await assert.rejects(f.mock.hooks.get("context")!({ sessionID: fork.info.id }), /Fork history differs/)
  assert.equal(hash(fork.info), before)
})

test("a checkpoint keepID changes only with a verified copy of the referenced record", async () => {
  const f = setup()
  const checkpoint = {
    id: "msg_failed_checkpoint", type: "compaction" as const, status: "failed" as const,
    reason: "manual" as const, error: { type: "aborted" as const, message: "Interrupted" },
    time: { created: 50 }, metadata: { keepID: "msg_u0", background: ["job"] },
  }
  f.source.native.push(checkpoint)
  f.save({ ...operation("brief", [f.blocks()[0]]), summary: "SAVED" })
  for (const kind of ["mapped", "arbitrary", "unavailable"] as const) {
    if (kind === "unavailable") checkpoint.metadata.keepID = "msg_outside_window"
    const fork = f.fork(`ses_${kind}`)
    fork.messages.at(-1)!.metadata = { keepID: fork.ids.get(kind === "arbitrary" ? "msg_u1" : "msg_u0")! }
    if (kind === "mapped") {
      const session = await f.adapter.host.session(fork.info.id)
      assert.match(JSON.stringify(readPolicy(session).operations), /SAVED/)
    } else {
      const before = hash(fork.info)
      await assert.rejects(f.adapter.host.session(fork.info.id), /Fork history/)
      assert.equal(hash(fork.info), before)
    }
  }
  await f.adapter.close()
})
