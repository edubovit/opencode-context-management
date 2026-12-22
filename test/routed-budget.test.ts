import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { Message } from "@opencode/ai"
import { Autocompaction } from "../src/autocompaction.ts"
import { AGENT, settings } from "../src/config.ts"
import { pluginHost } from "../src/host.ts"
import { requestHooks } from "../src/request-hook.ts"
import { Storage } from "../src/storage.ts"
import { fixtureHost } from "./fixtures.ts"
import { serverFixture } from "./server-fixture.ts"

test("context gate refuses the hidden effective target of a visible router, including automatic summary requests", async t => {
  const mock = await serverFixture(t)
  const { store } = mock
  const session = mock.sessions.get("ses_native")!
  const router = session.model!
  const input = { id: "msg_hi", type: "user" as const, text: "Hi", time: { created: 1 } }
  mock.messages.set(session.id, [input])
  const context = mock.hooks.get("context")!
  const event = {
    sessionID: session.id, agent: "build", model: router, options: {}, system: [], tools: {},
    messages: [Message.make({ id: input.id, role: "user", content: input.text })],
  }
  await context(event)
  const prior = await store.capture(session.id)
  const budget = await store.budget(session.id)
  assert.equal(prior?.model?.modelID, router.id)
  const hidden = { providerID: router.providerID, id: "hidden-small" }
  const expected = /input limits for effective model fixture\/hidden-small:.*available model list.*visible target/
  await assert.rejects(context({ ...event, model: hidden }), expected)
  assert.deepEqual(await store.capture(session.id), prior)
  assert.deepEqual(await store.budget(session.id), budget)
  assert.equal(mock.state.created.length, 0)
  const adapter = pluginHost(mock.context)
  const auto = new Autocompaction(adapter.host, settings(), store)
  t.after(async () => { auto.close(); await adapter.close() })
  const hooks = requestHooks(mock.context, adapter, auto, settings(), store)
  await mock.context.session.hook("context", hooks.primary)
  const job = await adapter.host.createJob("summary", session.id, "auto")
  mock.context.session.prompt = async ({ id }) => {
    mock.messages.set(job, [{ ...input, id: id! }])
    await mock.hooks.get("context")!({ ...event, sessionID: job, agent: AGENT, model: hidden,
      messages: [Message.make({ id: id!, role: "user", content: input.text })] })
    throw new Error("Hidden model should have been rejected")
  }
  await assert.rejects(adapter.host.generate(job, { providerID: router.providerID, modelID: router.id }, input.text), expected)
  assert.equal(await store.budget(job), undefined)
})

for (const [name, summarizer, expected, variant = "low"] of [
  ["inherited", {}, { providerID: "test", modelID: "served", variant: "low" }],
  ["Persistent", {}, { providerID: "test", modelID: "served", variant: "default" }, "persistent"],
  ["variant override", { variant: "high" }, { providerID: "test", modelID: "served", variant: "high" }],
  ["dedicated model", { providerID: "test", modelID: "dedicated" }, { providerID: "test", modelID: "dedicated", variant: undefined }],
] as const) test(`automatic helper selection uses the resolved main model and respects ${name} settings`, async t => {
  const { host, data } = fixtureHost()
  const dir = await mkdtemp(path.join(tmpdir(), "cm-routed-helper-"))
  const auto = new Autocompaction(host, settings({ summarizer }), new Storage(dir, dir))
  t.after(async () => { auto.close(); await rm(dir, { recursive: true, force: true }) })
  data.idle = false
  const served = { ...data.model, id: "served", persistentVariant: true as const, variants: [{ id: "low" }, { id: "high" }, { id: "persistent" }] }
  host.models = async () => [data.model, served, { ...data.model, id: "dedicated" }]
  await auto.beforeRequest(data.messages, { model: { providerID: "test", modelID: served.id, variant },
    effectiveModel: served, protectedIDs: [data.messages.at(-2)!.info.id], estimate: policy => policy.operations.length ? 1 : 190000 })
  assert.ok(data.calls.length > 0)
  for (const call of data.calls) assert.deepEqual(call.choice, expected)
})
