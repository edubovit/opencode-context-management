import { test } from "node:test"
import assert from "node:assert/strict"
import { Message, ReasoningPart, TextPart, ToolCallPart } from "@opencode/ai"
import type { SessionMessageInfo } from "@opencode/client"
import { append, emptyPolicy, operation, project, activeMessages, type Mode } from "../src/context.ts"
import { projectRequest, validateNativePolicy } from "../src/projection.ts"
import { transcriptView } from "../src/normalize.ts"
import { nativeFixture, nativeSession } from "./native-fixtures.ts"
import { pruneRule } from "./fixtures.ts"

function fixture() {
  const native: SessionMessageInfo[] = [
    { id: "msg_user", type: "user", text: "Question", time: { created: 1 } },
    { id: "msg_assistant", type: "assistant", agent: "build", model: { providerID: "fixture", id: "model" }, time: { created: 2, completed: 4 }, finish: "stop", content: [
      { type: "reasoning", text: "REASON", native: { encrypted: "opaque" } },
      { type: "tool", id: "call_fixture", name: "fixture", time: { created: 2, completed: 3 }, native: { signature: "call-proof" }, state: { status: "completed", input: { keep: "input" }, content: [{ type: "text", text: "HEAD " + "long output ".repeat(500) + " TAIL" }, { type: "file", mime: "image/png", uri: "data:image/png;base64,AA==", name: "image.png" }] } },
      { type: "text", text: "ANSWER" },
    ] },
    { id: "msg_idle", type: "idle", outcome: "succeeded", time: { created: 5 } },
    { id: "msg_next", type: "user", text: "Next", time: { created: 6 } },
  ]
  const assistant = native[1]
  assert.equal(assistant.type, "assistant")
  const tool = assistant.content[1]
  assert.equal(tool.type, "tool")
  assert.equal(tool.state.status, "completed")
  const request = [
    Message.system("Chronological system context without ID"),
    Message.make({ id: "msg_user", role: "user", content: "Question" }),
    Message.make({ id: assistant.id, role: "assistant", content: [
      ReasoningPart.make("REASON", { native: { fixture: { encrypted: "opaque" } } }),
      ToolCallPart.make({ id: tool.id, name: tool.name, input: tool.state.input, native: { fixture: tool.native! } }),
      TextPart.make("ANSWER", { native: { fixture: { phase: "final" } } }),
    ] }),
    Message.tool({ id: tool.id, name: tool.name, result: { type: "content", value: tool.state.content }, native: { fixture: { resultProof: "result-proof" } } }),
    Message.make({ id: "msg_next", role: "user", content: "Next" }),
  ]
  const apply = (mode: Mode, incoming = request, index = 0) => {
    const raw = transcriptView(nativeSession(), native)
    const selected = project(activeMessages(raw), emptyPolicy("ses_native"))[index]
    const op = { ...operation(mode, [selected], mode === "tool-prune" ? pruneRule({ threshold: 200, head: 15, tail: 15 }) : undefined), ...(mode === "tool-delete" ? { pruneReason: true as const } : {}) }
    const policy = append(emptyPolicy("ses_native"), op)
    validateNativePolicy(native, raw, policy)
    return projectRequest(native, raw, incoming, policy)
  }
  return { native, request, tool, assistant, apply }
}

test("provisional async results cannot authorize editing a selected tool pair", () => {
  const { request, apply } = fixture()
  const result = request[3]
  assert.equal(result.role, "tool")
  const running = Message.tool({ ...result.content[0], running: true })
  for (const input of [request.with(3, running), request.toSpliced(3, 0, running)]) {
    assert.throws(() => apply("tool-prune-all", input), /provisional/)
    assert.throws(() => apply("delete", input), /provisional/)
    assert.deepEqual(apply("delete", input, 1), input.slice(0, -1))
  }
})

test("all-output projection pairs ID-less results and preserves calls, text metadata and source", () => {
  const { native, request, apply } = fixture()
  const before = JSON.stringify({ native, request })
  const output = apply("tool-prune-all")
  assert.equal(JSON.stringify({ native, request }), before)
  for (const index of [0, 1, 2, 4]) assert.equal(output[index], request[index])
  const result = output[3].content[0]
  assert.equal(result.type, "tool-result")
  assert.deepEqual(result.result, { type: "text", value: "[Tool output pruned]" })
  assert.ok(!("providerMetadata" in result))
  assert.ok(!("native" in result))
  assert.doesNotMatch(JSON.stringify(output), /long output|image\/png/)
})

test("reasoning removal drops whole signed parts and leaves results and visible text intact", () => {
  const { request, apply } = fixture()
  const output = apply("prune-reason")
  assert.equal(output[3], request[3])
  assert.deepEqual(output[2].content, request[2].content.slice(1))
  assert.doesNotMatch(JSON.stringify(output), /REASON|encrypted/)
})

test("large pruning preserves attachments and provider result metadata and respects earlier redactions", () => {
  const { request, apply } = fixture()
  const output = apply("tool-prune")
  assert.equal(output[2], request[2])
  const result = output[3].content[0]
  assert.equal(result.type, "tool-result")
  assert.equal(result.result.type, "content")
  assert.deepEqual(result.native, { fixture: { resultProof: "result-proof" } })
  assert.match(JSON.stringify(result.result.value[0]), /HEAD[\s\S]*middle omitted[\s\S]*TAIL/)
  assert.deepEqual(result.result.value[1], { type: "file", mime: "image/png", uri: "data:image/png;base64,AA==", name: "image.png" })
  request[3] = Message.tool({ id: "call_fixture", name: "fixture", result: { type: "text", value: "already redacted" } })
  assert.equal(apply("tool-prune")[3], request[3])
})

test("whole-call deletion removes paired results, reasoning and empty wrappers", () => {
  const { request, apply } = fixture()
  const output = apply("tool-delete")
  assert.equal(output.length, 4)
  assert.deepEqual(output[2].content, [request[2].content[2]])
  assert.doesNotMatch(JSON.stringify(output), /call_fixture|REASON/)
  assert.equal(request[2].role, "assistant")
  request[2] = Message.make({ ...request[2], content: request[2].content.slice(0, 2) })
  assert.equal(apply("tool-delete").length, 3)
})

test("error pruning removes interruption content and attachments without changing the result kind", () => {
  const { request, tool, apply } = fixture()
  tool.state = { status: "error", input: {}, error: { type: "tool.execution", message: "ERROR_SECRET" }, content: [{ type: "text", text: "INTERRUPTED_SECRET" }, { type: "file", mime: "image/png", uri: "FILE_SECRET" }] }
  request[3] = Message.tool({ id: tool.id, name: tool.name, result: { type: "error", value: { error: tool.state.error, content: tool.state.content } } })
  const output = apply("tool-prune-all")
  const result = output[3].content[0]
  assert.equal(result.type, "tool-result")
  assert.equal(result.result.type, "error")
  assert.doesNotMatch(JSON.stringify(output), /SECRET/)
})

test("large error pruning uses the current canonical result and rejects unknown shapes", () => {
  const { request, tool, apply } = fixture()
  tool.state = { status: "error", input: {}, error: { type: "tool.execution", message: "RAW_SECRET" } }
  request[3] = Message.tool({ id: tool.id, name: tool.name, result: { type: "error", value: { error: { type: "tool.execution", message: "HEAD " + "redacted text ".repeat(500) }, content: [{ type: "text", text: "TAIL" }] } } })
  const output = apply("tool-prune")
  assert.doesNotMatch(JSON.stringify(output), /SECRET/)
  assert.match(JSON.stringify(output), /HEAD[\s\S]*middle omitted[\s\S]*TAIL/)
  request[3] = Message.tool({ id: tool.id, name: tool.name, result: { type: "error", value: "unexpected" } })
  assert.throws(() => apply("tool-prune"), /Unsupported error-result/)
})

test("historical streaming and running calls must settle before any edit", () => {
  const { tool, apply } = fixture()
  for (const state of [{ status: "streaming" as const, input: "{" }, { status: "running" as const, input: {}, metadata: {} }]) {
    tool.state = state
    for (const mode of ["prune-reason", "tool-prune", "tool-prune-all", "tool-delete"] as const)
      assert.throws(() => apply(mode), /settle unfinished/)
  }
})

test("projection rejects role drift, unknown calls, duplicate results and missing pairs", () => {
  const { request, apply } = fixture()
  assert.throws(() => apply("prune-reason", request.map((message) => message.id === "msg_assistant" ? Message.make({ id: message.id, role: "user", content: "Wrong role" }) : message)), /Request role/)
  assert.throws(() => apply("prune-reason", request.map((message) => message.role === "assistant" ? Message.make({ ...message, content: [...message.content, ToolCallPart.make({ id: "unknown", name: "unknown", input: {} })] }) : message)), /unexpected tool call/)
  assert.throws(() => apply("tool-prune-all", [...request, request[3]]), /Duplicate selected/)
  assert.throws(() => apply("delete", [request[3], ...request]), /result|pair/)
  assert.throws(() => apply("delete", [...request, { ...request[3], id: "unknown_wrapper" }]), /result|pair/)
  for (const role of ["tool", "assistant"]) assert.throws(() => apply("tool-prune-all", request.filter((message) => message.role !== role)), /absent/)
  assert.throws(() => apply("tool-prune-all", [...request.slice(0, 3), Message.tool({ id: "call_fixture", name: "wrong", result: "output" }), request[4]]), /identity/)
})

test("opaque state is refused and failed reasoning is retained while unselected hosted results remain unchanged", () => {
  const { request, assistant, apply } = fixture()
  assert.throws(() => apply("tool-prune-all", request.map((message) => message.role === "assistant" ? Message.make({ ...message, native: { fixture: { opaque: "replay" } } }) : message)), /Opaque/)
  assistant.error = { type: "aborted", message: "interrupted" }
  assert.deepEqual(apply("prune-reason"), request)
  delete assistant.error
  const result = request[3].content[0]
  assert.equal(result.type, "tool-result")
  request[3] = Message.tool({ ...result, providerExecuted: true })
  assert.throws(() => apply("tool-prune-all"), /Opaque provider-executed/)
  assert.deepEqual(apply("tool-prune-all", request, 1), request)
})

test("interrupted reasoning without a message error is not mistaken for removable visible reasoning", () => {
  const { request, assistant, apply } = fixture()
  const reasoning = assistant.content[0]
  assert.equal(reasoning.type, "reasoning")
  reasoning.time = { created: 2 }
  assert.equal(request[2].role, "assistant")
  request[2] = Message.make({ ...request[2], content: [{ type: "text", text: reasoning.text }, ...request[2].content.slice(1)] })
  for (const mode of ["prune-reason", "tool-delete"] as const) assert.ok(JSON.stringify(apply(mode)).includes("REASON"))
  assert.ok(JSON.stringify(apply("tool-prune-all")).includes("REASON"))
})

test("deletion preserves an independent incoming tool pair that reuses a call ID", () => {
  const { request, apply, tool } = fixture()
  const unrelated = [
    Message.make({ id: "other", role: "assistant", content: [ToolCallPart.make({ id: tool.id, name: "unrelated", input: {} })] }),
    Message.tool({ id: tool.id, name: "unrelated", result: "preserve" }),
  ]
  assert.deepEqual(apply("delete", [...request, ...unrelated]), [request[0], request[4], ...unrelated])
})

test("hook and constructor metadata are guarded, removed on all-output pruning and restored from the current input", () => {
  const { session, native, canonical } = nativeFixture()
  const raw = transcriptView(session, native)
  const empty = emptyPolicy(session.id)
  const first = project(activeMessages(raw), empty)[0]
  const all = append(empty, operation("tool-prune-all", [first]))
  const large = append(empty, operation("tool-prune", [first], pruneRule({ threshold: 200, head: 15, tail: 15 })))
  const expanded = append(all, operation("expand", [project(activeMessages(raw), all)[0]]))
  const index = canonical.findIndex(message => message.role === "tool")
  const wrapper = canonical[index]
  assert.equal(wrapper.role, "tool")
  const assistant = canonical[index - 1]
  assert.equal(assistant.role, "assistant")
  const [reasoning, call, answer] = assistant.content
  assert.equal(call.type, "tool-call")
  // Message.tool includes an own native key even when undefined. A hook result has only providerMetadata.
  const { native: _native, providerMetadata: _providerMetadata, result: original, ...fields } = wrapper.content[0]
  const proof = { fixture: { id: "CURRENT_RESULT" } }
  const hook = { providerMetadata: proof }
  const constructed = { native: proof }
  const base = { ...fields, result: original }
  assert.deepEqual(Message.tool({ ...base, ...hook }).content[0], { ...base, ...constructed })
  for (const metadata of [
    hook, constructed, { ...hook, native: undefined }, { ...hook, ...constructed },
    { ...hook, native: { fixture: { id: "CURRENT_RESULT_NATIVE" } } },
  ]) {
    const result = { ...base, ...metadata }
    const input = canonical.with(index, { ...wrapper, content: [result] })
    const before = structuredClone(input)
    const cut = projectRequest(native, raw, input, large)[index].content[0]
    assert.equal(cut.type, "tool-result")
    const { result: shortened, ...preserved } = cut
    assert.match(JSON.stringify(shortened), /middle omitted/)
    assert.deepEqual(preserved, { ...fields, ...metadata })
    const replaced = projectRequest(native, raw, input, all)
    assert.deepEqual(replaced[index].content[0], { ...fields, result: { type: "text", value: "[Tool output pruned]" } })
    assert.doesNotMatch(JSON.stringify(replaced), /CURRENT_RESULT/)
    const restored = projectRequest(native, raw, input, expanded)
    assert.deepEqual(restored, input)
    assert.equal(restored[index], input[index])
    assert.deepEqual(structuredClone(input), before)
    const hostedResult = { ...result, providerExecuted: true }
    const hosted = input.with(index, { ...wrapper, content: [hostedResult] })
    const inline = input.toSpliced(index - 1, 2, {
      ...assistant, content: [reasoning, { ...call, ...metadata, providerExecuted: true }, hostedResult, answer],
    })
    const opaque = input.map(message => message.role === "assistant" ? { ...message, ...metadata } : message)
    for (const policy of [large, all]) {
      assert.throws(() => projectRequest(native, raw, hosted, policy), /Opaque provider-executed/)
      assert.throws(() => projectRequest(native, raw, inline, policy), /Opaque provider-executed/)
      assert.throws(() => projectRequest(native, raw, opaque, policy), /Opaque message-level/)
    }
  }
})

test("role-safe pruning preserves read-only hook message metadata without adding it to result parts", () => {
  const { request, apply } = fixture()
  const incoming = request.map(message => message.role === "assistant" ? { ...message, metadata: { hookOnly: "stored" } } : message)
  const result = apply("prune-reason", incoming)
  assert.deepEqual(Reflect.get(result[2], "metadata"), { hookOnly: "stored" })
  assert.ok(result[2].content.every(part => !("metadata" in part)))
  assert.equal(result[3], request[3])
})

test("failed responses do not block combined pruning or change inputs", () => {
  const { session, native, canonical } = nativeFixture()
  const failed = native.find((message) => message.id === "msg_a1")!
  assert.equal(failed.type, "assistant")
  failed.error = { type: "provider.transport", message: "Synthetic failure" }
  failed.content.push({ type: "reasoning", text: "", time: { created: 13, completed: 14 } })
  const raw = transcriptView(session, native)
  const empty = emptyPolicy(session.id)
  const selected = project(activeMessages(raw), empty)
  const op = operation("tool-prune", selected, pruneRule())
  const policy = append(empty, { ...op, pruneReason: true })
  const before = JSON.stringify({ native, raw, canonical, policy })
  for (const check of [() => validateNativePolicy(native, raw, policy), () => projectRequest(native, raw, canonical, policy)])
    assert.doesNotThrow(check)
  assert.equal(JSON.stringify({ native, raw, canonical, policy }), before)
  assert.doesNotThrow(() => validateNativePolicy(native, raw, append(empty, op)))
  assert.doesNotThrow(() => projectRequest(native, raw, canonical, append(empty, op)))
})

test("multiple failed and interrupted attempts do not block disjoint pruning", () => {
  const { session, native, canonical } = nativeFixture()
  const failed = native.find((message) => message.id === "msg_a0")!
  const interrupted = native.find((message) => message.id === "msg_a2")!
  assert.equal(failed.type, "assistant")
  assert.equal(interrupted.type, "assistant")
  failed.error = { type: "aborted", message: "Synthetic failure" }
  interrupted.content.push({ type: "reasoning", text: "Interrupted", time: { created: 23 } })
  const duplicate = { ...failed, id: "msg_extra", content: [{ type: "reasoning" as const, text: "Another failed attempt" }] }
  native.splice(native.indexOf(failed) + 1, 0, duplicate)
  canonical.splice(canonical.findIndex((message) => message.id === failed.id) + 1, 0, Message.make({ id: duplicate.id, role: "assistant", content: "Another failed attempt" }))
  const raw = transcriptView(session, native)
  const empty = emptyPolicy(session.id)
  const blocks = project(activeMessages(raw), empty)
  const policy = append(append(empty, operation("prune-reason", [blocks[2]])), operation("prune-reason", [blocks[0]]))
  for (const check of [() => validateNativePolicy(native, raw, policy), () => projectRequest(native, raw, canonical, policy)])
    assert.doesNotThrow(check)
  const safe = append(empty, operation("prune-reason", [blocks[1]]))
  assert.doesNotThrow(() => validateNativePolicy(native, raw, safe))
  assert.doesNotThrow(() => projectRequest(native, raw, canonical, safe))
})

test("failed reasoning remains editable after summaries and deletions", () => {
  for (const mode of ["compact", "delete"] as const) {
    const { session, native, canonical } = nativeFixture()
    for (const message of native) if (message.type === "assistant" && ["msg_a0", "msg_a2"].includes(message.id))
      message.error = { type: "aborted", message: "Synthetic failure" }
    const raw = transcriptView(session, native)
    const empty = emptyPolicy(session.id)
    const before = project(activeMessages(raw), empty)
    const reduced = append(empty, { ...operation(mode, before.slice(0, 2)), ...(mode === "compact" ? { summary: "Earlier turns" } : {}) })
    const selected = project(activeMessages(raw), reduced)
    assert.equal(selected.length, 2)
    const policy = append(reduced, operation("prune-reason", selected))
    for (const check of [() => validateNativePolicy(native, raw, policy), () => projectRequest(native, raw, canonical, policy)])
      assert.doesNotThrow(check)
  }
})

test("failed reasoning in split continuations is retained", () => {
  const { session, native, canonical } = nativeFixture()
  const failed: SessionMessageInfo = {
    id: "msg_tail", type: "assistant", agent: "build", model: session.model!, time: { created: 4, completed: 5 },
    error: { type: "aborted", message: "Synthetic failure" }, content: [{ type: "reasoning", text: "Failed tail" }],
  }
  native.splice(native.findIndex((message) => message.id === "msg_idle0"), 0, failed)
  canonical.splice(canonical.findIndex((message) => message.id === "msg_u1"), 0, Message.make({ id: failed.id, role: "assistant", content: "Failed tail" }))
  const raw = transcriptView(session, native)
  const empty = { ...emptyPolicy(session.id), turnEnds: ["msg_a0"] }
  const blocks = project(activeMessages(raw), empty)
  assert.equal(blocks.length, 4)
  const policy = append(empty, operation("prune-reason", [blocks[1]]))
  for (const check of [() => validateNativePolicy(native, raw, policy), () => projectRequest(native, raw, canonical, policy)])
    assert.doesNotThrow(check)
  assert.match(JSON.stringify(project(activeMessages(raw), policy)), /Failed tail/)
})
