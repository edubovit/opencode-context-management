import assert from "node:assert/strict"
import { once } from "node:events"
import { createServer, request } from "node:http"
import path from "node:path"
import { KEY, VERSION, settings } from "../src/config.ts"
import { Controller } from "../src/controller.ts"
import { remoteHost } from "../src/control.ts"
import { fixture } from "./host-fixture.ts"
import { terminal } from "./terminal.ts"

// Observe the actual TUI requests: an empty revert file list alone cannot prove files:false.
async function observeTakeback(url: string, sessionID: string) {
  const base = `/api/session/${sessionID}/`
  const actions: { path: string; body: string; status?: number }[] = []
  const proxy = createServer((req, res) => {
    const action = req.url?.slice(base.length)
    const record = req.method === "POST" && req.url?.startsWith(base) && action && ["interrupt", "revert/stage", "revert/commit"].includes(action.split("?")[0])
      ? { path: action, body: "", status: undefined as number | undefined } : undefined
    if (record) {
      actions.push(record)
      req.on("data", (chunk: Buffer) => { record.body += chunk.toString() })
    }
    const upstream = request(url, { method: req.method, path: req.url, headers: req.headers }, response => {
      if (record) record.status = response.statusCode
      res.writeHead(response.statusCode!, response.headers)
      response.pipe(res)
    })
    upstream.on("error", () => res.destroy())
    res.on("close", () => upstream.destroy())
    req.pipe(upstream)
  })
  proxy.listen(0, "127.0.0.1")
  await once(proxy, "listening")
  const address = proxy.address()
  assert.ok(address && typeof address !== "string")
  return { actions, url: `http://127.0.0.1:${address.port}`, close: async () => {
    const closed = once(proxy, "close")
    proxy.close()
    proxy.closeAllConnections()
    await closed
  } }
}

const executable = process.argv[2]
assert.ok(executable, "Pass the path to the supported OpenCode executable")
const test = await fixture(path.resolve(executable))
const checks: string[] = []
let passed = false
try {
  const seed = "Takeback seed EXERCISE_TOOL"
  const original = "HOLD_FIXTURE draft"
  const edited = `${original} edited`
  const title = "Takeback smoke"
  const session = await test.client.session.create({ title, location: { directory: test.project }, model: { providerID: "fixture", id: "fixture" } })
  const target = { sessionID: session.id }
  const info = () => test.client.session.get(target)
  const native = () => test.client.session.context(target)
  const wait = () => test.client.experimental.session.wait(target, { signal: AbortSignal.timeout(45000) })
  const calls = () => test.calls.filter(call => call.scope.sessionID === session.id)
  const remote = remoteHost(test.client, session.id)
  const loaded = await remote.load()
  assert.equal(loaded.version, VERSION)
  const cm = new Controller(remote.host, session.id, settings(loaded.settings), remote.artifacts)
  try {
    await test.client.session.prompt({ ...target, text: seed })
    await wait()
    assert.equal((await info()).outcome, "succeeded")
    assert.match(JSON.stringify(calls().at(-1)!.wire.messages), /HEAD_FIXTURE/)
    const prefix = await native()
    await cm.prune((await cm.load()).blocks[0].sourceIDs, { reasoning: true, tools: "all" })
    const policy = (await info()).metadata?.[KEY]
    assert.ok(policy)

    const proxy = await observeTakeback(test.url, session.id)
    const release = test.hold()
    try {
      const tui = terminal({ executable: path.resolve(executable), url: proxy.url, project: test.project, ...target, env: test.env, output: path.join(test.root, "takeback-tui.log") })
      const seen = (pattern: RegExp) => test.until(async () => pattern.test(await tui.text()), `takeback TUI: ${pattern}`)
      const composer = async () => (await tui.text()).split("\n").slice(-7).join("\n")
      let completed = false
      try {
        await seen(/Takeback smoke/)
        const before = calls().length
        tui.keys(original)
        await test.until(async () => (await composer()).includes(original), "original draft in composer")
        tui.keys("\r")
        await test.until(() => calls().length === before + 1, "initial request held before any provider output")
        await seen(/esc interrupt/)
        assert.ok(!(await composer()).includes(original), "composer empty while provider is held")
        const interrupted = (await native()).find(message => message.type === "user" && message.text === original)
        assert.ok(interrupted)
        tui.keys("\x1b")
        await seen(/again to interrupt/)
        tui.keys("\x1b")
        await test.until(async () => (await composer()).includes(original) && proxy.actions.at(-1)?.status === 204, "native commit and returned draft before resend")
        assert.deepEqual(proxy.actions.map(action => [action.path, action.status]), [["interrupt?resume=true", 200], ["revert/stage", 200], ["revert/commit", 204]])
        assert.deepEqual(JSON.parse(proxy.actions[1].body), { messageID: interrupted.id, files: false })
        const takenBack = await native()
        assert.deepEqual(takenBack.filter(message => message.type !== "idle"), prefix.filter(message => message.type !== "idle"))
        assert.equal((await info()).revert, undefined)
        assert.deepEqual((await info()).metadata?.[KEY], policy)
        assert.equal(calls().length, before + 1, "takeback must not generate a continuation")
        checks.push("Stop before provider output stages files:false and commits the sent prompt before restoring its draft")
        release()
        tui.keys(" edited")
        await test.until(async () => (await composer()).includes(edited), "returned draft remains editable")
        tui.keys("\r")
        await test.until(() => calls().length === before + 2, "edited resend reaches provider")
        await wait()
        const current = await info()
        assert.equal(current.outcome, "succeeded")
        assert.equal(current.revert, undefined)
        assert.deepEqual(current.metadata?.[KEY], policy)
        assert.equal((await cm.load()).auto?.pause, undefined)
        assert.deepEqual((await native()).filter(message => message.type === "user").map(message => message.text), [seed, edited])
        assert.equal(calls().length, before + 2)
        const wire = calls()[before + 1].wire.messages
        assert.deepEqual(wire.filter(message => message.role === "user").map(message => message.content), [seed, edited])
        assert.match(JSON.stringify(wire), /Tool output pruned/)
        assert.doesNotMatch(JSON.stringify(wire), /HEAD_FIXTURE|TAIL_FIXTURE|REASONING_FIXTURE/)
        checks.push("immediate edited resend succeeds once with the retained prune, no stale input, pause or ledger repair")
        completed = true
      } finally {
        const code = await tui.close()
        if (completed) assert.equal(code, 0, "owned TUI clean exit")
      }
    } finally { release(); await proxy.close() }
  } finally { await cm.dispose(); await remote.close() }
  passed = true
} finally {
  await test.close({ passed, pluginVersion: VERSION, checks })
  console.log(JSON.stringify({ root: test.root, passed, checks: checks.length }))
}
