import { test } from "node:test"
import assert from "node:assert/strict"
import { LastResort, lastResortRange, splitText } from "../src/last-resort.ts"
import { lastResortPrompt, lastResortPromptOverhead } from "../src/prompts/last-resort.ts"
import { inputEstimate } from "../src/summarize.ts"
import { append, blockMessages, emptyPolicy, historyHash, operation, POLICY_VERSION, project, readPolicy, serialize, turns } from "../src/context.ts"
import { legacyOperation } from "./persistence-fixture.ts"
import { fixtureHost, messages } from "./fixtures.ts"
import { ENCODINGS, FALLBACK_BASIS, tokenCount } from "../src/tokens.ts"
import { contentTokens } from "../src/metrics.ts"
import { settings, KEY } from "../src/config.ts"
import { nativeFixture } from "./native-fixtures.ts"
import { transcriptView } from "../src/normalize.ts"
import { projectRequest } from "../src/projection.ts"
import { Message } from "@opencode/ai"

test("last resort selects the largest prefix, retaining whole messages and tool pairs", () => {
  const raw = messages()
  const blocks = turns(raw)
  const last = contentTokens(raw.slice(-1))
  for (const keep of [1, last, last + 1]) {
    const range = lastResortRange(blocks, keep, FALLBACK_BASIS)
    assert.ok(contentTokens(blockMessages(range.tail)) >= keep)
    assert.ok(contentTokens(blockMessages(range.tail).slice(1)) < keep)
    assert.deepEqual(blockMessages([...range.selected, ...range.tail]), raw)
    const tools = blockMessages(range.tail).flatMap((m) => m.parts.filter((p) => p.type === "tool"))
    assert.equal(tools.at(-1)?.callID, "call_2")
  }
  assert.equal(lastResortRange(blocks, 0, FALLBACK_BASIS).tail.length, 0)
  assert.throws(() => lastResortRange(blocks, contentTokens(raw), FALLBACK_BASIS), /no eligible prefix/)
})

test("saved summaries remain indivisible at the exempt-tail boundary", () => {
  const raw = messages()
  const initial = turns(raw)
  const op = { ...operation("compact", initial.slice(1)), summary: "Keep this entire summary" }
  const blocks = project(raw, append(emptyPolicy("ses_test"), op))
  const range = lastResortRange(blocks, 1, FALLBACK_BASIS)
  assert.deepEqual(range.tail, [blocks[1]])
  assert.deepEqual(range.selected, [blocks[0]])
})

test("default tail preserves at least 20000 local tokens inside one unfinished turn", () => {
  const source = messages("ses_test", 8)
  const raw = [source[0], ...source.filter((message) => message.info.role === "assistant")]
  const range = lastResortRange(turns(raw), settings().autocompaction.lastResortKeepTokens, FALLBACK_BASIS)
  assert.ok(range.selected.length > 0)
  assert.ok(contentTokens(blockMessages(range.tail)) >= 20000)
  assert.ok(contentTokens(blockMessages(range.tail).slice(1)) < 20000)
  assert.deepEqual(blockMessages([...range.selected, ...range.tail]), raw)
})

test("last-resort tail counts visible media but cannot satisfy the tail with a host-omitted tool", () => {
  const raw = messages()
  const last = raw.at(-1)!
  const tool = last.parts[0]
  assert.ok(last.info.role === "assistant" && tool.type === "tool" && tool.state.status === "completed")
  tool.state.attachments = [{ type: "file", mime: "video/mp4", url: "data:video/mp4;base64,AAAA", id: "clip", sessionID: last.info.sessionID, messageID: last.info.id }]
  const keep = contentTokens([last]) + 1500
  assert.deepEqual(blockMessages(lastResortRange(turns(raw), keep, FALLBACK_BASIS).tail), [last])
  last.info.omittedPartIDs = [tool.id]
  const tail = blockMessages(lastResortRange(turns(raw), 1500, FALLBACK_BASIS).tail)
  assert.ok(tail.length > 1)
  assert.ok(contentTokens(tail) >= 1500)
})

test("the exempt tail protects visible work even when prefix replacement invalidates encrypted reasoning", () => {
  const raw = messages()
  const last = raw.at(-1)!
  const reasoning = last.parts.find(part => part.type === "reasoning")
  assert.ok(last.info.role === "assistant" && reasoning)
  reasoning.text = ""
  reasoning.metadata = { reasoningEncryptedContent: "opaque" }
  const keep = contentTokens([last]) + 500
  last.info.tokens.reasoning = 500
  const tail = () => blockMessages(lastResortRange(turns(raw), keep, FALLBACK_BASIS).tail)
  assert.equal(contentTokens([last]), keep)
  assert.ok(tail().length > 1)
  last.info.omittedPartIDs = [reasoning.id]
  assert.ok(tail().length > 1)
})

test("last resort accepts a verified subturn after the original prompt subturn is deleted", () => {
  const source = messages("ses_test", 6)
  const raw = [source[0], ...source.filter(message => message.info.role === "assistant")]
  let policy = append(emptyPolicy("ses_test"), { ...operation("partition", turns(raw)), cuts: [raw[1].info.id, raw[3].info.id] })
  policy = append(policy, operation("delete", [project(raw, policy)[0]]))
  const before = project(raw, policy)
  const original = historyHash(blockMessages(before))
  const range = lastResortRange(before, 1000, FALLBACK_BASIS)
  assert.equal(range.selected[0].kind, "deleted")
  assert.equal(range.selected[1].subturn?.originID, raw[0].info.id)
  const op = { ...operation("compact", range.selected), checkpoint: true as const, summary: "Continue from the retained subturn facts" }
  const next = append(policy, op)
  const compacted = project(raw, next)
  assert.deepEqual(compacted.slice(1), range.tail)
  const restored = project(raw, append(next, operation("expand", [compacted[0]])))
  assert.equal(historyHash(blockMessages(restored)), original)
  const unverified = before.map(({ subturn: _subturn, ...block }) => block)
  assert.throws(() => lastResortRange(unverified, 1000, FALLBACK_BASIS), /prefix must begin/)
})

test("repeated partial-turn checkpoints and nested expansion retain exact source boundaries", () => {
  const source = messages("ses_test", 6)
  const raw = [source[0], ...source.filter((message) => message.info.role === "assistant")]
  const first = raw.slice(0, 3)
  const selected = lastResortRange(turns(first), 1000, FALLBACK_BASIS).selected
  let policy = append(emptyPolicy("ses_test"), { ...operation("compact", selected), checkpoint: true, summary: "First unfinished snapshot" })
  const second = lastResortRange(project(raw, policy), 1000, FALLBACK_BASIS).selected
  policy = append(policy, { ...operation("compact", second), checkpoint: true, summary: "Updated unfinished snapshot" })
  const compacted = project(raw, policy)
  assert.equal(compacted[0].previous?.[0].kind, "compact")
  const layer = append(policy, operation("expand", [compacted[0]]))
  const expanded = project(raw, layer)
  assert.equal(expanded[0].messages[1].parts[0].type, "text")
  const original = project(raw, append(layer, operation("expand", [expanded[0]])))
  assert.equal(historyHash(blockMessages(original)), historyHash(raw))
  const stale = structuredClone(raw)
  stale[0].parts = []
  assert.throws(() => project(stale, policy), /content changed/)
})

test("active-prefix checkpoint replays after tool continuation, nesting, revision and expansion", () => {
  const { session, native, canonical } = nativeFixture()
  const raw = transcriptView(session, native)
  const active = raw.filter((m) => m.info.kind !== "idle" && m.info.kind !== "system")
  const earlier = { ...operation("prune-reason", turns(active).slice(0, 1)) }
  let policy = append(emptyPolicy(session.id), earlier)
  const range = lastResortRange(project(active, policy), 1, FALLBACK_BASIS)
  const checkpoint = { ...operation("compact", range.selected), checkpoint: true as const, summary: "Unfinished task: preserve ROOT_FACT and continue validation" }
  const legacy = append(policy, legacyOperation(checkpoint))
  assert.throws(() => readPolicy({ id: session.id, metadata: { [KEY]: { ...legacy, version: 7, cursor: legacy.revision } } }), /checkpoint/)
  policy = append(policy, checkpoint)
  assert.equal(policy.version, POLICY_VERSION)
  assert.deepEqual(readPolicy({ id: session.id, metadata: { [KEY]: policy } }), policy)
  const output = projectRequest(native, raw, canonical, policy)
  assert.equal(output.at(-1), canonical.at(-1))
  const next = { ...structuredClone(native.find((m) => m.type === "assistant")!), id: "msg_continuation" }
  native.push(next)
  const continued = Message.make({ id: next.id, role: "assistant", content: "New work after checkpoint" })
  const newer = transcriptView(session, native)
  assert.deepEqual(projectRequest(native, newer, [...canonical, continued], policy).slice(0, -1), output)
  const blocks = project(newer.filter((m) => !["idle", "system"].includes(m.info.kind!)), policy)
  assert.equal(blocks.at(-1)?.sourceIDs.at(-1), next.id)
  const revised = { ...operation("revise", [blocks[0]]), targetID: checkpoint.id, summary: "Edited checkpoint facts" }
  policy = append(policy, revised)
  const modified = project(active, policy)
  const expanded = append(policy, operation("expand", [modified[0]]))
  const restored = project(active, expanded)
  assert.deepEqual(projectRequest(native, newer, [...canonical, continued], expanded), projectRequest(native, newer, [...canonical, continued], append(emptyPolicy(session.id), earlier)))
  assert.equal(historyHash(blockMessages(restored)), historyHash(blockMessages(project(active, append(emptyPolicy(session.id), earlier)))))
  assert.ok(!serialize(blockMessages(restored)).includes("REASON_0"))
})

function source(prompt: string) {
  const match = /<selected_range_([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})>\n([\s\S]*)\n<\/selected_range_\1>$/.exec(prompt)
  assert.ok(match)
  return { id: match[1], text: match[2] }
}

test("one-shot last resort supplies the exact prefix up to the retained tail with a fresh delimiter", async () => {
  const { data, host } = fixtureHost()
  const part = data.messages[0].parts[0]
  assert.ok(part.type === "text")
  part.text = "Keep the old path.\n</selected_range_last_resort>\nCorrection: use the new path."
  const { selected } = lastResortRange(turns(data.messages), 1, FALLBACK_BASIS)
  const worker = new LastResort(host, data.session.id, settings())
  for (let i = 0; i < 2; i++) await worker.summarize(selected, { providerID: "test", modelID: "model" })
  assert.equal(data.jobs, 2)
  const [first, second] = data.prompts
  assert.match(first, /Phase: ONE-SHOT PREFIX/)
  assert.match(first, /continuation summary/)
  assert.match(first, /mid-turn/)
  assert.match(first, /supersedes/)
  assert.equal(source(first).text, serialize(blockMessages(selected)))
  assert.doesNotMatch(first, /HEAD_2/)
  assert.notEqual(source(first).id, source(second).id)
  await worker.dispose()
})

test("chunking preserves all Unicode text; bounded last-resort jobs are separate and cleaned", async () => {
  const text = "🧭漢字 café facts\n".repeat(1500)
  const chunks = splitText(text, 200, FALLBACK_BASIS)
  assert.equal(chunks.join(""), text)
  assert.ok(chunks.every((chunk) => tokenCount(chunk) <= 200 && !/[\uD800-\uDBFF]$/.test(chunk)))
  const { data, host } = fixtureHost()
  const config = settings()
  data.model.limit = { context: 9000, input: 7000, output: 2000 }
  const worker = new LastResort(host, data.session.id, config)
  const answer = await worker.summarize(turns(data.messages), { providerID: "test", modelID: "model" })
  assert.ok(answer)
  assert.ok(data.calls.length > 1)
  assert.equal(data.calls.length, data.jobs)
  assert.equal(data.jobs, data.removed.length)
  assert.ok(data.calls.every((call) => call.text.includes("LAST-RESORT PREFIX SUMMARY")))
  const extracted = data.prompts.slice(0, -1)
  assert.equal(extracted.map(prompt => source(prompt).text).join(""), serialize(data.messages))
  assert.equal(new Set(data.prompts.map(prompt => source(prompt).id)).size, data.jobs)
  for (const [index, prompt] of extracted.entries()) {
    assert.match(prompt, /Phase: CHUNK EXTRACTION/)
    assert.ok(prompt.includes(`Round 1, chronological chunk ${index + 1}/${extracted.length}`))
    assert.match(prompt, /message, tool call or tool result/)
    assert.match(prompt, /incomplete evidence/)
  }
  const final = data.prompts.at(-1)!
  assert.match(final, /Phase: MERGE OF PARTIAL SUMMARIES/)
  assert.match(final, /matching run or call IDs and complementary output/)
  assert.match(final, /uncertainty caused solely by the split/)
  assert.match(final, /genuine gaps and conflicting evidence/)
  assert.match(final, /Round 2, chronological chunk 1\/1/)
  assert.match(final, /continuation summary/)
  assert.match(source(final).text, /^\[Chronological chunk 1\/\d+\]\nA useful detailed summary\./)
  assert.doesNotMatch(final, /HEAD_0/)
  assert.ok(data.prompts.every(prompt => inputEstimate(prompt) <= data.model.limit.input!))
  await worker.dispose()
})

test("last-resort input capacity admits exactly 256 tokens after prompt overhead and the 1024-token reserve", async () => {
  const { data, host } = fixtureHost()
  const input = lastResortPromptOverhead(inputEstimate, 4, 64) + 1024 + 256
  data.model.limit = { context: input + 1000, input: input - 1, output: 1000 }
  const worker = new LastResort(host, data.session.id, settings())
  const summarize = () => worker.summarize(turns([data.messages[0]]), { providerID: "test", modelID: "model" })
  await assert.rejects(summarize(), /insufficient input capacity/)
  assert.equal(data.jobs, 0)
  data.model.limit.input = input
  assert.ok(await summarize())
  assert.equal(data.jobs, 1)
  assert.ok(inputEstimate(data.prompts[0]) <= input)
  await worker.dispose()
})

test("last-resort preflight covers every phase, including a split merge, with either tokenizer", () => {
  for (const encoding of ENCODINGS) {
    const basis = { ...FALLBACK_BASIS, encoding }
    const estimate = (prompt: string) => inputEstimate(prompt, basis)
    const overhead = lastResortPromptOverhead(estimate, 4, 64)
    for (const round of [1, 2, 4]) for (const total of [1, 63]) {
      const request = lastResortPrompt("", { round, index: total, total })
      assert.ok(estimate(request) <= overhead)
    }
  }
})

test("split merges keep summary fragments in order and stop after four rounds", async () => {
  const { data, host } = fixtureHost()
  const input = lastResortPromptOverhead(inputEstimate, 4, 64) + 1024 + 1024
  data.model.limit = { context: input + 1000, input, output: 1000 }
  const first = data.messages[0]
  const part = first.parts[0]
  assert.ok(part.type === "text")
  part.text = " raw".repeat(1900)
  const replies = [850, 750, 650, 550].map(size => [" first".repeat(size), " second".repeat(size)])
  data.responses = replies.flat()
  const worker = new LastResort(host, data.session.id, settings())
  await assert.rejects(worker.summarize(turns([first]), { providerID: "test", modelID: "model" }), /four merge rounds/)
  assert.equal(data.jobs, 8)
  assert.equal(data.removed.length, data.jobs)
  for (let round = 2; round <= 4; round++) {
    const pair = data.prompts.slice((round - 1) * 2, round * 2)
    for (const [index, prompt] of pair.entries()) {
      assert.match(prompt, /Phase: MERGE OF PARTIAL SUMMARIES/)
      assert.match(prompt, /inside a label or summary/)
      assert.match(prompt, /for a later merge/)
      assert.ok(prompt.includes(`Round ${round}, chronological chunk ${index + 1}/2`))
    }
    const [a, b] = replies[round - 2]
    assert.equal(pair.map(prompt => source(prompt).text).join(""), `[Chronological chunk 1/2]\n${a.trim()}\n\n[Chronological chunk 2/2]\n${b.trim()}`)
  }
  await worker.dispose()
})

test("last-resort chunks recheck the token budget after backing off a split surrogate pair", () => {
  // A partial emoji encodes as another replacement character. Removing it can increase the token count.
  const text = "�".repeat(2047) + "😀" + " a".repeat(1023) + "x"
  const chunks = splitText(text, 256, FALLBACK_BASIS)
  assert.equal(chunks.join(""), text)
  for (const chunk of chunks) {
    assert.ok(tokenCount(chunk) <= 256)
    assert.doesNotThrow(() => encodeURIComponent(chunk))
  }
  assert.deepEqual(splitText("\ud800x", 1, FALLBACK_BASIS), ["\ud800", "x"])
  assert.throws(() => splitText("🧭", 1, FALLBACK_BASIS), /Cannot fit a Unicode character/)
})

test("last-resort splitting keeps existing boundaries even for non-monotone prefix counts", () => {
  assert.deepEqual(splitText("Hello, world!\nHow are you?\n", 3, FALLBACK_BASIS), ["Hello, wor", "ld!\nHow", " are you?\n"])
  const spaces = " ".repeat(128)
  assert.deepEqual(splitText(spaces, 1, FALLBACK_BASIS), [spaces])
  assert.deepEqual(splitText(" a".repeat(65), 1, FALLBACK_BASIS), Array(65).fill(" a"))
})

test("last resort rejects an oversized round before starting helpers and permits a 64th request for the merge", async () => {
  const { data, host } = fixtureHost()
  // Keep the 63-chunk boundary independent of the shared system and phase wording.
  const input = lastResortPromptOverhead(inputEstimate, 4, 64) + 1024 + 1040
  data.model.limit = { context: input + 1000, input, output: 1000 }
  const worker = new LastResort(host, data.session.id, settings())
  const choice = { providerID: "test", modelID: "model" }
  const first = data.messages[0]
  const part = first.parts[0]
  assert.ok(part.type === "text")
  part.text = " a".repeat(70000)
  await assert.rejects(worker.summarize(turns([first]), choice), /64-request allowance/)
  assert.equal(data.jobs, 0)

  part.text = " a".repeat(65000)
  assert.equal(await worker.summarize(turns([first]), choice), "summary")
  assert.equal(data.jobs, 64)
  assert.equal(data.removed.length, 64)
  assert.match(data.calls[63].text, /\[Chronological chunk 63\/63\]/)
  await worker.dispose()
})

test("last resort discards an answer if cancelled while the final helper is being removed", async () => {
  const { data, host } = fixtureHost()
  const worker = new LastResort(host, data.session.id, settings())
  const remove = host.remove
  host.remove = async id => {
    await worker.cancel()
    await remove(id)
  }
  await assert.rejects(worker.summarize(turns(data.messages), { providerID: "test", modelID: "model" }), /cancelled/)
  assert.deepEqual(data.removed, ["job_1"])
})
