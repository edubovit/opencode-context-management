import assert from "node:assert/strict"
import path from "node:path"
import { terminal } from "./terminal.ts"
import type { fixture } from "./host-fixture.ts"
import type { Controller } from "../src/controller.ts"
import { tokenCount } from "../src/tokens.ts"
import { operation, replacementTokens } from "../src/context.ts"

export async function verifyInspector(test: Awaited<ReturnType<typeof fixture>>, controller: Controller, executable: string) {
  const output = path.join(test.root, "inspector-tui.log")
  const child = terminal({ executable, url: test.url, project: test.project, sessionID: controller.sessionID, env: test.env, output })
  const sleep = () => new Promise((resolve) => setTimeout(resolve, 250))
  const keys = async (keys: string) => { child.keys(keys); await sleep() }
  const seen = (text: string) => test.until(async () => (await child.text()).includes(text), `inspector UI: ${text}`)
  // The ledger can be committed before the inspector finishes its refresh.
  // Wait for this transition's row and the enabled shortcuts in the same frame.
  const ready = (row: string, notice: string, reasoningRemoved?: boolean) => test.until(async () => {
    const frame = await child.text()
    return frame.includes(row) && frame.includes(notice) && frame.includes("Ctrl+E restore") &&
      (reasoningRemoved === undefined || frame.includes("reasoning removed") === reasoningRemoved)
  }, `inspector ready: ${row}, ${notice}`)
  let releaseProgress: (() => void) | undefined
  let releaseReview: (() => void) | undefined
  let completed = false
  try {
    await seen("Context manager production sm")
    const before = test.requests.length
    await keys("/context-manager")
    await test.until(async () => /\/context-manager\s+Context manager/.test(await child.text()), "context manager slash command available")
    await keys("\r")
    await seen("Local text")
    await seen("Ready.")
    await seen("Overview")
    assert.ok(!(await child.text()).includes("Runtime inventory"))
    await keys("v")
    await seen("LOCAL CONTEXT")
    await keys("v")
    await seen("Content")
    await keys("v")
    await seen("Runtime")
    await keys("v")
    await seen("Overview")
    assert.equal(test.requests.length, before)
    await keys(" ")
    await keys(" ")
    await keys("c")
    await seen("Compaction configuration")
    await keys("\x1b[H")
    await keys(" ")
    await keys("\r")
    await test.until(async () => (await controller.load()).policy.operations.at(-1)?.mode === "prune-reason", "UI reasoning prune")
    await ready("Turn 1 · USER", "Pruning applied.", true)
    const revision = (await controller.load()).policy.revision
    await keys("\x0f")
    await seen("Search sessions and projects")
    await keys("c")
    await keys("\x1b")
    await seen("Local text")
    assert.ok(!(await child.text()).includes("Compaction configuration"))
    assert.equal((await controller.load()).policy.revision, revision)
    await keys("\r")
    await seen("Turn reader")
    await keys("\x1b")
    await ready("Turn 1 · USER", "Pruning applied.", true)
    await keys("c")
    await seen("Compaction configuration")
    await keys("\x1b[H")
    for (let n = 0; n < 4; n++) await keys("\x1b[B")
    await keys(" ")
    const pause = new Promise<void>((resolve) => { releaseProgress = resolve })
    const reviewPause = new Promise<void>((resolve) => { releaseReview = resolve })
    const text = "LIVE_SUMMARY_OUTPUT"
    const selected = (await controller.load()).blocks.slice(0, 1)
    const draft = operation("compact", selected)
    assert.ok(replacementTokens({ ...draft, summary: text }, selected) < draft.beforeTokens / 20, "Live summary must trigger a too-small review")
    test.respond((wire) => {
      if (!JSON.stringify(wire.messages).includes("<selected_range_")) return
      const review = JSON.stringify(wire.messages.findLast(message => message.role === "user")).includes("Initial selected range size:")
      return { text, finish: "stop", pause: review ? reviewPause : pause }
    })
    await keys("\r")
    await seen("0/1 ready")
    await seen(`≈${tokenCount(text, "o200k_base").toLocaleString()} output · ≈0 reasoning tokens`)
    assert.ok(!(await child.text()).includes("reasoning chars"))
    assert.ok(!(await child.text()).includes("automatic acceptance"))
    assert.equal((await controller.load()).policy.revision, revision)
    releaseProgress!()
    await seen("running · revising: too small")
    assert.equal((await controller.load()).policy.revision, revision)
    releaseReview!()
    await test.until(async () => (await controller.load()).policy.operations.at(-1)?.mode === "compact", "UI summary application")
    test.respond(() => undefined)
    await ready("Turn 1 · SUMMARY", "Summaries applied automatically")
    assert.ok(!(await child.text()).includes("revising:"))
    await keys("\r")
    await seen("Summary reader")
    await keys("r")
    await keys("Clarify the saved summary")
    const beforeEdit = (await controller.load()).policy.revision
    await keys("\x13")
    await seen("EDIT_ONE")
    assert.equal((await controller.load()).policy.revision, beforeEdit)
    await keys("\x13")
    await test.until(async () => (await controller.load()).policy.operations.at(-1)?.mode === "revise", "UI explicit summary revision")
    await seen("Summary updated.")
    await keys("\x1b")
    await ready("Turn 1 · SUMMARY", "Ready.")
    await keys("\x05")
    await test.until(async () => (await controller.load()).policy.operations.at(-1)?.mode === "expand", "UI summary expansion")
    await ready("Turn 1 · USER", "Selected context layers restored.", true)
    const loaded = await controller.load()
    assert.equal(loaded.blocks[0].reasonPruned, true)
    const beforeRestore = test.requests.length
    await keys("\x05")
    await test.until(async () => !(await controller.load()).blocks[0].reasonPruned, "UI pruning restoration")
    await ready("Turn 1 · USER", "Selected context layers restored.", false)
    assert.equal(test.requests.length, beforeRestore, "UI pruning restoration must not invoke a model")
    await keys("c")
    await seen("Compaction configuration")
    await keys("\x1b[H")
    for (let n = 0; n < 6; n++) await keys("\x1b[B")
    await keys(" ")
    await keys("\r")
    await ready("Turn 1 · DELETED", "Ranges deleted from effective context.")
    await test.until(async () => (await controller.load()).blocks[0].kind === "deleted", "UI range deletion")
    await keys("\x05")
    await test.until(async () => (await controller.load()).blocks[0].kind === "turn", "UI deleted range expansion")
    await ready("Turn 1 · USER", "Selected context layers restored.", false)
    assert.equal(test.requests.length, beforeRestore, "UI deletion and expansion must not invoke a model")
    child.resize(100, 30)
    await sleep()
    child.resize(80, 24)
    await sleep()
    await keys("\x1b")
    completed = true
  } finally {
    releaseProgress?.()
    releaseReview?.()
    const code = await child.close()
    if (completed) assert.equal(code, 0, "Owned TUI must stop cleanly")
  }
}
