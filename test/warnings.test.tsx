import { test } from "node:test"
import assert from "node:assert/strict"
import type { AutoWarning } from "../src/auto-state.ts"
import { watchWarnings } from "../src/tui.tsx"

test("production TUI warning subscription deduplicates, renews and cleans up without navigation", () => {
  type Listener = (event: { data: AutoWarning }) => void
  let listener!: Listener
  let reconnect!: () => void
  let removed = 0, disconnected = 0
  const toasts: { sessionID: string; variant: string }[] = []
  const api = {
    client: { rpc: () => ({ events: {
      on(name: string, callback: Listener) {
        assert.equal(name, "warning")
        listener = callback
        return () => removed++
      },
    } }) },
    data: {
      on(name: string, callback: () => void) {
        assert.equal(name, "server.connected")
        reconnect = callback
        return () => disconnected++
      },
    },
    ui: { toast: { show: (value: typeof toasts[number]) => toasts.push(value) }, router: { navigate: () => assert.fail("warnings must not navigate") } },
  }
  const event = { data: { sessionID: "ses_child", pauseID: "pause_one", message: "Fallback warning" } }
  const off = watchWarnings(api as unknown as Parameters<typeof watchWarnings>[0])
  listener(event)
  listener(event)
  assert.equal(toasts.length, 1)
  assert.equal(toasts[0].sessionID, "ses_child")
  assert.equal(toasts[0].variant, "warning")
  const stale = listener
  reconnect()
  assert.equal(removed, 1)
  listener(event)
  stale({ data: { ...event.data, pauseID: "stale" } })
  assert.equal(toasts.length, 1)
  listener({ data: { ...event.data, pauseID: "pause_two" } })
  assert.equal(toasts.length, 2)
  off()
  reconnect()
  listener({ data: { ...event.data, pauseID: "closed" } })
  assert.equal(toasts.length, 2)
  assert.equal(removed, 2)
  assert.equal(disconnected, 1)
})
