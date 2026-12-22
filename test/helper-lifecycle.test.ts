import assert from "node:assert/strict"
import { test } from "node:test"
import { pluginHost } from "../src/host.ts"
import { helperResponse, requireHelperInput } from "../src/host-response.ts"
import { nativeFixture } from "./native-fixtures.ts"
import { rpcCall as call, serverFixture } from "./server-fixture.ts"
import { deferred } from "./async.ts"
import { mockContext } from "./host-mock.ts"

const sessionID = "ses_native"
const model = { providerID: "fixture", modelID: "model" }
const revert = { messageID: "msg_undo" }

test("the helper's admitted input must survive projection, and a pending retry is never a completed draft", () => {
  const { native, canonical } = nativeFixture()
  const user = native[0]
  const retry = {
    ...native.find(m => m.type === "assistant")!, finish: undefined, time: { created: 4 }, content: [],
    retry: { at: 5, attempt: 1, error: { type: "provider.rate-limit" as const, message: "Later", status: 429 } },
  }
  const history = [user, retry]
  requireHelperInput(history, [canonical[0]], user.id)
  assert.throws(() => helperResponse(history, user.id, "succeeded"), /unfinished/)
  assert.throws(() => requireHelperInput([user, retry, retry], canonical, user.id), /unfinished/)
  assert.throws(() => requireHelperInput([user, { ...retry, retry: undefined }], canonical, user.id), /unfinished/)
  for (const outgoing of [[], [canonical[0], canonical[0]], canonical.slice(1)])
    assert.throws(() => requireHelperInput([user], outgoing, user.id), /missing or ambiguous/)
})

for (const trigger of ["auto", "manual"] as const) test(`${trigger} helper Stop during dispatch revokes the active request`, async t => {
  const mock = mockContext()
  const adapter = pluginHost(mock.context)
  t.after(() => adapter.close())
  const id = await adapter.host.createJob("summary", sessionID, trigger)
  const entered = deferred(), release = deferred()
  const prompt = mock.context.session.prompt
  mock.context.session.prompt = async input => {
    await adapter.dispatchHelper(id, async () => { entered.resolve(); await release.promise })
    return prompt(input)
  }
  const generation = assert.rejects(adapter.host.generate(id, model, "Cancelled"), /cancelled before dispatch/)
  await entered.promise
  await adapter.host.abort(id)
  release.resolve()
  await generation
  assert.deepEqual(mock.state.prompts, [])
})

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

test("a concurrent native deletion completes cleanup only for the exact owned helper", async t => {
  const mock = mockContext()
  const adapter = pluginHost(mock.context)
  t.after(() => adapter.close())
  const id = await adapter.host.createJob("summary", sessionID)
  let missing = sessionID
  mock.context.session.remove = async () => {
    throw { _tag: "SessionNotFoundError", sessionID: missing, message: `Session not found: ${missing}` }
  }
  await assert.rejects(adapter.host.remove(id), { sessionID })
  assert.equal(adapter.owns(id, sessionID, true), true)
  assert.equal(adapter.owns(id, sessionID), false)
  missing = id
  mock.sessions.delete(id)
  await Promise.all([adapter.host.remove(id), adapter.host.remove(id)])
  assert.equal(adapter.owns(id, sessionID, true), false)
  await assert.rejects(adapter.host.remove(id), /Only owned/)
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
  await assert.rejects(adapter.host.createJob("summary", sessionID), /Undo is pending/)
  await assert.rejects(adapter.host.createJob("summary", sessionID), /Undo is pending/)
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
  const mock = await serverFixture(t)
  const jobID = await mock.rpc.createJob({ sessionID, purpose: "edit" }, call)
  assert.ok(typeof jobID === "string")
  const switchModel = mock.context.session.switchModel
  mock.context.session.switchModel = async input => {
    await switchModel(input)
    mock.sessions.get(sessionID)!.revert = revert
  }
  const input = { sessionID, jobID }
  await assert.rejects(mock.rpc.generate({ ...input, model, text: "Do not send", purpose: "edit" }, call), /Undo is pending/)
  assert.deepEqual(mock.state.prompts, [])
  assert.deepEqual(mock.messages.get(jobID), [])
  await mock.rpc.removeJob(input, call)
  assert.deepEqual(mock.state.removed, [jobID])
})

for (const position of ["first", "last"] as const) test(`an empty ${position} response invalidates the entire helper draft`, async t => {
  const mock = mockContext()
  const adapter = pluginHost(mock.context)
  t.after(() => adapter.close())
  const id = await adapter.host.createJob("edit", sessionID)
  mock.context.session.wait = async () => {
    const history = mock.messages.get(id)!
    const reply = history.at(-1)!
    assert.equal(reply.type, "assistant")
    history.splice(position === "first" ? 1 : 2, 0, {
      ...reply, id: "msg_empty", content: [{ type: "reasoning", text: "Private reasoning" }, { type: "text", text: "  " }],
    })
  }
  await assert.rejects(adapter.host.generate(id, model, "Edit", "edit"), /empty result/)
})

test("a late budget veto belongs to the pending generation and cannot poison the next one", async t => {
  const mock = mockContext()
  const adapter = pluginHost(mock.context)
  t.after(() => adapter.close())
  const id = await adapter.host.createJob("summary", sessionID)
  const context = mock.context.session.context
  mock.context.session.context = async input => {
    const snapshot = await context(input)
    await assert.rejects(adapter.dispatchHelper(id, async () => { throw new Error("Over the helper budget") }))
    return snapshot
  }
  await assert.rejects(adapter.host.generate(id, model, "First"), /Over the helper budget/)
  mock.messages.get(id)!.push({ id: "msg_idle", type: "idle", outcome: "failed", time: { created: 4 } })
  mock.context.session.context = context
  assert.equal(await adapter.host.generate(id, model, "Second"), "Answer only")
})

test("helper admission cannot reuse an owner inspection that began before native undo", async t => {
  const mock = mockContext()
  const adapter = pluginHost(mock.context)
  t.after(() => adapter.close())
  const started = deferred(), release = deferred()
  const get = mock.context.session.get
  mock.context.session.get = async input => {
    const snapshot = await get(input)
    mock.context.session.get = get
    started.resolve()
    await release.promise
    return snapshot
  }
  const inspection = adapter.nativeSession(sessionID)
  await started.promise
  mock.sessions.get(sessionID)!.revert = revert
  const creation = adapter.host.createJob("summary", sessionID)
  release.resolve()
  await assert.rejects(creation, /Undo is pending/)
  assert.equal((await inspection).revert, undefined)
  assert.deepEqual(mock.state.created, [])
})

test("aborting during admission interrupts the newly admitted prompt before waiting", async t => {
  const mock = mockContext()
  const adapter = pluginHost(mock.context)
  t.after(() => adapter.close())
  const id = await adapter.host.createJob("summary", sessionID)
  const prompt = mock.context.session.prompt
  mock.context.session.prompt = async input => {
    await adapter.host.abort(id)
    return prompt(input)
  }
  const wait = t.mock.method(mock.context.session, "wait", async () => {
    assert.deepEqual(mock.state.interrupted, [id, id])
  })
  await assert.rejects(adapter.host.generate(id, model, "First"), /cancelled/)
  assert.equal(wait.mock.callCount(), 1)
  await adapter.host.abort(sessionID)
  assert.equal(mock.state.interrupted.at(-1), sessionID)
})

for (const cause of ["unload", "owner move"] as const) test(`${cause} releases a pending helper wait and removes its session`, async t => {
  const mock = mockContext()
  const adapter = pluginHost(mock.context)
  t.after(() => adapter.close())
  const id = await adapter.host.createJob("summary", sessionID)
  const started = deferred()
  mock.context.session.wait = async (_input, options) => {
    started.resolve()
    const signal = options?.signal
    assert.ok(signal)
    await new Promise<void>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }))
  }
  const generation = assert.rejects(adapter.host.generate(id, model, "Pending"), /unloaded|cancelled/)
  await started.promise
  await assert.rejects(adapter.host.generate(id, model, "Concurrent"), /already has a pending/)
  if (cause === "unload") await adapter.close()
  else await adapter.moved(sessionID)
  await generation
  assert.deepEqual(mock.state.removed, [id])
  assert.deepEqual(mock.state.prompts, ["Pending"])
})

test("a late prompt admission cannot interrupt an already removed helper", async t => {
  const mock = mockContext()
  const adapter = pluginHost(mock.context)
  t.after(() => adapter.close())
  const id = await adapter.host.createJob("edit", sessionID)
  const prompt = mock.context.session.prompt
  mock.context.session.prompt = async input => {
    const admitted = await prompt(input)
    await adapter.deleted(sessionID)
    return admitted
  }
  await assert.rejects(adapter.host.generate(id, model, "Edit", "edit"), /cancelled/)
  assert.deepEqual(mock.state.interrupted, [])
  assert.deepEqual(mock.state.removed, [id])
})
