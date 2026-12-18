import assert from "node:assert/strict"
import { test } from "node:test"
import type { SessionMessageInfo } from "@opencode/client"
import type { SessionRequestMessage } from "@opencode/plugin/promise/session"
import { budgetUnits, estimateBudget, localTokens, prepareBudget, recordRequest, type BudgetIdentity } from "../src/budget.ts"
import { append, emptyPolicy, operation } from "../src/context.ts"
import { distribution } from "../src/metrics.ts"
import { transcriptView } from "../src/normalize.ts"
import { projectContext } from "../src/projection.ts"
import { summaryProgress } from "../src/summary-progress.ts"
import { FALLBACK_BASIS as basis, tokenCount } from "../src/tokens.ts"
import { nativeSession } from "./native-fixtures.ts"

const session = nativeSession()
const identity: BudgetIdentity = { agent: "build", model: session.model!, scope: "scope" }
const prompt = { id: "msg_u", type: "user", text: "Question", time: { created: 1 } } as const
const question: SessionRequestMessage = { id: prompt.id, role: "user", content: [{ type: "text", text: prompt.text }] }
const answer = { type: "text", text: "Visible answer" } as const
const proof = (itemId: string) => ({ itemId, reasoningEncryptedContent: `SEALED_${itemId}` })
const notes = ["First note", "Second note", ""]
const shown = notes.reduce((sum, text) => sum + tokenCount(text), 0)

function fixture(reported = 1200) {
  const reasoning = notes.map((text, i) => ({ type: "reasoning" as const, text, native: proof(i < 2 ? "a" : "b") }))
  const reply: Extract<SessionMessageInfo, { type: "assistant" }> = {
    id: "msg_a", type: "assistant", time: { created: 2, completed: 3 }, model: identity.model, agent: identity.agent, finish: "stop",
    tokens: { input: 4000, output: 20, reasoning: reported, cache: { read: 0, write: 0 } }, content: [...reasoning, answer],
  }
  const message: SessionRequestMessage = {
    id: reply.id, role: "assistant",
    content: [...reasoning.map(({ native, ...part }) => ({ ...part, providerMetadata: { fixture: native } })), answer],
  }
  const native = [prompt, reply]
  const incoming = [question, message]
  const units = (messages: SessionRequestMessage[]) => budgetUnits(messages, [], {}, basis, native)
  const pending = recordRequest({ version: 3, scope: identity.scope }, [prompt], units([question]), "p")
  const state = prepareBudget(identity, native, incoming, [], {}, basis, "p", pending)
  const raw = transcriptView(session, native)
  const replay = (policy = emptyPolicy(session.id)) => projectContext(native, raw, incoming, policy, identity.model)
  return { reply, message, native, incoming, units, state, raw, replay }
}

test("one response total covers multiple encrypted items, repeated IDs and empty reasoning across accounting views", () => {
  const { incoming, native, units, state, replay, raw } = fixture()
  const measured = units(incoming)
  assert.equal(localTokens(measured) - localTokens(budgetUnits(incoming, [], {}, basis)), 1200 - shown)
  assert.equal(distribution(replay().blocks).counts.reasoning, 1200)
  assert.equal(distribution(replay().blocks, undefined, { ...basis, modelID: "different" }).counts.reasoning, shown)
  assert.equal(distribution(replay().blocks, undefined, basis, "characters").counts.reasoning, notes.join("").length)
  assert.equal(summaryProgress(raw, basis).reasoning, 1200)
  assert.doesNotMatch(JSON.stringify([measured, state]), /SEALED|note|Visible answer/)
  for (const sample of [state, prepareBudget(identity, native, incoming, [], {}, basis, "p")]) {
    const reading = estimateBudget(measured, sample)
    assert.equal(reading.source, sample === state ? "provider-matched" : "provider-unpaired")
    assert.equal(reading.tokens, 5220)
    assert.equal(reading.added, 0)
    assert.equal(reading.removed, 0)
  }
})

test("only matching retained ciphertext contributes hidden tokens, once across split hook messages", () => {
  const { units, reply, message } = fixture()
  const cost = (content: typeof message.content) => localTokens(units([{ ...message, content }])) - localTokens(units([]))
  assert.equal(cost([{ type: "reasoning", text: "" }]), 0)
  assert.equal(cost([{ type: "reasoning", text: "note", providerMetadata: { fixture: proof("other") } }]), tokenCount("note"))
  assert.equal(cost([{ type: "reasoning", text: "", native: { fixture: proof("b") } }]), 1200)
  assert.equal(cost([{ type: "reasoning", text: "note", providerMetadata: { fixture: proof("a") } }]), 1200)
  const partial = { ...message, content: message.content.slice(0, 1) }
  assert.equal(localTokens(units([partial, partial])) - localTokens(units([])), 1200)
  assert.equal(localTokens(units([{ ...partial, id: "msg_other" }])) - localTokens(units([])), tokenCount(notes[0]))
  delete reply.tokens
  assert.equal(cost(partial.content), tokenCount(notes[0]))
})

for (const mode of ["prune-reason", "compact", "delete"] as const) test(`${mode} drops encrypted reasoning; expansion restores its exact original budget`, () => {
  const { incoming, units, state, replay } = fixture()
  const base = emptyPolicy(session.id)
  const original = estimateBudget(units(incoming), state)
  const op = operation(mode, replay().blocks)
  if (mode === "compact") op.summary = "Summary"
  const reduced = append(base, op)
  const edited = replay(reduced)
  const budget = estimateBudget(units(edited.messages), state)
  assert.equal(distribution(edited.blocks).counts.reasoning, 0)
  assert.ok(budget.removed >= 1200)
  if (mode === "prune-reason") assert.equal(budget.tokens, original.tokens - 1200)
  const restored = replay(append(reduced, operation("expand", edited.blocks)))
  assert.deepEqual(restored.messages, incoming)
  assert.deepEqual(estimateBudget(units(restored.messages), state), original)
  assert.equal(distribution(restored.blocks).counts.reasoning, 1200)
})

test("visible reasoning remains the floor with zero, small or malformed reports", () => {
  for (const report of [0, 1, -2, Infinity, NaN, 10.1]) {
    const { units, message, replay } = fixture(report)
    assert.equal(localTokens(units([message])), localTokens(budgetUnits([message], [], {}, basis)))
    assert.equal(distribution(replay().blocks).counts.reasoning, shown)
  }
})
