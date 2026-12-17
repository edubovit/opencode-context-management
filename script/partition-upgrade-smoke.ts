import assert from "node:assert/strict"
import path from "node:path"
import { pathToFileURL } from "node:url"
import type { SessionMessageInfo } from "@opencode/client"
import { KEY, settings } from "../src/config.ts"
import { Controller } from "../src/controller.ts"
import { remoteHost } from "../src/control.ts"
import { POLICY_VERSION } from "../src/ledger.ts"
import { nativeFixture } from "../test/native-fixtures.ts"
import type { fixture } from "./host-fixture.ts"

export async function preparePartitionUpgrade(test: Awaited<ReturnType<typeof fixture>>, baseline: string) {
  const load = (file: string) => import(pathToFileURL(path.resolve(baseline, file)).href)
  const old: typeof import("../src/controller.ts") = await load("controller.ts")
  if (typeof old.Controller.prototype.splitTurn !== "function") return undefined
  const oldConfig: typeof import("../src/config.ts") = await load("config.ts")
  const oldControl: typeof import("../src/control.ts") = await load("control.ts")
  const location = { directory: test.project }
  const info = await test.client.session.create({ location, title: "Persisted partition upgrade", model: { providerID: "fixture", id: "fixture" } })
  const { native } = nativeFixture()
  const batches = native.filter(m => m.type === "assistant").map((m, n): typeof m => ({
    ...m, model: info.model!, finish: n < 2 ? "tool-calls" : "stop",
    content: m.content.map(part => {
      if (part.type === "reasoning") return { type: part.type, text: part.text }
      if (part.type === "tool" && part.state.status === "completed") return { ...part, state: { ...part.state, content: [{ type: "text", text: `HEAD_${n}` + " record".repeat(19000) + ` MIDDLE_${n}` + " detail".repeat(1000) + ` TAIL_${n}` }] } }
      return part
    }),
  }))
  const messages: SessionMessageInfo[] = [native.find(m => m.type === "user")!, ...batches, native.at(-1)!]
  for (const message of messages) message.id = `msg_partition_${message.id}`
  await test.client.session.remove({ sessionID: info.id })
  const { id: sessionID } = await test.client.experimental.session.import({ location, info, messages })
  const nativeHistory = () => test.client.session.context({ sessionID })
  const ledger = async () => (await test.client.session.get({ sessionID })).metadata?.[KEY]
  const raw = await nativeHistory()
  const control = await test.client.session.create({ location, model: info.model })
  const probe = async (id = sessionID) => {
    const start = test.calls.length
    await test.client.session.generate({ sessionID: id, prompt: "PARTITION_UPGRADE_PROBE" }, { signal: AbortSignal.timeout(60000) })
    const calls = test.calls.slice(start).filter(call => call.scope.sessionID === id)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].wire.model, "fixture")
    assert.deepEqual(await nativeHistory(), raw)
    return calls[0].wire
  }
  const oldRemote = oldControl.remoteHost(test.client, sessionID)
  const controller = new old.Controller(oldRemote.host, sessionID, oldConfig.settings((await oldRemote.load()).settings), oldRemote.artifacts)
  try {
    const original = await controller.load()
    const oldDefaults = await probe(control.id)
    assert.deepEqual(oldDefaults.messages.map(m => m.role), ["system", "user"])
    const originalWire = await probe()
    assert.match(JSON.stringify(originalWire.messages), /REASON_1/)
    assert.match(JSON.stringify(originalWire.messages), /MIDDLE_1/)
    assert.equal(await controller.splitTurn(original.blocks[0].sourceIDs, 3), 3)
    const split = await controller.load()
    const selected = split.blocks[1].sourceIDs
    assert.deepEqual(selected, [batches[1].id])
    assert.deepEqual(split.policy.operations[0].cuts, batches.slice(0, 2).map(m => m.id))
    assert.deepEqual(split.blocks.flatMap(b => b.messages), original.blocks[0].messages)
    assert.deepEqual(await probe(), originalWire)
    await controller.prune(selected, { reasoning: true, tools: "large" })
    const pruned = await controller.load()
    const prunedWire = await probe()
    assert.equal(pruned.blocks[1].reasonPruned, true)
    assert.doesNotMatch(JSON.stringify(prunedWire.messages), /REASON_1|MIDDLE_1/)
    assert.match(JSON.stringify(prunedWire.messages), /HEAD_1/)
    assert.match(JSON.stringify(prunedWire.messages), /TAIL_1/)
    const draft = await controller.summarize("brief", selected, undefined, undefined, "total")
    await controller.applyOperations([draft.operation], draft)
    await controller.discard()
    const saved = await controller.load()
    assert.equal(saved.blocks[1].kind, "brief")
    assert.deepEqual(saved.policy.operations.map(op => op.mode), ["partition", "tool-prune", "brief"])
    assert.deepEqual(await ledger(), saved.policy)
    const savedWire = await probe()
    assert.ok(JSON.stringify(savedWire.messages).includes(draft.operation.summary!))
    assert.doesNotMatch(JSON.stringify(savedWire.messages), /HEAD_1|TAIL_1|call_1/)
    for (const n of [0, 2]) {
      assert.deepEqual(saved.blocks[n], split.blocks[n])
      assert.match(JSON.stringify(savedWire.messages), new RegExp(`MIDDLE_${n}`))
    }

    return async () => {
      const defaults = await probe(control.id)
      assert.deepEqual(defaults.messages.map(m => m.role), ["system", "user"])
      const remote = remoteHost(test.client, sessionID)
      const current = new Controller(remote.host, sessionID, settings((await remote.load()).settings), remote.artifacts)
      try {
        assert.deepEqual(await ledger(), saved.policy)
        const verify = async (blocks: typeof saved.blocks, wire: typeof savedWire, persisted?: typeof saved.policy) => {
          const actual = await current.load()
          assert.deepEqual(actual.blocks, blocks)
          assert.equal(actual.fingerprint, original.fingerprint)
          assert.deepEqual(wire.messages[0], oldDefaults.messages[0])
          assert.deepEqual(wire.tools, oldDefaults.tools)
          assert.deepEqual(await probe(), { ...wire, tools: defaults.tools, messages: [defaults.messages[0], ...wire.messages.slice(1)] })
          assert.deepEqual(await ledger(), persisted ?? actual.policy)
          return actual.policy
        }
        assert.deepEqual(await verify(saved.blocks, savedWire, saved.policy), { ...saved.policy, version: POLICY_VERSION })
        await current.restoreRanges([selected])
        const expanded = await verify(pruned.blocks, prunedWire)
        assert.deepEqual(expanded.operations.slice(0, -1), saved.policy.operations)
        assert.deepEqual(expanded.operations.at(-1)?.summaryIDs, [draft.operation.id])
        await current.restoreRanges([selected])
        const restored = await verify(split.blocks, originalWire)
        assert.deepEqual(restored.operations.slice(0, -1), expanded.operations)
        assert.deepEqual(restored.operations.at(-1)?.pruneTargets, [{ operationID: pruned.policy.operations[1].id, sourceIDs: selected }])
      } finally {
        await current.dispose()
        await remote.close()
      }
    }
  } finally {
    await controller.dispose()
    await oldRemote.close()
  }
}
