import assert from "node:assert/strict"
import { readdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { betweenLimits, payload } from "../test/nested-tool-fixture/server.ts"
import { fixture } from "./host-fixture.ts"

const test = await fixture(process.argv[2])
let passed = false
const checks: string[] = []
try {
  test.config.plugins.push(path.join(test.repo, "test/nested-tool-fixture"))
  for (const plugin of test.config.plugins) if (typeof plugin !== "string") {
    Object.assign(plugin.options, { spill: { maxLines: 12, maxBytes: 256 } })
  }
  test.config.permissions.push(...["fixture_inner", "fixture_outer", "fixture_direct"].map(action => ({ action, resource: "*", effect: "allow" })))
  await writeFile(test.configPath, JSON.stringify(test.config))
  await test.restart()
  let directArtifact = ""
  for (const name of ["fixture_inner", "fixture_outer", "fixture_direct"]) {
    if (name === "fixture_direct") {
      const maxBytes = 100_000
      assert.ok(50 * 1024 < Buffer.byteLength(betweenLimits) && Buffer.byteLength(betweenLimits) < maxBytes)
      for (const plugin of test.config.plugins) if (typeof plugin !== "string") {
        Object.assign(plugin.options, { spill: { maxLines: 3000, maxBytes } })
      }
      await writeFile(test.configPath, JSON.stringify(test.config))
      await test.restart()
    }
    const { id: sessionID } = await test.client.session.create({ title: name, location: { directory: test.project }, model: { providerID: "fixture", id: "fixture" } })
    test.respond((wire, scope) => scope.sessionID === sessionID && !wire.messages.some(m => m.role === "tool") ? { tool: { name, input: {} } } : undefined)
    await test.client.session.prompt({ sessionID, text: "Run the requested fixture tool" })
    await test.client.experimental.session.wait({ sessionID }, { signal: AbortSignal.timeout(45000) })
    assert.equal((await test.client.session.get({ sessionID })).outcome, "succeeded")
    const messages = await test.client.session.context({ sessionID })
    const calls = messages.flatMap(m => m.type === "assistant" ? m.content.filter(p => p.type === "tool") : [])
    assert.deepEqual(calls.map(p => p.name), [name])
    const state = calls[0].state
    assert.equal(state.status, "completed", JSON.stringify(state))
    const content = state.content.flatMap(p => p.type === "text" ? [p.text] : []).join("")
    const requests = test.calls.filter(c => c.scope.sessionID === sessionID)
    assert.equal(requests.length, 2)
    assert.deepEqual(requests[1].wire.messages.filter(m => m.role === "tool").map(m => m.content), [content])
    if (name === "fixture_inner") {
      assert.match(content, /^CHILD_HEAD[\s\S]*\[Context manager: middle omitted;[\s\S]*CHILD_TAIL/)
      assert.doesNotMatch(content, /CHILD_MIDDLE/)
      const artifact = /\[Full output: (.+)\]$/.exec(content)?.[1]
      assert.ok(artifact && path.relative(test.root, artifact).split(path.sep)[0] === "home")
      assert.equal(await readFile(artifact, "utf8"), payload)
      directArtifact = artifact
      checks.push("top-level tool spills exact full bytes to a private artifact; native result and immediate next request contain its preview")
    } else if (name === "fixture_outer") {
      assert.equal(content, "OUTER_VERIFIED_COMPLETE_CHILD")
      assert.doesNotMatch(JSON.stringify(requests[1].wire.messages), /CHILD_(HEAD|MIDDLE|TAIL)|\[Full output:/)
      assert.deepEqual((await readdir(path.dirname(directArtifact))).filter(name => name.startsWith("output-")), [path.basename(directArtifact)])
      checks.push("nested context.tool.call returns the complete payload to its parent; only the parent's checked result is stored and sent")
    } else {
      assert.equal(content, betweenLimits)
      assert.deepEqual((await readdir(path.dirname(directArtifact))).filter(name => name.startsWith("output-")), [path.basename(directArtifact)])
      checks.push("direct explicit text exceeding the host's default limit stays complete in storage and on wire under a larger configured limit")
    }
  }
  passed = true
} finally {
  await test.close({ passed, checks })
  console.log(JSON.stringify({ root: test.root, passed, checks: checks.length }))
}
