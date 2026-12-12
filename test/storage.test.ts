import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, readdir, rm, utimes } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { Storage } from "../src/storage.ts"

test("a failed artifact rename removes its temporary file and preserves existing artifacts", async t => {
  const directory = await mkdtemp(path.join(tmpdir(), "cm-artifacts-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const store = new Storage(directory, directory)
  await store.write("saved.json", { version: 1 })
  await mkdir(path.join(store.root, "blocked.json"))
  await assert.rejects(store.write("blocked.json", { version: 2 }))
  assert.deepEqual((await readdir(store.root)).sort(), ["blocked.json", "saved.json"])
  assert.deepEqual(await store.read("saved.json"), { version: 1 })
})

test("concurrent startup cleanups expire only old outputs and keep fresh spills and old exports intact", async t => {
  const directory = await mkdtemp(path.join(tmpdir(), "cm-outputs-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const store = new Storage(directory, directory)
  const fresh = await store.spill("α🧭\r\n\n")
  const saved = await store.write("dump.json", { keep: true })
  const expired = await store.spill("expired")
  const old = new Date(Date.now() - 8 * 86400000)
  await utimes(saved, old, old)
  await utimes(expired, old, old)
  await Promise.all([store.cleanupOutputs(), new Storage(directory, directory).cleanupOutputs()])
  assert.deepEqual((await readdir(store.root)).sort(), ["dump.json", path.basename(fresh)])
  assert.equal(await readFile(fresh, "utf8"), "α🧭\r\n\n")
  assert.deepEqual(await store.read("dump.json"), { keep: true })
})
