import assert from "node:assert/strict"
import { writeFile } from "node:fs/promises"
import path from "node:path"
import { remoteHost } from "../src/control.ts"
import { Controller } from "../src/controller.ts"
import { VERSION } from "../src/config.ts"
import { fixture } from "./host-fixture.ts"

const test = await fixture(process.argv[2])
const checks: string[] = []
let passed = false
try {
  const location = { directory: test.project }
  const models = test.config.providers.fixture.models
  Object.assign(models, { "router-listed": models.fixture, "router-hidden": models.fixture, "hidden-small": models.fixture })
  test.config.plugins.push(path.join(test.repo, "test/routed-model-fixture"))
  await writeFile(test.configPath, JSON.stringify(test.config))
  await test.restart()
  const listed = (await test.client.model.list({ location })).data.filter(model => model.providerID === "fixture")
  assert.equal(listed.find(model => model.id === "router-listed")?.limit.input, 168000)
  assert.equal(listed.find(model => model.id === "router-hidden")?.limit.input, 168000)
  assert.equal(listed.find(model => model.id === "small")?.limit.input, 12000)
  assert.ok(!listed.some(model => model.id === "hidden-small"))

  for (const hidden of [false, true]) for (const oversized of [false, true]) {
    const selected = hidden ? "router-hidden" : "router-listed"
    const actual = hidden ? "hidden-small" : "small"
    const session = await test.client.session.create({ title: `Routed budget ${selected}`, location, model: { providerID: "fixture", id: selected } })
    const target = { sessionID: session.id }
    const remote = remoteHost(test.client, session.id)
    try {
      assert.equal((await remote.load()).version, VERSION)
      await remote.host.auto!.command(session.id, { action: "strategy", strategy: "MANUAL" })
      const text = oversized ? "Routed budget ".repeat(6000) : "Routed budget small request"
      const before = test.requests.length
      const wait = () => test.client.experimental.session.wait(target, { signal: AbortSignal.timeout(45000) })
      const prompt = () => test.client.session.prompt({ ...target, text })
      if (hidden) {
        const stop = new AbortController()
        const events = test.client.event.subscribe({ types: ["session.execution.failed"], signal: AbortSignal.any([stop.signal, AbortSignal.timeout(45000)]) })[Symbol.asyncIterator]()
        try {
          assert.equal((await events.next()).value?.type, "server.connected")
          await prompt()
          await wait()
          assert.equal((await test.client.session.get(target)).outcome, "failed")
          const failure = (await events.next()).value
          assert.ok(failure?.type === "session.execution.failed" && failure.data.sessionID === session.id)
          assert.match(failure.data.error.message, /fixture\/hidden-small/)
          assert.match(failure.data.error.message, /limit/i)
          assert.match(failure.data.error.message, /select|choose|expose|configure|visible/i)
        } finally { stop.abort(); await events.return?.() }
        assert.equal(test.requests.length, before)
      } else if (oversized) {
        await prompt()
        const pause = await test.until(async () => (await remote.host.auto!.state(session.id)).pause, "resolved-model MANUAL gate")
        assert.equal(pause.phase, "manual")
        assert.equal(pause.inputLimit, 12000)
        assert.equal(pause.threshold, 10000)
        assert.ok(pause.tokens > pause.inputLimit && pause.tokens < 166000)
        const inspector = new Controller(remote.host, session.id, (await remote.load()).settings, remote.artifacts)
        const held = await inspector.load()
        assert.equal(held.session.model?.id, selected)
        assert.equal(held.tokenizer.modelID, actual)
        await inspector.dispose()
        assert.equal(test.requests.length, before)
        await remote.host.auto!.command(session.id, { action: "abort", pauseID: pause.id })
        await wait()
        assert.equal(test.requests.length, before)
        assert.equal((await remote.host.auto!.state(session.id)).pause, undefined)
      } else {
        await prompt()
        await wait()
        assert.equal((await test.client.session.get(target)).outcome, "succeeded")
        assert.equal(test.requests.length, before + 1)
        const call = test.calls.at(-1)!
        assert.equal(call.scope.sessionID, session.id)
        assert.equal(call.wire.model, actual)
        assert.equal(call.wire.messages.at(-1)?.content, text)
      }
      const loaded = await remote.load()
      assert.equal(loaded.session.model?.id, selected)
      if (hidden) assert.equal(loaded.runtime, undefined, "a refused first request must not publish a runtime capture")
      else {
        assert.deepEqual(loaded.runtime?.model, { providerID: "fixture", modelID: actual })
        const tokens = loaded.runtime?.budget?.tokens
        assert.ok(tokens !== undefined && (oversized ? tokens > 12000 && tokens < 166000 : tokens < 10000))
      }
      checks.push(`${selected} → ${actual}: ${oversized ? "oversized" : "below budget"}; ${hidden ? "unlisted capacity fails closed" : oversized ? "manual hold and abort without dispatch" : "one correctly routed provider request"}`)
    } finally { await remote.close() }
  }
  passed = true
} finally {
  await test.close({ passed, pluginVersion: VERSION, checks })
  console.log(JSON.stringify({ root: test.root, passed, checks: checks.length }))
}
