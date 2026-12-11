import { test } from "node:test"
import assert from "node:assert/strict"
import { Message } from "@opencode/ai"
import type { SessionMessageInfo } from "@opencode/client"
import { budgetScope, budgetUnits, estimateBudget, localTokens, prepareBudget, recordRequest, budgetStateSchema, type BudgetIdentity, type BudgetState } from "../src/budget.ts"
import { FALLBACK_BASIS, tokenCount } from "../src/tokens.ts"

const identity: BudgetIdentity = { scope: "scope", agent: "build", model: { providerID: "fixture", id: "model" } }
const system = [{ text: "System instructions" }]
const tools = { tool: { description: "Tool", input: { type: "object" } } }
const user: SessionMessageInfo = { id: "msg_user", type: "user", text: "Question", time: { created: 1 } }
const prompt = Message.make({ id: user.id, role: "user", content: "Question" })
function reply(): Extract<SessionMessageInfo, { type: "assistant" }> {
  return { id: "msg_reply", type: "assistant", agent: "build", model: { providerID: "fixture", id: "model" }, time: { created: 2, completed: 3 }, finish: "stop", content: [{ type: "text", text: "Answer" }], tokens: { input: 500, cache: { read: 100, write: 70 }, output: 20, reasoning: 30 } }
}
function paired() {
  const response = reply()
  const messages = [prompt, Message.make({ id: response.id, role: "assistant", content: "Answer" })]
  const pending = recordRequest({ version: 2, scope: "scope" }, [user], budgetUnits([prompt], system, tools, FALLBACK_BASIS), "policy0")
  const state = prepareBudget(identity, [user, response], messages, system, tools, FALLBACK_BASIS, "policy0", pending)
  return { response, messages, state, pending }
}

test("provider matching adds cache subsets and output/reasoning exactly once", () => {
  const { state, messages } = paired()
  const budget = estimateBudget(budgetUnits(messages, system, tools, FALLBACK_BASIS), state, 1.3)
  assert.equal(budget.source, "provider-matched")
  assert.deepEqual(budget.reported, { messageID: "msg_reply", input: 670, output: 50 })
  assert.equal(budget.tokens, 720)
  assert.equal(budget.added, 0)
  assert.equal(budget.removed, 0)
})

test("670k provider versus 530k local exceeds a 600k threshold; reduction and expansion recount", () => {
  const state: BudgetState = { version: 2, scope: "scope", anchor: { reportID: "msg_report", prefix: { length: 0, hash: "" }, policy: "original", input: 670000, output: 0, inputLocal: 530000, matched: true, units: [{ key: "history", tokens: 530000 }] } }
  const original = estimateBudget([{ key: "history", tokens: 530000 }], state, 1.3)
  assert.equal(original.tokens, 670000)
  assert.ok(original.local < 600000 && original.tokens > 600000)
  const compacted = estimateBudget([{ key: "summary", tokens: 100000 }], state, 1.3)
  assert.equal(compacted.tokens, 270000)
  assert.ok(compacted.tokens < 600000)
  assert.equal(estimateBudget([{ key: "history", tokens: 530000 }], state, 1.3).tokens, original.tokens)
  assert.equal(state.anchor?.policy, "original", "Candidate measurements cannot mutate their common anchor")
})

test("growth is charged separately from removals, not cancelled out in a net local delta", () => {
  const { state } = paired()
  const units = state.anchor!.units
  const changed = units.map((item) => ({ ...item, key: "new-" + item.key }))
  const old = estimateBudget(units, state, 1.3)
  const next = estimateBudget(changed, state, 1.3)
  assert.equal(next.local, old.local)
  assert.ok(next.tokens > old.tokens)
  assert.ok(next.multiplier >= 1.3)
})

test("duplicate identical units retain multiplicity and reductions never push below local count", () => {
  const { state } = paired()
  const unit = { key: "duplicate", tokens: 10 }
  state.anchor!.units = [unit, unit]
  const reduced = estimateBudget([unit], state, 1.3)
  assert.equal(reduced.removed, 10)
  assert.equal(reduced.added, 0)
  state.anchor!.input = 1; state.anchor!.output = 0
  assert.equal(estimateBudget([unit], state, 1).tokens, 10)
})

test("current assistant output is covered by usage; local tool results and new input are additions", () => {
  const { state, messages } = paired()
  const result = Message.tool({ id: "call_new", name: "read", result: "Local result never seen by the previous provider request" })
  const next = Message.make({ id: "msg_next", role: "user", content: "New user input" })
  const baseline = estimateBudget(budgetUnits(messages, system, tools, FALLBACK_BASIS), state, 1.3)
  const added = estimateBudget(budgetUnits([...messages, result, next], system, tools, FALLBACK_BASIS), state, 1.3)
  assert.ok(added.added > 0)
  assert.equal(added.tokens, Math.ceil(720 + added.added * added.multiplier))
  assert.equal(baseline.tokens, 720)
})

test("tool-call inputs in the response are not counted twice alongside measured output", () => {
  const { pending } = paired()
  const response = reply()
  response.content = [{ type: "tool", id: "call", name: "read", time: { created: 2, completed: 3 }, state: { status: "completed", input: { path: "fixture" }, content: [{ type: "text", text: "Result" }] } }]
  const messages = [prompt, Message.make({ id: response.id, role: "assistant", content: [{ type: "tool-call", id: "call", name: "read", input: { path: "fixture" } }] }), Message.tool({ id: "call", name: "read", result: "Result" })]
  const state = prepareBudget(identity, [user, response], messages, system, tools, FALLBACK_BASIS, "policy0", pending)
  const budget = estimateBudget(budgetUnits(messages, system, tools, FALLBACK_BASIS), state, 1.3)
  assert.equal(budget.added, localTokens(budgetUnits([messages[2]], [], {}, FALLBACK_BASIS)) - localTokens(budgetUnits([], [], {}, FALLBACK_BASIS)))
  assert.equal(budget.removed, 0)
})

test("old sessions bootstrap from compatible usage without pretending the request was paired", () => {
  const { response, messages } = paired()
  const next: SessionMessageInfo = { ...user, id: "msg_new", text: "New input" }
  const current = [...messages, Message.make({ id: next.id, role: "user", content: next.text })]
  const state = prepareBudget(identity, [user, response, next], current, system, tools, FALLBACK_BASIS, "current-policy")
  const budget = estimateBudget(budgetUnits(current, system, tools, FALLBACK_BASIS), state, 1.3)
  assert.equal(budget.source, "provider-unpaired")
  assert.ok(budget.tokens > 720)
  const persisted = budgetStateSchema.parse(JSON.parse(JSON.stringify(state)))
  assert.deepEqual(prepareBudget(identity, [user, response, next], current, system, tools, FALLBACK_BASIS, "edited-policy", persisted).anchor, state.anchor)
})

test("a policy edit after the sampled request keeps the original measured anchor and credits only local removals", () => {
  const { pending, response, messages } = paired()
  const current = [Message.make({ id: user.id, role: "user", content: "Replacement summary" }), messages[1]]
  const state = prepareBudget(identity, [user, response], current, system, tools, FALLBACK_BASIS, "new-policy", pending)
  assert.equal(state.anchor?.matched, true)
  assert.equal(state.anchor?.policy, "policy0")
  const budget = estimateBudget(budgetUnits(current, system, tools, FALLBACK_BASIS), state, 1.3)
  assert.ok(budget.added > 0 && budget.removed > 0)
})

test("bootstrap after a pre-upgrade edit uses the pre-edit reference, not a stale floor on tiny current context", () => {
  const { response, messages } = paired()
  const long = Message.make({ id: user.id, role: "user", content: "Earlier useful facts. ".repeat(1000) })
  const current = [Message.make({ id: user.id, role: "user", content: "Summary" })]
  response.tokens = { input: 5000, output: 100, reasoning: 100, cache: { read: 0, write: 0 } }
  const state = prepareBudget(identity, [user, response], current, system, tools, FALLBACK_BASIS, "new-policy", undefined, () => ({ messages: [long, messages[1]], policy: "historical-policy" }))
  const budget = estimateBudget(budgetUnits(current, system, tools, FALLBACK_BASIS), state, 1.3)
  assert.equal(budget.source, "provider-unpaired")
  assert.equal(state.anchor?.policy, "historical-policy")
  assert.ok(budget.tokens < 2000, JSON.stringify(budget))
})

test("changed model or endpoint invalidates the anchor and suppresses historical bootstrap", () => {
  const { state, response, messages } = paired()
  const changed = { ...identity, scope: "different-endpoint" }
  const reset = prepareBudget(changed, [user, response], messages, system, tools, FALLBACK_BASIS, "policy0", state)
  assert.equal(reset.anchor, undefined)
  assert.equal(prepareBudget(changed, [user, response], messages, system, tools, FALLBACK_BASIS, "policy0", reset).anchor, undefined)
  const fresh = { ...response, id: "msg_fresh", time: { created: 4, completed: 5 } }
  const pending = recordRequest(reset, [user, response], budgetUnits(messages, system, tools, FALLBACK_BASIS), "policy0")
  const updated = prepareBudget(changed, [user, response, fresh], [...messages, Message.make({ id: fresh.id, role: "assistant", content: "Answer" })], system, tools, FALLBACK_BASIS, "policy0", pending)
  assert.equal(updated.anchor?.reportID, fresh.id)
  assert.equal(updated.anchor?.matched, true)
})

test("model/variant/agent mismatches, failed replies and malformed usage cannot calibrate a request", () => {
  for (const change of [
    (value: ReturnType<typeof reply>) => { value.model.id = "other" },
    (value: ReturnType<typeof reply>) => { value.model.providerID = "other" },
    (value: ReturnType<typeof reply>) => { value.model.variant = "high" },
    (value: ReturnType<typeof reply>) => { value.agent = "helper" },
    (value: ReturnType<typeof reply>) => { value.error = { type: "aborted", message: "Stopped" } },
    (value: ReturnType<typeof reply>) => { value.finish = undefined },
    (value: ReturnType<typeof reply>) => { value.finish = "error" },
    (value: ReturnType<typeof reply>) => { value.finish = "content-filter" },
    (value: ReturnType<typeof reply>) => { value.finish = "unknown" },
    (value: ReturnType<typeof reply>) => { value.tokens = undefined },
    (value: ReturnType<typeof reply>) => { value.tokens!.input = -1 },
    (value: ReturnType<typeof reply>) => { value.tokens!.input = NaN },
    (value: ReturnType<typeof reply>) => { value.tokens!.input = Infinity },
    (value: ReturnType<typeof reply>) => { value.time.completed = undefined },
  ]) {
    const { pending, response, messages } = paired()
    change(response)
    const state = prepareBudget(identity, [user, response], messages, system, tools, FALLBACK_BASIS, "policy0", pending)
    assert.equal(state.anchor, undefined)
  }
})

test("interrupted or retried requests cannot falsely pair a later response with a cancelled sample", () => {
  const { pending, response, messages } = paired()
  const idle: SessionMessageInfo = { id: "msg_idle", type: "idle", outcome: "interrupted", time: { created: 2 } }
  const newer = { ...user, id: "msg_newer", time: { created: 3 } }
  const state = prepareBudget(identity, [user, idle, newer, response], messages, system, tools, FALLBACK_BASIS, "policy0", pending)
  assert.equal(state.anchor?.matched, false)
})

test("native checkpoints and changed raw history invalidate old prefix evidence", () => {
  const { state, response, messages } = paired()
  const checkpoint: SessionMessageInfo = { id: "msg_compact", type: "compaction", status: "completed", reason: "manual", summary: "Summary", time: { created: 4 } }
  assert.equal(prepareBudget(identity, [user, response, checkpoint], messages, system, tools, FALLBACK_BASIS, "policy0", state).anchor, undefined)
  const changed = prepareBudget(identity, [{ ...user, text: "Changed" }, response], messages, system, tools, FALLBACK_BASIS, "policy0", state)
  assert.equal(changed.anchor?.matched, false)
})

test("missing usage has a visible configurable safety uplift, including invalid multiplier rejection", () => {
  const state: BudgetState = { version: 2, scope: "scope" }
  assert.deepEqual(estimateBudget([{ key: "one", tokens: 100 }], state, 1.3), { source: "local-fallback", tokens: 130, local: 100, multiplier: 1.3, added: 100, removed: 0 })
  assert.throws(() => estimateBudget([{ key: "one", tokens: 100 }], state, Number.MAX_VALUE), /numeric bounds/)
})

test("scope hashing covers route/model/tokenizer configuration without persisting credentials or prompt text", () => {
  const configuration = { endpoint: "http://fixture", secret: "PRIVATE_CREDENTIAL" }
  const first = budgetScope(identity, FALLBACK_BASIS, configuration)
  assert.notEqual(first, budgetScope(identity, FALLBACK_BASIS, { ...configuration, endpoint: "http://other" }))
  assert.notEqual(first, budgetScope(identity, { ...FALLBACK_BASIS, encoding: "cl100k_base" }, configuration))
  assert.equal(first, budgetScope({ ...identity, model: { ...identity.model, variant: "default" } }, FALLBACK_BASIS, configuration))
  const { pending } = paired()
  const saved = JSON.stringify({ ...pending, scope: first })
  for (const secret of ["PRIVATE_CREDENTIAL", "Question", "System instructions"]) assert.ok(!saved.includes(secret))
  assert.throws(() => budgetStateSchema.parse({ ...pending, version: 99 }))
  assert.throws(() => budgetStateSchema.parse({ ...pending, pending: { ...pending.pending, units: [{ key: "corrupt", tokens: -1 }] } }))
})

test("stored hook metadata and system provenance are not billable text or cache unit identity", () => {
  const hidden = { privateLabel: "PRIVATE_NOTE".repeat(500) }
  const message = { ...prompt, metadata: hidden }
  const instructions = [{ ...system[0], metadata: { experimental: { instructions: [hidden] } } }]
  const units = budgetUnits([message], instructions, tools, FALLBACK_BASIS)
  assert.deepEqual(units, budgetUnits([prompt], system, tools, FALLBACK_BASIS))
  const request = recordRequest({ version: 2, scope: "scope" }, [{ ...user, metadata: hidden }], units, "policy")
  assert.doesNotMatch(JSON.stringify(request), /PRIVATE_NOTE|Question/)
  assert.deepEqual(message.metadata, hidden)
})

test("chronological tool declarations count schemas and removals without tokenizing opaque tool data", () => {
  const tool = { name: "read", inputSchema: { type: "object" }, description: "Read visible data" }
  const marker = (description: string, secret: string) => Message.make(Message.tools({ add: [{ type: "namespace", name: "fixture", tools: [{ ...tool, description, native: { fixture: secret } }] }], remove: ["old"] }))
  const first = budgetUnits([marker(tool.description, "private")], [], {}, FALLBACK_BASIS).at(-1)!
  const opaque = budgetUnits([marker(tool.description, "private".repeat(1000))], [], {}, FALLBACK_BASIS).at(-1)!
  const long = budgetUnits([marker(tool.description.repeat(100), "private")], [], {}, FALLBACK_BASIS).at(-1)!
  assert.ok(first.tokens > 0 && long.tokens > first.tokens)
  assert.notEqual(opaque.key, first.key)
  assert.equal(opaque.tokens, first.tokens)
  assert.doesNotMatch(JSON.stringify([first, opaque, long]), /private|Read visible data/)
})

test("multi-parameter freeform updates account for the selected text field and calls retain object input", () => {
  const inputSchema = { type: "object", required: ["query", "language"], properties: { query: { type: "string" }, language: { type: "string" } } }
  const declaration = (field: string) => Message.make(Message.tools({
    add: [{ name: "lookup", description: "Look up a query", inputSchema, freeform: { type: "text", field } }],
  }))
  const input = { query: "example", language: "en" }
  const messages = (field: string) => [declaration(field), Message.assistant([{ type: "tool-call", id: "call", name: "lookup", input }])]
  const first = budgetUnits(messages("query"), [], {}, FALLBACK_BASIS)
  const second = budgetUnits(messages("language"), [], {}, FALLBACK_BASIS)
  assert.notEqual(first.at(-2)?.key, second.at(-2)?.key)
  assert.ok(first.at(-2)!.tokens > 0)
  assert.deepEqual(first.at(-1), second.at(-1))
  assert.equal(first.at(-1)?.tokens, tokenCount(JSON.stringify(input)))
})

for (const library of ["gpt-tokenizer@4.0.0", "gpt-tokenizer@4.1.0"] as const) test(`upgrades from ${library} exclude old usage until a fresh current-codec request is paired`, () => {
  const legacy = { ...FALLBACK_BASIS, library }
  const oldIdentity = { ...identity, scope: budgetScope(identity, legacy, {}) }
  const nextIdentity = { ...identity, scope: budgetScope(identity, FALLBACK_BASIS, {}) }
  assert.notEqual(oldIdentity.scope, nextIdentity.scope)
  const response = reply()
  const messages = [prompt, Message.make({ id: response.id, role: "assistant", content: "Answer" })]
  const oldPending = recordRequest({ version: 2, scope: oldIdentity.scope }, [user], budgetUnits([prompt], system, tools, legacy), "policy")
  const old = prepareBudget(oldIdentity, [user, response], messages, system, tools, legacy, "policy", oldPending)
  assert.equal(old.anchor?.matched, true)
  const reset = prepareBudget(nextIdentity, [user, response], messages, system, tools, FALLBACK_BASIS, "policy", old)
  assert.equal(reset.anchor, undefined)
  assert.deepEqual(reset.excludedReports, [response.id])
  assert.equal(estimateBudget(budgetUnits(messages, system, tools, FALLBACK_BASIS), reset, 1.3).source, "local-fallback")
  const pending = recordRequest(reset, [user, response], budgetUnits(messages, system, tools, FALLBACK_BASIS), "policy")
  const fresh = { ...reply(), id: "msg_current_codec", time: { created: 4, completed: 5 } }
  const paired = prepareBudget(nextIdentity, [user, response, fresh], [...messages, Message.make({ id: fresh.id, role: "assistant", content: "Answer" })], system, tools, FALLBACK_BASIS, "policy", pending)
  assert.equal(paired.anchor?.reportID, fresh.id)
  assert.equal(paired.anchor?.matched, true)
})

test("old budget counts and pending samples are discarded, then usage is reconstructed without false removal credit", () => {
  const { state, pending, response, messages } = paired()
  const old = { ...state, version: 1, pending: pending.pending, anchor: { ...state.anchor!, inputLocal: 1_500_000, units: [{ key: "old-image-count", tokens: 1_500_000 }] } }
  const before = JSON.stringify(old)
  const migrated = budgetStateSchema.parse(old)
  assert.deepEqual(migrated, { version: 2, scope: "scope" })
  assert.equal(JSON.stringify(old), before, "Reading must not rewrite or mutate stored data")
  const reconstructed = prepareBudget(identity, [user, response], messages, system, tools, FALLBACK_BASIS, "policy0", migrated)
  const reading = estimateBudget(budgetUnits(messages, system, tools, FALLBACK_BASIS), reconstructed, 1.3)
  assert.equal(reading.source, "provider-unpaired")
  assert.equal(reading.tokens, 720)
  assert.equal(reading.removed, 0)
  assert.deepEqual(reading.reported, { messageID: response.id, input: 670, output: 50 })
  const nextUser = { ...user, id: "msg_next", time: { created: 4 } }
  const nextMessages = [...messages, Message.make({ id: nextUser.id, role: "user", content: nextUser.text })]
  const nextPending = recordRequest(reconstructed, [user, response, nextUser], budgetUnits(nextMessages, system, tools, FALLBACK_BASIS), "policy0")
  const nextReply = { ...response, id: "msg_next_reply", time: { created: 5, completed: 6 } }
  const matched = prepareBudget(identity, [user, response, nextUser, nextReply], [...nextMessages, Message.make({ id: nextReply.id, role: "assistant", content: "Answer" })], system, tools, FALLBACK_BASIS, "policy0", nextPending)
  assert.equal(matched.anchor?.matched, true)
  assert.equal(matched.anchor?.reportID, nextReply.id)
  assert.deepEqual(budgetStateSchema.parse(JSON.parse(JSON.stringify(matched))), matched)
})

test("budget cache upgrade preserves report exclusions and scope invalidation", () => {
  const { pending, response, messages } = paired()
  for (const scope of ["scope", "old-route"]) {
    const migrated = budgetStateSchema.parse({ ...pending, version: 1, scope, excludedReports: [response.id] })
    assert.deepEqual(migrated.excludedReports, [response.id])
    const updated = prepareBudget(identity, [user, response], messages, system, tools, FALLBACK_BASIS, "policy0", migrated)
    assert.equal(updated.anchor, undefined)
    assert.equal(estimateBudget(budgetUnits(messages, system, tools, FALLBACK_BASIS), updated, 1.3).source, "local-fallback")
  }
  const migrated = budgetStateSchema.parse({ ...pending, version: 1, scope: "old-route" })
  assert.equal(prepareBudget(identity, [user, response], messages, system, tools, FALLBACK_BASIS, "policy0", migrated).anchor, undefined)
})
