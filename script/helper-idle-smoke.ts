import assert from "node:assert/strict"
import path from "node:path"
import { writeFile } from "node:fs/promises"
import { fixture } from "./host-fixture.ts"
import { remoteHost } from "../src/control.ts"
import { hash } from "../src/fingerprint.ts"
import { AGENT, EDIT_AGENT } from "../src/config.ts"
import { atLeast26 } from "../src/host-version.ts"

const test = await fixture(process.argv[2], process.argv[3])
const checks: string[] = []
let passed = false
try {
  test.config.plugins.push(path.join(test.repo, "test/idle-fixture"))
  await writeFile(test.configPath, JSON.stringify(test.config))
  await test.restart()
  const parent = await test.client.session.create({ location: { directory: test.project }, model: { providerID: "fixture", id: "fixture" } })
  const remote = remoteHost(test.client, parent.id)
  await remote.load()
  const parentBefore = hash((await test.client.session.get({ sessionID: parent.id })).metadata)
  const historyBefore = await test.client.session.context({ sessionID: parent.id })
  const retryJob = await remote.host.createJob("summary", parent.id, "manual")
  let retries = 0
  test.respond(() => ++retries === 1
    ? { error: { status: 429, message: "Temporary rate limit", code: "rate_limit_exceeded" } }
    : "Recovered draft")
  assert.equal(await remote.host.generate(retryJob, { providerID: "fixture", modelID: "fixture" }, "Retry fixture"), "Recovered draft")
  assert.equal(retries, 2)
  await remote.host.remove(retryJob)
  test.respond(() => undefined)
  checks.push("a pre-output provider retry completes the same admitted prompt")
  for (const purpose of ["summary", "edit"] as const) {
    const job = await remote.host.createJob(purpose, parent.id, "manual")
    const session = await test.client.session.get({ sessionID: job })
    assert.equal(session.parentID, undefined)
    assert.equal(session.agent, purpose === "edit" ? EDIT_AGENT : AGENT)
    assert.equal(session.metadata?.context_manager_job, true)
    assert.equal(session.metadata?.context_manager_edit, purpose === "edit")
    await test.client.session.update({ sessionID: job, metadata: { ...session.metadata, fixture_idle_input: true } })
    const before = test.requests.length
    await assert.rejects(remote.host.generate(job, { providerID: "fixture", modelID: "fixture" }, "Produce only the requested replacement", purpose), /another input/)
    assert.equal(test.requests.length, before + 1)
    const history = await test.client.session.context({ sessionID: job })
    assert.equal(history.filter(message => message.type === "synthetic" && message.text === "UNRELATED_IDLE_HOOK_INPUT").length, 1)
    assert.equal(history.filter(message => message.type === "assistant" && message.finish === "stop").length, 1)
    assert.ok(await remote.host.generate(job, { providerID: "fixture", modelID: "fixture" }, "Fresh independent request", purpose))
    assert.deepEqual(test.calls.slice(before).map(call => call.scope), Array(2).fill({ sessionID: job }))
    if (atLeast26(test.hostVersion, 5)) {
      // Alternating stops and length limits can reset both native retry caps.
      // Bound the synthetic provider even if the guard regresses.
      let dispatched = 0
      test.respond(() => ++dispatched > 4 ? "Too late" : dispatched % 2
        ? { text: " ", finish: "stop" }
        : { text: "Unusable partial answer", finish: "length" })
      await assert.rejects(remote.host.generate(job, { providerID: "fixture", modelID: "fixture" }, "Empty response test", purpose), /empty result/)
      assert.equal(dispatched, 1)
      test.respond(() => undefined)
      checks.push(`${purpose} stops empty-response continuation before a second provider call`)
    }
    await remote.host.remove(job)
    await assert.rejects(test.client.session.get({ sessionID: job }), /not found/i)
    assert.deepEqual(await test.client.session.context({ sessionID: parent.id }), historyBefore)
    assert.equal(hash((await test.client.session.get({ sessionID: parent.id })).metadata), parentBefore)
    checks.push(`${purpose} vetoes the idle-hook follow-up before dispatch, accepts a fresh prompt and leaves parent unchanged`)
  }
  assert.ok(!test.calls.some(call => call.scope.sessionID === parent.id))
  if (atLeast26(test.hostVersion, 5)) {
    let attempts = 0
    test.respond(() => ++attempts === 1 ? { text: " ", finish: "stop" } : "Recovered")
    await test.client.session.prompt({ sessionID: parent.id, text: "Normal main request" })
    await test.client.experimental.session.wait({ sessionID: parent.id }, { signal: AbortSignal.timeout(45000) })
    assert.equal(attempts, 2)
    assert.equal((await test.client.session.get({ sessionID: parent.id })).outcome, "succeeded")
    checks.push("ordinary primary requests retain Core's empty-response recovery")
  }
  await remote.close()
  passed = true
} finally {
  await test.close({ passed, checks })
  console.log(JSON.stringify({ root: test.root, passed, checks: checks.length }))
}
