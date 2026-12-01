import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { Message } from "@opencode/ai"
import { Autocompaction } from "../src/autocompaction.ts"
import { AGENT, settings } from "../src/config.ts"
import { setupServer } from "../src/server.ts"
import { Storage } from "../src/storage.ts"
import { fixtureHost } from "./fixtures.ts"
import { mockContext } from "./host-mock.ts"

test("context gate refuses the hidden effective target of a visible router, including automatic summary requests", async t => {
  const mock = mockContext()
  const dir = await mkdtemp(path.join(tmpdir(), "cm-routed-budget-"))
  const store = new Storage("/fixture", dir)
  const close = await setupServer(mock.context, store)
  t.after(async () => { await close(); await rm(dir, { recursive: true, force: true }) })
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
  const job = { ...session, id: "ses_routed_helper", agent: AGENT, metadata: { context_manager_job: true } }
  mock.sessions.set(job.id, job)
  mock.messages.set(job.id, [input])
  await assert.rejects(context({ ...event, sessionID: job.id, agent: AGENT, model: hidden }), expected)
  assert.equal(await store.budget(job.id), undefined)
  assert.equal(mock.state.created.length, 0)
})

for (const [name, summarizer, expected] of [
  ["inherited", {}, { providerID: "test", modelID: "served", variant: "low" }],
  ["variant override", { variant: "high" }, { providerID: "test", modelID: "served", variant: "high" }],
  ["dedicated model", { providerID: "test", modelID: "dedicated" }, { providerID: "test", modelID: "dedicated", variant: undefined }],
] as const) test(`automatic helper selection uses the resolved main model and respects ${name} settings`, async t => {
  const { host, data } = fixtureHost()
  const dir = await mkdtemp(path.join(tmpdir(), "cm-routed-helper-"))
  const auto = new Autocompaction(host, settings({ summarizer }), new Storage(dir, dir))
  t.after(async () => { auto.close(); await rm(dir, { recursive: true, force: true }) })
  data.idle = false
  const served = { ...data.model, id: "served", variants: [{ id: "low" }, { id: "high" }] }
  host.models = async () => [data.model, served, { ...data.model, id: "dedicated" }]
  await auto.beforeRequest(data.messages, { model: { providerID: "test", modelID: served.id, variant: "low" },
    effectiveModel: served, protectedIDs: [data.messages.at(-2)!.info.id], estimate: policy => policy.operations.length ? 1 : 190000 })
  assert.ok(data.calls.length > 0)
  for (const call of data.calls) assert.deepEqual(call.choice, expected)
})
