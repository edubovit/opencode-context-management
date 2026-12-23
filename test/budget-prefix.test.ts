import assert from "node:assert/strict"
import { test } from "node:test"
import type { SessionMessageInfo } from "@opencode/client"
import { BUDGET_VERSION, nativePrefixes, prepareBudget, recordRequest } from "../src/budget.ts"
import { hash, historyHash } from "../src/fingerprint.ts"
import { transcriptView } from "../src/normalize.ts"
import { FALLBACK_BASIS } from "../src/tokens.ts"
import { nativeFixture } from "./native-fixtures.ts"

test("native prefixes and long normalized histories preserve the original canonical array hashes", () => {
  const { session, native } = nativeFixture()
  const user = native[0]
  assert.ok(user.type === "user")
  user.text = "Я🦀e\u0301\n\t\"\\\ud800"
  user.files = undefined
  user.metadata = { z: [null, null, { b: true, a: false }], a: { "10": 0, "2": 1, lower: "\udfff" } }

  const prefix = nativePrefixes(native)
  for (let length = 0; length <= native.length; length++) {
    assert.deepEqual(prefix(length), { length, hash: hash(native.slice(0, length)) })
  }
  // Frozen before streaming, including a repeated lookup and a rewind.
  assert.equal(prefix(native.length).hash, "5989ada02c6fa9f50a4534e4fa3fe791aa4f2818a976339985645531d8d8396a")
  assert.equal(prefix(1).hash, "9fed94e9fac70997802d8292404ee12b8190b418e411696078b7d8dce81db36d")
  assert.equal(prefix(native.length).hash, hash(native))
  const raw = transcriptView(session, native)
  assert.equal(historyHash(Array.from({ length: 10 }, () => raw).flat()), "59ab743a0252e305aaf096fd86ac259b1ec08436f7058ced72c6b6c54bf7b4ed")
})

test("pairing, anchoring and recording share one lazy pass over the hook's native messages", () => {
  const identity = { scope: "scope", agent: "build", model: { providerID: "fixture", id: "model" } }
  const reads = [0, 0]
  const question = (i: number): SessionMessageInfo => ({
    id: `msg_user${i}`, type: "user", time: { created: 1 + i * 3 },
    get text() { reads[i]++; return `Question ${i}` },
  })
  const native: SessionMessageInfo[] = [question(0), {
    id: "msg_reply", type: "assistant", agent: identity.agent, model: identity.model,
    time: { created: 2, completed: 3 }, finish: "stop", content: [{ type: "text", text: "Answer" }],
    tokens: { input: 500, output: 20, reasoning: 0, cache: { read: 0, write: 0 } },
  }, question(1)]
  const saved = recordRequest({ version: BUDGET_VERSION, scope: identity.scope }, [native[0]], [], "previous")
  const direct = prepareBudget(identity, native, [], [], {}, FALLBACK_BASIS, "current", saved)
  reads.fill(0)

  const prefix = nativePrefixes(native)
  const state = prepareBudget(identity, native, [], [], {}, FALLBACK_BASIS, "current", saved, undefined, prefix)
  assert.equal(state.anchor?.matched, true)
  assert.deepEqual(state, direct)
  assert.deepEqual(reads, [1, 0])
  const next = recordRequest(state, native, [], "current", prefix)
  assert.deepEqual(reads, [1, 1])
  assert.deepEqual(state.anchor?.prefix, { length: 2, hash: hash(native.slice(0, 2)) })
  assert.deepEqual(next.pending?.prefix, { length: 3, hash: hash(native) })
})
