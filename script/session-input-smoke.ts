import assert from "node:assert/strict"
import { writeFile } from "node:fs/promises"
import type { ModelRef } from "@opencode/client"
import { inputBudget } from "../src/auto-state.ts"
import { remoteHost } from "../src/control.ts"
import { Controller } from "../src/controller.ts"
import { atLeast26 } from "../src/host-version.ts"
import { applySummary } from "../test/fixtures.ts"
import { fixture } from "./host-fixture.ts"

const test = await fixture(process.argv[2], process.argv[3])
const location = { directory: test.project }
const legacy = !atLeast26(test.hostVersion, 7)
const persistent = { providerID: legacy ? "openai" : "loopback", id: "capped", variant: "persistent" }
const checks: string[] = []
let passed = false

async function open(title: string, model: ModelRef) {
  const { id: sessionID } = await test.client.session.create({ location, title, model })
  const remote = remoteHost(test.client, sessionID)
  const inspector = new Controller(remote.host, sessionID, (await remote.load()).settings, remote.artifacts)
  const target = { sessionID }
  const history = () => test.client.session.context(target)
  const wait = async () => {
    await test.client.experimental.session.wait(target, { signal: AbortSignal.timeout(45000) })
    assert.equal((await test.client.session.get(target)).outcome, "succeeded")
  }
  const calls = () => test.calls.filter(call => call.scope.sessionID === sessionID)
  const close = async () => { await inspector.dispose(); await remote.close() }
  return { target, inspector, history, wait, calls, close }
}

async function automation() {
  const { target, inspector, history, wait, calls, close } = await open("Scheduled handoff", { providerID: "fixture", id: "fixture" })
  try {
    const task = async (text: string) => {
      await test.client.session.synthetic({ ...target, text, delivery: "steer", metadata: { source: "automation" } })
      await wait()
    }
    test.usage((_, scope) => scope.sessionID === target.sessionID ? { input: 166500, output: 100 } : undefined)
    await task("AUTOMATION_ORIGINAL" + " x".repeat(15000))
    const first = await inspector.load()
    assert.equal(first.blocks.length, 1)
    assert.equal(first.blocks[0].messages[0].info.role, "user")
    test.usage(() => undefined)
    await task("AUTOMATION_ACTIVE")
    const reduced = await inspector.load()
    assert.deepEqual(reduced.blocks.map(block => block.kind), ["compact", "turn"])
    assert.deepEqual(reduced.policy.operations.map(op => op.sourceIDs), [first.blocks[0].sourceIDs])
    assert.equal(calls().length, 2)
    const wire = JSON.stringify(calls()[1].wire.messages)
    assert.match(wire, /Retained selected facts/)
    assert.match(wire, /AUTOMATION_ACTIVE/)
    assert.doesNotMatch(wire, /AUTOMATION_ORIGINAL/)
    const stored = await history()
    await inspector.restoreRanges([reduced.blocks[0].sourceIDs])
    await test.client.session.generate({ ...target, prompt: "Check restored automation" })
    assert.match(JSON.stringify(calls().at(-1)!.wire.messages), /AUTOMATION_ORIGINAL/)
    assert.deepEqual(await history(), stored)
    checks.push("AUTO reduces the first scheduled task, protects the next task and restores both without rewriting history")
  } finally { await close() }
}

async function goals() {
  const { target, inspector, history, wait, calls, close } = await open("Goals", { providerID: "fixture", id: "fixture" })
  try {
    let reviews = 0
    test.respond(wire => {
      if (!JSON.stringify(wire.messages.at(-1)).includes("reviewer for the session")) return
      return ++reviews === 1
        ? '{"verdict":"continue","reason":"One more check","next_step":"VERIFY_GOAL"}'
        : '{"verdict":"done","reason":"Verified"}'
    })
    await test.client.session.command({ ...target, name: "goal", text: "FIRST_GOAL_OBJECTIVE" })
    await wait()
    const first = await inspector.load()
    assert.equal(first.blocks.length, 1)
    const [block] = first.blocks
    assert.equal(block.messages[0].info.role, "user")
    assert.equal(block.messages[0].info.kind, "synthetic")
    assert.equal(block.closed, true)
    assert.equal(reviews, 2)
    assert.match(JSON.stringify(block.messages), /VERIFY_GOAL/)
    await applySummary(inspector, await inspector.summarize("brief", block.sourceIDs, undefined, first, "total"))
    const start = calls().length
    await test.client.session.command({ ...target, name: "goal", text: "SECOND_GOAL_OBJECTIVE" })
    await wait()
    assert.equal(reviews, 3)
    const next = calls().slice(start)
    assert.equal(next.length, 2)
    for (const { wire } of next) {
      const text = JSON.stringify(wire.messages)
      assert.match(text, /SECOND_GOAL_OBJECTIVE/)
      assert.match(text, /Retained selected facts/)
      assert.doesNotMatch(text, /FIRST_GOAL_OBJECTIVE|VERIFY_GOAL/)
    }
    const stored = await history()
    await inspector.restoreRanges([block.sourceIDs])
    await test.client.session.generate({ ...target, prompt: "Check restored goal" })
    assert.match(JSON.stringify(calls().at(-1)!.wire.messages), /FIRST_GOAL_OBJECTIVE[\s\S]*VERIFY_GOAL[\s\S]*SECOND_GOAL_OBJECTIVE/)
    assert.deepEqual(await history(), stored)
    checks.push("goal kickoffs start tasks, reviewer continuations stay inside them, both primary and reviewer see edits, exact restoration")
  } finally { test.respond(() => undefined); await close() }
}

async function reminders() {
  const { target, inspector, history, wait, calls, close } = await open("Persistent steps", persistent)
  try {
    const capped = (await inspector.load()).models.find(model => model.providerID === persistent.providerID && model.id === persistent.id)!
    assert.equal(capped.limit.context, 432000)
    assert.equal(inputBudget(capped, 2000).threshold, 430000)
    await test.client.session.prompt({ ...target, text: "PERSISTENT_ORIGINAL" })
    await wait()
    const initial = await history()
    const reminders = initial.filter(message => message.type === "synthetic" && message.metadata?.["openai.persistent-reminder"])
    assert.ok(reminders.length >= 2)
    const first = await inspector.load()
    assert.equal(first.blocks.length, 1)
    assert.ok(reminders.every(message => !first.blocks[0].sourceIDs.includes(message.id)))
    assert.deepEqual(first.runtime?.limits, { inputLimit: 432000, threshold: 430000, derived: false })
    assert.ok(first.runtime?.system?.some(text => text.includes("<current_time_reminder>")))
    assert.equal(calls()[0].wire.reasoning_effort, "disabled")
    assert.match(JSON.stringify(calls()[0].wire.messages), /<persistent_mode>/)

    const ids = first.blocks[0].sourceIDs
    const requested = { providerID: persistent.providerID, modelID: persistent.id, variant: persistent.variant }
    const draft = await inspector.summarize("brief", ids, undefined, first, "total")
    assert.deepEqual(draft.model, { ...requested, variant: "default" })
    const job = await test.client.session.get({ sessionID: draft.jobID })
    assert.ok(job.time.archived)
    assert.equal(job.model?.variant, "default")
    const helperCalls = test.calls.filter(call => call.scope.sessionID === draft.jobID)
    assert.equal(helperCalls.length, 1)
    assert.equal(helperCalls[0].wire.model, persistent.id)
    assert.equal(helperCalls[0].wire.reasoning_effort, undefined)
    assert.doesNotMatch(JSON.stringify(helperCalls[0].wire.messages), /persistent_mode|current_time_reminder|task deadline/)

    // The server must also reject direct RPC calls that bypass the picker and controller.
    const before = test.calls.length
    await assert.rejects(inspector.host.generate(draft.jobID, requested, "UNSAFE_REVIEW"), /Persistent/)
    await inspector.discard()
    await assert.rejects(inspector.summarize("brief", ids, requested), /Persistent/)
    assert.equal(test.calls.length, before)
    assert.deepEqual((await test.client.session.get(target)).model, persistent)
    assert.deepEqual(await history(), initial)
    checks.push(`${persistent.providerID} Persistent stays on the main session; inherited helpers use default and explicit requests never dispatch`)

    await inspector.deleteRanges([ids])
    await test.client.session.generate({
      ...target, prompt: "TRANSIENT_QUERY", files: [{ name: "note.txt", uri: "data:text/plain,TRANSIENT_ATTACHMENT" }],
    })
    const wire = JSON.stringify(calls().at(-1)!.wire.messages)
    assert.match(wire, /TRANSIENT_ATTACHMENT/)
    assert.match(wire, /TRANSIENT_QUERY/)
    assert.doesNotMatch(wire, /PERSISTENT_ORIGINAL/)
    const clocks = () => calls().map(call => call.wire.messages.filter(message => JSON.stringify(message.content).includes("current_time_reminder")))
    const [original, projected] = clocks()
    assert.equal(original.length, 1)
    assert.deepEqual(projected, original, "The provider's wrapped chronological instructions must be unchanged")
    assert.deepEqual(await history(), initial)
    await inspector.restoreRanges([ids])
    await test.client.session.switchModel({ ...target, model: { ...persistent, variant: "high" } })
    await test.client.session.prompt({ ...target, text: "PERSISTENT_NEXT" })
    await wait()
    assert.equal(calls().at(-1)!.wire.reasoning_effort, "high")
    const restored = JSON.stringify(calls().at(-1)!.wire.messages)
    assert.match(restored, /PERSISTENT_ORIGINAL/)
    assert.match(restored, /previous reasoning budget and deadline no longer apply/)
    assert.doesNotMatch(restored, /TRANSIENT_ATTACHMENT|TRANSIENT_QUERY/)
    const next = await inspector.load()
    assert.equal(next.blocks.length, 2)
    assert.equal(inspector.defaultModel(next)?.variant, "high")
    checks.push("catalog cap, real persistent step reminders, transient file generation, deletion, restoration and switch-off")
  } finally { await close() }
}

try {
  if (atLeast26(test.hostVersion, 0)) {
    // Before 2.6.7, the OpenAI plugin alone synced the mode. Route its
    // provider ID to the same private Chat fixture on those hosts.
    if (legacy) test.config.plugins.splice(1, 0, "opencode.provider.openai")
    test.config.plugins.splice(1, 0, "opencode.provider.openai.persistent-reminders")
    const plugins = test.config.plugins.map(entry => typeof entry === "string" ? entry : { ...entry, options: { ...entry.options, summarizer: {} } })
    // Explicit provider config is applied after built-in catalog transforms.
    // Supply their resulting shape: capped context with a larger input limit.
    const provider = test.config.providers.fixture
    const capped = {
      ...provider.models.fixture,
      limit: { context: 432000, input: 900000, output: 32000 },
      variants: [...provider.models.fixture.variants, { id: "persistent", settings: { reasoningEffort: "disabled" } }],
    }
    const providers = { ...test.config.providers, [persistent.providerID]: { ...provider, models: { capped } } }
    await writeFile(test.configPath, JSON.stringify({ ...test.config, plugins, providers }))
    await test.restart()
    await test.waitForPlugin("opencode.provider.openai.persistent-reminders")
    await reminders()
    await goals()
  }
  await automation()
  passed = true
} finally {
  await test.close({ passed, checks })
  console.log(JSON.stringify({ root: test.root, passed, checks: checks.length }))
}
