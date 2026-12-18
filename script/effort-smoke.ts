import assert from "node:assert/strict"
import { once } from "node:events"
import { writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { remoteHost } from "../src/control.ts"
import { readPolicy } from "../src/ledger.ts"
import { fixture } from "./host-fixture.ts"

type Wire = {
  model: string
  reasoning?: { effort?: string }
  input: { type: string; role?: string; content?: unknown; encrypted_content?: string }[]
}
const model = { providerID: "loopback", id: "gpt-6.3-astra-fast" }
const threshold = 30000
const input = 10600
const visible = 14700
const original = "EFFORT_ORIGINAL" + " x".repeat(10000)
const answer = "EFFORT_REPLY" + " y".repeat(visible)
const followup = "EFFORT_NEXT"
const sessions = new Map<string, { calls: Wire[]; reasoning: number }>()

// Only the primary session uses Responses. AUTO helpers stay on the fixture's Chat endpoint.
const provider = createServer(async (req, res) => {
  const session = sessions.get(String(req.headers["x-opencode-session-id"]))
  if (!session || req.url !== "/v1/responses") return res.writeHead(400).end()
  let raw = ""
  for await (const chunk of req) raw += chunk
  const turn = session.calls.push(JSON.parse(raw))
  const id = `resp_${turn}`
  const text = turn === 1 ? answer : "Done."
  const reasoning = { type: "reasoning", id: `rs_${turn}`, summary: [], encrypted_content: `opaque_${turn}` }
  const message = { type: "message", id: `msg_${turn}`, role: "assistant", content: [{ type: "output_text", text }] }
  const usage = {
    input_tokens: turn === 1 ? input : input + visible + session.reasoning + 10,
    output_tokens: turn === 1 ? visible + session.reasoning : 12,
    output_tokens_details: { reasoning_tokens: turn === 1 ? session.reasoning : 10 },
  }
  res.writeHead(200, { "content-type": "text/event-stream" })
  const send = (event: unknown) => res.write(`data: ${JSON.stringify(event)}\n\n`)
  send({ type: "response.created", response: { id } })
  send({ type: "response.output_item.added", output_index: 0, item: { ...reasoning, encrypted_content: null } })
  send({ type: "response.output_item.done", output_index: 0, item: reasoning })
  send({ type: "response.output_item.added", output_index: 1, item: message })
  send({ type: "response.output_text.delta", item_id: message.id, delta: text })
  send({ type: "response.output_item.done", output_index: 1, item: message })
  send({ type: "response.completed", response: { id, output: [reasoning, message], usage } })
  res.end()
})

const test = await fixture(process.argv[2])
const checks: string[] = []
let passed = false

async function exercise(reasoning: number) {
  const { client } = test
  const { id: sessionID } = await client.session.create({
    location: { directory: test.project }, title: `Effort ${reasoning}`, model: { ...model, variant: "max" },
  })
  const target = { sessionID }
  const remote = remoteHost(client, sessionID)
  const calls: Wire[] = []
  const output = visible + reasoning
  sessions.set(sessionID, { calls, reasoning })
  const prompt = async (text: string) => {
    await client.session.prompt({ ...target, text })
    await client.experimental.session.wait(target, { signal: AbortSignal.timeout(45000) })
    assert.equal((await client.session.get(target)).outcome, "succeeded")
  }
  try {
    await prompt(original)
    const history = await client.session.context(target)
    const reply = history.findLast(message => message.type === "assistant")
    assert.ok(reply)
    assert.equal(reply.tokens?.reasoning, reasoning)
    assert.equal(reply.tokens?.output, visible)
    assert.equal(calls.length, 1)
    const [first] = calls
    assert.equal(first.model, model.id)
    assert.equal(first.reasoning?.effort, "max")
    assert.deepEqual(first.input.find(item => item.role === "user")?.content, [{ type: "input_text", text: original }])

    await client.session.switchModel({ ...target, model: { ...model, variant: "medium" } })
    await prompt(followup)
    const { runtime, session, auto } = await remote.load()
    const budget = runtime?.budget
    assert.equal(budget?.source, "provider-matched")
    assert.deepEqual(budget.reported, { messageID: reply.id, input, output })
    assert.equal(budget.removed, 0)
    assert.ok(budget.added > 0)
    assert.equal(budget.tokens, input + output + budget.added)
    assert.equal(runtime?.limits?.threshold, threshold)
    assert.ok(budget.tokens < threshold)
    assert.equal(auto.strategy, "AUTO_PER_TURN")
    assert.equal(runtime?.model?.variant, "medium")
    assert.equal(readPolicy(session).operations.length, 0)
    assert.equal(test.calls.length, 0, "No AUTO helpers should run")

    assert.equal(calls.length, 2)
    const next = calls[1]
    assert.equal(next.model, model.id)
    assert.equal(next.reasoning?.effort, "max")
    assert.deepEqual(next.input.slice(0, first.input.length), first.input)
    const replay = next.input.slice(first.input.length)
    assert.deepEqual(replay.map(item => item.role ?? item.type), ["reasoning", "assistant", "configuration_update", "user"])
    assert.equal(replay[0].encrypted_content, "opaque_1")
    assert.deepEqual(replay[1].content, [{ type: "output_text", text: answer }])
    assert.deepEqual(replay[2], { type: "configuration_update", reasoning: { effort: "medium" } })
    assert.deepEqual(replay[3].content, [{ type: "input_text", text: followup }])

    const stored = await client.session.context(target)
    assert.deepEqual(stored.slice(0, history.length), history)
    const change = stored.find(message => message.type === "model-switched")
    assert.deepEqual(change?.previous, { ...model, variant: "max" })
    assert.deepEqual(change?.model, { ...model, variant: "medium" })
    return budget
  } finally {
    sessions.delete(sessionID)
    await remote.close()
  }
}

try {
  provider.listen(0, "127.0.0.1")
  await once(provider, "listening")
  const address = provider.address()
  assert.ok(address && typeof address !== "string")
  const effort = ["max", "medium"]
  const loopback = {
    package: "@opencode/ai/providers/openai/responses",
    settings: { apiKey: "synthetic", baseURL: `http://127.0.0.1:${address.port}/v1`, transport: "http" },
    models: {
      [model.id]: {
        limit: { context: 64000, input: 32000, output: 32000 },
        compatibility: { supportsEffortUpdates: true },
        capabilities: { tools: false, input: ["text"], output: ["text"], reasoning: { supported: true, effort } },
        variants: effort.map(id => ({ id, settings: { reasoningEffort: id } })),
      },
    },
  }
  await writeFile(test.configPath, JSON.stringify({ ...test.config, providers: { ...test.config.providers, loopback } }))
  await test.restart()

  const large = await exercise(1100)
  assert.ok(large.local < threshold && large.local * 1.3 > threshold)
  checks.push("Matched max usage avoids premature AUTO and replays encrypted reasoning before the medium update")

  // More retained reasoning pushes only the local estimate past 30k.
  const control = await exercise(4400)
  assert.ok(control.local > threshold)
  checks.push("Provider usage stays below the threshold even when the local estimate exceeds it")
  passed = true
} finally {
  await new Promise<void>(resolve => { provider.close(() => resolve()); provider.closeAllConnections() })
  await test.close({ passed, checks })
  console.log(JSON.stringify({ root: test.root, passed, checks: checks.length }))
}
