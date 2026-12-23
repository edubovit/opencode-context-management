import assert from "node:assert/strict"
import { test, type TestContext } from "node:test"
import { KEY } from "../src/config.ts"
import { Autocompaction } from "../src/autocompaction.ts"
import { activeMessages, append, emptyPolicy, hash, operation, turns } from "../src/context.ts"
import { transcriptView } from "../src/normalize.ts"
import { rememberPolicy } from "../src/revert.ts"
import { deferred } from "./async.ts"
import { nativeFixture } from "./native-fixtures.ts"
import { rpcCall, serverFixture } from "./server-fixture.ts"

async function setup(t: TestContext) {
  const mock = await serverFixture(t)
  const { native, canonical } = nativeFixture()
  const session = mock.sessions.get("ses_native")!
  const sessionID = session.id
  mock.messages.set(sessionID, native)
  const raw = transcriptView(session, native)
  const [first] = turns(activeMessages(raw))
  const op = { ...operation("compact", [first]), summary: "First summary" }
  const policy = rememberPolicy(raw, append(emptyPolicy(sessionID), op))
  session.metadata = { [KEY]: policy }
  async function send(hook = "context") {
    const event = { sessionID, model: session.model, agent: "build", messages: [...canonical], system: [], tools: {}, options: {} }
    await mock.hooks.get(hook)!(event)
    return JSON.stringify(event.messages)
  }
  return { ...mock, sessionID, session, native, canonical, policy, send }
}

test("each ordinary continuation gets one private native snapshot; earlier hook edits stay request-local", async t => {
  const f = await setup(t)
  const reads = t.mock.method(f.context.session, "context")
  const original = hash(f.native)
  for (const [i, hook] of ["context", "context", "generate"].entries()) {
    const message = f.canonical.find(m => m.id === "msg_u2")!
    const part = message.content[0]
    assert.ok(part.type === "text")
    f.canonical[f.canonical.indexOf(message)] = { ...message, role: "user", content: [{ ...part, text: `redaction ${i}` }] }
    const outgoing = await f.send(hook)
    assert.match(outgoing, new RegExp(`redaction ${i}`))
    assert.match(outgoing, /First summary/)
    assert.doesNotMatch(outgoing, /HEAD_0|QUESTION_2/)
    assert.equal(reads.mock.callCount(), i + 1)
  }
  assert.equal((await f.store.budget(f.sessionID))?.pending?.prefix.hash, original)
  assert.equal(hash(f.native), original)
  const first = f.native[0]
  assert.ok(first.type === "user")
  first.text = "Mutation with unchanged ID and session timestamp"
  await assert.rejects(f.send(), /Saved range content changed/)
  assert.equal(reads.mock.callCount(), 4)
})

test("a request arriving during an inspector read cannot use its older snapshot", async t => {
  const f = await setup(t)
  const entered = deferred(), release = deferred()
  const context = f.context.session.context
  const reads = t.mock.method(f.context.session, "context", async (...args: Parameters<typeof context>) => {
    const result = await context(...args)
    entered.resolve()
    await release.promise
    return result
  })
  const inspecting = f.rpc.inspect({ sessionID: f.sessionID }, rpcCall)
  await entered.promise
  const source = f.native[0]
  assert.ok(source.type === "user")
  source.text = "New payload"
  const request = f.send()
  release.resolve()
  await inspecting
  await assert.rejects(request, /Saved range content changed/)
  assert.equal(reads.mock.callCount(), 2)
})

test("an update noticed across the initial history read cannot bless the older bytes", async t => {
  const f = await setup(t)
  const read = f.context.session.context
  let first = true
  const reads = t.mock.method(f.context.session, "context", async (...args: Parameters<typeof read>) => {
    const snapshot = await read(...args)
    if (first) {
      first = false
      assert.ok(f.native[0].type === "user")
      f.native[0].text = "Changed in flight"
      f.session.time.updated++
    }
    return snapshot
  })
  await assert.rejects(f.send(), /Saved range content changed/)
  assert.equal(reads.mock.callCount(), 2)
  assert.equal(await f.store.budget(f.sessionID), undefined)
})

for (const change of ["ledger", "undo", "location", "history", "epoch"] as const)
  test(`late ${change} changes are checked before dispatch`, async t => {
    const f = await setup(t)
    const capture = f.store.saveCapture.bind(f.store)
    t.mock.method(f.store, "saveCapture", async (...args: Parameters<typeof capture>) => {
      if (change === "ledger") {
        f.session.metadata![KEY] = { ...f.policy, operations: [{ ...f.policy.operations[0], summary: "New summary at the same revision" }] }
      } else if (change === "undo") f.session.revert = { messageID: "msg_u1" }
      else if (change === "location") f.session.location = { directory: "/new-location" }
      else if (change === "epoch") f.session.metadata![KEY] = { ...f.policy, epoch: "committed-revert" }
      else {
        f.native.findLast(m => m.type === "user")!.text = "New unselected content"
        f.session.time.updated++
      }
      return capture(...args)
    }, { times: 1 })
    if (change === "ledger") {
      const outgoing = await f.send()
      assert.match(outgoing, /New summary at the same revision/)
      assert.doesNotMatch(outgoing, /First summary/)
      assert.equal((await f.store.budget(f.sessionID))?.pending?.policy, hash(f.session.metadata![KEY]))
    } else {
      await assert.rejects(f.send(), change === "undo" ? /Undo is pending/ : change === "location" ? /location changed/ : /history changed/)
      assert.equal((await f.store.budget(f.sessionID))?.pending, undefined)
    }
  })

test("the final policy cannot replace an admitted summary with an oversized one", async t => {
  const f = await setup(t)
  t.mock.method(Autocompaction.prototype, "beforeRequest", async () => {
    f.session.metadata![KEY] = { ...f.policy, operations: [{ ...f.policy.operations[0], summary: " text".repeat(150000) }] }
  })
  await assert.rejects(f.send(), /Final context exceeds/)
  assert.equal((await f.store.budget(f.sessionID))?.pending, undefined)
})
