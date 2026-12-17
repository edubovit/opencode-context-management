import assert from "node:assert/strict"
import { writeFile } from "node:fs/promises"
import { isSessionNotFoundError } from "@opencode/client"
import { settings } from "../src/config.ts"
import { remoteHost } from "../src/control.ts"
import { Controller } from "../src/controller.ts"
import { fixture } from "./host-fixture.ts"

const test = await fixture(process.argv[2], process.argv[3])
const checks: string[] = []
let passed = false
try {
  const policies = [
    { action: "provider.use", resource: "*", effect: "deny" },
    { action: "provider.use", resource: "fixture", effect: "allow" },
  ]
  const plugins = test.config.plugins.map(entry => typeof entry === "string" ? entry : { ...entry, options: { ...entry.options, summarizer: {} } })
  await writeFile(test.configPath, JSON.stringify({ ...test.config, policies, model: undefined, plugins }))
  await test.restart()
  const { client } = test
  const location = { directory: test.project }
  const documents = (await client.config.get({ location })).filter(entry => entry.type === "document")
  assert.ok(documents.some(entry => entry.info.providers?.fixture))
  assert.ok(documents.every(entry => entry.info.model === undefined))
  const catalog = (await client.model.list({ location })).data
  assert.deepEqual(catalog.map(model => `${model.providerID}/${model.id}`).sort(), ["fixture/fixture", "fixture/small"])
  const selected = async () => {
    const { data } = await client.model.default({ location })
    assert.equal(data?.providerID, "fixture")
    return data.id
  }
  const fallback = await selected()
  const other = fallback === "fixture" ? "small" : "fixture"
  // When the server follows recent sessions, make the control override the catalog fallback.
  const followsRecent = !/^2\.4\.[34]$/.test(test.hostVersion)
  const [control, helper] = followsRecent ? [other, fallback] : [fallback, other]
  const owner = await client.session.create({ location, title: "Control", model: { providerID: "fixture", id: control } })
  const remote = remoteHost(client, owner.id)
  try {
    await remote.load()
    const before = await client.session.get({ sessionID: owner.id })
    assert.equal(await selected(), control)
    checks.push(`No configured model; catalog fallback ${fallback}, control ${control}`)
    for (const purpose of ["summary", "edit"] as const) {
      const job = await remote.host.createJob(purpose, owner.id, "manual")
      const created = await client.session.get({ sessionID: job })
      assert.equal(created.parentID, undefined)
      assert.equal(created.model, undefined)
      const release = test.hold()
      let failure: unknown
      const response = remote.host.generate(job, { providerID: "fixture", modelID: helper }, "HOLD_FIXTURE", purpose)
        .catch(error => { failure = error })
      let active: string
      try {
        const request = await test.until(() => {
          if (failure) throw failure
          return test.calls.find(call => call.scope.sessionID === job)
        }, "held helper request")
        assert.equal(request.wire.model, helper)
        active = await selected()
      } finally {
        release()
        await response
      }
      if (failure) throw failure
      const held = await client.session.get({ sessionID: job })
      assert.equal(held.outcome, "succeeded")
      assert.equal(held.model?.id, helper)
      const retained = await selected()

      const probe = await client.session.create({ location, title: "Default probe" })
      assert.equal(probe.model, undefined)
      await client.session.prompt({ sessionID: probe.id, text: "Which model handles a fresh session?" })
      await client.experimental.session.wait({ sessionID: probe.id }, { signal: AbortSignal.timeout(30000) })
      const models = test.calls.filter(call => call.scope.sessionID === probe.id).map(call => call.wire.model)
      checks.push(`${purpose} on ${helper}: active default ${active}, retained default ${retained}, fresh request ${models.join(",")}`)
      assert.deepEqual([active, retained, ...models], [control, control, control])
      assert.ok(created.time.archived && held.time.archived)
      await remote.host.remove(job)
      await assert.rejects(client.session.get({ sessionID: job }), isSessionNotFoundError)
      assert.deepEqual(await client.session.get({ sessionID: owner.id }), before)
      assert.deepEqual(await client.session.context({ sessionID: owner.id }), [])
      if (followsRecent && purpose === "edit") {
        await client.session.create({ location, title: "Different recent model", model: { providerID: "fixture", id: helper } })
        assert.equal(await selected(), helper)
        const implicit = remoteHost(client, probe.id)
        const initial = await implicit.load()
        const controller = new Controller(implicit.host, probe.id, settings(initial.settings), implicit.artifacts)
        try {
          const loaded = await controller.load()
          assert.equal(loaded.session.model, undefined)
          assert.equal(loaded.tokenizer.modelID, control)
          const draft = await controller.summarize("brief", loaded.blocks[0].sourceIDs)
          assert.equal(draft.model.modelID, control)
          assert.equal(test.calls.at(-1)?.wire.model, control)
          assert.equal(await selected(), helper)
          checks.push("an unselected session inherits its own last assistant model after the global default changes")
        } finally {
          await controller.dispose()
          await implicit.close()
        }
      }
    }
  } finally { await remote.close() }
  passed = true
} finally {
  await test.close({ passed, checks })
  console.log(JSON.stringify({ root: test.root, passed, checks }))
}
