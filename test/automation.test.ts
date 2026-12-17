import assert from "node:assert/strict"
import { test } from "node:test"
import type { SessionMessageInfo } from "@opencode/client"
import type { SessionRequestMessage } from "@opencode/plugin/promise/session"
import { initialProtection, maintenanceChanges, matchesProtection, structuralProtection } from "../src/auto-protection.ts"
import { Autocompaction } from "../src/autocompaction.ts"
import { settings } from "../src/config.ts"
import { activeMessages, append, blockMessages, emptyPolicy, hash, historyHash, operation, project, readPolicy, serialize, splitOperation, summaryRangeStart, turns } from "../src/context.ts"
import { inheritFork } from "../src/fork.ts"
import { legacyAutomationSource, protectedMessages } from "../src/history.ts"
import { distribution } from "../src/metrics.ts"
import { transcriptView } from "../src/normalize.ts"
import { projectRequest } from "../src/projection.ts"
import { rememberPolicy, revertPolicy } from "../src/revert.ts"
import { FALLBACK_BASIS } from "../src/tokens.ts"
import { turnView } from "../src/turn-view.ts"
import { setupController } from "./controller-fixture.ts"
import { nativeSession } from "./native-fixtures.ts"

const session = nativeSession()
const previous = {
  id: "msg_previous", type: "user", text: "Start a build", time: { created: 1 },
  metadata: { automation: { id: "atm_build", name: "Build check", run: 1, dueAt: 1, late: false } },
} satisfies SessionMessageInfo
const task = {
  id: "msg_task_send", type: "synthetic", text: "Inspect the scheduled build", description: "Build check", time: { created: 3 },
  metadata: { source: "automation", automation: { id: "atm_build", name: "Build check", run: 1, dueAt: 3, late: false, trigger: "schedule" } },
} satisfies SessionMessageInfo
const answer = {
  id: "msg_answer", type: "assistant", agent: "build", model: session.model!, finish: "stop", time: { created: 4, completed: 5 },
  content: [{ type: "text", text: "Completed" }],
} satisfies SessionMessageInfo
const next = { ...task, id: "msg_next", text: "Report the results", time: { created: 6 }, metadata: { source: "automation" } }
const notice = { ...task, id: "msg_pause", text: "Automation paused", metadata: { automation: { id: "atm_build", name: "Build check" } } }
const batch = {
  ...answer, id: "msg_batch", finish: "tool-calls",
  content: [{ type: "tool", id: "call_1", name: "read", time: { created: 3, completed: 4 },
    state: { status: "completed", input: {}, content: [{ type: "text", text: "Build output" }], metadata: {} } }],
} satisfies SessionMessageInfo

test("automation tasks keep native identity, start their own turns and close only with an answer", () => {
  const native = [previous, task, answer, notice, next]
  const before = structuredClone(native)
  const raw = transcriptView(session, native)
  assert.equal(historyHash([raw[0]]), "7c59e5441e541fbed39f0a61771ba49e15d14e5b47a5b09bac3bd1a8aea7ecf9")
  const { info, parts } = raw[1]
  assert.equal(info.id, task.id)
  assert.equal(info.kind, "synthetic")
  assert.equal(info.sourceHash, hash(task))
  assert.equal(info.role, "user")
  assert.deepEqual(info.model, { providerID: "fixture", modelID: "model", variant: undefined })
  assert.deepEqual(parts, [{ id: `${task.id}:text`, sessionID: session.id, messageID: task.id, type: "text", text: task.text }])
  const blocks = turns(raw)
  assert.deepEqual(blocks.map(block => block.sourceIDs), [[previous.id], [task.id, answer.id, notice.id], [next.id]])
  assert.deepEqual(blocks.map(block => block.closed), [false, true, false])
  assert.equal(turns(transcriptView(session, [task, batch]))[0].closed, false)
  assert.deepEqual(turnView(blocks[1]), { user: task.text, assistant: "Completed" })
  assert.equal(serialize([raw[1]]), `[user ${task.id}]\n${task.text}`)
  assert.equal(distribution([blocks[1]], undefined, FALLBACK_BASIS, "characters").counts.user, task.text.length)
  assert.deepEqual(native, before)
})

test("generic synthetic input, including automation pause notices, stays context without prompt lineage", () => {
  for (const metadata of [undefined, notice.metadata, { source: "Automation" }, { source: "subagent" }, { source: "automation " }]) {
    const raw = transcriptView(session, [{ ...notice, metadata }, answer])
    assert.equal(raw[0].info.role, "assistant")
    assert.equal(raw[0].parts[0].type, "context")
    assert.equal(summaryRangeStart(turns(raw)), false)
    assert.throws(() => project(raw, { ...emptyPolicy(session.id), subturnOrigins: [notice.id] }), /native USER/)
  }
  assert.deepEqual([...protectedMessages([answer, notice])], [answer.id, notice.id])
  assert.deepEqual([...protectedMessages([answer, task])], [task.id])
  assert.deepEqual([...protectedMessages([answer, notice, task])], [notice.id, task.id])
})

test("an automation-only summary restores the exact current request and rejects missing input", () => {
  const native = [task, answer, next]
  const raw = transcriptView(session, native)
  const incoming: SessionRequestMessage[] = [
    { id: task.id, role: "user", content: [{ type: "text", text: "Earlier hook redaction" }] },
    { id: answer.id, role: "assistant", content: answer.content },
    { id: next.id, role: "user", content: [{ type: "text", text: next.text }] },
  ]
  const policy = append(emptyPolicy(session.id), { ...operation("brief", [turns(raw)[0]]), summary: "Build checked" })
  const reduced = projectRequest(native, raw, incoming, policy)
  assert.deepEqual(reduced.map(message => message.id), [task.id, answer.id, next.id])
  assert.equal(reduced[0].role, "user")
  assert.equal(reduced.at(-1), incoming.at(-1))
  assert.match(JSON.stringify(reduced), /Build checked/)
  assert.doesNotMatch(JSON.stringify(reduced), /redaction|Inspect the scheduled build/)
  assert.throws(() => projectRequest(native, raw, incoming.slice(1), policy), /absent/)
  assert.throws(() => projectRequest(native, raw, [{ id: task.id, role: "assistant", content: answer.content }, ...incoming.slice(1)], policy), /role/)
  const expanded = append(policy, operation("expand", [project(raw, policy)[0]]))
  assert.deepEqual(projectRequest(native, raw, incoming, expanded), incoming)
  assert.deepEqual(blockMessages(project(raw, expanded)), raw)
})

test("AUTO in an automation-only session summarizes the prior answer while protecting the next task and preceding notice", async t => {
  const { host, data, storage } = await setupController(t)
  const idle = { id: "msg_idle", type: "idle", outcome: "succeeded", time: { created: 5 } } satisfies SessionMessageInfo
  const native = [task, { ...answer, model: data.session.model! }, idle, notice, next]
  data.messages = transcriptView({ ...session, id: data.session.id, model: data.session.model }, native)
  data.idle = false
  const auto = new Autocompaction(host, settings({ autocompaction: { minRangeTokens: 0 } }), storage)
  t.after(() => auto.close())
  await auto.beforeRequest(data.messages, {
    model: { providerID: data.model.providerID, modelID: data.model.id }, protectedIDs: [...protectedMessages(native)],
    estimate: policy => policy.operations.length ? 1 : data.model.limit.context,
  })
  const saved = readPolicy(data.session)
  assert.deepEqual(saved.operations.map(op => op.sourceIDs), [[task.id, answer.id]])
  assert.equal(saved.operations[0].checkpoint, undefined)
  const selected = data.calls[0].text.split("SELECTED SOURCE — summarize only this section:")[1]
  assert.match(selected, /\[user msg_task_send\]\nInspect the scheduled build/)
  assert.doesNotMatch(selected, /Automation paused|Report the results|unfinished snapshot/)
  assert.equal(auto.observe(data.session).pause, undefined)
})

test("automation protection keeps earlier steers and narrows only the latest task after splitting", () => {
  const idle = { id: "msg_idle", type: "idle", outcome: "succeeded", time: { created: 2 } } satisfies SessionMessageInfo
  const second = { ...batch, id: "msg_second", content: [{ ...batch.content[0], id: "call_2" }] }
  const native = [previous, { ...answer, id: "msg_done" }, idle, notice, task, next, batch, second, answer]
  const raw = transcriptView(session, native)
  const active = activeMessages(raw)
  const ids = [...protectedMessages(native)]
  assert.deepEqual(ids, [notice.id, task.id, next.id, batch.id, second.id, answer.id])
  const empty = emptyPolicy(session.id)
  const initial = initialProtection(raw, empty, next.id, ids)
  assert.deepEqual(initial.ids, ids)
  assert.deepEqual([...initial.activeIDs], [next.id, batch.id, second.id, answer.id])
  const limits = { minTokens: 1, minSplitTokens: 2 }
  const initialSplit = splitOperation(turns(active).at(-1)!, 3, FALLBACK_BASIS, limits)
  assert.deepEqual(initialSplit.operation.cuts, [batch.id, second.id])
  const policy = append(empty, { ...operation("partition", [turns(active).at(-1)!]), cuts: [batch.id] })
  const blocks = project(active, policy)
  const saved = initialProtection(raw, policy, next.id, ids)
  assert.deepEqual(saved.ids, [notice.id, task.id, second.id, answer.id])
  const split = splitOperation(blocks.at(-1)!, 2, FALLBACK_BASIS, limits).operation
  const narrowed = structuralProtection({ raw, policy, blocks, tokenizer: FALLBACK_BASIS }, [split], limits, saved)!
  assert.deepEqual(narrowed.ids, [notice.id, task.id, answer.id])
  const divided = append(policy, split)
  const replay = project(active, divided)
  assert.ok(matchesProtection(replay, narrowed))
  for (const block of replay.filter(block => block.sourceIDs.some(id => narrowed.ids.includes(id)))) {
    assert.throws(() => maintenanceChanges(divided, append(divided, operation("delete", [block])), false, narrowed), /protected/)
  }
})

test("fork and staged or committed revert retain verified automation subturns and reject changed proof", () => {
  const native = [task, batch, answer, next]
  const raw = transcriptView(session, native)
  let policy = append(emptyPolicy(session.id), { ...operation("partition", [turns(raw)[0]]), cuts: [batch.id] })
  policy = append(policy, { ...operation("brief", [project(raw, policy)[0]]), summary: "Inner" })
  policy = rememberPolicy(raw, append(policy, { ...operation("compact", project(raw, policy)), summary: "Crossing" }))
  assert.deepEqual(policy.sources?.map(source => source.user), [true, false, false, true])
  const prefix = raw.slice(0, -1)
  const retained = revertPolicy(prefix, policy)
  assert.deepEqual(retained, revertPolicy(raw, policy, next.id))
  const fork = { ...nativeSession("ses_fork"), fork: { sessionID: session.id, boundary: { type: "before" as const, messageID: next.id } } }
  const copied = native.slice(0, -1).map(message => ({ ...message, id: `fork_${message.id}` }))
  const inherited = inheritFork(session, native, fork, copied, policy)
  for (const [messages, saved] of [[prefix, retained], [transcriptView(fork, copied), inherited]] as const) {
    const blocks = project(messages, saved)
    assert.deepEqual(blocks.map(block => block.kind), ["brief", "turn"])
    assert.ok(blocks.every(block => block.subturn?.originID === messages[0].info.id))
    assert.deepEqual(blockMessages(project(messages, append(saved, operation("expand", blocks)))), messages)
  }
  const changed = { ...task, description: "Changed trigger" }
  assert.throws(() => revertPolicy(transcriptView(session, [changed, batch, answer]), policy), /changed/)
  assert.throws(() => inheritFork(session, native, fork, [{ ...changed, id: copied[0].id }, ...copied.slice(1)], policy), /differs/)
})

test("a saved pre-upgrade range covering an automation still requires the exact native payload", () => {
  const raw = transcriptView(session, [previous, task, answer])
  // Fingerprint from 4.8.4, when the task was synthetic context in the preceding user turn.
  const op = { ...operation("brief", turns(raw)), beforeHash: "87fdd6cfc66a71dec432b4d6a35649be6eeb076f52d9beeb65f102f354b0fd0a", summary: "Saved" }
  const policy = append(emptyPolicy(session.id), op)
  const reduced = project(raw, policy)
  assert.equal(reduced[0].kind, "brief")
  assert.deepEqual(project(raw, append(policy, operation("expand", reduced))), turns(raw))
  const old = rememberPolicy(raw.map(legacyAutomationSource), policy)
  assert.equal(old.sources![1].user, false)
  const retained = revertPolicy(raw.slice(0, 2), old)
  assert.deepEqual(project(raw.slice(0, 2), retained), turns(raw.slice(0, 2)))
  const withoutTimes = { ...old, sources: old.sources!.map(({ created: _, ...entry }) => entry) }
  assert.equal(rememberPolicy(raw, withoutTimes).sources![1].user, true)
  for (const changed of [{ ...task, text: "New task" }, { ...task, description: "Changed" }, { ...task, metadata: { source: "automation" } }]) {
    assert.throws(() => project(transcriptView(session, [previous, changed, answer]), policy), /content changed/)
    assert.throws(() => revertPolicy(transcriptView(session, [previous, changed]), old), /prefix changed/)
  }
})
