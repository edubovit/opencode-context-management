import { test } from "node:test"
import assert from "node:assert/strict"
import { Media, MediaPart, Message, type ToolResultPart } from "@opencode/ai"
import { budgetUnits, estimateBudget, type BudgetState } from "../src/budget.ts"
import { FALLBACK_BASIS, tokenCount } from "../src/tokens.ts"
import { syntheticImage } from "./media-fixture.ts"

const result = (value: ToolResultPart["result"]) => Message.tool({ id: "call_media", name: "screenshot", result: value })
const measure = (message: Message) => budgetUnits([message], [], {}, FALLBACK_BASIS).at(-1)!

test("typed tool-result images use the same allowance as direct media, never encoded-byte text counts", () => {
  const image = result({ type: "content", value: [syntheticImage] })
  const before = JSON.stringify(image)
  const direct = Message.user([MediaPart.make(Media.base64(syntheticImage.uri.split(",")[1], syntheticImage.mime))])
  assert.equal(measure(image).tokens, measure(direct).tokens)
  assert.equal(measure(image).tokens, 1500)
  assert.equal(JSON.stringify(image), before)
  const short = result({ type: "content", value: [{ ...syntheticImage, uri: "data:image/png;base64,AA==" }] })
  assert.equal(measure(short).tokens, measure(image).tokens)
  assert.notEqual(measure(short).key, measure(image).key, "Media identity must survive count normalization")
})

test("mixed tool content counts every text part and image/PDF without tokenizing file locations", () => {
  const first = { type: "text" as const, text: "Screenshot captured. 漢字 😀" }
  const last = { type: "text" as const, text: "Read the document next." }
  const pdf = { type: "file" as const, mime: "application/pdf", uri: syntheticImage.uri.replace("image/png", "application/pdf") }
  const message = result({ type: "content", value: [first, syntheticImage, pdf, syntheticImage, last] })
  assert.equal(measure(message).tokens, tokenCount(first.text) + tokenCount(last.text) + 5000)
  const remote = result({ type: "content", value: [{ ...syntheticImage, uri: "https://fixture.invalid/image.png?" + "long-query".repeat(10000) }] })
  assert.equal(measure(remote).tokens, 1500)
  assert.equal(measure(result({ type: "content", value: [] })).tokens, 0)
})

test("hoisted tool media labels add text without invalidating the measured attachment", () => {
  const name = "evidence/检查 1.png"
  const named = { ...syntheticImage, name }
  const labeled = budgetUnits([result({ type: "content", value: [named] })], [], {}, FALLBACK_BASIS)
  const media = labeled.at(-1)!
  assert.equal(media.tokens, 1500)
  const prior = [...labeled.slice(0, 2), media]
  const state: BudgetState = { version: 3, scope: "fixture", anchor: {
    reportID: "previous", prefix: { length: 1, hash: "" }, policy: "original", input: 4000, output: 100,
    matched: true, inputUnitCount: prior.length, units: prior,
  } }
  const reading = estimateBudget(labeled, state)
  assert.equal(reading.removed, 0)
  assert.equal(reading.added, tokenCount(name))
  assert.equal(reading.tokens, 4100 + tokenCount(name))
  assert.doesNotMatch(JSON.stringify(labeled), /evidence|data:image/)
  for (const mime of ["audio/wav", "video/mp4", "application/pdf"]) {
    const units = budgetUnits([result({ type: "content", value: [{ ...named, mime, uri: "file:local" }] })], [], {}, FALLBACK_BASIS)
    assert.equal(units.length, mime === "application/pdf" ? 3 : 4)
  }
})

test("inline audio and video use payload size for direct media and tool results, independent of URI headers", () => {
  const file = (mime: string, data: string) => result({ type: "content", value: [{ type: "file", mime, uri: `data:${mime};base64,${data}` }] })
  const direct = (media: Media.Asset) => Message.user([MediaPart.make(media)])
  const audio = "AAAA".repeat(325)
  assert.equal(measure(file("Audio/WAV; rate=16000", audio)).tokens, 2)
  assert.equal(measure(direct(Media.base64(audio, "audio/wav"))).tokens, 2)
  assert.equal(measure(direct(Media.bytes(new Uint8Array(975), "audio/wav"))).tokens, 2)
  assert.equal(measure(direct(Media.bytes(new Uint8Array(976), "audio/wav"))).tokens, 3)
  assert.equal(measure(file("video/mp4", audio)).tokens, 1500)
  const video = "AAAA".repeat(200000)
  const clip = measure(file("video/mp4", video))
  assert.equal(clip.tokens, 1600)
  assert.equal(measure(direct(Media.base64(video, "video/mp4"))).tokens, 1600)
  assert.notEqual(clip.key, measure(file("video/mp4", "BBBB" + video.slice(4))).key)
  const url = "https://fixture.invalid/audio?" + "x".repeat(10000)
  assert.equal(measure(direct(Media.url(url, { mediaType: "audio/wav" }))).tokens, 0)
  assert.equal(measure(result({ type: "content", value: [{ type: "file", mime: "audio/wav", uri: url }] })).tokens, 0)
  assert.equal(measure(file("APPLICATION/PDF; version=1.7", audio)).tokens, 2000)
})

test("text, JSON, errors and tool inputs still count base64 that is actually serialized as text", () => {
  for (const value of [
    { type: "text" as const, value: syntheticImage.uri },
    { type: "json" as const, value: { content: [syntheticImage] } },
    { type: "error" as const, value: { error: { message: "Failed" }, content: [syntheticImage] } },
  ]) {
    assert.equal(measure(result(value)).tokens, tokenCount(JSON.stringify(value)))
    assert.ok(measure(result(value)).tokens > 1_000_000)
  }
  assert.equal(measure(result({ type: "content", value: [{ type: "text", text: syntheticImage.uri }] })).tokens, tokenCount(syntheticImage.uri))
  const input = { data: syntheticImage.uri }
  assert.equal(measure(Message.assistant([{ type: "tool-call", id: "call", name: "upload", input }])).tokens, tokenCount(JSON.stringify(input)))
})

test("a new screenshot after a 27k provider report does not manufacture a million-token overload", () => {
  const state: BudgetState = { version: 3, scope: "fixture", anchor: { reportID: "msg_report", prefix: { length: 0, hash: "" }, policy: "original", input: 26959, output: 53, matched: true, inputUnitCount: 1, units: [{ key: "earlier", tokens: 29840 }] } }
  const image = measure(result({ type: "content", value: [{ type: "text", text: "Screenshot attached." }, syntheticImage] }))
  const reading = estimateBudget([...state.anchor!.units, image], state)
  assert.ok(reading.tokens < 35000, JSON.stringify(reading))
  assert.equal(reading.tokens, 27012 + image.tokens)
  assert.equal(reading.added, image.tokens)
  const sampled: BudgetState = { ...state, anchor: { ...state.anchor!, input: 32000, output: 53, inputUnitCount: 2, units: [...state.anchor!.units, image] } }
  const removed = estimateBudget(state.anchor!.units, sampled)
  assert.equal(removed.removed, image.tokens)
  assert.ok(removed.tokens > 30000, "Removing an image cannot invent credit for its encoded bytes")
})
