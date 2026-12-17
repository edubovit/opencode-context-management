import { test } from "node:test"
import assert from "node:assert/strict"
import { activeMessages, append, blockMessages, emptyPolicy, hash, historyHash, operation, project, readPolicy, replacement, replacementTokens, type Block, type Operation } from "../src/context.ts"
import { POLICY_VERSION, policySchema } from "../src/ledger.ts"
import { inheritFork } from "../src/fork.ts"
import { contentTokens } from "../src/metrics.ts"
import { transcriptView } from "../src/normalize.ts"
import { rememberPolicy, revertPolicy } from "../src/revert.ts"
import { ContextManager } from "../src/rpc.ts"
import { projectRequest } from "../src/projection.ts"
import { KEY } from "../src/config.ts"
import { legacyOperation, persistenceFixture } from "./persistence-fixture.ts"
import { nativeFixture, nativeSession } from "./native-fixtures.ts"
import { messages, pruneRule, session } from "./fixtures.ts"

const sourceHashes = [
  ["cace141d423d57c5b8077de5a0cb0b5f8e2081653250e406102387e08bb1c5f4", "1dc5d478bc877128a963196df9b3631e50138e2fbc694e8fc5f48a08cfaf19f4", "a34aecdf2a45754cb940d4fbbb259ea131a10c6107c3e9f7efa10769ba202dfb", "b308875007e49418a658baaad308979ea6764b0f201272717d070007f2ee752a", "3f77527e3d16432aebe177a65f43612c9597e481741ee9da1780da58568bfa40", "b982ba78d9e2def13c069a50587a038d1b46e5b47f453542e2999d40ed399471"],
  ["cace141d423d57c5b8077de5a0cb0b5f8e2081653250e406102387e08bb1c5f4", "0d573e4e55dcf4656016fff7a43ae9a98e4ef543735d79a87d8d2a6f8b1b8778", "3a03be4ef8a637e212b146a4241422390df7dfcb9546c685dc4a5e45d647ab0d", "47243d9194fd16187d31110bcd3bbb14b1d1eb7b263e998f020ec924d74cf171", "3f77527e3d16432aebe177a65f43612c9597e481741ee9da1780da58568bfa40", "535694597a850d5d7abbc57a921ecb2864020dbae83822de4b33e2c4af486c24"],
]
const requestHashes = [
  ["e1d21f474c9bb4fc221a27a4446cf39c8d26edd8c20bcfc404f0982e70786989", "db14790c9051afa2d0337d2cc29b4f87b0ce67be83eb859085a246b483196226", "8aa823b8723677d1642decca940e6aa1b79f424dc920a9ae1cba3753f9ffe32d", "a94497ac5edf3dca9d75ec7ff172d1cfb3beb67dcab37245d3b19a304309a484", "8aa823b8723677d1642decca940e6aa1b79f424dc920a9ae1cba3753f9ffe32d", "e1d21f474c9bb4fc221a27a4446cf39c8d26edd8c20bcfc404f0982e70786989"],
  ["e1d21f474c9bb4fc221a27a4446cf39c8d26edd8c20bcfc404f0982e70786989", "f8c6ab46e36011948b7f82dc603d5b766c14b1f4af75d93791e24fdc172db979", "d01bffe43edda53bf02710ebe96a8d92def2723793997babf84e23a335e1837c", "a94497ac5edf3dca9d75ec7ff172d1cfb3beb67dcab37245d3b19a304309a484", "d01bffe43edda53bf02710ebe96a8d92def2723793997babf84e23a335e1837c", "e1d21f474c9bb4fc221a27a4446cf39c8d26edd8c20bcfc404f0982e70786989"],
]

for (const version of [7, 8]) test(`format ${version} fingerprints and requests match the frozen 3.2.0 baseline through every operation`, () => {
  const index = version - 7
  const fixture = persistenceFixture(version === 8)
  assert.deepEqual(fixture.states.map((state) => state.source), sourceHashes[index])
  assert.deepEqual(fixture.states.map((state) => state.request), requestHashes[index])
  for (let length = 1; length <= fixture.policy.operations.length; length++) {
    const saved = { ...fixture.policy, version, revision: length, cursor: length, operations: fixture.policy.operations.slice(0, length).map((op, i) => ({ ...op, beforeHash: sourceHashes[index][i] })) }
    const before = structuredClone(saved)
    const policy = readPolicy({ id: fixture.session.id, metadata: { [KEY]: saved } })
    assert.equal(policy.version, POLICY_VERSION)
    assert.equal("cursor" in policy, false)
    assert.deepEqual(saved, before)
    assert.equal(hash(projectRequest(fixture.native, fixture.raw, fixture.canonical, policy)), requestHashes[index][length - 1])
    assert.deepEqual(readPolicy({ id: fixture.session.id, metadata: { [KEY]: JSON.parse(JSON.stringify(policy)) } }), policy)
    const next = append(policy, operation("prune-reason", [project(activeMessages(fixture.raw), policy).at(-1)!]))
    assert.deepEqual(next.operations.slice(0, length), policy.operations)
    assert.equal(next.version, POLICY_VERSION)
  }
})

const legacyIntro = "Earlier conversation range, replaced with an approved summary:"
const neutralIntro = "Summary of earlier conversation. It may omit details. Distinguish user requests from reported actions and results."

function checkSummary(block: Block, request: ReturnType<typeof projectRequest>, intro: string, text: string) {
  const expected = [intro, `[Context manager ${block.kind} summary of ${block.sourceIDs.length} original messages]\n${text}\n[End summary]`]
  const sent = request.filter(message => block.messages.some(m => m.info.id === message.id))
  assert.deepEqual(block.messages.flatMap(m => m.parts.flatMap(p => p.type === "text" ? [p.text] : [])), expected)
  assert.deepEqual(sent.flatMap(m => m.content.flatMap(p => p.type === "text" ? [p.text] : [])), expected)
}

test("format 15 replays old revisions exactly and uses a neutral introduction for new summaries and edits", () => {
  assert.equal(POLICY_VERSION, 15)
  const f = persistenceFixture()
  const saved = { ...f.policy, version: 14, revision: 3, operations: f.policy.operations.slice(0, 3) }
  const original = structuredClone(saved)
  const load = (value: unknown) => readPolicy({ id: f.session.id, metadata: { [KEY]: value } })
  let policy = load(saved)
  const active = activeMessages(f.raw)
  const blocks = () => project(active, policy)
  const request = () => projectRequest(f.native, f.raw, f.canonical, policy)
  const save = (op: Operation) => {
    const next = append(policy, op)
    policy = load(JSON.parse(JSON.stringify(next)))
    assert.deepEqual(policy, next)
  }
  const summarize = (mode: "compact" | "brief" | "revise", selected: Block[], summary: string) => {
    const op = { ...operation(mode, selected), summary, ...(mode === "revise" ? { targetID: selected[0].summaryID } : {}) }
    assert.equal(op.summaryFormat, 2)
    save(op)
    const block = blocks().find(b => b.summaryID === (op.targetID ?? op.id))!
    checkSummary(block, request(), neutralIntro, summary)
    assert.deepEqual(replacement(op, selected).messages, block.messages)
    assert.equal(replacementTokens(op, selected), contentTokens(block.messages, op.tokenizer))
  }
  assert.deepEqual(policy, { ...original, version: POLICY_VERSION })
  assert.equal(historyHash(blockMessages(blocks())), sourceHashes[0][3])
  assert.equal(hash(request()), requestHashes[0][2])
  const changed = structuredClone(policy)
  changed.operations[1].summaryFormat = 2
  assert.throws(() => project(active, changed), /content changed/)
  assert.throws(() => projectRequest(f.native, f.raw, f.canonical, changed), /content changed/)
  const legacy = blocks()[0]
  summarize("brief", [blocks()[1]], "New finding")
  assert.deepEqual(blocks()[0], legacy)
  checkSummary(legacy, request(), legacyIntro, "Corrected detailed findings")
  summarize("revise", [legacy], "New correction")
  assert.doesNotMatch(JSON.stringify(request()), /approved summary/)
  const revised = blocks(), revisedRequest = request()
  summarize("compact", revised, "Both findings")
  save(operation("expand", blocks()))
  assert.deepEqual(blocks(), revised)
  assert.deepEqual(request(), revisedRequest)
  save(operation("expand", blocks()))
  assert.equal(hash(request()), requestHashes[0][0])
  save(operation("expand", [blocks()[0]]))
  assert.deepEqual(blockMessages(blocks()), active)
  assert.deepEqual(request(), f.canonical)
  assert.deepEqual(policy.operations.slice(0, 3), original.operations)
  assert.deepEqual(saved, original)
})

test("fork and cold revert keep the latest retained summary text and format when opening a crossing summary", () => {
  const { session, native, canonical } = nativeFixture()
  const raw = transcriptView(session, native)
  let policy = emptyPolicy(session.id)
  const blocks = () => project(activeMessages(raw), policy)
  for (const index of [0, 1]) {
    const old = legacyOperation({ ...operation("brief", [blocks()[index]]), summary: "Old text" })
    policy = append(policy, old)
    policy = append(policy, legacyOperation({ ...operation("revise", [blocks()[index]]), targetID: old.id, summary: `Old revision ${index}` }))
  }
  const second = blocks()[1]
  policy = append(policy, { ...operation("revise", [second]), targetID: second.summaryID, summary: "Latest revision" })
  policy = rememberPolicy(raw, append(policy, { ...operation("compact", blocks()), summary: "Crossing summary" }))
  const prefix = native.slice(0, native.findIndex(m => m.id === "msg_u2"))
  const incoming = canonical.slice(0, canonical.findIndex(m => m.id === "msg_u2"))
  const retained = transcriptView(session, prefix)
  const fork = { ...nativeSession("ses_fork"), fork: { sessionID: session.id, boundary: { type: "before" as const, messageID: "msg_u2" } } }
  const copied = prefix.map(m => ({ ...m, id: `copy_${m.id}` }))
  const remapped = incoming.map(m => m.id ? { ...m, id: `copy_${m.id}` } : m)
  for (const [next, history, source, input] of [
    [revertPolicy(retained, policy), retained, prefix, incoming],
    [inheritFork(session, native, fork, copied, policy), transcriptView(fork, copied), copied, remapped],
  ] as const) {
    assert.deepEqual(next.operations.map(op => op.mode), ["brief", "brief"])
    assert.equal("summaryFormat" in next.operations[0], false)
    assert.equal(next.operations[1].summaryFormat, 2)
    assert.deepEqual(readPolicy({ id: next.sessionID, metadata: { [KEY]: JSON.parse(JSON.stringify(next)) } }), next)
    const active = activeMessages(history)
    const summaries = project(active, next)
    const sent = projectRequest(source, history, input, next)
    checkSummary(summaries[0], sent, legacyIntro, "Old revision 0")
    checkSummary(summaries[1], sent, neutralIntro, "Latest revision")
    const restored = append(next, operation("expand", summaries))
    assert.deepEqual(blockMessages(project(active, restored)), active)
    assert.deepEqual(projectRequest(source, history, input, restored), input)
  }
})

test("summary format is optional only on format 15 summary creation and revision operations", () => {
  const base = emptyPolicy("ses_test")
  const blocks = project(messages(), base)
  const summary = { ...operation("brief", blocks), summary: "Saved text" }
  const read = (value: unknown) => readPolicy({ id: base.sessionID, metadata: { [KEY]: value } })
  for (const version of [7, 8, 9, 10, 11, 12, 13, 14]) {
    const saved = { ...append(base, summary), version, ...(version < 9 ? { cursor: 1 } : {}) }
    const original = structuredClone(saved)
    assert.throws(() => read(saved), /format 15/)
    assert.deepEqual(saved, original)
  }
  for (const summaryFormat of [undefined, null, 0, 1, 3, "2"]) {
    assert.throws(() => read({ ...append(base, summary), operations: [{ ...summary, summaryFormat }] }))
  }
  for (const op of [
    operation("tool-prune", blocks, pruneRule()), operation("tool-prune-all", blocks),
    { ...operation("tool-delete", blocks), pruneReason: true as const }, operation("prune-reason", blocks),
    operation("delete", blocks), { ...operation("partition", blocks), cuts: [] },
    { ...operation("expand", blocks), summaryIDs: [summary.id] },
  ]) {
    assert.equal("summaryFormat" in op, false)
    assert.deepEqual(read(append(base, op)), append(base, op))
    assert.throws(() => read(append(base, { ...op, summaryFormat: 2 })), /summary format/)
  }
})

test("unsupported, foreign and damaged ledgers are refused without resetting metadata", () => {
  const valid = emptyPolicy("ses_test")
  const values: unknown[] = [null, [], {}, ...[1, 2, 3, 4, 5, 6, POLICY_VERSION + 1, "14"].map((version) => ({ ...valid, version })), { ...valid, sessionID: "ses_other" }, { ...valid, revision: 1 }, { ...valid, cursor: 0 }]
  for (const version of [7, 8]) for (const cursor of [-1, 1, 0.5]) values.push({ ...valid, version, cursor })
  for (const value of values) {
    const metadata = { unrelated: "keep", [KEY]: value }
    const original = structuredClone(metadata)
    assert.throws(() => readPolicy({ id: "ses_test", metadata }))
    assert.deepEqual(metadata, original)
  }
})

test("only append-only token operations enter the ledger or RPC commit", () => {
  const raw = messages()
  const op = operation("tool-prune", project(raw, emptyPolicy("ses_test")), pruneRule())
  const valid = append(emptyPolicy("ses_test"), op)
  for (const edit of [
    { mode: "unprune" }, { id: "" }, { sourceIDs: [] }, { sourceIDs: ["same", "same"] }, { created: -1 }, { beforeTokens: NaN },
    { rule: { threshold: 8000, head: 2000, tail: 2000 } }, { rule: { ...op.rule, head: 5000 } },
    { mode: "tool-delete", rule: undefined }, { mode: "brief", rule: undefined, summary: " " }, { checkpoint: true }, { summaryFormat: 2 },
  ]) {
    const policy = { ...valid, operations: [{ ...op, ...edit }] }
    assert.throws(() => readPolicy({ ...session(), metadata: { [KEY]: policy } }))
    assert.equal(policySchema.safeParse(policy).success, false)
    assert.equal(ContextManager.methods.commit.input.safeParse({ sessionID: "ses_test", policy, expected: { revision: 0, fingerprint: "source" } }).success, false)
  }
  assert.throws(() => readPolicy({ ...session(), metadata: { [KEY]: { ...valid, revision: 2, operations: [op, op] } } }), /identity/)
})
