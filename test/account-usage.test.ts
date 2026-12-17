import assert from "node:assert/strict"
import { test, type TestContext } from "node:test"
import { Message } from "@opencode/ai"
import type { ConnectionInfo, ModelInfo, ProviderInfo } from "@opencode/client"
import { Autocompaction } from "../src/autocompaction.ts"
import { AUTO_KEY } from "../src/auto-state.ts"
import { deferred } from "./async.ts"
import { rpcCall, serverFixture } from "./server-fixture.ts"

const first = "cred_fixture_first", second = "cred_fixture_second"
const saved = (id: string): ConnectionInfo => ({ type: "credential", id, label: "Fixture label", method: "key" })

async function fixture(t: TestContext, version = "2.6.0") {
  const mock = await serverFixture(t)
  mock.state.version = version
  const { context, store } = mock
  const session = mock.sessions.get("ses_native")!
  const model = { ...session.model! }
  const native = mock.messages.get(session.id)!
  native.push({ id: "msg_user", type: "user", text: "Question", time: { created: 1 } })
  const messages: Message[] = [Message.make({ id: "msg_user", role: "user", content: "Question" })]
  const reply = (credentialID?: string, input = 500) => {
    const id = `msg_reply_${native.length}`
    native.push({
      id, type: "assistant", agent: "build", model, credentialID, finish: "stop", time: { created: 2, completed: 3 },
      content: [{ type: "text", text: "Answer" }], tokens: { input, output: 20, reasoning: 0, cache: { read: 0, write: 0 } },
    })
    messages.push(Message.make({ id, role: "assistant", content: "Answer" }))
    return id
  }
  const provider: Partial<ProviderInfo> = {}
  const target: Partial<ModelInfo> = {}
  const get = context.provider.get, list = context.model.list
  context.provider.get = async input => {
    const result = await get(input)
    return { ...result, data: { ...result.data, ...provider } }
  }
  context.model.list = async () => {
    const result = await list()
    return { ...result, data: [{ ...result.data[0], ...target }] }
  }
  const reads: string[] = []
  const connection = { active: async (id: string): Promise<ConnectionInfo | undefined> => { reads.push(id); return saved(first) } }
  Object.assign(context, { integration: { connection } })
  const writes = t.mock.method(store, "write")
  const run = async () => {
    await mock.hooks.get("context")!({ sessionID: session.id, agent: "build", model, messages: [...messages], options: {}, system: [], tools: {} })
    return (await store.budget(session.id))!
  }
  const checkPrivacy = () => {
    for (const { arguments: args } of writes.mock.calls)
      assert.doesNotMatch(JSON.stringify(args), /cred_fixture_|Fixture label|Fixture identity|FIXTURE_KEY/)
  }
  return { mock, session, provider, target, reads, connection, run, reply, checkPrivacy }
}

test("the effective router target uses its provider's integration and ignores another account even on bootstrap", async t => {
  const f = await fixture(t)
  f.session.model!.id = "router"
  f.provider.integrationID = "shared"
  f.provider.canonical = "canonical"
  f.reply(second)
  const initial = await f.run()
  assert.equal(initial.anchor, undefined)
  assert.deepEqual(f.reads, ["shared"])
  const own = f.reply(first)
  const matched = await f.run()
  assert.equal(matched.anchor?.matched, true)
  assert.equal(matched.anchor.reportID, own)
  f.reply(second)
  assert.equal((await f.run()).anchor?.reportID, own)
  f.connection.active = async () => saved(second)
  const changed = await f.run()
  assert.notEqual(changed.scope, initial.scope)
  assert.equal(changed.anchor, undefined)
  assert.equal((await f.run()).anchor, undefined)
  f.reply(second)
  assert.equal((await f.run()).anchor?.matched, true)
  f.checkPrivacy()
})

test("bootstrap searches past mismatches; a saved external connection also has a recorded ID", async t => {
  const f = await fixture(t)
  const own = f.reply(first)
  f.reply(second)
  f.connection.active = async id => {
    f.reads.push(id)
    return { type: "credential", id: first, method: "external", label: "Fixture label", experimental: { identity: "Fixture identity" } }
  }
  const initial = await f.run()
  assert.equal(initial.anchor?.reportID, own)
  assert.equal(initial.anchor.matched, false)
  assert.deepEqual(f.reads, ["fixture"])
  f.checkPrivacy()
})

test("configured auth still samples only the active ID, without inspecting other connection fields or resolving secrets", async t => {
  const f = await fixture(t)
  f.provider.settings = { apiKey: "FIXTURE_KEY" }
  const metadata = saved(first)
  const unexpected: string[] = []
  for (const [object, keys] of [
    [metadata, ["method", "label", "status", "experimental"]],
    [f.connection, ["resolve"]],
    [f.mock.context.integration, ["get", "list"]],
  ] as const) {
    for (const key of keys) Object.defineProperty(object, key, { get() { unexpected.push(key); throw new Error(key) } })
  }
  f.connection.active = async id => { f.reads.push(id); return metadata }
  f.reply(first)
  assert.ok((await f.run()).anchor)
  assert.deepEqual(f.reads, ["fixture"])
  assert.deepEqual(unexpected, [])
  f.checkPrivacy()
})

for (const version of ["2.4.3", "2.5.1"]) test(`${version} keeps untagged reports and resets on a connection change`, async t => {
  const f = await fixture(t, version)
  f.reply()
  const initial = await f.run()
  assert.equal(initial.anchor?.matched, false)
  f.reply()
  assert.equal((await f.run()).anchor?.matched, true)
  f.connection.active = async () => saved(second)
  const changed = await f.run()
  assert.notEqual(changed.scope, initial.scope)
  assert.equal(changed.anchor, undefined)
  f.checkPrivacy()
})

for (const source of ["identity", "env", "none", "missing", "malformed", "failure"] as const) test(`${source} cannot claim a saved account's report`, async t => {
  const f = await fixture(t)
  if (source === "identity") f.provider.experimental = { identity: "Fixture identity" }
  if (source === "env") f.connection.active = async () => ({ type: "env", name: "FIXTURE_KEY" })
  if (source === "none") f.connection.active = async () => undefined
  if (source === "missing") Object.assign(f.mock.context, { integration: undefined })
  if (source === "malformed") f.connection.active = async () => saved(" ")
  if (source === "failure") f.connection.active = async () => { throw new Error(first) }
  f.reply(first)
  assert.equal((await f.run()).anchor, undefined)
  f.reply()
  assert.equal((await f.run()).anchor?.matched, source === "failure" || source === "malformed" ? undefined : true)
  if (source === "identity") assert.deepEqual(f.reads, [])
  f.checkPrivacy()
})

test("a reply served without the sampled credential cannot pair with a 2.6 request", async t => {
  const f = await fixture(t)
  await f.run()
  f.reply()
  assert.equal((await f.run()).anchor, undefined)
  f.reply(second)
  assert.equal((await f.run()).anchor, undefined)
  f.checkPrivacy()
})

test("a switch invalidates a held request and prevents Resume", async t => {
  const f = await fixture(t)
  const sessionID = f.session.id
  f.session.metadata = { [AUTO_KEY]: { strategy: "MANUAL" } }
  const busy = deferred(), paused = deferred()
  const { context, rpc } = f.mock
  context.session.wait = () => busy.promise
  const update = context.session.update
  context.session.update = async input => {
    await update(input)
    if (input.metadata?.[AUTO_KEY]) paused.resolve()
  }
  f.reply(first, 150000)
  const running = f.run().catch((error: unknown) => error)
  t.after(async () => { busy.resolve(); await f.mock.close(); await running })
  await Promise.race([paused.promise, running])
  const before = await rpc.state({ sessionID }, rpcCall)
  assert.ok("strategy" in before && before.pause?.phase === "manual")
  f.connection.active = async () => saved(second)
  const after = await rpc.state({ sessionID }, rpcCall)
  assert.ok("strategy" in after && after.pause?.phase === "invalid")
  const pauseID = before.pause.id
  await assert.rejects(rpc.command({ sessionID, command: { action: "resume", pauseID } }, rpcCall))
  await rpc.command({ sessionID, command: { action: "abort", pauseID } }, rpcCall)
  assert.ok(await running instanceof Error)
  f.checkPrivacy()
  assert.doesNotMatch(JSON.stringify([before, after, f.session.metadata]), /cred_fixture_/)
})

test("a late account read cannot restore validity after a detected switch", async t => {
  const f = await fixture(t)
  let valid!: () => Promise<boolean>
  t.mock.method(Autocompaction.prototype, "beforeRequest", async (...[, input]: Parameters<Autocompaction["beforeRequest"]>) => { valid = input!.valid! })
  await f.run()
  const entered = deferred(), release = deferred()
  f.connection.active = async () => { entered.resolve(); await release.promise; return saved(first) }
  const earlier = valid()
  await Promise.race([entered.promise, earlier])
  f.connection.active = async () => saved(second)
  try { assert.equal(await valid(), false) } finally { release.resolve() }
  assert.equal(await earlier, false)
  f.connection.active = async () => saved(first)
  assert.equal(await valid(), false)
})

test("model limits and route changes invalidate both usage and the suspended request", async t => {
  const f = await fixture(t)
  let valid!: () => Promise<boolean>
  t.mock.method(Autocompaction.prototype, "beforeRequest", async (...[, input]: Parameters<Autocompaction["beforeRequest"]>) => { valid = input!.valid! })
  f.reply(first)
  let prior = await f.run()
  assert.ok(prior.anchor)
  for (const change of [
    () => { f.target.limit = { context: 200000, input: 160000, output: 32000 } },
    () => { f.provider.activation = "enabled" },
    () => { f.target.experimental = { defaultVariant: "high" } },
    () => { f.target.compatibility = { cacheFormat: "anthropic", supportsThinkingBlockBinding: true } },
    () => { f.provider.settings = { transport: "websocket" } },
  ]) {
    assert.equal(await valid(), true)
    change()
    assert.equal(await valid(), false)
    const next = await f.run()
    assert.notEqual(next.scope, prior.scope)
    assert.equal(next.anchor, undefined)
    f.reply(first)
    prior = await f.run()
    assert.equal(prior.anchor?.matched, true)
  }
})
