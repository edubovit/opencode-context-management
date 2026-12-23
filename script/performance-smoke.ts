// Opt in with the same executable and screenshot count for each plugin checkout.
// tsx script/performance-smoke.ts <absolute-opencode> [absolute-plugin-src] [screenshots=120]
import assert from "node:assert/strict"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import type { SessionInfo, SessionMessageInfo } from "@opencode/client"
import type { Loaded } from "../src/controller.ts"
import { syntheticImage } from "../test/media-fixture.ts"
import { nativeFixture } from "../test/native-fixtures.ts"
import { fixture } from "./host-fixture.ts"

const [executable, plugin = fileURLToPath(new URL("../src", import.meta.url)), count = "120"] = process.argv.slice(2)
const screenshots = Number(count)
if (!executable || !path.isAbsolute(executable) || !path.isAbsolute(plugin) || !Number.isInteger(screenshots) || screenshots < 0 || screenshots > 200)
  throw new Error("Supply an absolute host executable, optionally an absolute plugin src directory and 0–200 screenshots")

// Use the measured checkout for both ends of RPC, policy creation and replay.
const load = (file: string) => import(pathToFileURL(path.join(plugin, file)).href)
const context: typeof import("../src/context.ts") = await load("context.ts")
const { transcriptView }: typeof import("../src/normalize.ts") = await load("normalize.ts")
const { rememberPolicy }: typeof import("../src/revert.ts") = await load("revert.ts")
const { KEY, VERSION, settings }: typeof import("../src/config.ts") = await load("config.ts")
const { remoteHost }: typeof import("../src/control.ts") = await load("control.ts")
const { Controller }: typeof import("../src/controller.ts") = await load("controller.ts")

const summaries = Array.from({ length: 49 }, (_, i) => `PERF_SUMMARY_${i}`)
const archivedTurns = summaries.length * 2
const recentTurns = 6
const steps = 4
const test = await fixture(executable, undefined, { plugin })

function history(session: SessionInfo) {
  const sample = nativeFixture().native.find(message => message.type === "assistant")!
  const assistant = { ...sample, model: session.model! }
  const tool = sample.content.find(part => part.type === "tool")!
  const messages: SessionMessageInfo[] = []
  const batches = 13
  const archivedTools = archivedTurns * batches * 2
  const images = new Set(Array.from({ length: screenshots }, (_, i) => Math.floor(i * archivedTools / screenshots)))
  const output = "PERF_HIDDEN: validated source paths, generated artifacts and previous checks. Результат ✓\n".repeat(85)
  const reasoning = "Compare the previous result with the next set of checks. ".repeat(12)
  const id = () => `msg_${session.id}_${messages.length}`
  let tools = 0
  let clock = 0
  for (let turn = 0; turn < archivedTurns + recentTurns; turn++) {
    const archived = turn < archivedTurns
    const label = archived ? `PERF_HIDDEN_${turn}` : `PERF_RECENT_${turn - archivedTurns}`
    messages.push({ type: "user", id: id(), time: { created: ++clock }, text: `Check ${label}` })
    for (let batch = 0; batch < (archived ? batches : 1); batch++) {
      const time = { created: ++clock, completed: ++clock }
      const content: typeof assistant.content = [{ type: "reasoning", text: archived ? reasoning : "Check the result." }]
      for (let i = 0; i < (archived ? 2 : 1); i++) {
        const index = tools++
        content.push({
          ...tool, id: `call_${session.id}_${index}`, name: "fixture_tool", time,
          state: {
            status: "completed", input: { index }, metadata: {},
            content: [{ type: "text", text: archived ? output : `Verified ${label}` }, ...(images.has(index) ? [syntheticImage] : [])],
          },
        })
      }
      messages.push({ ...assistant, id: id(), time, finish: "tool-calls", content })
    }
    messages.push({ ...assistant, id: id(), time: { created: ++clock, completed: ++clock }, content: [{ type: "text", text: `Completed ${label}` }] })
    messages.push({ type: "idle", id: id(), time: { created: ++clock }, outcome: "succeeded" })
  }
  // Measure the native JSON array one message at a time, without a second full serialization.
  const rawBytes = messages.reduce((size, message) => size + Buffer.byteLength(JSON.stringify(message)) + 1, 1)
  return { messages, rawBytes, assistants: messages.filter(m => m.type === "assistant").length, tools }
}

async function seed() {
  const location = { directory: test.project }
  const info = await test.client.session.create({ location, title: "Synthetic history benchmark", model: { providerID: "fixture", id: "fixture" } })
  const { messages, ...size } = history(info)
  await test.client.session.remove({ sessionID: info.id })
  const session = await test.client.experimental.session.import({ location, info, messages })
  const raw = transcriptView(session, messages)
  const turns = context.turns(context.activeMessages(raw))
  assert.equal(turns.length, archivedTurns + recentTurns)
  const body = "Retained result: the rollout checks passed; verify the next batch before deployment. Сводка ✓\n".repeat(90)
  let policy = context.emptyPolicy(session.id)
  for (const [i, marker] of summaries.entries()) {
    const pair = turns.slice(2 * i, 2 * i + 2)
    policy = context.append(policy, { ...context.operation("compact", pair), summary: `${marker}\n${body}` })
  }
  await test.client.session.update({ sessionID: session.id, metadata: { ...session.metadata, [KEY]: rememberPolicy(raw, policy) } })
  return { sessionID: session.id, ...size }
}

async function continuations(sessionID: string) {
  test.respond((_, scope) => scope.sessionID === sessionID && test.calls.length <= steps
    ? { tool: { name: "fixture_tool", input: { small: true } } } : "PERF_DONE")
  test.usage(() => ({ input: 104000 + test.calls.length * 1000, output: 80 }))
  await test.client.session.prompt({ sessionID, text: "PERF_CONTINUE" })
  await test.client.experimental.session.wait({ sessionID }, { signal: AbortSignal.timeout(600000) })
  assert.equal((await test.client.session.get({ sessionID })).outcome, "succeeded")
  assert.equal(test.calls.length, steps + 1)
  for (const [i, { wire, scope }] of test.calls.entries()) {
    assert.equal(scope.sessionID, sessionID)
    const text = JSON.stringify(wire.messages)
    assert.deepEqual(text.match(/PERF_SUMMARY_\d+/g), summaries)
    assert.ok(text.includes("PERF_CONTINUE") && !/PERF_HIDDEN|data:image\/|image_url/.test(text))
    const results = wire.messages.filter(m => m.role === "tool" && JSON.stringify(m.content).includes("HEAD_FIXTURE"))
    assert.equal(results.length, i, "Each continuation must contain all new tool results")
  }
  // Read only the new assistants. Fetching the full transcript here would move hundreds of MB.
  const page = await test.client.message.list({ sessionID, type: "assistant", order: "desc", limit: steps + 1 })
  const replies = page.data.filter(m => m.type === "assistant").reverse()
  assert.equal(replies.length, steps + 1)
  const gapsMs = replies.slice(0, -1).map((reply, i) => {
    assert.equal(reply.finish, "tool-calls")
    assert.equal(reply.tokens?.output, 80)
    assert.ok(reply.time.completed)
    return replies[i + 1].time.created - reply.time.completed
  })
  const sorted = gapsMs.toSorted((a, b) => a - b)
  return { gapsMs, medianMs: (sorted[1] + sorted[2]) / 2 }
}

// 4.12.0 sends raw history for local replay; newer inspectors can send the ready view.
type View = Pick<Loaded, "blocks" | "policy" | "fingerprint" | "runtime">
type Remote = Pick<ReturnType<typeof remoteHost>, "host" | "artifacts" | "load"> & {
  view?(): Promise<{ settings: unknown; view: View }>
}

function refresh(controller: { view?(): Promise<View>; load(): Promise<View> }) {
  return controller.view ? controller.view() : controller.load()
}

// Keep only small values between edits, not the raw history or the replay's pre-images.
function digest(view: View) {
  const selected = view.blocks[summaries.length]
  return {
    revision: view.policy.revision, fingerprint: view.fingerprint, kind: selected.kind, ids: selected.sourceIDs,
    effectiveHash: context.historyHash(context.blockMessages(view.blocks)),
  }
}

async function open(remote: Remote, sessionID: string) {
  const start = performance.now()
  const snapshot = await (remote.view ? remote.view() : remote.load())
  const received = performance.now()
  const controller = new Controller(remote.host, sessionID, settings(snapshot.settings), remote.artifacts)
  const view = "view" in snapshot ? snapshot.view : controller.fromSnapshot(snapshot)
  const ready = performance.now()
  const budget = view.runtime?.budget
  assert.equal(budget?.source, "provider-matched")
  assert.ok(budget.local < 166000 && budget.tokens < 166000)
  const viewBytes = "view" in snapshot ? Buffer.byteLength(JSON.stringify(snapshot)) : undefined
  return {
    controller, before: digest(view), localTokens: budget.local, inspector: "view" in snapshot ? "view" : "legacy",
    inspectMs: Math.round(received - start), replayMs: Math.round(ready - received), openMs: Math.round(ready - start), viewBytes,
  }
}

async function inspect(sessionID: string) {
  const remote = remoteHost(test.client, sessionID)
  try {
    const start = performance.now()
    const state = await remote.host.auto!.state(sessionID)
    const stateMs = Math.round(performance.now() - start)
    assert.equal(state.pause, undefined)
    const { controller, before, ...opening } = await open(remote, sessionID)
    try {
      assert.equal(before.revision, summaries.length)
      assert.equal(before.kind, "turn")
      const probe = async () => {
        const from = test.calls.length
        await test.client.session.generate({ sessionID, prompt: "PERF_WIRE_PROBE" }, { signal: AbortSignal.timeout(60000) })
        assert.equal(test.calls.length, from + 1)
        const text = JSON.stringify(test.calls[from].wire.messages)
        assert.deepEqual(text.match(/PERF_SUMMARY_\d+/g), summaries)
        assert.ok(text.includes("PERF_WIRE_PROBE") && !/PERF_HIDDEN|data:image\/|image_url/.test(text))
        return text
      }
      const original = await probe()
      assert.match(original, /PERF_RECENT_0/)
      const edit = async (action: "deleteRanges" | "restoreRanges") => {
        const calls = test.calls.length
        const start = performance.now()
        await controller[action]([before.ids])
        const saved = performance.now()
        const view = await refresh(controller)
        const ready = performance.now()
        assert.equal(test.calls.length, calls, "Inspection and maintenance must not dispatch a model request")
        return { after: digest(view), editMs: Math.round(saved - start), refreshMs: Math.round(ready - saved), totalMs: Math.round(ready - start) }
      }
      const { after: deleted, ...deletion } = await edit("deleteRanges")
      assert.equal(deleted.revision, before.revision + 1)
      assert.equal(deleted.kind, "deleted")
      assert.equal(deleted.fingerprint, before.fingerprint)
      assert.notEqual(deleted.effectiveHash, before.effectiveHash)
      assert.doesNotMatch(await probe(), /PERF_RECENT_0/)
      const { after: restored, ...restoration } = await edit("restoreRanges")
      assert.deepEqual(restored, { ...before, revision: before.revision + 2 })
      assert.equal(context.hash(await probe()), context.hash(original), "Immediate next wire after restoration")
      return { stateMs, ...opening, deletion, restoration, effectiveHash: before.effectiveHash, revision: restored.revision }
    } finally { await controller.dispose() }
  } finally { await remote.close() }
}

const result = { plugin, pluginVersion: VERSION, host: test.hostVersion, screenshots, passed: false }
try {
  const { sessionID, ...size } = await seed()
  Object.assign(result, size)
  Object.assign(result, await continuations(sessionID))
  Object.assign(result, await inspect(sessionID))
  result.passed = true
} finally {
  await test.close(result)
  console.log(JSON.stringify({ root: test.root, ...result }))
}
