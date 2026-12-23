import { test } from "node:test"
import assert from "node:assert/strict"
import { pluginHost } from "../src/host.ts"
import { mockContext } from "./host-mock.ts"
import { AGENT, EDIT_AGENT, KEY } from "../src/config.ts"
import { AUTO_KEY } from "../src/auto-state.ts"
import { emptyPolicy, historyHash, readPolicy } from "../src/context.ts"
import { nativeSession } from "./native-fixtures.ts"
import { deferred } from "./async.ts"

test("V2 host creates owned deny-all helpers and separates admission, completion and text extraction", async () => {
  const mock = mockContext()
  const adapter = pluginHost(mock.context)
  const id = await adapter.host.createJob("summary", "ses_native")
  await assert.rejects(adapter.dispatchHelper(id, async () => {}), /No live request/)
  assert.equal(mock.state.created[0].agent, AGENT)
  assert.deepEqual(mock.state.created[0].permissions, [{ action: "*", resource: "*", effect: "deny" }])
  assert.ok(!("parentID" in mock.state.created[0]), "native child sessions report their completed round into their parent's inbox")
  assert.deepEqual(mock.state.created[0].metadata, { context_manager_job: true, context_manager_edit: false })
  assert.equal(await adapter.host.generate(id, { providerID: "fixture", modelID: "model", variant: "high" }, "Synthetic prompt"), "Answer only")
  assert.equal(mock.sessions.get(id)?.model?.variant, "high")
  assert.equal(adapter.owns(id, "ses_native"), true)
  assert.equal(adapter.owns(id, "ses_other"), false)
  await adapter.host.remove(id)
  await assert.rejects(adapter.host.remove("ses_native"), /Only owned/)
  await adapter.close()
})

test("helper trigger belongs to the live owner, not persisted or inherited metadata", async () => {
  const mock = mockContext()
  const adapter = pluginHost(mock.context)
  const manual = await adapter.host.createJob("summary", "ses_native", "manual")
  const automatic = await adapter.host.createJob("summary", "ses_native", "auto")
  const prompt = mock.context.session.prompt
  const triggers: string[] = []
  mock.context.session.prompt = async input => {
    await adapter.dispatchHelper(input.sessionID, async (promptID, trigger) => {
      assert.equal(promptID, input.id)
      triggers.push(trigger)
    })
    return prompt(input)
  }
  for (const id of [manual, automatic]) await adapter.host.generate(id, { providerID: "fixture", modelID: "model" }, "Test")
  assert.deepEqual(triggers, ["manual", "auto"])
  assert.deepEqual(mock.sessions.get(manual)!.metadata, mock.sessions.get(automatic)!.metadata)
  await adapter.host.remove(manual)
  await assert.rejects(adapter.dispatchHelper(manual, async () => {}), /No live request/)
  await adapter.close()
})

test("deleting the owner removes only its standalone helpers without relying on a child cascade", async () => {
  const mock = mockContext()
  mock.sessions.set("ses_other", nativeSession("ses_other"))
  const adapter = pluginHost(mock.context)
  const first = await adapter.host.createJob("summary", "ses_native")
  const second = await adapter.host.createJob("edit", "ses_native")
  const other = await adapter.host.createJob("summary", "ses_other")
  await adapter.deleted("ses_native")
  assert.deepEqual(mock.state.removed.sort(), [first, second].sort())
  assert.equal(adapter.owns(first, "ses_native"), false)
  assert.ok(adapter.owns(other, "ses_other"))
  await adapter.close()
})

test("unload drains helper creation already admitted before its standalone session ID was known", async () => {
  const mock = mockContext()
  const adapter = pluginHost(mock.context)
  const started = deferred(), release = deferred()
  const create = mock.context.session.create
  mock.context.session.create = async (input) => { started.resolve(); await release.promise; return create(input) }
  const job = adapter.host.createJob("summary", "ses_native")
  await started.promise
  let closed = false
  const closing = adapter.close().then(() => { closed = true })
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(closed, false)
  release.resolve()
  await assert.rejects(job, /unloaded/)
  await closing
  assert.deepEqual(mock.state.removed, ["ses_job1"])
  assert.deepEqual([...mock.sessions.keys()], ["ses_native"])
})

test("owner deletion during the final history read rejects the reply and coalesces pending helper removal", async () => {
  const mock = mockContext()
  const adapter = pluginHost(mock.context)
  const id = await adapter.host.createJob("summary", "ses_native", "manual")
  const reading = deferred(), releaseRead = deferred(), releaseRemove = deferred()
  const context = mock.context.session.context, remove = mock.context.session.remove
  mock.context.session.context = async input => {
    const snapshot = await context(input)
    reading.resolve(); await releaseRead.promise
    return snapshot
  }
  mock.context.session.remove = async input => { await releaseRemove.promise; await remove(input) }
  const result = adapter.host.generate(id, { providerID: "fixture", modelID: "model" }, "Synthetic")
  await reading.promise
  const deleting = adapter.deleted("ses_native"), removal = adapter.host.remove(id)
  assert.equal(adapter.owns(id, "ses_native"), false)
  await assert.rejects(adapter.dispatchHelper(id, async () => {}), /No live request/)
  releaseRead.resolve()
  await assert.rejects(result, /cancelled/)
  releaseRemove.resolve()
  await Promise.all([deleting, removal, adapter.close()])
  assert.deepEqual(mock.state.removed, [id])
})

test("V2 helpers reject provider failures and output truncation rather than applying partial text", async () => {
  const mock = mockContext()
  const adapter = pluginHost(mock.context)
  const id = await adapter.host.createJob("edit", "ses_native")
  assert.equal(mock.state.created[0].agent, EDIT_AGENT)
  mock.state.failure = true
  await assert.rejects(adapter.host.generate(id, { providerID: "fixture", modelID: "model" }, "Synthetic", "edit"), /rate-limit: Slow down/)
  mock.messages.get(id)!.push({ id: "msg_idle", type: "idle", outcome: "failed", time: { created: 4 } })
  mock.state.failure = false; mock.state.finish = "length"
  await assert.rejects(adapter.host.generate(id, { providerID: "fixture", modelID: "model" }, "Synthetic", "edit"), /output limit/)
  await assert.rejects(adapter.host.generate(id, { providerID: "fixture", modelID: "model" }, "Synthetic", "summary"), /not owned/)
  await adapter.close()
  assert.deepEqual(mock.state.removed, [id])
})

for (const purpose of ["summary", "edit"] as const) for (const lengths of [1, 2]) {
  test(`${purpose} rejects ${lengths} truncated chunks followed by stop and scopes subsequent prompts`, async () => {
    const mock = mockContext()
    const adapter = pluginHost(mock.context)
    const id = await adapter.host.createJob(purpose, "ses_native")
    const prompt = mock.context.session.prompt
    mock.context.session.prompt = async (input) => {
      const admitted = await prompt(input)
      const history = mock.messages.get(id)!
      const reply = history.at(-1)!
      assert.equal(reply.type, "assistant")
      if (reply.type !== "assistant") throw new Error("Missing test reply")
      history.splice(history.length - 1, 0, ...Array.from({ length: lengths }, (_, index) => ({
        ...structuredClone(reply), id: `msg_chunk${index}`, finish: "length" as const,
        content: [{ type: "text" as const, text: "Beginning split inside a value" }],
      })), { id: "msg_continue", type: "synthetic", text: "Continue after the output limit", time: { created: 2 } })
      return admitted
    }
    await assert.rejects(adapter.host.generate(id, { providerID: "fixture", modelID: "model" }, "First", purpose), /output limit/)
    mock.messages.get(id)!.push({ id: "msg_idle", type: "idle", outcome: "succeeded", time: { created: 4 } })
    mock.context.session.prompt = prompt
    assert.equal(await adapter.host.generate(id, { providerID: "fixture", modelID: "model" }, "Fresh complete revision", purpose), "Answer only")
    await adapter.close()
  })
}

for (const failure of ["error", "unfinished", "cancelled"] as const) {
  test(`helper rejects ${failure} after partial output`, async () => {
    const mock = mockContext()
    const adapter = pluginHost(mock.context)
    const id = await adapter.host.createJob("summary", "ses_native")
    mock.context.session.wait = async () => {
      const history = mock.messages.get(id)!
      const reply = history.at(-1)!
      assert.equal(reply.type, "assistant")
      if (reply.type !== "assistant") throw new Error("Missing test reply")
      const partial = structuredClone(reply)
      partial.id = "msg_partial"
      if (failure === "error") partial.error = { type: "aborted", message: "Interrupted" }
      if (failure === "unfinished") delete partial.time.completed
      history.splice(history.length - 1, 0, partial)
      if (failure === "cancelled") await adapter.host.abort(id)
    }
    await assert.rejects(adapter.host.generate(id, { providerID: "fixture", modelID: "model" }, "Synthetic"), /failed|finish|cancelled/)
    await adapter.close()
  })
}

test("V2 cancellation during model selection cannot admit a late helper prompt", async () => {
  const mock = mockContext()
  const adapter = pluginHost(mock.context)
  const id = await adapter.host.createJob("summary", "ses_native")
  let release!: () => void
  mock.state.switchWait = new Promise<void>((resolve) => { release = resolve })
  const generation = adapter.host.generate(id, { providerID: "fixture", modelID: "model" }, "Must not be sent")
  await Promise.resolve()
  await adapter.host.abort(id)
  release()
  await assert.rejects(generation, /cancelled/)
  assert.equal(mock.state.prompts.length, 0)
  await adapter.close()
})

for (const purpose of ["summary", "edit"] as const) test(`${purpose} refuses synthetic input injected before idle and isolates the next prompt`, async () => {
  const mock = mockContext()
  const adapter = pluginHost(mock.context)
  const id = await adapter.host.createJob(purpose, "ses_native")
  const wait = mock.context.session.wait
  mock.context.session.wait = async () => {
    const history = mock.messages.get(id)!
    const reply = history.at(-1)!
    assert.equal(reply.type, "assistant")
    if (reply.type !== "assistant") throw new Error("Missing test reply")
    history.push({ id: "msg_injected", type: "synthetic", text: "Unrelated follow-up", time: { created: 100 } },
      { ...structuredClone(reply), id: "msg_unrelated", content: [{ type: "text", text: "Not the requested replacement" }] },
      { id: "msg_idle", type: "idle", outcome: "succeeded", time: { created: 101 } })
  }
  await assert.rejects(adapter.host.generate(id, { providerID: "fixture", modelID: "model" }, "Summarize only this input", purpose), /another input/)
  mock.context.session.wait = wait
  assert.equal(await adapter.host.generate(id, { providerID: "fixture", modelID: "model" }, "Fresh input", purpose), "Answer only")
  await adapter.close()
})

for (const type of ["user", "synthetic"] as const) test(`helper rejects ${type} promoted before its own input in the same run`, async t => {
  const mock = mockContext()
  const adapter = pluginHost(mock.context)
  t.after(() => adapter.close())
  const id = await adapter.host.createJob("edit", "ses_native")
  mock.context.session.wait = async () => {
    mock.messages.get(id)!.unshift({ id: "msg_other", type, text: "Unrelated steer", time: { created: 0 } })
  }
  await assert.rejects(adapter.host.generate(id, { providerID: "fixture", modelID: "model" }, "Requested edit", "edit"), /another input/)
})

test("V2 host rejects moved sessions and exposes normalized model variants", async () => {
  const mock = mockContext()
  const adapter = pluginHost(mock.context)
  const models = await adapter.host.models()
  assert.equal(models[0].modelID, "api-model")
  assert.deepEqual(models[0].variants, [{ id: "high" }])
  mock.sessions.get("ses_native")!.location.directory = "/moved"
  await assert.rejects(adapter.host.session("ses_native"), /location changed/)
  await adapter.close()
  await assert.rejects(adapter.host.session("ses_native"), /unloaded/)
})

test("ordinary children and nested children isolate ancestor ledgers, strategy and pause metadata", async () => {
  const mock = mockContext()
  const parent = mock.sessions.get("ses_native")!
  parent.metadata = JSON.parse(JSON.stringify({ unrelated: "keep", [KEY]: emptyPolicy(parent.id), [AUTO_KEY]: { strategy: "MANUAL", pause: { id: "stale" } } }))
  const original = structuredClone(parent)
  mock.sessions.set("ses_child", { ...nativeSession("ses_child"), parentID: parent.id, metadata: structuredClone(parent.metadata) })
  mock.sessions.set("ses_nested", { ...nativeSession("ses_nested"), parentID: "ses_child", metadata: structuredClone(parent.metadata) })
  const adapter = pluginHost(mock.context)
  const children = await Promise.all([adapter.host.session("ses_child"), adapter.host.session("ses_child"), adapter.host.session("ses_nested")])
  for (const child of children) {
    assert.equal(readPolicy(child).sessionID, child.id)
    assert.equal(readPolicy(child).operations.length, 0)
    assert.equal(child.metadata!.unrelated, "keep")
    assert.deepEqual(child.metadata![AUTO_KEY], { strategy: "AUTO_PER_TURN" })
    assert.ok(child.parentID)
  }
  assert.deepEqual(mock.sessions.get(parent.id), original)
  await adapter.close()
})

test("child initialization refuses unrelated/corrupt ledgers and preserves own ledgers", async () => {
  const mock = mockContext()
  const adapter = pluginHost(mock.context)
  const metadata = (id: string) => JSON.parse(JSON.stringify({ [KEY]: emptyPolicy(id) }))
  mock.sessions.set("ses_child", { ...nativeSession("ses_child"), parentID: "ses_native", metadata: metadata("ses_unrelated") })
  await assert.rejects(adapter.host.session("ses_child"), /ancestors/)
  mock.sessions.get("ses_child")!.metadata = { [KEY]: { broken: true } }
  await assert.rejects(adapter.host.session("ses_child"), /Invalid inherited/)
  mock.sessions.set("ses_fork", { ...nativeSession("ses_fork"), fork: { sessionID: "ses_native", boundary: { type: "before", messageID: "msg_boundary" } }, metadata: metadata("ses_native") })
  assert.throws(() => readPolicy({ id: "ses_fork", metadata: mock.sessions.get("ses_fork")!.metadata }), /another session/)
  await assert.rejects(adapter.host.session("ses_fork"), /Fork boundary/)
  assert.deepEqual(mock.sessions.get("ses_fork")!.metadata, metadata("ses_native"))
  mock.sessions.get("ses_child")!.metadata = metadata("ses_child")
  assert.deepEqual((await adapter.host.session("ses_child")).metadata, metadata("ses_child"))
  await adapter.close()
})

test("cyclic child ancestry stops before revisiting a session and preserves the copied ledger for retry", async t => {
  const mock = mockContext()
  const adapter = pluginHost(mock.context)
  t.after(() => adapter.close())
  const child = { ...nativeSession("ses_child"), parentID: "ses_a", metadata: { [KEY]: emptyPolicy("ses_native") } }
  const parent = { ...nativeSession("ses_a"), parentID: "ses_b" }
  mock.sessions.set(child.id, child)
  mock.sessions.set(parent.id, parent)
  mock.sessions.set("ses_b", { ...nativeSession("ses_b"), parentID: parent.id })
  const original = structuredClone(child)
  const get = mock.context.session.get
  const reads: string[] = []
  mock.context.session.get = async input => {
    assert.ok(!reads.includes(input.sessionID), "repeated ancestor lookup")
    reads.push(input.sessionID)
    return get(input)
  }
  await assert.rejects(adapter.host.session(child.id), /cycl/i)
  assert.deepEqual(reads, [child.id, parent.id, "ses_b"])
  assert.deepEqual(child, original)
  mock.context.session.get = get
  parent.parentID = "ses_native"
  assert.deepEqual(readPolicy(await adapter.host.session(child.id)), emptyPolicy(child.id))
})

test("child initialization refuses a malformed ledger that appeared during the final read", async t => {
  const mock = mockContext()
  const adapter = pluginHost(mock.context)
  t.after(() => adapter.close())
  const child = { ...nativeSession("ses_child"), parentID: "ses_native" }
  mock.sessions.set(child.id, child)
  const get = mock.context.session.get
  mock.context.session.get = async input => {
    const snapshot = await get(input)
    child.metadata![KEY] = null
    return snapshot
  }
  await assert.rejects(adapter.nativeSession(child.id), /changed before child initialization/)
  assert.equal(child.metadata![KEY], null)
})

test("the native guard runs synchronously at admission and unload drains an admitted metadata write", async () => {
  const mock = mockContext()
  const adapter = pluginHost(mock.context)
  const started = deferred(), release = deferred()
  let authorized = false
  const update = mock.context.session.update
  mock.context.session.update = async input => {
    started.resolve()
    assert.equal(authorized, true)
    await release.promise
    await update(input)
  }
  const write = adapter.host.update("ses_native", { [KEY]: emptyPolicy("ses_native") }, {
    revision: 0, fingerprint: historyHash([]),
  }, () => {
    authorized = true
    queueMicrotask(() => { authorized = false })
  })
  await started.promise
  let closed = false
  const closing = adapter.close().then(() => { closed = true })
  await new Promise<void>(resolve => setImmediate(resolve))
  const closedBeforeWrite = closed
  release.resolve()
  await Promise.all([write, closing])
  assert.equal(closedBeforeWrite, false)
  assert.deepEqual(mock.sessions.get("ses_native")!.metadata![KEY], emptyPolicy("ses_native"))
})

test("native admission rejects a same-revision ledger replacement before authorizing a write", async t => {
  const mock = mockContext()
  const adapter = pluginHost(mock.context)
  t.after(() => adapter.close())
  const session = mock.sessions.get("ses_native")!
  const policy = emptyPolicy(session.id)
  const replacement = { ...policy, epoch: "new-cutoff" }
  mock.context.session.context = async () => {
    session.metadata![KEY] = replacement
    return []
  }
  const guard = t.mock.fn()
  const update = t.mock.method(mock.context.session, "update")
  await assert.rejects(adapter.host.update(session.id, { [KEY]: policy }, {
    revision: policy.revision, fingerprint: historyHash([]),
  }, guard), /policy changed/)
  assert.equal(guard.mock.callCount(), 0)
  assert.equal(update.mock.callCount(), 0)
  assert.deepEqual(readPolicy(session), replacement)
})

test("the proposed prefix must match even if both native checks already see the new epoch", async t => {
  const mock = mockContext()
  const adapter = pluginHost(mock.context)
  t.after(() => adapter.close())
  const session = mock.sessions.get("ses_native")!
  const stale = emptyPolicy(session.id)
  session.metadata = { [KEY]: { ...stale, epoch: "replacement" } }
  const update = t.mock.method(mock.context.session, "update")
  await assert.rejects(adapter.host.update(session.id, { [KEY]: stale }, { revision: 0, fingerprint: historyHash([]) }), /policy changed/)
  assert.equal(update.mock.callCount(), 0)
  assert.equal(readPolicy(session).epoch, "replacement")
})
