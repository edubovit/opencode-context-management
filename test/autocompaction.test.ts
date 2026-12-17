import { applySummary } from "./fixtures.ts"
import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { Autocompaction } from "../src/autocompaction.ts"
import { AUTO_KEY, inputBudget, strategy, type Strategy } from "../src/auto-state.ts"
import { settings, KEY } from "../src/config.ts"
import { Controller } from "../src/controller.ts"
import { activeMessages, append, historyHash, operation, POLICY_VERSION, readPolicy, splitOperation, turns, project, type Policy } from "../src/context.ts"
import { FALLBACK_BASIS } from "../src/tokens.ts"
import { protectedMessages } from "../src/history.ts"
import { pluginHost } from "../src/host.ts"
import { transcriptView } from "../src/normalize.ts"
import { projectRequest } from "../src/projection.ts"
import { Storage } from "../src/storage.ts"
import { deferred } from "./async.ts"
import { fixtureHost, pruneRule } from "./fixtures.ts"
import { mockContext } from "./host-mock.ts"
import { nativeFixture } from "./native-fixtures.ts"
import { contentTokens } from "../src/metrics.ts"

async function setup(t: { after(fn: () => Promise<void>): void }, selected: Strategy = "MANUAL", keep = 20000) {
  const dir = await mkdtemp(path.join(tmpdir(), "cm-auto-"))
  const fixture = fixtureHost()
  fixture.data.idle = false
  fixture.data.session.metadata![AUTO_KEY] = { strategy: selected }
  const config = settings({ autocompaction: { headroom: 160000, lastResortKeepTokens: keep } })
  const store = new Storage(dir, dir)
  const auto = new Autocompaction(fixture.host, config, store)
  t.after(async () => { auto.close(); await new Promise((resolve) => setTimeout(resolve, 10)); await rm(dir, { recursive: true, force: true }) })
  const maintenance = new Controller({ ...fixture.host, auto, idle: async () => (await auto.state(fixture.data.session.id)).pause?.phase === "manual", update: (id, metadata, expected) => auto.commit(id, metadata, expected!) }, fixture.data.session.id, config, store)
  t.after(() => maintenance.dispose())
  return { ...fixture, auto, maintenance, store }
}

async function until(check: () => boolean | Promise<boolean>) {
  for (let i = 0; i < 400; i++) { if (await check()) return; await new Promise((resolve) => setTimeout(resolve, 5)) }
  assert.fail("Autocompaction condition did not settle")
}

test("headroom uses explicit input once, otherwise context minus output, with invalid budgets rejected", () => {
  assert.deepEqual(inputBudget({ limit: { context: 400000, input: 272000, output: 128000 } }, 20000), { inputLimit: 272000, threshold: 252000, derived: false })
  assert.deepEqual(inputBudget({ limit: { context: 400000, output: 128000 } }, 20000), { inputLimit: 272000, threshold: 252000, derived: true })
  assert.deepEqual(inputBudget({ limit: { context: 100000, input: 200000, output: 10000 } }, 20000), { inputLimit: 100000, threshold: 80000, derived: false })
  assert.throws(() => inputBudget({ limit: { context: 10000, input: 200000, output: 1000 } }, 20000), /smaller/)
  assert.throws(() => inputBudget({ limit: { context: 100000, input: Infinity, output: 10000 } }, 20000), /valid model input/)
  assert.throws(() => inputBudget({ limit: { context: 20000, output: 5000 } }, 20000), /smaller/)
  assert.throws(() => inputBudget({ limit: { context: 0, output: 5000 } }, 20000), /valid model input/)
})

test("AUTO_PER_TURN is default and child sessions cannot select MANUAL", async (t) => {
  assert.equal(strategy({}), "AUTO_PER_TURN")
  assert.equal(strategy({ metadata: { [AUTO_KEY]: { strategy: "invalid" } } }), "AUTO_PER_TURN")
  assert.equal(strategy({ metadata: { [AUTO_KEY]: { strategy: "MANUAL" } } }), "MANUAL")
  assert.equal(strategy({ parentID: "parent", metadata: { [AUTO_KEY]: { strategy: "MANUAL" } } }), "AUTO_PER_TURN")
  const { data, auto } = await setup(t)
  data.session.parentID = "parent"
  data.idle = true
  assert.equal((await auto.command(data.session.id, { action: "strategy", strategy: "MANUAL" })).strategy, "AUTO_PER_TURN")
  assert.deepEqual(data.session.metadata![AUTO_KEY], { strategy: "AUTO_PER_TURN" })
})

test("manual gate permits checked earlier-history edits, protects active turn and blocks high-context resume", async (t) => {
  const { data, auto, maintenance } = await setup(t)
  let resumed = false
  const waiting = auto.beforeRequest(data.messages).then(() => { resumed = true })
  await until(async () => !!(await auto.state(data.session.id)).pause)
  const pause = (await auto.state(data.session.id)).pause!
  await assert.rejects(auto.command(data.session.id, { action: "resume", pauseID: pause.id }), /Resume blocked/)
  const loaded = await maintenance.load()
  await assert.rejects(maintenance.prune(loaded.blocks[2].sourceIDs), /protected/)
  await assert.rejects(maintenance.summarize("compact", loaded.blocks[2].sourceIDs), /protected/)
  assert.equal(data.calls.length, 0)
  const forged = append(loaded.policy, operation("tool-prune", [loaded.blocks[2]], loaded.pruneRule))
  await assert.rejects(auto.commit(data.session.id, { ...data.session.metadata, [KEY]: forged }, { revision: loaded.policy.revision, fingerprint: loaded.fingerprint }), /protected/)
  const draft = await maintenance.summarize("brief", loaded.blocks.slice(0, 2).flatMap((block) => block.sourceIDs))
  await applySummary(maintenance, draft, "Earlier work retained.")
  assert.equal(resumed, false)
  await auto.command(data.session.id, { action: "resume", pauseID: pause.id })
  await waiting
  assert.equal(resumed, true)
  assert.equal((await auto.state(data.session.id)).pause, undefined)
  assert.equal(data.messages.filter((message) => message.info.role === "user").length, 3)
})

test("observing a live gate never validates, mutates or releases it", async t => {
  const { data, auto } = await setup(t)
  let valid = true, checks = 0, settled = false
  const waiting = auto.beforeRequest(data.messages, { model: { providerID: data.model.providerID, modelID: data.model.id }, protectedIDs: [data.messages.at(-2)!.info.id], estimate: () => 50000, valid: async () => { checks++; return valid } })
    .finally(() => { settled = true })
  await until(() => !!auto.observe(data.session).pause)
  valid = false
  const before = JSON.stringify(data.session.metadata), calls = checks
  const observed = auto.observe(data.session)
  assert.ok(observed.pause)
  observed.pause.phase = "resuming"
  observed.pause.protectedIDs?.push("msg_foreign")
  assert.equal(auto.observe(data.session).pause?.phase, "manual")
  assert.equal(auto.observe(data.session).pause?.protectedIDs?.includes("msg_foreign"), false)
  assert.equal(checks, calls)
  assert.equal(JSON.stringify(data.session.metadata), before)
  assert.equal(settled, false)
  auto.cancel(data.session.id)
  await assert.rejects(waiting, /stopped/)
  assert.equal(auto.observe(data.session).pause, undefined)
})

test("deletion and expansion preserve manual pause ownership, protected turns and budget checks", async (t) => {
  const { data, auto, maintenance } = await setup(t)
  const waiting = auto.beforeRequest(data.messages)
  await until(async () => !!(await auto.state(data.session.id)).pause)
  const loaded = await maintenance.load()
  const pause = (await auto.state(data.session.id)).pause!
  const protectedIDs = loaded.blocks[2].sourceIDs
  await assert.rejects(maintenance.deleteRanges([protectedIDs]), /protected/)
  await assert.rejects(auto.commit(data.session.id, { [KEY]: append(loaded.policy, operation("delete", [loaded.blocks[2]])) }, { revision: loaded.policy.revision, fingerprint: loaded.fingerprint }), /protected/)
  const ids = loaded.blocks.slice(0, 2).flatMap((block) => block.sourceIDs)
  await maintenance.deleteRanges([ids])
  assert.ok((await auto.state(data.session.id)).pause!.tokens <= pause.threshold)
  await maintenance.restoreRanges([ids])
  assert.equal((await auto.state(data.session.id)).pause!.tokens, pause.tokens)
  await assert.rejects(auto.command(data.session.id, { action: "resume", pauseID: pause.id }), /Resume blocked/)
  await maintenance.deleteRanges([ids])
  await auto.command(data.session.id, { action: "resume", pauseID: pause.id })
  await waiting
  assert.equal(data.calls.length, 0)
  assert.equal(data.messages.length, 6)
})

test("restoring pruning during a manual pause recounts growth and cannot release an oversized request", async (t) => {
  const { data, auto, maintenance } = await setup(t)
  let resumed = false
  const waiting = auto.beforeRequest(data.messages).then(() => { resumed = true })
  await until(async () => !!(await auto.state(data.session.id)).pause)
  const before = await maintenance.load()
  const first = before.blocks[0].sourceIDs
  await maintenance.prune(before.blocks.slice(0, 2).flatMap((block) => block.sourceIDs), { reasoning: true, tools: "all" })
  const reduced = (await auto.state(data.session.id)).pause!
  assert.ok(reduced.tokens <= reduced.threshold)
  await maintenance.restoreRanges([first])
  const restored = (await auto.state(data.session.id)).pause!
  assert.ok(restored.tokens > restored.threshold)
  await assert.rejects(auto.command(data.session.id, { action: "resume", pauseID: restored.id }), /Resume blocked/)
  await assert.rejects(maintenance.prepareRestore([before.blocks[2].sourceIDs]), /protected/)
  assert.equal(resumed, false)
  assert.equal(data.calls.length, 0)
  await maintenance.prune(first, { reasoning: true, tools: "all" })
  await auto.command(data.session.id, { action: "resume", pauseID: restored.id })
  await waiting
  assert.equal(resumed, true)
})

test("background completion remains protected after replay separates an earlier pruned prefix", async (t) => {
  const { data, auto, maintenance } = await setup(t)
  data.session.metadata![KEY] = append(readPolicy(data.session), operation("tool-prune-all", turns(data.messages)))
  const note = structuredClone(data.messages.at(-1)!)
  note.info.id = "msg_child_done"
  note.info.kind = "synthetic"
  note.parts = [{ id: "part_child_done", messageID: note.info.id, sessionID: data.session.id, type: "context", category: "synthetic", text: "PROTECTED_CHILD_RESULT" }]
  data.messages.push(note)
  const waiting = auto.beforeRequest(data.messages, {
    model: { providerID: data.model.providerID, modelID: data.model.id }, protectedIDs: [note.info.id],
    estimate: policy => contentTokens(project(data.messages, policy).flatMap(b => b.messages)) + 9000,
  })
  const outcome = waiting.catch(e => e)
  await until(async () => !!(await auto.state(data.session.id)).pause)
  const pause = (await auto.state(data.session.id)).pause!
  assert.deepEqual(pause.protectedIDs, [note.info.id])
  await assert.rejects(maintenance.deleteRanges([[note.info.id]]), /protected/)
  await assert.rejects(auto.command(data.session.id, { action: "resume", pauseID: pause.id }), /Resume blocked/)
  const loaded = await maintenance.load()
  const forged = append(loaded.policy, operation("delete", [loaded.blocks.at(-1)!]))
  await assert.rejects(auto.commit(data.session.id, { ...data.session.metadata, [KEY]: forged }, { revision: loaded.policy.revision, fingerprint: loaded.fingerprint }), /protected/)
  await auto.command(data.session.id, { action: "abort", pauseID: pause.id })
  assert.ok(await outcome instanceof Error)
  assert.deepEqual(data.messages.at(-1), note)
  assert.equal(data.calls.length, 0)
})

function steeredRequest(data: ReturnType<typeof fixtureHost>["data"]) {
  const { session: source, native, canonical } = nativeFixture()
  const session = { ...source, id: data.session.id, model: data.session.model }
  const notice = { id: "msg_notice", type: "synthetic" as const, text: "ACTIVE_CHILD_REPORT", metadata: { hidden: true }, time: { created: 31 } }
  const steer = { id: "msg_steer", type: "user" as const, text: "ACTIVE_STEER", time: { created: 32 } }
  native.push(notice, steer)
  for (const { id, text } of [notice, steer]) canonical.push({ id, role: "user", content: [{ type: "text", text }] })
  data.messages = transcriptView(session, native)
  const input = {
    model: { providerID: data.model.providerID, modelID: data.model.id },
    protectedIDs: [...protectedMessages(native)],
    estimate: (policy: Policy) => policy.operations.length ? 1 : 50000,
  }
  return { session, native, canonical, notice, steer, input }
}

test("manual cleanup refuses the closed turn grouped with a hidden active report, but still accepts earlier turns", async t => {
  const { data, auto, maintenance } = await setup(t)
  const { notice, steer, input } = steeredRequest(data)
  const waiting = auto.beforeRequest(data.messages, input).catch(error => error)
  await until(() => !!auto.observe(data.session).pause)
  const loaded = await maintenance.load()
  const pause = loaded.auto!.pause!
  const mixed = loaded.blocks.at(-2)!
  assert.deepEqual(mixed.sourceIDs, ["msg_u2", "msg_a2", notice.id])
  await assert.rejects(maintenance.summarize("brief", mixed.sourceIDs), /protected/)
  await assert.rejects(maintenance.deleteRanges([mixed.sourceIDs]), /protected/)
  const forged = append(loaded.policy, operation("delete", [mixed]))
  await assert.rejects(auto.commit(data.session.id, { [KEY]: forged }, { revision: loaded.policy.revision, fingerprint: loaded.fingerprint }), /protected/)
  assert.deepEqual(pause.protectedIDs, [notice.id, steer.id])
  assert.equal(data.jobs, 0)
  await maintenance.deleteRanges([loaded.blocks[0].sourceIDs])
  await auto.command(data.session.id, { action: "resume", pauseID: pause.id })
  assert.equal(await waiting, undefined)
})

test("splitting the steered turn preserves the earlier synthetic input and just the final active subturn", async t => {
  const { data, auto, maintenance } = await setup(t)
  const { session, native, notice, input } = steeredRequest(data)
  const assistants = native.filter(message => message.type === "assistant").slice(0, 2).map((message, index) => ({
    ...message, id: `msg_active_${index}`, content: [...message.content, { type: "text" as const, text: " detail".repeat(26000) }],
  }))
  data.messages.push(...transcriptView(session, assistants))
  input.protectedIDs = [...protectedMessages([...native, ...assistants])]
  const waiting = auto.beforeRequest(data.messages, input).catch(error => error)
  await until(() => !!auto.observe(data.session).pause)
  const loaded = await maintenance.load()
  await maintenance.splitTurn(loaded.blocks.at(-1)!.sourceIDs, 2)
  const split = await maintenance.load()
  assert.deepEqual(split.auto?.pause?.protectedIDs, [notice.id, assistants[1].id])
  await assert.rejects(maintenance.deleteRanges([split.blocks.at(-3)!.sourceIDs]), /protected/)
  await assert.rejects(maintenance.deleteRanges([split.blocks.at(-1)!.sourceIDs]), /protected/)
  auto.cancel(data.session.id)
  assert.match(String(await waiting), /stopped/)
})

test("a saved fork boundary leaves the copied answer editable and the new synthetic notice protected", async t => {
  const { data, auto, maintenance } = await setup(t)
  const { notice, input, native, canonical } = steeredRequest(data)
  data.session.metadata![KEY] = { ...readPolicy(data.session), turnEnds: ["msg_a2"] }
  const waiting = auto.beforeRequest(data.messages, input).catch(error => error)
  await until(() => !!auto.observe(data.session).pause)
  const loaded = await maintenance.load()
  await assert.rejects(maintenance.deleteRanges([[notice.id]]), /protected/)
  const draft = await maintenance.summarize("brief", loaded.blocks.at(-3)!.sourceIDs)
  await applySummary(maintenance, draft)
  await auto.command(data.session.id, { action: "resume", pauseID: loaded.auto!.pause!.id })
  assert.equal(await waiting, undefined)
  const projected = projectRequest(native, data.messages, canonical, readPolicy(data.session))
  assert.deepEqual(projected.slice(-2), canonical.slice(-2))
  assert.doesNotMatch(JSON.stringify(projected), /QUESTION_2/)
})

test("a finished text-only subturn can be summarized up to a later synthetic steer", async t => {
  const { data, auto } = await setup(t, "AUTO_SESSION")
  const { native, session, notice, steer, input } = steeredRequest(data)
  const batch = native.find(message => message.id === "msg_a2")!
  assert.equal(batch.type, "assistant")
  batch.finish = "tool-calls"
  batch.content.push({ type: "text", text: " detail".repeat(13000) })
  const final = { ...batch, id: "msg_final", finish: "stop" as const, content: [{ type: "text" as const, text: " fact".repeat(50000) }] }
  native.splice(native.indexOf(batch) + 1, 0, final)
  data.messages = transcriptView(session, native)
  const prior = turns(activeMessages(data.messages).slice(0, -2)).at(-1)!
  const split = splitOperation(prior, 2, FALLBACK_BASIS, settings().subturns)
  data.session.metadata![KEY] = append(readPolicy(data.session), split.operation)
  await auto.beforeRequest(data.messages, { ...input, estimate: policy => policy.operations.length === 1 ? 65000 : 1 })
  const saved = readPolicy(data.session).operations.at(-1)!
  assert.equal(saved.sourceIDs.at(-1), final.id)
  assert.equal(saved.checkpoint, undefined)
  assert.ok(!saved.sourceIDs.includes(notice.id) && !saved.sourceIDs.includes(steer.id))
})

for (const mode of ["AUTO_SESSION", "AUTO_PER_TURN"] as const) test(`${mode} can summarize through the last closed answer without taking a synthetic input before a steer`, async t => {
  const { data, auto } = await setup(t, mode)
  const { native, canonical, input } = steeredRequest(data)
  await auto.beforeRequest(data.messages, input)
  const policy = readPolicy(data.session)
  assert.equal(policy.operations.length, 1)
  assert.equal(policy.operations[0].checkpoint, undefined)
  assert.deepEqual(policy.operations[0].sourceIDs, activeMessages(data.messages).slice(0, -2).map(message => message.info.id))
  const selected = data.calls[0].text.split("SELECTED SOURCE — summarize only this section:")[1]
  assert.match(selected, /ANSWER_2/)
  assert.doesNotMatch(selected, /ACTIVE_CHILD_REPORT|ACTIVE_STEER/)
  const projected = projectRequest(native, data.messages, canonical, policy)
  assert.deepEqual(projected.slice(-2), canonical.slice(-2))
  assert.doesNotMatch(JSON.stringify(projected), /QUESTION_2/)
})

for (const mode of ["AUTO_PER_TURN", "AUTO_SESSION"] as const) test(`${mode} reduces only older history and resumes automatically`, async (t) => {
  const { data, auto } = await setup(t, mode)
  const last = structuredClone(data.messages.slice(-2))
  await auto.beforeRequest(data.messages)
  const policy = readPolicy(data.session)
  assert.equal(policy.operations.length, 1)
  assert.deepEqual(policy.operations[0].sourceIDs, data.messages.slice(0, -2).map(message => message.info.id))
  assert.ok(policy.operations.every((op) => !op.sourceIDs.includes(last[0].info.id)))
  assert.deepEqual(data.messages.slice(-2), last)
  assert.equal((await auto.state(data.session.id)).pause, undefined)
  assert.equal(data.jobs, data.removed.length)
})

test("non-reducing results try the qualifying USER range and one prefix fallback, then fail without a manual gate", async (t) => {
  const { data, auto } = await setup(t, "AUTO_PER_TURN")
  data.responses = Array(4).fill("padding ".repeat(30000))
  await assert.rejects(auto.beforeRequest(data.messages), /Last resort has no eligible prefix/)
  assert.equal(data.calls.length, 4)
  assert.equal(data.jobs, 2)
  assert.equal(readPolicy(data.session).operations.length, 0)
  assert.equal((await auto.state(data.session.id)).pause, undefined)
  assert.equal(data.jobs, data.removed.length)
})

test("saving strategy does not run it; explicit Run does, and stale metadata never authorizes writes", async (t) => {
  const { data, auto } = await setup(t)
  const waiting = auto.beforeRequest(data.messages)
  await until(async () => !!(await auto.state(data.session.id)).pause)
  const pause = (await auto.state(data.session.id)).pause!
  await auto.command(data.session.id, { action: "strategy", strategy: "AUTO_SESSION" })
  assert.equal(data.calls.length, 0)
  await auto.command(data.session.id, { action: "run", pauseID: pause.id })
  await waiting
  assert.equal((await auto.state(data.session.id)).strategy, "AUTO_SESSION")
  data.session.metadata![AUTO_KEY] = { strategy: "MANUAL", pause }
  assert.equal((await auto.state(data.session.id)).pause, undefined)
  await assert.rejects(auto.command(data.session.id, { action: "resume", pauseID: pause.id }), /no longer active/)
  await assert.rejects(auto.commit(data.session.id, data.session.metadata!, { revision: readPolicy(data.session).revision, fingerprint: historyHash(data.messages) }), /no live suspension/)
})

for (const action of ["strategy", "run", "resume"] as const) {
  for (const stage of ["session read", "native write"] as const) test(`cancelled ${action} during ${stage} leaves the manual suspension usable`, async t => {
    const { data, auto, host } = await setup(t)
    const sessionID = data.session.id
    let fits = false
    const waiting = auto.beforeRequest(data.messages, {
      model: { providerID: data.model.providerID, modelID: data.model.id },
      protectedIDs: [data.messages.at(-2)!.info.id],
      estimate: () => fits ? 1 : 50000,
    }).catch(error => error)
    const session = host.session, update = host.update
    try {
      await until(() => !!auto.observe(data.session).pause)
      const pauseID = auto.observe(data.session).pause!.id
      if (action === "run") await auto.command(sessionID, { action: "strategy", strategy: "AUTO_SESSION" })
      const before = structuredClone(data.session.metadata)
      fits = action === "resume"
      let cancelled = false
      if (stage === "session read") host.session = async id => { cancelled = true; return session(id) }
      host.update = async (...args) => {
        if (stage === "native write") cancelled = true
        args[3]?.()
        await update(...args)
      }
      const command = action === "strategy" ? { action, strategy: "AUTO_SESSION" as const } : { action, pauseID }
      await assert.rejects(auto.command(sessionID, command, () => {
        if (cancelled) throw new Error("Client disconnected")
      }), /Client disconnected/)
      assert.deepEqual(data.session.metadata, before)
      assert.equal(auto.observe(data.session).pause?.phase, "manual")
      assert.equal(data.jobs, 0)
      host.session = session
      host.update = update
      fits = true
      await auto.command(sessionID, { action: "resume", pauseID })
      assert.equal(await waiting, undefined)
    } finally {
      host.session = session
      host.update = update
      auto.cancel(sessionID)
      await waiting
    }
  })
}

test("a commit queued behind pause publication cannot become an idle edit after Stop", async t => {
  const { data, auto, host } = await setup(t)
  const sessionID = data.session.id
  const entered = deferred(), release = deferred()
  const update = host.update
  host.update = async (...args) => {
    if (!args[1][KEY]) { entered.resolve(); await release.promise }
    args[3]?.()
    await update(...args)
  }
  const waiting = auto.beforeRequest(data.messages).catch(error => error)
  try {
    await entered.promise
    const policy = readPolicy(data.session)
    const active = project(data.messages, policy).at(-1)!
    const next = append(policy, operation("delete", [active]))
    const pending = auto.commit(sessionID, { [KEY]: next }, { revision: policy.revision, fingerprint: historyHash(data.messages) })
    data.idle = true
    auto.cancel(sessionID)
    release.resolve()
    await assert.rejects(pending, /suspension changed|stopped|no longer active/i)
    assert.match(String(await waiting), /stopped/)
    assert.deepEqual(readPolicy(data.session), policy)
  } finally { release.resolve(); auto.cancel(sessionID); await waiting }
})

test("external source changes block resume; explicit abort cancels the gate without a user message", async (t) => {
  const { data, auto } = await setup(t)
  const waiting = auto.beforeRequest(data.messages).catch((error: Error) => error)
  await until(async () => !!(await auto.state(data.session.id)).pause)
  const pause = (await auto.state(data.session.id)).pause!
  data.messages[0].parts = []
  await assert.rejects(auto.command(data.session.id, { action: "resume", pauseID: pause.id }), /source changed/)
  await auto.command(data.session.id, { action: "abort", pauseID: pause.id })
  assert.ok(await waiting instanceof Error)
  assert.deepEqual(data.aborted, [data.session.id])
})

test("helpers are excluded from the main-session input gate", async (t) => {
  const { data, auto } = await setup(t)
  for (const message of data.messages) message.info.agent = "context-manager-summarizer"
  await auto.beforeRequest(data.messages)
  assert.equal((await auto.state(data.session.id)).pause, undefined)
  assert.equal(turns(data.messages).length, 3)
})

test("checked metadata writes preserve large Unicode summaries", async (t) => {
  const text = "🧭漢字 café ".repeat(30000)
  const { data, auto } = await setup(t)
  data.idle = true
  const policy = readPolicy(data.session)
  const op = { ...operation("compact", [turns(data.messages)[0]], undefined), summary: text }
  await auto.commit(data.session.id, { [KEY]: append(policy, op) }, { revision: policy.revision, fingerprint: historyHash(data.messages) })
  assert.equal(readPolicy(data.session).operations[0].summary, text)
})

test("exactly at threshold does not pause; unknown or stale owner state grants no maintenance", async (t) => {
  const { host, data, auto, store } = await setup(t)
  const other = new Autocompaction(host, settings({ autocompaction: { headroom: 168000 - contentTokens(data.messages) } }), store)
  await other.beforeRequest(data.messages)
  assert.equal((await other.state(data.session.id)).pause, undefined)
  const waiting = auto.beforeRequest(data.messages).catch(() => {})
  await until(async () => !!(await auto.state(data.session.id)).pause)
  data.messages[0].parts = []
  assert.equal((await auto.state(data.session.id)).pause?.phase, "invalid")
  auto.cancel(data.session.id)
  await waiting
})

test("native revert and new pruning modes cannot bypass protected-turn suspension guards", async (t) => {
  const { data, auto, maintenance } = await setup(t)
  const rule = (await maintenance.load()).pruneRule
  data.session.metadata![KEY] = append(readPolicy(data.session), operation("tool-prune", [turns(data.messages)[2]], rule))
  const waiting = auto.beforeRequest(data.messages).catch(() => {})
  await until(async () => !!(await auto.state(data.session.id)).pause)
  for (const options of [{ reasoning: true }, { reasoning: true, tools: "all" as const }, { reasoning: true, tools: "delete" as const }])
    await assert.rejects(maintenance.prune(turns(data.messages)[2].sourceIDs, options), /protected/)
  data.session.revert = { messageID: data.messages[4].info.id }
  assert.equal((await auto.state(data.session.id)).pause?.phase, "invalid")
  auto.cancel(data.session.id)
  await waiting
})

test("checked control writes reject cursor rewinds and new unprune operations", async (t) => {
  const { data, auto } = await setup(t)
  data.idle = true
  const before = append(readPolicy(data.session), operation("tool-prune", [turns(data.messages)[0]], pruneRule()))
  data.session.metadata![KEY] = before
  const expected = { revision: before.revision, fingerprint: historyHash(data.messages) }
  const rewind = { ...before, revision: before.revision + 1, cursor: before.operations.length - 1 }
  await assert.rejects(auto.commit(data.session.id, { ...data.session.metadata, [KEY]: rewind }, expected), /cursor|revision/)
  const unprune = { ...before, revision: before.revision + 1, operations: [...before.operations, { ...before.operations[0], id: "invalid", mode: "unprune" }] }
  await assert.rejects(auto.commit(data.session.id, { ...data.session.metadata, [KEY]: unprune }, expected), /mode/)
  const forgedEnds = { ...append(before, operation("prune-reason", [turns(data.messages)[1]])), turnEnds: [data.messages[0].info.id] }
  await assert.rejects(auto.commit(data.session.id, { ...data.session.metadata, [KEY]: forgedEnds }, expected), /boundaries/)
  for (const provenance of [{ epoch: "forged" }, { sources: [{ id: data.messages[0].info.id, hash: "0".repeat(64), user: true, created: 0 }] }])
    await assert.rejects(auto.commit(data.session.id, { [KEY]: { ...append(before, operation("prune-reason", [turns(data.messages)[1]])), ...provenance } }, expected), /provenance/)
  assert.deepEqual(readPolicy(data.session), before)
})

test("cancelling an AUTO request rejects late output, cleans its helper, and never applies it", async (t) => {
  const { data, host, auto } = await setup(t, "AUTO_SESSION")
  let release!: () => void
  const barrier = new Promise<void>((resolve) => { release = resolve })
  const generate = host.generate
  host.generate = async (...args) => { await barrier; return generate(...args) }
  const waiting = auto.beforeRequest(data.messages).catch(() => {})
  await until(() => data.jobs === 1)
  auto.cancel(data.session.id)
  await waiting
  release()
  await until(() => data.removed.length === 1)
  assert.equal(readPolicy(data.session).operations.length, 0)
  assert.equal((await auto.state(data.session.id)).pause, undefined)
})

test("failed AUTO requests terminate without a manual inspector or applying a candidate", async (t) => {
  const { data, host, auto } = await setup(t, "AUTO_SESSION", 1000)
  host.generate = async () => { throw new Error("Synthetic provider failure") }
  await assert.rejects(auto.beforeRequest(data.messages), /Automatic context reduction failed: Synthetic provider failure/)
  assert.equal((await auto.state(data.session.id)).pause, undefined)
  assert.equal(readPolicy(data.session).operations.length, 0)
  assert.equal(data.jobs, data.removed.length)
})

for (const mode of ["AUTO_PER_TURN", "AUTO_SESSION"] as const) test(`${mode} last resort summarizes an active prefix and retains its exact tail`, async (t) => {
  const { data, auto } = await setup(t, mode, 1000)
  data.messages = [data.messages[0], ...data.messages.filter((message) => message.info.role === "assistant")]
  const original = structuredClone(data.messages)
  await auto.beforeRequest(data.messages)
  const policy = readPolicy(data.session)
  assert.equal(policy.version, POLICY_VERSION)
  assert.equal(policy.operations.length, 1)
  assert.equal(policy.operations[0].checkpoint, true)
  assert.ok(!policy.operations[0].sourceIDs.includes(original.at(-1)!.info.id))
  assert.deepEqual(data.messages, original)
  assert.equal((await auto.state(data.session.id)).pause, undefined)
  assert.equal(data.jobs, data.removed.length)
})

test("RPC-style commits cannot grant themselves last-resort authority", async (t) => {
  const { data, auto } = await setup(t)
  data.idle = true
  const policy = readPolicy(data.session)
  const op = { ...operation("compact", turns(data.messages)), checkpoint: true as const, summary: "Forged checkpoint" }
  await assert.rejects(auto.commit(data.session.id, { [KEY]: append(policy, op) }, { revision: policy.revision, fingerprint: historyHash(data.messages) }), /live automatic controller/)
  assert.equal(readPolicy(data.session).operations.length, 0)
})

test("cancelled last-resort helper cannot apply late output", async (t) => {
  const { data, host, auto } = await setup(t, "AUTO_PER_TURN", 1000)
  data.messages = [data.messages[0], ...data.messages.filter((message) => message.info.role === "assistant")]
  let release!: () => void
  const barrier = new Promise<void>((resolve) => { release = resolve })
  const generate = host.generate
  host.generate = async (...args) => { await barrier; return generate(...args) }
  const waiting = auto.beforeRequest(data.messages).catch((error: unknown) => error)
  await until(() => data.jobs === 1)
  auto.cancel(data.session.id)
  assert.ok(await waiting instanceof Error)
  release()
  await until(() => data.removed.length === 1)
  assert.equal(readPolicy(data.session).operations.length, 0)
})

test("Stop during last-resort helper cleanup discards the late candidate before recounting it", async t => {
  const { data, host, auto } = await setup(t, "AUTO_SESSION", 1000)
  data.messages = [data.messages[0], ...data.messages.filter(message => message.info.role === "assistant")]
  const held = deferred()
  const remove = host.remove
  let removing = false, candidates = 0
  host.remove = async id => { removing = true; await held.promise; await remove(id) }
  const waiting = auto.beforeRequest(data.messages, {
    model: { providerID: data.model.providerID, modelID: data.model.id },
    protectedIDs: data.messages.map(message => message.info.id),
    estimate: policy => {
      if (policy.operations.length) candidates++
      return policy.operations.length ? 1 : 50000
    },
  }).catch(error => error)
  try {
    await until(() => removing)
    auto.cancel(data.session.id)
    held.resolve()
    assert.match(String(await waiting), /stopped/)
    await until(() => data.removed.length === 1)
    assert.equal(candidates, 0)
    assert.equal(readPolicy(data.session).revision, 0)
    assert.equal(auto.observe(data.session).pause, undefined)
  } finally { held.resolve(); auto.cancel(data.session.id) }
})

test("last-resort snapshot drift prevents application and ends AUTO without a manual gate", async (t) => {
  const { data, host, auto } = await setup(t, "AUTO_SESSION", 1000)
  data.messages = [data.messages[0], ...data.messages.filter((message) => message.info.role === "assistant")]
  const generate = host.generate
  host.generate = async (...args) => { const answer = await generate(...args); data.messages[0].parts = []; return answer }
  await assert.rejects(auto.beforeRequest(data.messages), /source changed/)
  assert.equal(readPolicy(data.session).operations.length, 0)
  assert.equal((await auto.state(data.session.id)).pause, undefined)
  assert.equal(data.jobs, data.removed.length)
})

test("Stop while preparing a suspension cannot publish an orphaned live gate", async (t) => {
  const { data, host, auto } = await setup(t)
  let release!: () => void
  const barrier = new Promise<void>((resolve) => { release = resolve })
  let reading = false
  const messages = host.messages
  host.messages = async (id) => { reading = true; await barrier; return messages(id) }
  const pending = auto.beforeRequest(data.messages).catch((error: unknown) => error)
  await until(() => reading)
  data.idle = true
  auto.cancel(data.session.id)
  release()
  const result = await pending
  assert.ok(result instanceof Error)
  assert.match(result.message, /stopped before context suspension/)
  assert.equal((await auto.state(data.session.id)).pause, undefined)
  assert.equal(data.jobs, 0)
})

test("idle during the history read still prevents acquisition if the Stop event has not arrived", async t => {
  const { data, host, auto } = await setup(t, "AUTO_SESSION")
  const messages = host.messages
  host.messages = async id => { data.idle = true; return messages(id) }
  await assert.rejects(auto.beforeRequest(data.messages), /stopped before context suspension/)
  assert.equal(auto.observe(data.session).pause, undefined)
  assert.equal(data.jobs, 0)
})

test("a delayed terminal event during the first native read is checked against that request's busy time", async t => {
  const { auto, data } = await setup(t)
  const id = data.session.id
  const owner = auto.beginRequest(id)
  auto.cancel(id, 199)
  owner.check() // The native read checks ownership before handing its timestamp to the hook.
  owner.busySince = 200
  owner.check()
  assert.throws(() => auto.beginRequest(id), /already owns/)
  auto.cancel(id, 199)
  owner.check()
  auto.cancel(id, 200)
  assert.throws(owner.check, /stopped/)
  owner.release()
})

test("pending terminal events keep the newest Stop and fail closed if the busy timestamp is unavailable", async t => {
  const { auto, data } = await setup(t)
  for (const busySince of [200, undefined]) {
    const owner = auto.beginRequest(data.session.id)
    auto.cancel(data.session.id, 201)
    auto.cancel(data.session.id, 199)
    owner.busySince = busySince
    assert.throws(owner.check, /stopped/)
    owner.release()
  }
})

test("a timestamped Stop during the first read lets a successor claim ownership immediately", async t => {
  const { auto, data } = await setup(t)
  const old = auto.beginRequest(data.session.id)
  auto.cancel(data.session.id, 201)
  const next = auto.beginRequest(data.session.id)
  old.busySince = 202
  next.busySince = 202
  assert.throws(old.check, /stopped/)
  old.release()
  next.check()
  next.release()
})

test("Stop during the first preflight read revokes only the old hook even when the successor is already busy", async t => {
  const { data, host, auto } = await setup(t)
  const first = deferred(), next = deferred()
  const reads = [first, next]
  const session = host.session
  host.session = async id => { await reads.shift()?.promise; return session(id) }
  const old = auto.beforeRequest(data.messages).catch(error => error)
  auto.cancel(data.session.id)
  const successor = auto.beforeRequest(data.messages).catch(error => error)
  let stopped = false
  void old.then(() => { stopped = true })
  try {
    first.resolve()
    await until(() => stopped || !!auto.observe(data.session).pause)
    assert.equal(auto.observe(data.session).pause, undefined)
    assert.match(String(await old), /stopped before context suspension/)
    next.resolve()
    await until(() => !!auto.observe(data.session).pause)
    const pause = (await auto.state(data.session.id)).pause!
    assert.equal(pause.phase, "manual")
    await auto.command(data.session.id, { action: "abort", pauseID: pause.id })
    assert.match(String(await successor), /aborted/)
    assert.deepEqual(data.aborted, [data.session.id])
    assert.equal(data.jobs, 0)
  } finally {
    first.resolve()
    next.resolve()
    auto.cancel(data.session.id)
  }
})

test("a late cancelled publication and finalizer cannot block or clear a successor's notice", async t => {
  const { data, host, auto } = await setup(t)
  const held = deferred()
  const session = host.session
  const update = host.update
  const notices: unknown[] = []
  host.update = async (...args) => { notices.push(args[1][AUTO_KEY]); await update(...args) }
  let publishing = false
  host.session = async id => {
    const snapshot = await session(id)
    if (!publishing && auto.observe(data.session).pause) {
      publishing = true
      await held.promise
    }
    return snapshot
  }
  const old = auto.beforeRequest(data.messages).catch(error => error)
  await until(() => publishing)
  const oldID = auto.observe(data.session).pause!.id
  auto.cancel(data.session.id)
  let failed = false
  const successor = auto.beforeRequest(data.messages).catch(error => { failed = true; return error })
  try {
    await until(() => failed || !!auto.observe(data.session).pause)
    const pause = auto.observe(data.session).pause
    assert.ok(pause)
    assert.notEqual(pause.id, oldID)
    held.resolve()
    assert.match(String(await old), /stopped/)
    assert.equal(auto.observe(data.session).pause?.id, pause.id)
    assert.deepEqual(notices, [{ strategy: "MANUAL", pause }])
    assert.deepEqual(data.session.metadata![AUTO_KEY], { strategy: "MANUAL", pause })
    await assert.rejects(auto.command(data.session.id, { action: "abort", pauseID: oldID }), /no longer active/)
    assert.deepEqual(data.aborted, [])
    auto.cancel(data.session.id)
    assert.match(String(await successor), /stopped/)
    assert.deepEqual(data.session.metadata![AUTO_KEY], { strategy: "MANUAL" })
  } finally {
    held.resolve()
    auto.cancel(data.session.id)
  }
})

test("the local estimate path accepts an active-only view and owns the complete native fingerprint", async t => {
  const { data, auto } = await setup(t, "AUTO_SESSION")
  const { session, native } = nativeFixture()
  const idle = native.find(message => message.type === "idle")!
  data.messages.splice(2, 0, ...transcriptView({ ...session, id: data.session.id }, [idle]))
  await auto.beforeRequest(activeMessages(data.messages))
  assert.equal(readPolicy(data.session).operations.length, 1)
  assert.equal(auto.observe(data.session).pause, undefined)
})

test("acquisition compares the full hook snapshot before publishing or starting AUTO, even with no Stop event", async t => {
  const { data, host, auto } = await setup(t, "AUTO_SESSION")
  const { input } = steeredRequest(data)
  let writes = 0
  const update = host.update
  host.update = async (...args) => { writes++; return update(...args) }
  const pending = auto.beforeRequest(data.messages, input)
  data.messages[0].parts = []
  await assert.rejects(pending, /source changed/)
  assert.equal(writes, 0)
  assert.equal(data.jobs, 0)
  assert.equal(auto.observe(data.session).pause, undefined)
})

for (const change of ["Stop", "late input"] as const) test(`${change} in the native adapter's final read prevents initial pause publication`, async t => {
  const { data, host, auto } = await setup(t, "AUTO_SESSION")
  const { session, native, input } = steeredRequest(data)
  const mock = mockContext()
  mock.sessions.set(session.id, { ...session, metadata: { [AUTO_KEY]: { strategy: strategy(data.session) } } })
  mock.messages.set(session.id, native)
  const adapter = pluginHost(mock.context)
  t.after(() => adapter.close())
  host.session = adapter.host.session
  host.messages = adapter.host.messages
  host.update = adapter.host.update
  const context = mock.context.session.context
  mock.context.session.context = async request => {
    if (auto.observe(data.session).pause) {
      if (change === "Stop") auto.cancel(session.id)
      else native.push({ id: "msg_late", type: "synthetic", text: "Late input", time: { created: 33 } })
    }
    return context(request)
  }
  const update = t.mock.method(mock.context.session, "update")
  await assert.rejects(auto.beforeRequest(data.messages, input), change === "Stop" ? /stopped/ : /changed/)
  assert.equal(update.mock.callCount(), 0)
  assert.equal(data.jobs, 0)
  assert.equal(auto.observe(data.session).pause, undefined)
})

test("oversized synthetic-only context cannot bypass the pre-request budget guard", async (t) => {
  const { data, auto } = await setup(t)
  await assert.rejects(auto.beforeRequest(data.messages.filter((message) => message.info.role !== "user"), {
    model: { providerID: "test", modelID: "model" }, protectedIDs: [], estimate: () => 200000,
  }), /no USER turn/)
  assert.equal((await auto.state(data.session.id)).pause, undefined)
  assert.equal(data.jobs, 0)
})
