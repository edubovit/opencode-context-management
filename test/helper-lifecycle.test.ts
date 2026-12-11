import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { pluginHost } from "../src/host.ts"
import { setupServer } from "../src/server.ts"
import { Storage } from "../src/storage.ts"
import { mockContext } from "./host-mock.ts"

const sessionID = "ses_native"
const model = { providerID: "fixture", modelID: "model" }
const revert = { messageID: "msg_undo" }

for (const purpose of ["summary", "edit"] as const) test(`${purpose} helpers become usable only after archiving without a model`, async t => {
  const mock = mockContext()
  const adapter = pluginHost(mock.context)
  t.after(() => adapter.close())
  const owner = structuredClone(mock.sessions.get(sessionID))
  const update = mock.context.session.update
  mock.context.session.update = async input => {
    const id = input.sessionID
    assert.notEqual(id, sessionID)
    assert.deepEqual(input, { sessionID: id, archived: true })
    assert.equal(mock.sessions.get(id)?.model, undefined)
    assert.equal(adapter.owns(id, sessionID), false)
    await assert.rejects(adapter.host.generate(id, model, "Too early", purpose), /not owned/)
    await update(input)
  }
  const id = await adapter.host.createJob(purpose, sessionID, "manual")
  const helper = mock.sessions.get(id)!
  assert.ok(helper.time.archived)
  assert.equal(helper.metadata?.context_manager_job, true)
  assert.equal(await adapter.host.generate(id, model, "Ready", purpose), "Answer only")
  delete helper.time.archived
  await assert.rejects(adapter.host.generate(id, { ...model, modelID: "different" }, "Unarchived", purpose), /no longer archived/)
  assert.equal(helper.model?.id, model.modelID)
  assert.deepEqual(mock.sessions.get(sessionID), owner)
  assert.deepEqual(mock.state.prompts, ["Ready"])
})

test("archive failure retires the helper and unload retries a failed removal", async () => {
  const mock = mockContext()
  const adapter = pluginHost(mock.context)
  mock.context.session.update = async () => { throw new Error("Archive failed") }
  await assert.rejects(adapter.host.createJob("summary", sessionID), /Archive failed/)
  assert.deepEqual(mock.state.removed, ["ses_job1"])
  const remove = mock.context.session.remove
  mock.context.session.remove = async () => { throw new Error("Removal failed") }
  await assert.rejects(adapter.host.createJob("edit", sessionID), /Removal failed/)
  assert.equal(adapter.owns("ses_job2", sessionID), false)
  assert.equal(adapter.owns("ses_job2", sessionID, true), true)
  mock.context.session.remove = remove
  await adapter.close()
  assert.deepEqual(mock.state.removed, ["ses_job1", "ses_job2"])
  assert.deepEqual([...mock.sessions.keys()], [sessionID])
})

for (const race of ["owner moved", "owner deleted", "unload"] as const) test(`${race} during helper archiving cannot publish a stale job`, async () => {
  const mock = mockContext()
  const adapter = pluginHost(mock.context)
  const update = mock.context.session.update
  let closing: Promise<void> | undefined
  mock.context.session.update = async input => {
    await update(input)
    if (race === "owner moved") await adapter.moved(sessionID)
    if (race === "owner deleted") await adapter.deleted(sessionID)
    if (race === "unload") closing = adapter.close()
  }
  await assert.rejects(adapter.host.createJob("summary", sessionID), /cancelled|unloaded/)
  await (closing ?? adapter.close())
  assert.deepEqual(mock.state.removed, ["ses_job1"])
  assert.deepEqual([...mock.sessions.keys()], [sessionID])
})

test("an owner move revokes creation even before the native helper ID is known", async t => {
  const mock = mockContext()
  const adapter = pluginHost(mock.context)
  t.after(() => adapter.close())
  const create = mock.context.session.create
  mock.context.session.create = async input => {
    await adapter.moved(sessionID)
    return create(input)
  }
  await assert.rejects(adapter.host.createJob("edit", sessionID), /cancelled/)
  assert.deepEqual(mock.state.removed, ["ses_job1"])
})

test("native undo during automatic helper creation removes the new session and blocks a retry", async t => {
  const mock = mockContext()
  const adapter = pluginHost(mock.context)
  t.after(() => adapter.close())
  const owner = mock.sessions.get(sessionID)!
  const create = mock.context.session.create
  mock.context.session.create = async input => {
    const helper = await create(input)
    owner.revert = revert
    return helper
  }
  await assert.rejects(adapter.host.createJob("summary", sessionID), /undo\/unrevert/)
  await assert.rejects(adapter.host.createJob("summary", sessionID), /undo\/unrevert/)
  assert.equal(mock.state.created.length, 1)
  assert.deepEqual([...mock.sessions.keys()], [sessionID])
  assert.deepEqual(mock.state.prompts, [])
})

test("cancelling during the final owner read prevents automatic prompt admission", async t => {
  const mock = mockContext()
  const adapter = pluginHost(mock.context)
  t.after(() => adapter.close())
  const id = await adapter.host.createJob("summary", sessionID)
  const get = mock.context.session.get
  mock.context.session.get = async input => {
    if (input.sessionID === sessionID && mock.sessions.get(id)?.model) await adapter.host.abort(id)
    return get(input)
  }
  await assert.rejects(adapter.host.generate(id, model, "Do not send"), /cancelled/)
  assert.deepEqual(mock.state.prompts, [])
  await adapter.host.remove(id)
  assert.deepEqual(mock.state.interrupted, [id])
  assert.deepEqual(mock.state.removed, [id])
})

test("RPC rechecks the owner after switching helper models, before admitting any prompt", async t => {
  const mock = mockContext()
  const dir = await mkdtemp(path.join(tmpdir(), "cm-helper-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const close = await setupServer(mock.context, new Storage("/fixture", dir))
  t.after(close)
  const call = { signal: new AbortController().signal, error: (...args: unknown[]) => { throw new Error(String(args[1])) } }
  const jobID = await mock.rpc.createJob({ sessionID, purpose: "edit" }, call)
  assert.ok(typeof jobID === "string")
  const switchModel = mock.context.session.switchModel
  mock.context.session.switchModel = async input => {
    await switchModel(input)
    mock.sessions.get(sessionID)!.revert = revert
  }
  const input = { sessionID, jobID }
  await assert.rejects(mock.rpc.generate({ ...input, model, text: "Do not send", purpose: "edit" }, call), /undo\/unrevert/)
  assert.deepEqual(mock.state.prompts, [])
  assert.deepEqual(mock.messages.get(jobID), [])
  await mock.rpc.removeJob(input, call)
  assert.deepEqual(mock.state.removed, [jobID])
})
