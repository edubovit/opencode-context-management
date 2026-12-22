import assert from "node:assert/strict"
import { test } from "node:test"
import type { SessionMessageInfo } from "@opencode/client"
import { KEY } from "../src/config.ts"
import { activeMessages, append, emptyPolicy, historyHash, operation, project, turns } from "../src/context.ts"
import { inheritFork } from "../src/fork.ts"
import { legacyAutomationSource, protectedMessages } from "../src/history.ts"
import { transcriptView } from "../src/normalize.ts"
import { projectRequest, validateNativePolicy } from "../src/projection.ts"
import { rememberPolicy, revertPolicy } from "../src/revert.ts"
import { nativeFixture, nativeSession } from "./native-fixtures.ts"

const goal = {
  id: "msg_goal", type: "synthetic", text: "Check release", description: "Goal: Check release",
  metadata: { source: "goal", goalID: "release" }, time: { created: 5 },
} satisfies SessionMessageInfo

test("a goal starts a protected task; review feedback, reminders and unrelated notices stay context", () => {
  const { session, native } = nativeFixture()
  const feedback = { ...goal, id: "msg_feedback", description: undefined }
  const reminder = { ...goal, id: "msg_reminder", metadata: { ...goal.metadata, reminder: true } }
  const unknown = { ...goal, id: "msg_unknown", metadata: { source: "goal" } }
  const history = [...native.slice(0, 4), goal, feedback, reminder, unknown]
  const raw = transcriptView(session, history)
  const blocks = turns(activeMessages(raw))
  assert.deepEqual(blocks.map(block => block.sourceIDs), [[native[0].id, native[2].id], [goal.id, feedback.id, reminder.id, unknown.id]])
  assert.deepEqual([...protectedMessages(history)], blocks[1].sourceIDs)
  assert.deepEqual(blocks[1].messages.map(message => message.info.role), ["user", "assistant", "assistant", "assistant"])
  assert.equal(blocks[1].closed, false)
})

test("a 4.11 partition across a kickoff keeps its fingerprint, sibling lineage and copied layout", () => {
  const { session, native } = nativeFixture()
  native[4] = structuredClone(goal)
  const prior = transcriptView(session, native).map(legacyAutomationSource)
  const op = { ...operation("partition", [turns(activeMessages(prior))[0]]), cuts: ["msg_a0"] }
  assert.equal(op.beforeHash, "d7c367cbbcfc328911839313cdac2f8d25e0ae36fb213a9b6023ae2acadfd95e")
  const saved = rememberPolicy(prior, append(emptyPolicy(session.id), op))
  session.metadata = { [KEY]: saved }
  const raw = transcriptView(session, native)
  assert.deepEqual(raw, prior)
  const retained = revertPolicy(raw.slice(0, 5), saved)
  assert.deepEqual(project(activeMessages(raw.slice(0, 5)), retained).map(b => b.sourceIDs), [["msg_u0", "msg_a0"], [goal.id]])
  const fork = { ...nativeSession("ses_goal_copy"), fork: { sessionID: session.id, boundary: { type: "through" as const, messageID: native.at(-1)!.id } } }
  const copy = native.map(message => ({ ...message, id: `copy_${message.id}` }))
  const mapped = inheritFork(session, native, fork, copy, saved)
  fork.metadata = { [KEY]: mapped }
  const blocks = project(activeMessages(transcriptView(fork, copy)), mapped)
  assert.deepEqual(blocks.map(b => b.subturn?.originID), ["copy_msg_u0", "copy_msg_u0", undefined])
  native[4] = { ...goal, text: "Changed objective" }
  assert.throws(() => project(activeMessages(transcriptView(session, native)), saved), /content changed/)
})

test("a failed native compaction stays in source checks without locking the previous turn", () => {
  const { session, native, canonical } = nativeFixture()
  const failure = {
    id: "msg_failure", type: "compaction", status: "failed", reason: "manual",
    error: { type: "aborted", message: "Failed" }, time: { created: 5 },
  } satisfies SessionMessageInfo
  const before = transcriptView(session, native)
  native.splice(4, 0, failure)
  const raw = transcriptView(session, native)
  assert.notEqual(historyHash(raw), historyHash(before))
  assert.deepEqual(activeMessages(raw), activeMessages(before))
  const blocks = turns(activeMessages(raw))
  const saved = rememberPolicy(raw, append(emptyPolicy(session.id), operation("delete", [blocks[0]])))
  validateNativePolicy(native, raw, saved)
  const reduced = projectRequest(native, raw, canonical, saved)
  assert.doesNotMatch(JSON.stringify(reduced), /QUESTION_0|call_0/)
  const restored = append(saved, operation("expand", [project(activeMessages(raw), saved)[0]]))
  assert.deepEqual(projectRequest(native, raw, canonical, restored), canonical)
  const legacy = raw.map(m => m.info.id === failure.id ? { ...m, info: { ...m.info, kind: "compaction" as const } } : m)
  const policy = rememberPolicy(legacy, append(emptyPolicy(session.id), operation("delete", [blocks[1]])))
  session.metadata = { [KEY]: policy }
  assert.deepEqual(transcriptView(session, native), legacy)
  assert.doesNotThrow(() => revertPolicy(transcriptView(session, native.slice(0, 5)), policy))
})
