import { test } from "node:test"
import assert from "node:assert/strict"
import { rpcCall as call, serverFixture as setup } from "./server-fixture.ts"
import { AGENT, EDIT_AGENT, KEY } from "../src/config.ts"
import { activeMessages, append, emptyPolicy, historyHash, operation, project, readPolicy } from "../src/context.ts"
import { rememberPolicy } from "../src/revert.ts"
import { transcriptView } from "../src/normalize.ts"
import { SUMMARY_EDIT_SYSTEM, SUMMARIZER_SYSTEM } from "../src/summarize.ts"
import { nativeFixture } from "./native-fixtures.ts"
import { mockContext } from "./host-mock.ts"
import { Message, TextPart } from "@opencode/ai"
import { AUTO_KEY } from "../src/auto-state.ts"
import { pruneRule } from "./fixtures.ts"
import { Autocompaction } from "../src/autocompaction.ts"
import { tokenCount } from "../src/tokens.ts"
import { deferred } from "./async.ts"

test("V2 setup registers tool-denied hidden helpers and separate model request hooks", async (t) => {
  const mock = await setup(t)
  assert.equal(mock.agents.get(AGENT)?.system, SUMMARIZER_SYSTEM)
  assert.equal(mock.agents.get(EDIT_AGENT)?.system, SUMMARY_EDIT_SYSTEM)
  for (const id of [AGENT, EDIT_AGENT]) {
    assert.equal(mock.agents.get(id)?.hidden, true)
    assert.deepEqual(mock.agents.get(id)?.permissions, [{ action: "*", resource: "*", effect: "deny" }])
    assert.equal(mock.agents.get(id)?.steps, undefined)
  }
  for (const name of ["context", "generate", "compaction", "execute.after"]) assert.ok(mock.hooks.has(name))
  await assert.rejects(async () => mock.hooks.get("compaction")!({}), /compaction.auto/)
})

test("V2 context capture preserves both omitted and numeric provider output caps", async (t) => {
  const mock = await setup(t)
  const data = nativeFixture()
  mock.messages.set("ses_native", data.native)
  for (const options of [{}, { maxTokens: 32000 }, { maxTokens: 1024, reasoningEffort: "high" }]) {
    const event = { sessionID: "ses_native", agent: "build", model: { providerID: "fixture", id: "model" }, system: [{ type: "text", text: "Actual system" }], messages: data.canonical, tools: { fixture: { description: "Fixture tool", input: { type: "object" } } }, options }
    const before = JSON.stringify(options)
    await mock.hooks.get("context")!(event)
    assert.equal(JSON.stringify(options), before)
    assert.deepEqual(event.messages, data.canonical)
  }
  const captured = await mock.store.capture("ses_native")
  assert.ok(captured?.system?.includes("Actual system"))
  assert.equal(captured?.tools?.[0].id, "fixture")
})

test("fork accounting excludes copied reports until its own request receives usage", async (t) => {
  const mock = await setup(t)
  const data = nativeFixture()
  const session = mock.sessions.get("ses_native")!
  session.fork = { sessionID: "ses_parent", boundary: { type: "through", messageID: "msg_parent_last" } }
  session.metadata = { [KEY]: emptyPolicy(session.id) }
  for (const message of data.native) if (message.type === "assistant") message.tokens = { input: 180000, output: 100, reasoning: 0, cache: { read: 0, write: 0 } }
  mock.messages.set(session.id, data.native)
  const event = { sessionID: session.id, agent: "build", model: { providerID: "fixture", id: "model" }, system: [{ type: "text", text: "System" }], messages: data.canonical, tools: {}, options: {} }
  await mock.hooks.get("context")!(event)
  assert.equal((await mock.store.capture(session.id))?.budget?.source, "local-fallback")
  assert.equal((await mock.store.budget(session.id))?.excludedReports?.length, 3)
  const reply = { id: "msg_own_reply", type: "assistant" as const, agent: "build", model: { providerID: "fixture", id: "model" }, time: { created: 100, completed: 101 }, finish: "stop" as const, content: [{ type: "text" as const, text: "Fork response" }], tokens: { input: 4000, output: 10, reasoning: 0, cache: { read: 0, write: 0 } } }
  data.native.push(reply)
  event.messages = [...data.canonical, Message.make({ id: reply.id, role: "assistant", content: "Fork response" })]
  await mock.hooks.get("context")!(event)
  const capture = await mock.store.capture(session.id)
  assert.equal(capture?.budget?.source, "provider-matched")
  assert.equal(capture?.budget?.reported?.messageID, reply.id)
})

test("an RPC cancellation during maintenance checks revokes the native write", async t => {
  const mock = await setup(t)
  const { session, native } = nativeFixture()
  mock.messages.set(session.id, native)
  const raw = transcriptView(session, native)
  const before = emptyPolicy(session.id)
  const policy = append(before, operation("prune-reason", project(activeMessages(raw), before)))
  const controller = new AbortController()
  const expected = { revision: 0, fingerprint: historyHash(raw) }
  const update = t.mock.method(mock.context.session, "update")
  mock.context.session.wait = async () => { controller.abort(new Error("Client disconnected")) }
  await assert.rejects(mock.rpc.commit({ sessionID: session.id, policy, expected }, { ...call, signal: controller.signal }), /disconnected/)
  assert.equal(update.mock.callCount(), 0)
  assert.deepEqual(readPolicy(mock.sessions.get(session.id)!), before)
})

test("an unexpectedly ended event stream revokes new work even without an exception", async t => {
  const end = deferred()
  const logger = t.mock.method(console, "error", () => {})
  const mock = await setup(t, mock => {
    Object.assign(mock.context.event, { async *subscribe() { await end.promise } })
  })
  end.resolve()
  await new Promise(resolve => setImmediate(resolve))
  await assert.rejects(mock.rpc.createJob({ sessionID: "ses_native", purpose: "summary" }, call), /unloaded|closed/)
  assert.deepEqual(mock.state.created, [])
  assert.ok(logger.mock.calls.some(entry => String(entry.arguments[0]).includes("event stream")))
  const child = { ...mock.sessions.get("ses_native")!, id: "ses_child", parentID: "ses_native" }
  mock.sessions.set(child.id, child)
  await assert.rejects(mock.hooks.get("generate")!({
    sessionID: child.id, model: child.model, agent: "build", messages: [], system: [], tools: {}, options: {},
  }), /unloaded|closed/)
  assert.equal(child.metadata?.[KEY], undefined)
})

for (const reason of ["abort", "stream loss"] as const) test(`${reason} during helper preflight prevents prompt admission`, async t => {
  const end = deferred(), stopped = deferred(), entered = deferred(), release = deferred()
  t.mock.method(console, "error", () => { stopped.resolve() })
  const mock = await setup(t, mock => {
    if (reason === "stream loss") Object.assign(mock.context.event, {
      async *subscribe() { await end.promise; throw new Error("Connection lost") },
    })
  })
  const sessionID = "ses_native"
  const jobID = await mock.rpc.createJob({ sessionID, purpose: "edit" }, call)
  assert.ok(typeof jobID === "string")
  const input = { sessionID, jobID }
  const { model, session } = mock.context
  if (reason === "abort") {
    const list = model.list
    model.list = async () => { entered.resolve(); await release.promise; return list() }
  } else {
    session.switchModel = async () => { entered.resolve(); await release.promise }
  }
  const pending = mock.rpc.generate({ ...input, model: { providerID: "fixture", modelID: "model" }, text: "Must not run", purpose: "edit" }, call)
  await entered.promise
  try {
    if (reason === "abort") await mock.rpc.abortJob(input, call)
    else { end.resolve(); await stopped.promise }
  } finally { release.resolve() }
  await assert.rejects(pending, /cancelled|unloaded/)
  assert.deepEqual(mock.state.prompts, [])
})

for (const stage of ["route lookup", "budget write", "capture write"] as const) test(`Stop during ${stage} cannot overwrite the next request`, async t => {
  const sessionID = "ses_native"
  const entered = deferred(), release = deferred(), stop = deferred(), stopped = deferred()
  let blocked = false
  const hold = async () => {
    blocked = true
    entered.resolve()
    await release.promise
    blocked = false
  }
  const mock = await setup(t, mock => {
    mock.sessions.get(sessionID)!.time.busy = 200
    const subscribe = mock.context.event.subscribe
    Object.assign(mock.context.event, {
      async *subscribe(options: Parameters<typeof mock.context.event.subscribe>[0]) {
        await stop.promise
        yield { type: "session.execution.interrupted", created: 201, data: { sessionID, reason: "user" } }
        stopped.resolve()
        yield* subscribe(options)
      },
    })
  })
  const get = mock.context.provider.get
  const saveBudget = mock.store.saveBudget.bind(mock.store)
  const saveCapture = mock.store.saveCapture.bind(mock.store)
  if (stage === "route lookup") t.mock.method(mock.context.provider, "get", async (...args: Parameters<typeof get>) => { await hold(); return get(...args) }, { times: 1 })
  if (stage === "budget write") t.mock.method(mock.store, "saveBudget", async (...args: Parameters<typeof saveBudget>) => { await hold(); return saveBudget(...args) }, { times: 1 })
  if (stage === "capture write") t.mock.method(mock.store, "saveCapture", async (...args: Parameters<typeof saveCapture>) => { await hold(); return saveCapture(...args) }, { times: 1 })
  const { native, canonical } = nativeFixture()
  mock.messages.set(sessionID, native)
  const run = (text: string) => mock.hooks.get("context")!({
    sessionID, agent: "build", model: { providerID: "fixture", id: "model" },
    messages: [...canonical], system: [{ type: "text", text }], tools: {}, options: {},
  })
  const old = assert.rejects(run("OLD_REQUEST"), /stopped/)
  await entered.promise
  stop.resolve()
  await stopped.promise
  const budget = mock.store.budget.bind(mock.store)
  mock.store.budget = async id => {
    assert.ok(stage === "route lookup" || !blocked, "The next request must wait for an admitted write")
    return budget(id)
  }
  const next = run("NEW_REQUEST")
  if (stage !== "route lookup") setImmediate(() => release.resolve())
  await next
  const saved = await mock.store.budget(sessionID)
  release.resolve()
  await old
  assert.deepEqual(await mock.store.budget(sessionID), saved)
  assert.ok((await mock.store.capture(sessionID))?.system?.includes("NEW_REQUEST"))
})

test("a delayed terminal event for a previous execution cannot cancel a new primary request", async t => {
  const sessionID = "ses_native"
  const deliver = deferred(), consumed = deferred()
  const mock = await setup(t, mock => {
    mock.sessions.get(sessionID)!.time.busy = 200
    const subscribe = mock.context.event.subscribe
    Object.assign(mock.context.event, {
      async *subscribe(options: Parameters<typeof mock.context.event.subscribe>[0]) {
        await deliver.promise
        yield { type: "session.execution.succeeded", created: 199, data: { sessionID } }
        consumed.resolve()
        yield* subscribe(options)
      },
    })
  })
  const get = mock.context.provider.get
  mock.context.provider.get = async input => {
    deliver.resolve()
    await consumed.promise
    return get(input)
  }
  const { native, canonical } = nativeFixture()
  mock.messages.set(sessionID, native)
  await mock.hooks.get("context")!({
    sessionID, agent: "build", model: { providerID: "fixture", id: "model" },
    messages: canonical, system: [{ type: "text", text: "CURRENT" }], tools: {}, options: {},
  })
  assert.ok((await mock.store.capture(sessionID))?.system?.includes("CURRENT"))
})

test("a different host or folded tool declaration cannot reuse a historical request anchor", async t => {
  const mock = await setup(t)
  const data = nativeFixture()
  for (const m of data.native) if (m.type === "assistant") m.tokens = { input: 4000, output: 1, reasoning: 0, cache: { read: 0, write: 0 } }
  mock.messages.set(data.session.id, data.native)
  const event = { sessionID: data.session.id, agent: "build", model: { providerID: "fixture", id: "model" }, system: [], messages: [...data.canonical], tools: {}, options: {} }
  const run = async () => {
    await mock.hooks.get("context")!(event)
    return (await mock.store.budget(data.session.id))!
  }
  const previous = await run()
  assert.equal(previous.anchor?.matched, false)
  mock.state.version += "-updated"
  const next = await run()
  assert.notEqual(next.scope, previous.scope)
  assert.equal(next.anchor, undefined)
  event.messages.push(Message.make(Message.tools({ remove: ["fixture"] })))
  const marked = await run()
  assert.notEqual(marked.scope, next.scope)
  event.tools = { fixture: { description: "Private definition", input: { type: "object" } } }
  const shadowed = await run()
  assert.notEqual(marked.scope, shadowed.scope)
  assert.doesNotMatch(JSON.stringify(shadowed), /Private definition/)
})

test("variant overlays affect accounting but never leave through inspection or the usage cache", async t => {
  const mock = await setup(t)
  const models = mock.context.model.list
  let secret = "PRIVATE_VARIANT_A"
  mock.context.model.list = async () => {
    const result = await models()
    return { ...result, data: result.data.map(model => ({ ...model, canonical: "openai", modelID: "gpt-4", variants: [{ id: "high", headers: { Authorization: secret } }] })) }
  }
  const sessionID = "ses_native"
  const event = { sessionID, model: { providerID: "fixture", id: "model", variant: "high" }, agent: "build", system: [], messages: [], tools: {}, options: {} }
  await mock.hooks.get("context")!(event)
  const previous = await mock.store.budget(sessionID)
  secret = "PRIVATE_VARIANT_B"
  await mock.hooks.get("context")!(event)
  const next = await mock.store.budget(sessionID)
  assert.notEqual(next?.scope, previous?.scope)
  const inspection = await mock.rpc.inspect({ sessionID }, call)
  assert.ok("models" in inspection)
  assert.deepEqual(inspection.models[0].variants, [{ id: "high" }])
  assert.equal(inspection.models[0].canonical, "openai")
  assert.doesNotMatch(JSON.stringify([inspection, previous, next]), /PRIVATE_VARIANT/)
})

test("request projection reuse distinguishes same-revision candidates and never crosses hook inputs", async t => {
  const mock = await setup(t)
  const data = nativeFixture()
  mock.messages.set("ses_native", data.native)
  const estimates: number[] = []
  t.mock.method(Autocompaction.prototype, "beforeRequest", async (...[raw, input]: Parameters<Autocompaction["beforeRequest"]>) => {
    assert.ok(input)
    const base = emptyPolicy("ses_native")
    const op = operation("brief", project(activeMessages(raw), base).slice(0, 1))
    const small = append(base, { ...op, summary: "Selected facts" })
    const large = append(base, { ...op, summary: "Additional detail. ".repeat(10000) })
    const measure = (policy: typeof base) => {
      const reading = input.estimate(policy)
      return typeof reading === "number" ? reading : reading.tokens
    }
    const first = measure(small)
    assert.ok(measure(large) > first)
    assert.equal(measure(small), first)
    estimates.push(measure(base))
  })
  for (const text of ["System", "Larger system. ".repeat(2000)]) {
    const event = { sessionID: "ses_native", agent: "build", model: { providerID: "fixture", id: "model" }, system: [{ type: "text", text }], messages: data.canonical, tools: {}, options: {} }
    await mock.hooks.get("context")!(event)
    assert.deepEqual(event.messages, data.canonical)
  }
  assert.ok(estimates[1] > estimates[0])
})

test("RPC commits combined pruning while retaining failed-attempt reasoning", async (t) => {
  const mock = await setup(t)
  const { native } = nativeFixture()
  for (const message of native) if (message.type === "assistant" && ["msg_a0", "msg_a2"].includes(message.id))
    message.error = { type: "aborted", message: "Synthetic failure" }
  const session = mock.sessions.get("ses_native")!
  mock.messages.set(session.id, native)
  const raw = transcriptView(session, native)
  const policy = emptyPolicy(session.id)
  const blocks = project(activeMessages(raw), policy)
  const operations = [blocks[0], blocks[2]].map((block) => operation("tool-prune", [block], pruneRule()))
  const before = JSON.stringify(native)
  const inspected = await mock.rpc.inspect({ sessionID: session.id }, call)
  assert.ok("messages" in inspected)
  assert.deepEqual(inspected.messages, JSON.parse(JSON.stringify(raw)))
  assert.equal(historyHash(inspected.messages), historyHash(raw))
  assert.ok(!("reasoningBlocked" in inspected))
  const expected = { revision: 0, fingerprint: historyHash(raw) }
  await mock.rpc.commit({ sessionID: session.id, expected,
    policy: operations.reduce((saved, op) => append(saved, { ...op, pruneReason: true }), policy),
  }, call)
  assert.equal(JSON.stringify(native), before)
  assert.equal(mock.state.prompts.length, 0)
  assert.equal(mock.state.created.length, 0)
  assert.equal(readPolicy(session).revision, 2)
  assert.deepEqual(mock.messages.get(session.id), native)
  const effective = project(activeMessages(raw), readPolicy(session))
  assert.ok(effective[0].reasonPruned)
  assert.ok(effective[0].messages.some((message) => message.parts.some((part) => part.type === "reasoning")))
})

test("an inspection uses one verified native history and a refresh reads appended work", async t => {
  const mock = await setup(t)
  const { session, native } = nativeFixture()
  mock.messages.set(session.id, native)
  const raw = transcriptView(session, native)
  const empty = emptyPolicy(session.id)
  const op = operation("prune-reason", [project(activeMessages(raw), empty)[0]])
  mock.sessions.get(session.id)!.metadata = { [KEY]: rememberPolicy(raw, append(empty, op)) }
  const reads = t.mock.method(mock.context.session, "context")
  for (const text of ["First", "Second"]) {
    native.push({ id: `msg_${text}`, type: "user", text, time: { created: native.length + 100 } })
    const snapshot = await mock.rpc.inspect({ sessionID: session.id }, call)
    assert.ok("messages" in snapshot)
    assert.equal(snapshot.messages.at(-1)?.info.id, `msg_${text}`)
    assert.equal(readPolicy(snapshot.session).revision, 1)
  }
  assert.equal(reads.mock.callCount(), 2)
})

test("inspection carries replay retention facts without a blocked-turn diagnostic", async (t) => {
  const mock = await setup(t)
  const { native } = nativeFixture()
  for (const message of native) if (message.type === "assistant") {
    if (message.id === "msg_a0") message.content.push({ type: "reasoning", text: "Interrupted", time: { created: 3 } })
    if (message.id === "msg_a1") {
      message.error = { type: "aborted", message: "Synthetic failure" }
      message.content = message.content.filter((part) => part.type !== "reasoning")
    }
  }
  mock.messages.set("ses_native", native)
  const inspected = await mock.rpc.inspect({ sessionID: "ses_native" }, call)
  assert.ok("messages" in inspected)
  assert.ok(!("reasoningBlocked" in inspected))
  const retained = inspected.messages.filter((message) => message.info.role === "assistant" && message.info.retainReasoning)
  assert.deepEqual(retained.map((message) => message.info.id), ["msg_a0"])
})

test("committed revert resets historical usage scope and matches the new request without reviving removed context", async (t) => {
  const mock = await setup(t)
  const data = nativeFixture()
  const session = mock.sessions.get("ses_native")!
  for (const message of data.native) if (message.type === "assistant") message.tokens = { input: 4000, output: 100, reasoning: 0, cache: { read: 0, write: 0 } }
  const raw = transcriptView(session, data.native)
  const policy = rememberPolicy(raw, append(emptyPolicy(session.id), { ...operation("brief", project(activeMessages(raw), emptyPolicy(session.id))), summary: "CROSSES_REVERT" }))
  session.metadata = { [KEY]: policy }
  mock.messages.set(session.id, data.native)
  const event = () => ({ sessionID: session.id, agent: "build", model: { providerID: "fixture", id: "model" }, system: [{ type: "text" as const, text: "System" }], messages: [...data.canonical], tools: {}, options: {} })
  await mock.hooks.get("context")!(event())
  const previousScope = (await mock.store.budget(session.id))!.scope
  const cut = data.native.findIndex((message) => message.id === "msg_u2")
  const retained = data.native.slice(0, cut)
  mock.messages.set(session.id, retained)
  const next = event()
  next.messages = data.canonical.slice(0, data.canonical.findIndex((message) => message.id === "msg_u2"))
  await mock.hooks.get("context")!(next)
  assert.deepEqual(next.messages, data.canonical.slice(0, data.canonical.findIndex((message) => message.id === "msg_u2")))
  assert.ok(readPolicy(session).epoch)
  assert.notEqual((await mock.store.budget(session.id))!.scope, previousScope)
  assert.equal((await mock.store.capture(session.id))?.budget?.source, "local-fallback")
  const reply = { id: "msg_after_revert", type: "assistant" as const, agent: "build", model: { providerID: "fixture", id: "model" }, time: { created: 100, completed: 101 }, finish: "stop" as const, content: [{ type: "text" as const, text: "New response" }], tokens: { input: 3000, output: 10, reasoning: 0, cache: { read: 0, write: 0 } } }
  retained.push(reply)
  next.messages.push(Message.make({ id: reply.id, role: "assistant", content: "New response" }))
  await mock.hooks.get("context")!(next)
  assert.equal((await mock.store.capture(session.id))?.budget?.source, "provider-matched")
  assert.equal((await mock.store.capture(session.id))?.budget?.reported?.messageID, reply.id)
})

for (const [target, field] of [["provider", "compatibility"], ["model", "compatibility"], ["provider", "canonical"], ["model", "canonical"], ["model", "capabilities"], ["provider", "identity"]] as const) test(`${target} ${field} changes reset usage and invalidate a held request`, async (t) => {
  const mock = await setup(t)
  const data = nativeFixture()
  const session = mock.sessions.get("ses_native")!
  session.metadata = { [AUTO_KEY]: { strategy: "MANUAL" } }
  let changed: boolean | undefined
  const definition = () => field === "compatibility" ? { compatibility: { requireReasoning: changed } }
    : field === "canonical" ? { canonical: changed ? "canonical-a" : "canonical-b" }
    : { capabilities: { tools: true, input: changed ? ["text"] : ["text", "image"], output: ["text"] } }
  const provider = mock.context.provider.get
  const models = mock.context.model.list
  if (target === "provider") mock.context.provider.get = async () => {
    const result = await provider({ providerID: "fixture" })
    const update = field === "identity" ? { experimental: { identity: changed ? "fixture-identity-a" : "fixture-identity-b" } } : definition()
    return { ...result, data: { ...result.data, ...(changed === undefined ? {} : update) } }
  }
  else mock.context.model.list = async () => {
    const result = await models()
    return { ...result, data: result.data.map((model) => ({ ...model, ...(changed === undefined ? {} : definition()) })) }
  }
  for (const message of data.native) if (message.type === "assistant") message.tokens = { input: 4000, output: 100, reasoning: 0, cache: { read: 0, write: 0 } }
  mock.messages.set(session.id, data.native)
  const event = () => ({ sessionID: session.id, agent: "build", model: { providerID: "fixture", id: "model" }, system: [{ type: "text" as const, text: "System" }], messages: [...data.canonical], tools: {}, options: { maxTokens: 32000 } })
  await mock.hooks.get("context")!(event())
  const previous = (await mock.store.budget(session.id))!
  assert.ok(previous.anchor)
  changed = true
  const next = event()
  await mock.hooks.get("context")!(next)
  const reset = (await mock.store.budget(session.id))!
  assert.notEqual(reset.scope, previous.scope)
  assert.equal(reset.anchor, undefined)
  assert.equal(reset.excludedReports?.length, 3)
  assert.doesNotMatch(JSON.stringify([reset, await mock.store.capture(session.id)]), /fixture-identity-/)
  assert.equal((await mock.store.capture(session.id))?.budget?.source, "local-fallback")
  assert.deepEqual(next.messages, data.canonical)
  assert.deepEqual(next.options, { maxTokens: 32000 })
  const reply = { id: "msg_new_compatibility", type: "assistant" as const, agent: "build", model: { providerID: "fixture", id: "model" }, time: { created: 100, completed: 101 }, finish: "stop" as const, content: [{ type: "text" as const, text: "New response" }], tokens: { input: 150000, output: 100, reasoning: 0, cache: { read: 0, write: 0 } } }
  data.native.push(reply)
  data.canonical.push(Message.make({ id: reply.id, role: "assistant", content: "New response" }))
  let release!: () => void
  const busy = new Promise<void>((resolve) => { release = resolve })
  mock.context.session.wait = () => busy
  const running = mock.hooks.get("context")!(event()).then(() => undefined, (error: unknown) => error)
  t.after(async () => { release(); await mock.close(); await running })
  let pause
  for (let i = 0; i < 100 && !pause; i++) {
    const state = await mock.rpc.state({ sessionID: session.id }, call)
    assert.ok("strategy" in state)
    pause = state.pause
    if (!pause) await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert.equal(pause?.phase, "manual")
  assert.equal(pause?.accounting?.source, "provider-matched")
  assert.equal(pause?.accounting?.reported?.messageID, reply.id)
  changed = false
  const state = await mock.rpc.state({ sessionID: session.id }, call)
  assert.ok("strategy" in state)
  assert.equal(state.pause?.phase, "invalid")
  await assert.rejects(mock.rpc.command({ sessionID: session.id, command: { action: "resume", pauseID: pause!.id } }, call))
  await mock.rpc.command({ sessionID: session.id, command: { action: "abort", pauseID: pause!.id } }, call)
  assert.ok(await running instanceof Error)
})

// Run the actual primary hook while a prompt admission owns the helper.
async function dispatchHelper(mock: Awaited<ReturnType<typeof setup>>, event: { sessionID: string; agent: string; messages: Message[] }, text = "Input") {
  const sessionID = "ses_native"
  const purpose = event.agent === EDIT_AGENT ? "edit" : "summary"
  const jobID = await mock.rpc.createJob({ sessionID, purpose }, call)
  assert.ok(typeof jobID === "string")
  event.sessionID = jobID
  const prompt = mock.context.session.prompt
  mock.context.session.prompt = async input => {
    const admitted = await prompt(input)
    const history = mock.messages.get(jobID)!
    const reply = history.pop()!
    event.messages = [...event.messages, Message.make({ id: admitted.id, role: "user", content: text })]
    await mock.hooks.get("context")!(event)
    history.push(reply)
    return admitted
  }
  try {
    await mock.rpc.generate({ sessionID, jobID, purpose, text, model: { providerID: "fixture", modelID: "model" } }, call)
  } finally {
    mock.context.session.prompt = prompt
    await mock.rpc.removeJob({ sessionID, jobID }, call)
  }
}

test("V2 summary helpers receive isolated system context and no advertised tools", async (t) => {
  const mock = await setup(t)
  const options = { maxTokens: 4096 }
  const event = { sessionID: "ses_native", agent: EDIT_AGENT, model: { providerID: "fixture", id: "model" }, messages: [], system: [{ type: "text", text: "Must not leak global instructions" }], tools: { shell: {} }, options }
  await dispatchHelper(mock, event)
  assert.deepEqual(event.system, [{ type: "text", text: SUMMARY_EDIT_SYSTEM }])
  assert.deepEqual(event.tools, {})
  assert.deepEqual(event.options, { maxTokens: 4096 })
})

test("native undo prevents helper creation and further prompts while allowing cleanup", async t => {
  const mock = await setup(t)
  const sessionID = "ses_native"
  const jobID = await mock.rpc.createJob({ sessionID, purpose: "summary" }, call)
  assert.equal(typeof jobID, "string")
  if (typeof jobID !== "string") throw new Error("Missing helper")
  mock.sessions.get(sessionID)!.revert = { messageID: "msg_u0" }
  await assert.rejects(mock.rpc.createJob({ sessionID, purpose: "summary" }, call), /Undo is pending/)
  await assert.rejects(mock.rpc.generate({ sessionID, jobID, purpose: "summary", text: "Review", model: { providerID: "fixture", modelID: "model" } }, call), /Undo is pending/)
  assert.equal(mock.state.created.length, 1)
  assert.equal(mock.state.prompts.length, 0)
  await mock.rpc.removeJob({ sessionID, jobID }, call)
  assert.equal(mock.sessions.has(jobID), false)
})

test("only helpers strip chronological tool declarations, preserving mixed system text and metadata", async t => {
  const mock = await setup(t)
  const add = Message.make(Message.tools({ add: [{ name: "injected", description: "Not a helper tool", inputSchema: { type: "object" } }] }))
  const mixed = { ...Message.make(Message.tools({ remove: ["other"] })), id: "msg_mixed", content: [TextPart.make("Keep this note")], metadata: { keep: true } }
  const plain = Message.user("Keep the input")
  const messages = [add, mixed, plain]
  for (const hook of ["context", "generate"]) for (const agent of [AGENT, EDIT_AGENT, "build"]) {
    const helper = agent !== "build"
    mock.sessions.get("ses_native")!.metadata = helper && hook === "generate" ? { context_manager_job: true } : {}
    const event = { sessionID: "ses_native", agent, model: { providerID: "fixture", id: "model" }, messages, system: [], tools: { shell: { description: "Shell", input: {} } }, options: {} }
    let expected = plain
    if (helper && hook === "context") {
      event.messages = [add, mixed]
      await dispatchHelper(mock, event, "Keep the input")
      const id = event.messages.at(-1)?.id
      assert.ok(id)
      expected = Message.make({ id, role: "user", content: "Keep the input" })
    } else await mock.hooks.get(hook)!(event)
    assert.deepEqual(event.messages, helper ? [{ id: mixed.id, role: "system", content: mixed.content, metadata: mixed.metadata }, expected] : messages)
    assert.deepEqual(Object.keys(event.tools), helper ? [] : ["shell"])
    assert.ok("tools" in add && "tools" in mixed)
  }
})

test("a retired helper allows only its owning session to retry failed removal", async t => {
  const mock = await setup(t)
  const sessionID = "ses_native", other = "ses_other"
  mock.sessions.set(other, { ...mock.sessions.get(sessionID)!, id: other })
  const id = await mock.rpc.createJob({ sessionID, purpose: "edit" }, call)
  if (typeof id !== "string") throw new Error("Missing helper")
  const input = { sessionID, jobID: id }
  const remove = mock.context.session.remove
  mock.context.session.remove = async () => { throw new Error("Transient removal failure") }
  await assert.rejects(mock.rpc.removeJob(input, call), /Transient removal failure/)
  mock.context.session.remove = remove
  await assert.rejects(mock.rpc.jobHistory(input, call), /does not belong/)
  await assert.rejects(mock.rpc.jobProgress(input, call), /does not belong/)
  await assert.rejects(mock.rpc.abortJob(input, call), /does not belong/)
  await assert.rejects(mock.rpc.generate({ ...input, purpose: "edit", text: "Must not run", model: { providerID: "fixture", modelID: "model" } }, call), /does not belong/)
  await assert.rejects(mock.rpc.removeJob({ ...input, sessionID: other }, call), /does not belong/)
  await mock.rpc.removeJob(input, call)
  assert.deepEqual(mock.state.removed, [id])
  await assert.rejects(mock.rpc.removeJob(input, call), /does not belong/)
})

test("manual RPC generation leaves oversized input to the provider for summaries and edits", async (t) => {
  const mock = await setup(t)
  const list = mock.context.model.list
  mock.context.model.list = async () => {
    const result = await list()
    return { ...result, data: result.data.map((model) => ({ ...model, limit: { context: 100, input: 50, output: 50 } })) }
  }
  for (const strategy of ["MANUAL", "AUTO_PER_TURN", "AUTO_SESSION"]) for (const purpose of ["summary", "edit"] as const) {
    mock.sessions.get("ses_native")!.metadata![AUTO_KEY] = { strategy }
    const id = await mock.rpc.createJob({ sessionID: "ses_native", purpose }, call)
    assert.equal(typeof id, "string")
    if (typeof id !== "string") throw new Error("Missing job")
    const text = "Full manual request must reach the provider. ".repeat(1000)
    assert.equal(await mock.rpc.generate({ sessionID: "ses_native", jobID: id, model: { providerID: "fixture", modelID: "model" }, text, purpose }, call), "Answer only")
    assert.equal(mock.state.prompts.at(-1), text)
    const progress = await mock.rpc.jobProgress({ sessionID: "ses_native", jobID: id }, call)
    assert.deepEqual(progress, { output: tokenCount("Answer only"), reasoning: tokenCount("not the answer"), requests: 1 })
  }
})

test("progress RPC counts streamed parts with the helper override and reconciles persisted output", async t => {
  type Event = ReturnType<ReturnType<typeof mockContext>["context"]["event"]["subscribe"]> extends AsyncIterable<infer E> ? E : never
  const queue: { event: Event; done(): void }[] = []
  let wake = () => {}
  const emit = (event: Event) => new Promise<void>(done => { queue.push({ event, done }); wake() })
  const mock = await setup(t, mock => {
    Object.assign(mock.context, { options: { tokenizer: { overrides: { "fixture/helper": "cl100k_base" } } } })
    const list = mock.context.model.list
    mock.context.model.list = async () => { const result = await list(); return { ...result, data: [...result.data, { ...result.data[0], id: "helper" }] } }
    const subscribe = async function* (options: Parameters<typeof mock.context.event.subscribe>[0]) {
      const signal = options?.signal
      if (!signal) throw new Error("Missing fixture subscription signal")
      const abort = () => wake()
      signal.addEventListener("abort", abort, { once: true })
      try {
        while (!signal.aborted) {
          if (!queue.length) await new Promise<void>(resolve => { wake = resolve })
          while (queue.length) { const item = queue.shift()!; yield item.event; item.done() }
        }
      } finally { signal.removeEventListener("abort", abort) }
    }
    Object.assign(mock.context.event, { subscribe })
  })
  const id = await mock.rpc.createJob({ sessionID: "ses_native", purpose: "summary" }, call)
  if (typeof id !== "string") throw new Error("Missing helper")
  const input = { sessionID: "ses_native", jobID: id }
  mock.context.session.wait = async ({ sessionID }) => {
    if (sessionID !== id) return
    const history = mock.messages.get(id)!
    const reply = history.pop()!
    const event = (type: "session.text.delta" | "session.text.ended", text: string) => ({ type, data: { sessionID: id, assistantMessageID: reply.id, ordinal: 0, ...(type === "session.text.delta" ? { delta: text } : { text }) } }) as Event
    await emit(event("session.text.delta", "hel"))
    await emit(event("session.text.delta", "lo 世界😀"))
    assert.deepEqual(await mock.rpc.jobProgress(input, call), { output: tokenCount("hello 世界😀", "cl100k_base"), reasoning: 0, requests: 1 })
    await emit(event("session.text.ended", "short"))
    assert.deepEqual(await mock.rpc.jobProgress(input, call), { output: 1, reasoning: 0, requests: 1 })
    history.push(reply)
  }
  assert.equal(await mock.rpc.generate({ ...input, model: { providerID: "fixture", modelID: "helper" }, text: "Input is excluded", purpose: "summary" }, call), "Answer only")
  assert.deepEqual(await mock.rpc.jobProgress(input, call), { output: tokenCount("Answer only", "cl100k_base"), reasoning: tokenCount("not the answer", "cl100k_base"), requests: 1 })
  await mock.rpc.removeJob(input, call)
  await assert.rejects(mock.rpc.jobProgress(input, call), /does not belong/)
})

test("only live owned manual helpers bypass the hook budget, regardless of parent strategy", async (t) => {
  const mock = await setup(t)
  const text = "Full manual request. ".repeat(400)
  const list = mock.context.model.list
  mock.context.model.list = async () => {
    const result = await list()
    return { ...result, data: result.data.map((model) => ({ ...model, limit: { context: 100, input: 50, output: 50 } })) }
  }
  for (const purpose of ["summary", "edit"] as const) {
    const event = { sessionID: "", agent: purpose === "edit" ? EDIT_AGENT : AGENT, model: { providerID: "fixture", id: "model" }, messages: [] as Message[], system: [{ type: "text", text: "Unrelated system" }], tools: { shell: {} }, options: { maxTokens: 32 } }
    await dispatchHelper(mock, event, text)
    const id = event.sessionID
    assert.equal(event.messages.length, 1)
    assert.deepEqual(event.messages[0].content, [TextPart.make(text)])
    assert.deepEqual(event.tools, {})
    assert.deepEqual(event.options, { maxTokens: 32 })
    assert.equal(await mock.store.budget(id), undefined)
    assert.equal(await mock.store.capture("ses_native"), undefined)
    mock.sessions.set(id, { ...mock.sessions.get("ses_native")!, id, metadata: { context_manager_job: true, context_manager_manual: true } })
    mock.messages.set(id, [{ id: "msg_input", type: "user", text, time: { created: 1 } }])
    await assert.rejects(mock.hooks.get("context")!(event), /No live request/)
  }
})

function runningCall(mock: ReturnType<typeof mockContext>) {
  const ids = { sessionID: "ses_native", messageID: "msg_tools", id: "call_outer" }
  mock.messages.set(ids.sessionID, [{ type: "assistant", id: ids.messageID, model: { id: "model", providerID: "fixture" }, agent: "build", time: { created: 1 },
    content: [{ type: "tool", id: ids.id, name: "execute", time: { created: 1, ran: 2 }, state: { status: "running", input: {}, metadata: {} } }] }])
  return ids
}

test("native head/tail output handling avoids a history read for every tool unless spill is configured", async t => {
  for (const version of ["2.6.0", "v2.6.3", "2.6.4", "2.6.7", "2.6.10", "2.7.0", "dev"]) {
    const mock = await setup(t, mock => { mock.state.version = version })
    assert.equal(mock.hooks.has("execute.after"), ["2.6.0", "v2.6.3", "dev"].includes(version), version)
  }
})

test("explicit spilling preserves structured output, attachment order and the truncation marker", async (t) => {
  const mock = await setup(t, mock => {
    mock.state.version = "2.6.7"
    Object.assign(mock.context, { options: { spill: { headShare: 0.3 } } })
  })
  const ids = runningCall(mock)
  const output = { keep: "structured" }
  const file = { type: "file", uri: "data:image/png;base64,AA==", mime: "image/png" }
  const event = { ...ids, status: "completed", result: { output, content: [file, { type: "text", text: "HEAD\n" + "large line\n".repeat(4000) }, file, { type: "text", text: "TAIL" }], metadata: { keep: true } as Record<string, unknown> } }
  await mock.hooks.get("execute.after")!(event)
  assert.equal(event.result.output, output)
  assert.deepEqual(event.result.content.map(part => part.type), ["file", "text", "file"])
  assert.deepEqual(event.result.content.filter(part => part.type === "file"), [file, file])
  assert.ok("text" in event.result.content[1])
  assert.match(event.result.content[1].text, /HEAD[\s\S]*middle omitted[\s\S]*TAIL/)
  assert.equal(event.result.metadata.truncated, true)
  assert.equal(event.result.metadata.keep, true)
})

test("verified direct text below the configured spill limit stays complete even above the native default", async t => {
  const mock = await setup(t, mock => Object.assign(mock.context, { options: { spill: { maxBytes: 100000 } } }))
  const ids = runningCall(mock)
  const spill = t.mock.method(mock.store, "spill")
  for (const content of ["short", "x".repeat(60000)]) {
    const result = { content, metadata: { keep: true } }
    for (const id of [ids.id, "call_inner"]) {
      const event = { ...ids, id, status: "completed", result }
      await mock.hooks.get("execute.after")!(event)
      if (id === ids.id) assert.deepEqual(event.result, { content, metadata: { keep: true, truncated: false } })
      else assert.equal(event.result, result)
    }
  }
  assert.equal(spill.mock.callCount(), 0)
})

test("Code Mode and nested tool.call intermediates are never replaced with spill previews", async t => {
  const mock = await setup(t)
  const ids = runningCall(mock)
  const spill = t.mock.method(mock.store, "spill")
  for (const codemode of [true, false]) {
    for (const output of [undefined, { raw: "typed intermediate" }]) {
      const result = { output, content: "intermediate\n".repeat(4000), metadata: { keep: true } }
      const event = { ...ids, id: "call_inner", tool: "fixture", codemode, status: "completed", result }
      await mock.hooks.get("execute.after")!(event)
      assert.equal(event.result, result)
    }
  }
  assert.equal(spill.mock.callCount(), 0)
})

test("unavailable native tool identity leaves the full result to the caller or host", async t => {
  const mock = await setup(t)
  const ids = runningCall(mock)
  const result = { content: "full output\n".repeat(4000) }
  mock.context.session.context = async () => { throw new Error("Session no longer available") }
  const event = { ...ids, status: "completed", result }
  await mock.hooks.get("execute.after")!(event)
  assert.equal(event.result, result)
})

test("tool spilling does not re-label a native preview as full output or bypass later output normalization", async t => {
  const mock = await setup(t)
  const ids = runningCall(mock)
  const spill = t.mock.method(mock.store, "spill")
  const text = "partial output\n".repeat(4000)
  const result = { content: text, output: { output: text, outputPath: "original.log" }, metadata: { truncated: true, exit: 0 } }
  const native = { ...ids, status: "completed", result }
  await mock.hooks.get("execute.after")!(native)
  assert.equal(native.result, result)
  assert.equal(spill.mock.callCount(), 0)
  for (const content of [undefined, []]) {
    const result = { output: { data: text }, content }
    const fallback = { ...ids, status: "completed", result }
    await mock.hooks.get("execute.after")!(fallback)
    assert.equal(fallback.result, result, "the host may still convert structured output to text after this hook")
  }
  for (const output of [text, { data: text }]) {
    const result = { output, content: [{ type: "text", text: typeof output === "string" ? output : JSON.stringify(output) }] }
    const fallback = { ...ids, status: "completed", result }
    await mock.hooks.get("execute.after")!(fallback)
    assert.equal(fallback.result, result, "content equal to the host's normalized output has no proof of explicit text")
  }
  const failure = { ...ids, status: "error", error: { message: text, metadata: { interrupted: true, shellID: "sh_test" } } }
  const before = structuredClone(failure)
  await mock.hooks.get("execute.after")!(failure)
  assert.deepEqual(failure, before)
  assert.equal(spill.mock.callCount(), 0)
})

test("catalog aliases use the effective model and service tier, not the base API ID or display name", async t => {
  const mock = await setup(t)
  const session = mock.sessions.get("ses_native")!
  const list = mock.context.model.list
  let name = "Fast"
  let serviceTier = "priority"
  let supportsSystemUpdates = true
  mock.context.model.list = async () => {
    const result = await list()
    const base = { ...result.data[0], canonical: "openai", modelID: "gpt-5.5" }
    return { ...result, data: [base, { ...base, id: "model-fast", name, settings: { serviceTier }, compatibility: { supportsSystemUpdates } }] }
  }
  let valid!: () => Promise<boolean>
  t.mock.method(Autocompaction.prototype, "beforeRequest", async (...[, input]: Parameters<Autocompaction["beforeRequest"]>) => { valid = input!.valid! })
  const data = nativeFixture()
  const report = data.native.findLast(message => message.type === "assistant")!
  report.tokens = { input: 500, output: 20, reasoning: 30, cache: { read: 100, write: 70 } }
  mock.messages.set(session.id, data.native)
  const standard = { providerID: "fixture", id: "model" }
  const fast = { ...standard, id: "model-fast" }
  const run = async (model: typeof fast) => {
    await mock.hooks.get("context")!({ sessionID: session.id, agent: "build", model, messages: [...data.canonical], system: [], tools: {}, options: {} })
    return (await mock.store.budget(session.id))!
  }
  const previous = await run(standard)
  assert.equal(previous.anchor?.reportID, report.id)
  session.model = fast
  assert.equal(await valid(), false, "Switching models while held cannot resume the standard request")
  const switched = await run(fast)
  assert.notEqual(switched.scope, previous.scope)
  assert.equal(switched.anchor, undefined)
  name = "Priority"
  assert.equal(await valid(), true, "Display metadata does not change how the provider receives the request")
  serviceTier = "flex"
  assert.equal(await valid(), false)
  const flex = await run(fast)
  assert.notEqual(flex.scope, switched.scope)
  supportsSystemUpdates = false
  assert.equal(await valid(), false)
  const final = await run(fast)
  assert.notEqual(final.scope, flex.scope)
  const fresh = { ...report, id: "msg_fast", model: fast, content: [{ type: "text" as const, text: "Fast response" }] }
  data.native.push(fresh)
  data.canonical.push(Message.make({ id: fresh.id, role: "assistant", content: "Fast response" }))
  assert.equal((await run(fast)).anchor?.matched, true)
  const capture = await mock.store.capture(session.id)
  assert.equal(capture?.model?.modelID, fast.id)
  assert.deepEqual(capture?.budget?.reported, { messageID: fresh.id, input: 670, output: 50 })
  assert.doesNotMatch(JSON.stringify([final, capture]), /serviceTier|supportsSystemUpdates|priority/)
})

test("a held resolved request compares session selection to its original selection, not to the routed model", async t => {
  const mock = await setup(t)
  const session = mock.sessions.get("ses_native")!
  session.model = { providerID: "fixture", id: "auto" }
  let valid!: () => Promise<boolean>
  t.mock.method(Autocompaction.prototype, "beforeRequest", async (...[, input]: Parameters<Autocompaction["beforeRequest"]>) => { valid = input!.valid! })
  await mock.hooks.get("context")!({ sessionID: session.id, agent: "build", model: { providerID: "fixture", id: "model" }, messages: [], system: [], tools: {}, options: {} })
  assert.equal(await valid(), true)
  session.model.variant = "default"
  assert.equal(await valid(), true)
  session.model.variant = "high"
  assert.equal(await valid(), false)
})

test("chronological effort changes cannot reuse a request calibrated with different top-level reasoning effort", async t => {
  const mock = await setup(t)
  const data = nativeFixture()
  const report = data.native.findLast(message => message.type === "assistant")!
  report.model.variant = "high"
  report.tokens = { input: 800, output: 10, reasoning: 90, cache: { read: 200, write: 0 } }
  mock.messages.set(data.session.id, data.native)
  const run = async (previous: "low" | "medium") => {
    const messages = [Message.effort({ previous, effort: "high" }), ...data.canonical]
    const event = { sessionID: data.session.id, agent: "build", model: report.model, messages, options: { reasoningEffort: "high" }, system: [], tools: {} }
    await mock.hooks.get("context")!(event)
    assert.deepEqual(event.messages, messages)
    return (await mock.store.budget(data.session.id))!
  }
  const before = await run("low")
  assert.equal(before.anchor?.reportID, report.id)
  const after = await run("medium")
  assert.notEqual(before.scope, after.scope)
  assert.equal(after.anchor, undefined)
})
