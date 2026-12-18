import assert from "node:assert/strict"
import { test, type TestContext } from "node:test"
import { Message } from "@opencode/ai"
import type { ModelInfo, SessionMessageInfo } from "@opencode/client"
import { Autocompaction } from "../src/autocompaction.ts"
import { serverFixture } from "./server-fixture.ts"

const ref = (variant: string) => ({ id: "model", providerID: "fixture", variant })
const update = (previous: string, effort: string) => Message.effort({ previous, effort })

async function setup(t: TestContext, override = false, options: Record<string, unknown> = { textVerbosity: "low" }) {
  const mock = await serverFixture(t)
  mock.state.version = "2.6.4"
  const session = mock.sessions.get("ses_native")!
  const native = mock.messages.get(session.id)!
  const models = mock.context.model.list
  const target: ModelInfo = {
    ...(await models()).data[0], package: "@opencode/ai/providers/openai/responses",
    compatibility: { supportsEffortUpdates: true },
    variants: ["max", "medium", "low"].map(id => ({
      id, settings: { reasoningEffort: id, reasoningSummary: "auto", include: ["reasoning.encrypted_content"] },
    })),
  }
  mock.context.model.list = async () => ({ ...await models(), data: [target] })
  const messages: Message[] = []
  let valid!: () => Promise<boolean>
  t.mock.method(Autocompaction.prototype, "beforeRequest", async (...[, input]: Parameters<Autocompaction["beforeRequest"]>) => { valid = input!.valid! })
  const run = async () => {
    const event = { sessionID: session.id, model: session.model, agent: "build", messages: [...messages], options, system: [], tools: {} }
    await mock.hooks.get("context")!(event)
    assert.deepEqual(event.messages, messages)
    return (await mock.store.capture(session.id))!.budget!
  }
  const user = () => {
    const id = `msg_u${native.length}`
    native.push({ id, type: "user", time: { created: native.length }, text: "Question" })
    messages.push(Message.make({ id, role: "user", content: "Question" }))
  }
  const reply = (input: number) => {
    const id = `msg_a${native.length}`
    const assistant: Extract<SessionMessageInfo, { type: "assistant" }> = {
      id, type: "assistant", agent: "build", model: session.model!, time: { created: native.length, completed: native.length + 1 },
      finish: "stop", content: [{ type: "text", text: "Answer" }],
      tokens: { input, output: 13, reasoning: 0, cache: { read: 55, write: 0 } },
    }
    native.push(assistant, { id: `msg_idle${native.length}`, type: "idle", time: { created: native.length + 2 }, outcome: "succeeded" })
    messages.push(Message.make({ id, role: "assistant", content: "Answer" }))
    return assistant
  }
  const change = (level: string) => {
    const previous = session.model!
    const model = session.model = ref(level)
    if (override) options.reasoningEffort = level
    const marker = { id: `msg_switch${native.length}`, type: "model-switched" as const, model, previous, time: { created: native.length } }
    native.push(marker)
    messages.push(update(previous.variant!, level))
    return marker
  }
  session.model = ref("max")
  if (override) options.reasoningEffort = "max"
  user()
  await run()
  const first = reply(9700)
  const marker = change("medium")
  return { session, mock, native, messages, first, options, marker, target, run, change, user, reply, valid: () => valid() }
}

for (const override of [false, true]) test(`paired usage follows chronological effort switches (explicit override: ${override})`, async t => {
  const f = await setup(t, override)
  f.user()
  const medium = await f.run()
  assert.equal(medium.source, "provider-matched")
  assert.equal(medium.reported?.messageID, f.first.id)
  assert.equal(medium.tokens, 9700 + 55 + 13 + medium.added)
  assert.equal(medium.removed, 0)
  assert.deepEqual(await f.run(), medium, "A retry can use the same verified report")
  const second = f.reply(9820)
  f.change("low")
  f.change("max")
  f.user()
  const next = await f.run()
  assert.equal(next.source, "provider-matched")
  assert.equal(next.reported?.messageID, second.id)
  assert.equal(next.tokens, 9820 + 55 + 13 + next.added)
  assert.equal(await f.valid(), true)
  f.change("medium")
  assert.equal(await f.valid(), false, "Effort changes still invalidate a held request")
})

for (const options of [{ reasoningMode: "pro" }, { contextManagement: [] }, { experimental: { persistentReasoning: {} } }])
  test(`effort updates stay disabled with ${Object.keys(options)[0]}`, async t => {
    const f = await setup(t, false, options)
    f.user()
    assert.equal((await f.run()).source, "local-fallback")
  })

const incompatible: Record<string, (f: Awaited<ReturnType<typeof setup>>) => void> = {
  "missing switch": f => { f.native.pop() },
  "missing marker": f => { f.messages.pop() },
  "marker before reply": f => { f.messages.unshift(f.messages.pop()!) },
  "other previous effort": f => { f.marker.previous = ref("low") },
  "wrong marker": f => { f.messages[f.messages.length - 1] = update("low", "medium") },
  "different model": f => { f.marker.previous = { ...ref("max"), id: "other" } },
  "wrong credential": f => { f.first.credentialID = "cred_elsewhere" },
  "unsupported updates": f => { f.target.compatibility = { supportsEffortUpdates: false } },
  "changed limits": f => { f.target.limit = { ...f.target.limit, input: 140000 } },
  "new header": f => { f.target.variants[1].headers = { x: "PRIVATE_VALUE" } },
  "changed body": f => { f.target.variants[1].body = { service_tier: "flex" } },
  "different settings": f => { f.target.variants[1].settings!.reasoningSummary = "detailed" },
  "overridden effort": f => { f.options.reasoningEffort = "low" },
  "other generation options": f => { f.options.textVerbosity = "medium" },
  "different original request": f => { f.native[0] = { ...f.native[0], id: "msg_other" } },
  "unpaired reply": f => { f.native.splice(1, 0, { id: "msg_new", type: "user", text: "Extra", time: { created: 1 } }) },
}

test("a failed follow-up cannot displace the verified measurement from before a switch", async t => {
  const f = await setup(t)
  f.user()
  const before = await f.run()
  const failed = f.reply(99999)
  failed.error = { type: "aborted", message: "Cancelled" }
  f.user()
  const retry = await f.run()
  assert.equal(retry.source, "provider-matched")
  assert.deepEqual(retry.reported, before.reported)
  assert.ok(retry.added > before.added)
})

test("inconsistent earlier effort history cannot be revived by the next marker", async t => {
  const f = await setup(t)
  f.user()
  f.messages.splice(2, 1, update("max", "low"))
  assert.equal((await f.run()).source, "local-fallback")
  f.reply(11111)
  f.change("max")
  f.user()
  assert.equal((await f.run()).source, "local-fallback")
})

for (const [label, change] of Object.entries(incompatible)) test(`effort switch rejects calibration: ${label}`, async t => {
  const f = await setup(t)
  change(f)
  f.user()
  const budget = await f.run()
  assert.equal(budget.source, "local-fallback")
  assert.equal(budget.tokens, budget.local)
  const state = await f.mock.store.budget(f.session.id)
  assert.equal(state?.anchor, undefined)
  assert.ok(state?.excludedReports?.includes(f.first.id))
  assert.doesNotMatch(JSON.stringify(state), /PRIVATE_VALUE|cred_elsewhere/)
})
