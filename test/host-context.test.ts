import assert from "node:assert/strict"
import { test } from "node:test"
import { Message, TextPart } from "@opencode/ai"
import type { SessionMessageInfo } from "@opencode/client"
import { inputBudget } from "../src/auto-state.ts"
import { KEY } from "../src/config.ts"
import { activeMessages, append, emptyPolicy, historyHash, operation, project } from "../src/context.ts"
import { helperResponse } from "../src/host-response.ts"
import { lastResortRange } from "../src/last-resort.ts"
import { transcriptView } from "../src/normalize.ts"
import { projectRequest } from "../src/projection.ts"
import { FALLBACK_BASIS } from "../src/tokens.ts"
import { setupController } from "./controller-fixture.ts"
import { nativeFixture } from "./native-fixtures.ts"
import { serverFixture } from "./server-fixture.ts"

test("a context-only model with an unknown output cap keeps room for the reply, including for helpers", () => {
  const model = { limit: { context: 432000, output: 0 } }
  assert.deepEqual(inputBudget(model, 30000), { inputLimit: 416000, threshold: 386000, derived: true })
  assert.equal(inputBudget(model, 0).threshold, 416000)
  assert.throws(() => inputBudget({ limit: { context: 0, output: 0 } }, 0), /valid model input/)
  assert.throws(() => inputBudget({ limit: { context: 40000, output: -1 } }, 0), /valid model input/)
})

test("persistent clock, continuation and switch-off instructions survive edits at their original positions", () => {
  const { session, native, canonical } = nativeFixture()
  const reminders = [0, 1, 2].map((n): Extract<SessionMessageInfo, { type: "synthetic" }> => ({
    id: `msg_reminder${n}`, type: "synthetic" as const, text: `clock ${n}`, time: { created: n },
    metadata: { "openai.persistent-reminder": n === 2 ? { clock: n } : { clock: n, budget: { deadline: 100, renewed: 1 } } },
  }))
  const instructions = reminders.map(({ id, text }) => Message.make({ id, role: "system", content: [TextPart.make(text)] }))
  for (const [i, offset] of [0, 3, 5].entries()) {
    native.splice(offset + i, 0, reminders[i])
    canonical.splice(offset + i, 0, instructions[i])
  }
  const raw = transcriptView(session, native)
  const initial = emptyPolicy(session.id)
  const active = activeMessages(raw)
  const turns = project(active, initial)
  assert.equal(turns.length, 3)
  assert.equal(lastResortRange(turns, 0, FALLBACK_BASIS).selected.length, 3)
  const deleted = append(initial, operation("delete", turns))
  assert.deepEqual(projectRequest(native, raw, canonical, deleted), canonical.filter(m => m.role === "system"))
  const restored = append(deleted, operation("expand", project(active, deleted)))
  assert.deepEqual(projectRequest(native, raw, canonical, restored), canonical)
  const changed = native.map(message => message.id === reminders[0].id ? { ...reminders[0], text: "different" } : message)
  assert.notEqual(historyHash(raw), historyHash(transcriptView(session, changed)))
  const ordinary = { ...reminders[0], metadata: { "openai.persistent-reminder": false } }
  assert.equal(activeMessages(transcriptView(session, [ordinary]))[0].info.kind, "synthetic")
})

test("OpenAI Persistent stays on the main session; archived summary jobs use ordinary effort", async t => {
  const { data, controller, ids } = await setupController(t)
  data.model.providerID = "openai"
  data.model.variants.push({ id: "persistent" })
  data.session.model = { providerID: "openai", id: data.model.id, variant: "persistent" }
  const loaded = await controller.load()
  assert.equal(controller.defaultModel(loaded)?.variant, "default")
  await controller.summarize("brief", ids)
  assert.equal(data.calls[0].choice.variant, "default")
  assert.equal(data.session.model.variant, "persistent")
  await controller.discard()
  await assert.rejects(controller.summarize("brief", ids, { ...data.calls[0].choice, variant: "persistent" }), /[Pp]ersistent/)
  assert.equal(data.jobs, 1)
  data.session.model.providerID = "other"
  assert.equal(controller.defaultModel(await controller.load())?.variant, "persistent")
})

test("a raw reasoning deadline rejects partial output even when normalized to stop", () => {
  const { native } = nativeFixture()
  const reply = native.find(m => m.type === "assistant")!
  const messages: SessionMessageInfo[] = [native[0], { ...reply, rawFinish: "reasoning_deadline_exceeded" }, reply]
  assert.throws(() => helperResponse(messages, native[0].id, "succeeded"), /deadline/)
})

for (const hook of ["context", "generate"]) test(`${hook}: account changes permit omitted opaque-only reasoning without reviving it`, async t => {
  const mock = await serverFixture(t)
  mock.state.version = "2.6.0"
  const { session, native, canonical } = nativeFixture()
  const assistant = native.find(m => m.type === "assistant")!
  const proof = { ...assistant, id: "msg_opaque", credentialID: "cred_old", content: [
    { type: "reasoning" as const, text: "", native: { signature: "OLD_PROOF" } },
  ] }
  native.splice(2, 0, proof)
  mock.messages.set(session.id, native)
  let credential = "cred_new"
  Object.assign(mock.context, { integration: { connection: {
    active: async () => credential ? { type: "credential", id: credential } : undefined,
  } } })
  const install = () => {
    const raw = activeMessages(transcriptView(session, native))
    const initial = emptyPolicy(session.id)
    const policy = append(initial, operation("delete", [project(raw, initial)[0]]))
    const expanded = append(policy, operation("expand", [project(raw, policy)[0]]))
    mock.sessions.get(session.id)!.metadata = { [KEY]: expanded }
  }
  install()
  const generate = async () => {
    const event = { sessionID: session.id, agent: "build", model: session.model, system: [], messages: [...canonical], tools: {}, options: {} }
    await mock.hooks.get(hook)!(event)
    return event.messages
  }
  assert.deepEqual(await generate(), canonical)
  for (const unknown of ["cred_old", ""]) {
    credential = unknown
    await assert.rejects(generate(), /absent/)
  }
  credential = "cred_new"
  proof.credentialID = "cred_changed"
  await assert.rejects(generate(), /content changed/)
  proof.content[0].text = "Readable across accounts"
  install()
  await assert.rejects(generate(), /absent/)
})

test("generate preserves standalone transient input after edits while validating history-bearing calls", async t => {
  const mock = await serverFixture(t)
  const { session, native, canonical } = nativeFixture()
  const initial = emptyPolicy(session.id)
  const policy = append(initial, operation("delete", project(activeMessages(transcriptView(session, native)), initial)))
  mock.sessions.get(session.id)!.metadata = { [KEY]: policy }
  mock.messages.set(session.id, native)
  const generate = mock.hooks.get("generate")!
  const transient = Message.user("Independent generation")
  const event = { sessionID: session.id, agent: "build", model: session.model, system: [], messages: [transient], tools: {}, options: {} }
  await generate(event)
  assert.deepEqual(event.messages, [transient])
  const withHistory = { ...event, messages: [...canonical, transient] }
  await generate(withHistory)
  assert.deepEqual(withHistory.messages, [...canonical.filter(m => m.role === "system"), transient])
  await assert.rejects(generate({ ...event, messages: [canonical[0]] }), /absent/)
  await assert.rejects(generate({ ...event, messages: [transient, transient] }), /absent/)
  await assert.rejects(generate({ ...event, system: [{ type: "text", text: "baseline", metadata: { experimental: { instructions: [] } } }] }), /absent/)
  mock.state.version = "2.6.5"
  await assert.rejects(generate(event), /absent/)
  assert.equal(await mock.store.capture(session.id), undefined)
})
