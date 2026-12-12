import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import type { TestContext } from "node:test"
import { setupServer } from "../src/server.ts"
import { Storage } from "../src/storage.ts"
import { mockContext } from "./host-mock.ts"

export const rpcCall = {
  signal: new AbortController().signal,
  error: (...args: unknown[]) => { throw new Error(String(args[1])) },
}

export async function serverFixture(t: Pick<TestContext, "after">, configure?: (mock: ReturnType<typeof mockContext>) => void) {
  const mock = mockContext()
  configure?.(mock)
  const dir = await mkdtemp(path.join(tmpdir(), "cm-native-server-"))
  const store = new Storage("/fixture", dir)
  let close: (() => Promise<void>) | undefined
  t.after(async () => {
    try { await close?.() } finally { await rm(dir, { recursive: true, force: true }) }
  })
  close = await setupServer(mock.context, store)
  return { ...mock, store, close }
}
