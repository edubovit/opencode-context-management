import { test } from "node:test"
import assert from "node:assert/strict"
import { append, emptyPolicy, operation, project, turns } from "../src/context.ts"
import { rangePreview, rangeToolStats } from "../src/range-rows.ts"
import { toolStatus } from "../src/status.ts"
import { messages, pruneRule } from "./fixtures.ts"
import { nativeFixture } from "./native-fixtures.ts"
import { transcriptView } from "../src/normalize.ts"

test("ordinary row previews preserve the start of the user message without assistant/tool text", () => {
  const raw = messages("ses_test", 1)
  const text = raw[0].parts[0]
  assert.ok(text.type === "text")
  text.text = "First line\nSecond line\nThird line\nFourth line"
  const block = turns(raw)[0]
  assert.equal(rangePreview(block, emptyPolicy("ses_test")), text.text)
})

test("summary previews use applied revisions, not the synthetic user introduction", () => {
  const raw = messages("ses_test", 2)
  const op = { ...operation("compact", turns(raw)), summary: "Original summary\nMore details" }
  let policy = append(emptyPolicy("ses_test"), op)
  let blocks = project(raw, policy)
  assert.equal(rangePreview(blocks[0], policy), op.summary)
  policy = append(policy, { ...operation("revise", blocks), targetID: op.id, summary: "Revised summary\nNew details" })
  blocks = project(raw, policy)
  assert.equal(rangePreview(blocks[0], policy), "Revised summary\nNew details")
})

test("row tool stats hide zeros except total calls and preview text drops blank lines", () => {
  const status = toolStatus([], pruneRule())
  assert.equal(rangeToolStats(status), "0 tools")
  assert.equal(rangeToolStats({ ...status, total: 6, pruned: 2, eligible: 3, fileBacked: 1, pending: 1 }),
    "6 tools · 2 pruned · 3 large · 1 file · 1 pending")
  const block = turns(messages())[0]
  const text = block.messages[0].parts[0]
  assert.ok(text.type === "text")
  text.text = "\nFirst\r\n\r\n  \nSecond\n"
  assert.equal(rangePreview(block, emptyPolicy("ses_test")), "First\nSecond")
})

test("tool counts exclude calls cut off before execution but include a completed call from the same attempt", () => {
  const { session, native } = nativeFixture()
  const attempt = native.find(message => message.id === "msg_a0")
  assert.ok(attempt?.type === "assistant")
  attempt.error = { type: "aborted", message: "Interrupted" }
  attempt.content.push({ type: "tool", id: "unrun", name: "fixture", time: { created: 4 }, state: { status: "streaming", input: "{" } })
  const row = turns(transcriptView(session, native))[0]
  assert.ok(row.messages.some(message => message.parts.some(part => part.type === "tool" && part.callID === "unrun")))
  const status = toolStatus([row], pruneRule())
  assert.equal(status.total, 1)
  assert.equal(status.pending, 0)
})
