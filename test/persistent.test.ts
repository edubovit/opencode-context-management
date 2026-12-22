import assert from "node:assert/strict"
import { test } from "node:test"
import { LastResort } from "../src/last-resort.ts"
import { setupController } from "./controller-fixture.ts"
import { rpcCall, serverFixture } from "./server-fixture.ts"

test("gateway Persistent is never inherited or admitted explicitly, even as a last resort", async t => {
  const { host, data, controller, ids } = await setupController(t)
  data.model.variants.push({ id: "persistent" })
  data.model.persistentVariant = true
  const main = { providerID: data.model.providerID, id: data.model.id, variant: "persistent" }
  data.session.model = { ...main }
  const requested = { providerID: main.providerID, modelID: main.id, variant: main.variant }
  const loaded = await controller.load()
  assert.deepEqual(controller.defaultModel(loaded), { ...requested, variant: "default" })
  await assert.rejects(controller.summarize("brief", ids, requested), /Persistent/)
  controller.config.summarizer.variant = "persistent"
  await assert.rejects(controller.summarize("brief", ids), /Persistent/)
  delete controller.config.summarizer.variant
  const fallback = new LastResort(host, data.session.id, controller.config)
  await assert.rejects(fallback.summarize(loaded.blocks, requested), /Persistent/)
  assert.equal(data.jobs, 0)
  await controller.summarize("brief", ids)
  assert.deepEqual(data.calls[0].choice, { ...requested, variant: "default" })
  assert.deepEqual(data.session.model, main)
  await controller.discard()

  // Neither another provider's variant nor a sibling model's mode is relevant.
  const custom = { ...data.model, persistentVariant: undefined }
  host.models = async () => [{ ...data.model, providerID: "other" }, { ...data.model, id: "other" }, custom]
  assert.deepEqual(controller.defaultModel(await controller.load()), requested)
  await controller.summarize("brief", ids, requested)
  assert.deepEqual(data.calls[1].choice, requested)
})

test("RPC exposes only the Persistent flag and rejects unsafe edit variants before model selection", async t => {
  const mock = await serverFixture(t, mock => { mock.state.version = "2.6.7" })
  const list = mock.context.model.list
  let effort = "disabled"
  mock.context.model.list = async () => {
    const result = await list()
    const variants = [
      {
        id: "persistent", settings: { reasoningEffort: effort, private: "PRIVATE_SETTING" },
        headers: { key: "PRIVATE_HEADER" }, body: { key: "PRIVATE_BODY" },
      },
      { id: "ordinary", settings: { reasoningEffort: "disabled" } },
    ]
    return { ...result, data: result.data.map(model => ({ ...model, canonical: "openai", variants })) }
  }
  const sessionID = "ses_native"
  const inspect = async () => {
    const snapshot = await mock.rpc.inspect({ sessionID }, rpcCall)
    assert.ok("models" in snapshot)
    assert.deepEqual(snapshot.models[0].variants, [{ id: "persistent" }, { id: "ordinary" }])
    assert.doesNotMatch(JSON.stringify(snapshot.models), /PRIVATE_|reasoningEffort/)
    return snapshot.models[0]
  }
  assert.equal((await inspect()).persistentVariant, true)
  const jobID = await mock.rpc.createJob({ sessionID, purpose: "edit" }, rpcCall)
  assert.ok(typeof jobID === "string")
  const model = { providerID: "fixture", modelID: "model", variant: "persistent" }
  const generate = () => mock.rpc.generate({ sessionID, jobID, model, text: "Edit", purpose: "edit" }, rpcCall)
  await assert.rejects(generate(), /Persistent/)
  assert.equal(mock.sessions.get(jobID)?.model, undefined)
  assert.deepEqual(mock.state.prompts, [])
  effort = "high"
  assert.equal((await inspect()).persistentVariant, undefined)
  assert.equal(await generate(), "Answer only")
  assert.equal(mock.sessions.get(jobID)?.model?.variant, "persistent")
})
