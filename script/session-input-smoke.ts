import assert from "node:assert/strict"
import { writeFile } from "node:fs/promises"
import { inputBudget } from "../src/auto-state.ts"
import { remoteHost } from "../src/control.ts"
import { Controller } from "../src/controller.ts"
import { fixture } from "./host-fixture.ts"

const test = await fixture(process.argv[2], process.argv[3])
const location = { directory: test.project }
const checks: string[] = []
let passed = false

async function open(title: string, id: string) {
  const { id: sessionID } = await test.client.session.create({ location, title, model: { providerID: "fixture", id } })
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
  const { target, inspector, history, wait, calls, close } = await open("Scheduled handoff", "fixture")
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

async function reminders() {
  const { target, inspector, history, wait, calls, close } = await open("Persistent steps", "capped")
  try {
    const capped = (await inspector.load()).models.find(model => model.id === "capped")!
    assert.equal(capped.limit.context, 432000)
    assert.equal(inputBudget(capped, 2000).threshold, 430000)
    // Enable the real built-in step hook on the loopback model via its session
    // instruction. The external OpenAI and Claude providers stay disabled.
    const entry = { ...target, key: "openai.persistent-mode" }
    await test.client.experimental.session.instructions.entry.put({ ...entry, value: "Use synthetic reminders" })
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
    await inspector.deleteRanges([first.blocks[0].sourceIDs])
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
    await inspector.restoreRanges([first.blocks[0].sourceIDs])
    await test.client.experimental.session.instructions.entry.remove(entry)
    await test.client.session.prompt({ ...target, text: "PERSISTENT_NEXT" })
    await wait()
    const restored = JSON.stringify(calls().at(-1)!.wire.messages)
    assert.match(restored, /PERSISTENT_ORIGINAL/)
    assert.match(restored, /previous reasoning budget and deadline no longer apply/)
    assert.doesNotMatch(restored, /TRANSIENT_ATTACHMENT|TRANSIENT_QUERY/)
    assert.equal((await inspector.load()).blocks.length, 2)
    checks.push("catalog cap, real persistent step reminders, transient file generation, deletion, restoration and switch-off")
  } finally { await close() }
}

try {
  if (!/^2\.[45]\./.test(test.hostVersion)) {
    test.config.plugins.splice(1, 0, "opencode.provider.openai.persistent-reminders")
    // Explicit provider config is applied after built-in catalog transforms.
    // Supply their resulting shape: capped context with a larger input limit.
    Object.assign(test.config.providers.fixture.models, {
      capped: { ...test.config.providers.fixture.models.fixture, limit: { context: 432000, input: 900000, output: 32000 } },
    })
    await writeFile(test.configPath, JSON.stringify(test.config))
    await test.restart()
    await reminders()
  }
  await automation()
  passed = true
} finally {
  await test.close({ passed, checks })
  console.log(JSON.stringify({ root: test.root, passed, checks: checks.length }))
}
