/** @jsxImportSource @opentui/solid */
import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { testRender } from "@opentui/solid"
import { createSignal, onCleanup } from "solid-js"
import { KeyCodes } from "@opentui/core/testing"
import { RGBA, type BoxRenderable, type KeyEvent, type ScrollBoxRenderable, type SelectRenderable, type TextRenderable } from "@opentui/core"
import type { OpenCodeClient } from "@opencode/client"
import type { KeymapLayer, Route } from "@opencode/plugin/tui/context"
import type { InspectorUI } from "../src/ui.ts"
import { themeFixture } from "./theme-fixture.ts"
import { Inspector } from "../src/inspector.tsx"
import { InspectorRoute } from "../src/inspector-route.tsx"
import type { remoteHost } from "../src/control.ts"
import { watchSuspensions } from "../src/tui.tsx"
import { Controller } from "../src/controller.ts"
import { loadInspection, projectInspection } from "../src/inspection.ts"
import { Storage } from "../src/storage.ts"
import type { RuntimeCapture } from "../src/storage.ts"
import { KEY, settings, VERSION } from "../src/config.ts"
import { append, emptyPolicy, operation, readPolicy, replacementTokens, select, turns } from "../src/context.ts"
import { fixtureHost, messages, pruneRule } from "./fixtures.ts"
import { distribution } from "../src/metrics.ts"
import { compactCount } from "../src/inspector-view.ts"
import { Hotkeys } from "../src/tui-help.tsx"
import { AUTO_KEY, type AutoCommand, type AutoControl, type AutoState } from "../src/auto-state.ts"
import { nativeFixture } from "./native-fixtures.ts"
import { sessionView, transcriptView } from "../src/normalize.ts"
import { validateNativePolicy } from "../src/projection.ts"
import { deferred } from "./async.ts"
import { ChildList, Subagents } from "../src/subagents.tsx"
import { tokenBasis, tokenCount } from "../src/tokens.ts"

function controls(screen: Awaited<ReturnType<typeof testRender>>) {
  const frame = () => screen.captureCharFrame()
  const find = (id: string) => screen.renderer.root.findDescendantById(id)
  const until = async (check: () => boolean) => {
    for (let i = 0; i < 150; i++) {
      await new Promise(resolve => setTimeout(resolve, 10))
      await screen.renderOnce()
      if (check()) return
    }
    assert.fail(frame())
  }
  const key: typeof screen.mockInput.pressKey = (name, modifiers) => screen.mockInput.pressKey(
    name === "return" ? KeyCodes.RETURN : name === "pageup" ? "\u001b[5~" : name === "pagedown" ? "\u001b[6~" : name, modifiers)
  return { frame, find, until, key, type: screen.mockInput.typeText, esc: screen.mockInput.pressEscape }
}

async function renderInspector(t: { after(fn: () => Promise<void>): void }, width = 140, height = 40, prepare?: (fixture: ReturnType<typeof fixtureHost>) => void, options: unknown = {}, runtime?: RuntimeCapture) {
  const dir = await mkdtemp(path.join(tmpdir(), "cm-tui-"))
  const fixture = fixtureHost()
  prepare?.(fixture)
  const { data, host } = fixture
  const storage = new Storage(dir, dir)
  if (runtime) await storage.saveCapture(runtime)
  const controller = new Controller(host, data.session.id, settings(options), storage)
  const navigations: string[] = []
  const [inputMode, setInputMode] = createSignal("context-manager")
  const [route, setRoute] = createSignal<Route>({ type: "plugin", id: "context-manager", name: "context-manager", data: { sessionID: data.session.id } })
  let layer: KeymapLayer | undefined
  const [theme, setTheme] = createSignal(themeFixture())
  const api = {
    app: { version: "2.5.1" }, keymap: {
      mode: { current: inputMode, push: () => () => {} },
      layer(factory: () => KeymapLayer) { layer = factory(); onCleanup(() => { layer = undefined }) },
    },
    theme: new Proxy(theme(), { get: (_, key) => Reflect.get(theme(), key) }),
    ui: { toast: { show: () => {} }, router: { current: route, navigate: (route: { type: string }) => { navigations.push(route.type) } } },
  } as unknown as InspectorUI
  const screen = await testRender(() => <Inspector api={api} controller={controller} sessionID={data.session.id} />, { width, height })
  t.after(async () => {
    if (!screen.renderer.isDestroyed) screen.renderer.destroy()
    await controller.dispose()
    await rm(dir, { recursive: true, force: true })
  })
  const input = controls(screen)
  const { key, find, until } = input
  const title = (index: number) => (find(`cm-range-title-${index}`) as TextRenderable).plainText
  const modeAt = (index: number) => {
    key(KeyCodes.HOME)
    for (let n = 0; n < index; n++) key(KeyCodes.ARROW_DOWN)
  }
  const compact = async (index: number) => {
    await screen.mockInput.typeText("c")
    await until(() => !!find("cm-compaction-config"))
    modeAt(index)
    const modes = find("cm-compaction-modes") as SelectRenderable
    if (!modes.options[index].name.startsWith("[+]")) await screen.mockInput.typeText(" ")
    key("return")
  }
  return {
    ...fixture, ...input, controller, screen, title, navigations, compact, modeAt, setTheme,
    setInputMode, route, setRoute, layer: () => layer,
  }
}

async function setup(...args: Parameters<typeof renderInspector>) {
  const view = await renderInspector(...args)
  const ready = view.host.readOnly ? "Read-only · refreshes" : "Ready."
  await view.until(() => view.frame().includes(ready))
  return view
}

const subturnOptions = { subturns: { minTokens: 100, minSplitTokens: 500 } }

test("the host's Super+K shortcut cannot move the turn cursor or trigger inspector actions", async t => {
  const view = await setup(t)
  await view.type(" j")
  await view.until(() => view.title(1).startsWith("●"))
  for (const name of ["k", "c"]) {
    view.screen.renderer.keyInput.processParsedKey({
      name, super: true, ctrl: false, meta: false, option: false, shift: false, number: false,
      source: "kitty", raw: name, sequence: name, eventType: "press",
    })
    await view.screen.renderOnce()
    assert.ok(view.title(1).startsWith("●"), view.frame())
    assert.ok(!view.find("cm-compaction-config"))
  }
})

function subturnFixture({ data }: ReturnType<typeof fixtureHost>) {
  data.messages = messages(data.session.id, 9).filter((message, index) => message.info.role === "assistant" || index % 6 === 0)
  for (const message of data.messages) for (const part of message.parts)
    if (part.type === "tool" && part.state.status === "completed") part.state.output = "Retained tool result ".repeat(100)
}

for (const width of [80, 60]) test(`subturn count entry validates, owns shortcuts and cancels without writing at ${width} columns`, async t => {
  const view = await setup(t, width, 24, subturnFixture, subturnOptions)
  const original = JSON.stringify(view.data.session.metadata)
  await view.type("  ")
  await view.compact(9)
  await view.until(() => !!view.screen.renderer.root.findDescendantById("cm-split-input"))
  const input = view.screen.renderer.root.findDescendantById("cm-split-input")!
  const footer = view.screen.renderer.root.findDescendantById("cm-hotkeys")!
  assert.ok(input.height === 1 && input.y + input.height <= footer.y && footer.y + footer.height <= 24)
  assert.match(view.frame(), /at least 2/)
  view.key("return")
  await view.until(() => view.frame().includes("Enter a whole subturn count"))
  await view.type("1")
  view.key("return")
  await view.until(() => view.frame().includes("Enter a whole subturn count"))
  view.key(KeyCodes.BACKSPACE)
  await view.type("2.5")
  view.key("return")
  await view.until(() => view.frame().includes("Enter a whole subturn count"))
  await view.type("camto")
  view.key("e", { ctrl: true })
  await view.screen.renderOnce()
  assert.equal(view.screen.renderer.root.findDescendantById("cm-strategy-picker"), undefined)
  assert.doesNotMatch(view.frame(), /Choose compaction model|Choose reasoning effort/)
  view.esc()
  await view.until(() => view.frame().includes("Split cancelled") && !!view.screen.renderer.root.findDescendantById("cm-compaction-config"))
  assert.equal(view.screen.renderer.root.findDescendantById("cm-split-input"), undefined)
  assert.equal(JSON.stringify(view.data.session.metadata), original)
  assert.equal(view.data.jobs, 0)
  assert.equal(view.navigations.length, 0)
})

for (const width of [80, 60]) test(`subturn split reports a reduced count and merge keeps anchored selection at ${width} columns`, async t => {
  const view = await setup(t, width, 30, subturnFixture, subturnOptions)
  const before = await view.controller.load()
  const original = JSON.stringify(view.data.messages)
  await view.type("  ")
  await view.compact(9)
  await view.until(() => !!view.screen.renderer.root.findDescendantById("cm-split-input"))
  await view.type("4")
  view.setInputMode("modal")
  view.key("return")
  await view.screen.renderOnce()
  assert.equal(readPolicy(view.data.session).revision, 0)
  assert.ok(view.screen.renderer.root.findDescendantById("cm-split-input"))
  view.setInputMode("context-manager")
  view.key("return")
  await view.until(() => view.frame().includes("Split into 3 subturns; requested 4"))
  assert.match(view.frame(), /Count reduced/)
  assert.match(view.frame(), /Selected \(1\)/)
  for (let index = 0; index < 3; index++) assert.match(view.title(index), new RegExp(`Turn 1\\.${index + 1}`))
  for (const index of [1, 2]) {
    const preview = (view.screen.renderer.root.findDescendantById(`cm-range-preview-text-${index}`) as TextRenderable).plainText
    assert.doesNotMatch(preview, /Native checkpoint/, "Explicit subturn previews must not imply a native checkpoint")
    assert.match(preview, /Tool continuation/)
  }
  assert.match(view.title(3), /Turn 2 ·/)
  view.key("return")
  await view.until(() => view.frame().includes("Turn reader · Turn 1.1"))
  view.esc()
  await view.until(() => !!view.screen.renderer.root.findDescendantById("cm-ranges"))
  await view.compact(10)
  await view.until(() => view.frame().includes("Subturns merged"))
  const merged = await view.controller.load()
  assert.equal(merged.blocks.length, before.blocks.length)
  assert.deepEqual(merged.blocks[0].sourceIDs, before.blocks[0].sourceIDs)
  assert.deepEqual(merged.blocks[0].messages, before.blocks[0].messages)
  assert.match(view.frame(), /Selected \(1\)/)
  assert.equal(JSON.stringify(view.data.messages), original)
  assert.equal(view.data.jobs, 0)
})

for (const width of [80, 60]) test(`subturn actions reject multi-turn selections and cross-origin merges at ${width} columns`, async t => {
  const view = await setup(t, width, 30, subturnFixture, subturnOptions)
  await view.type(" ")
  view.key(KeyCodes.ARROW_DOWN)
  await view.type(" ")
  await view.compact(9)
  await view.until(() => view.frame().includes("Select exactly one ordinary"))
  assert.equal(view.screen.renderer.root.findDescendantById("cm-split-input"), undefined)
  assert.equal(readPolicy(view.data.session).revision, 0)
  view.esc()
  await view.until(() => !view.screen.renderer.root.findDescendantById("cm-compaction-config"))
  const before = await view.controller.load()
  await view.controller.splitTurn(before.blocks[0].sourceIDs, 2)
  await view.controller.splitTurn(before.blocks[1].sourceIDs, 2)
  await view.type("f")
  await view.until(() => view.frame().includes("Ready.") && view.frame().includes("Turn 1.1"))
  const saved = JSON.stringify(view.data.session.metadata)
  view.key(KeyCodes.ARROW_DOWN)
  await view.type(" ")
  view.key(KeyCodes.ARROW_DOWN)
  await view.type(" ")
  await view.compact(10)
  await view.until(() => view.frame().includes("contiguous range of sibling"))
  assert.equal(JSON.stringify(view.data.session.metadata), saved)
  assert.equal(view.data.jobs, 0)
})

for (const width of [80, 60]) test(`subturn mutations stay single-flight and preserve summary/deletion numbering at ${width} columns`, async t => {
  const gate = deferred<void>()
  const view = await setup(t, width, 30, subturnFixture, subturnOptions)
  let writes = 0
  const update = view.host.update
  view.host.update = async (...args) => { writes++; await gate.promise; await update(...args) }
  try {
    await view.type("  ")
    await view.compact(9)
    await view.until(() => !!view.screen.renderer.root.findDescendantById("cm-split-input"))
    await view.type("3")
    view.key("return")
    await view.until(() => writes === 1)
    view.key("return")
    view.esc()
    await view.type("c")
    view.key("e", { ctrl: true })
    await view.screen.renderOnce()
    assert.equal(writes, 1)
    assert.equal(view.navigations.length, 0)
  } finally { gate.resolve() }
  await view.until(() => view.frame().includes("Split into 3 subturns."))
  assert.equal(writes, 1)
  const split = await view.controller.load()
  await view.controller.applyOperations([{ ...operation("brief", [split.blocks[0]], undefined, split.tokenizer), summary: "Retained subturn summary" }], { revision: split.policy.revision, fingerprint: split.fingerprint })
  await view.controller.deleteRanges([split.blocks[1].sourceIDs])
  await view.type("f")
  await view.until(() => view.frame().includes("DELETED"))
  assert.match(view.title(0), /Turn 1\.1 · SUMMARY/)
  assert.match(view.title(1), /Turn 1\.2 · DELETED/)
  assert.match(view.title(2), /Turn 1\.3/)
  assert.equal(view.data.jobs, 0)
})

for (const width of [80, 60]) test(`subagent observer refreshes during AUTO and never exposes writes at ${width} columns`, async t => {
  let phase = true, writes = 0
  const view = await setup(t, width, 30, ({ data, host }) => {
    Object.assign(host, { readOnly: true })
    data.idle = false
    data.session.title = "Observed worker"
    const blocks = turns(data.messages)
    data.session.metadata![KEY] = append(emptyPolicy(data.session.id), { ...operation("brief", blocks.slice(0, 1)), summary: "SAVED CHILD SUMMARY" })
    host.update = async () => { writes++; throw new Error("Observer must not write") }
    host.auto = { state: async () => ({ strategy: "AUTO_PER_TURN", ...(phase ? { pause: { id: "held", phase: "auto", userID: blocks.at(-1)!.sourceIDs[0], tokens: 10000, threshold: 9000, inputLimit: 29000, derived: false, message: "Compacting earlier turn" } } : {}) }), command: async () => { throw new Error("Observer must not command") }, commit: async () => { throw new Error("Observer must not commit") } }
  })
  assert.match(view.frame(), /READ-ONLY/)
  assert.match(view.frame(), /Running \/ busy/)
  const original = JSON.stringify(view.data.session.metadata)
  await view.type(" ")
  await view.type(" ")
  for (const key of ["c", "a", "g", "m", "t", "o"]) await view.type(key)
  view.key("e", { ctrl: true })
  assert.doesNotMatch(view.frame(), /Choose compaction|Compaction mode|Split into subturns|Merge subturns|Resume and exit/)
  assert.equal(view.screen.renderer.root.findDescendantById("cm-compaction-config"), undefined)
  assert.equal(view.screen.renderer.root.findDescendantById("cm-split-input"), undefined)
  view.key("return")
  await view.until(() => view.frame().includes("SAVED CHILD SUMMARY"))
  await view.type("er")
  view.key("s", { ctrl: true })
  assert.doesNotMatch(view.frame(), /MANUAL EDIT|Requested summary changes/)
  view.esc()
  await view.until(() => view.frame().includes("Read-only · refreshes"))
  phase = false
  view.data.idle = true
  view.data.messages.at(-1)!.parts.push({ type: "text", id: "new", sessionID: view.data.session.id, messageID: view.data.messages.at(-1)!.info.id, text: "NEW CHILD RESULT" })
  await new Promise(resolve => setTimeout(resolve, 2100))
  await view.until(() => view.frame().includes("Idle · Observed worker") && !view.frame().includes("PAUSED"))
  assert.equal(view.navigations.length, 0)
  assert.match(view.frame(), /Selected \(1\)/)
  assert.equal(writes, 0)
  assert.equal(JSON.stringify(view.data.session.metadata), original)
  assert.equal(view.data.jobs, 0)
  view.esc()
  await view.until(() => view.navigations.length === 1)
  assert.equal(writes, 0)
})

const child = (id: string) => ({ id, title: id, agent: "worker", model: "fixture/model", status: "Running / busy" })

test("the writable route tracks its remote and returns to the original session", async () => {
  const { data } = fixtureHost()
  let inspections = 0
  let config = settings()
  const remotes = new Set<ReturnType<typeof remoteHost>>()
  const destinations: unknown[] = []
  const api = {
    theme: themeFixture(), keymap: { mode: { current: () => "base", push: () => () => {} } },
    ui: { router: { navigate: (route: unknown) => destinations.push(route) } },
  } as unknown as InspectorUI
  const client = {
    session: { get: async () => ({ location: { directory: "/fixture" } }) },
    rpc: () => ({
      inspectView: async () => {
        inspections++
        return {
          version: VERSION, settings: config,
          view: projectInspection(loadInspection({
            session: data.session, messages: data.messages, models: [data.model], auto: { strategy: "AUTO_PER_TURN" },
          }, config)),
        }
      },
    }),
  } as unknown as OpenCodeClient
  const screen = await testRender(() => <InspectorRoute api={api} client={client} sessionID={data.session.id} remotes={remotes} />, { width: 100, height: 24 })
  const { frame, key, esc, until } = controls(screen)
  try {
    await until(() => frame().includes("Ready."))
    assert.equal(inspections, 1, "The handshake already includes a complete initial snapshot")
    assert.equal(remotes.size, 1)
    assert.match(frame(), /Summary  test\/model/)
    key("f")
    await until(() => inspections === 2 && frame().includes("Ready."))
    config = settings({ autocompaction: { headroom: 9000 } })
    key("f")
    await until(() => frame().includes("settings changed"))
    esc()
    await until(() => destinations.length === 1)
    assert.deepEqual(destinations, [{ type: "session", sessionID: data.session.id }])
  } finally { screen.renderer.destroy() }
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(remotes.size, 0)
})

test("the observer retries failed loads only on f and ignores replies after going back", async t => {
  let loads = 0
  const gate = deferred()
  const api = { theme: themeFixture(), keymap: { mode: { current: () => "base", push: () => () => {} } } } as unknown as InspectorUI
  const client = {
    session: { get: async () => ({ location: { directory: "/fixture" } }) },
    rpc: () => ({
      children: async () => ({ version: VERSION, title: "Parent task", items: [child("first-child")] }),
      observeView: async () => {
        if (++loads === 1) throw new Error("Observation failed")
        await gate.promise
        throw new Error("Late failure")
      },
    }),
  } as unknown as OpenCodeClient
  const screen = await testRender(() => <Subagents api={api} client={client} sessionID="parent" />, { width: 80, height: 24 })
  t.after(() => screen.renderer.destroy())
  const { frame, key, type, esc, until } = controls(screen)
  await until(() => frame().includes("first-child"))
  key("return")
  await until(() => frame().includes("Observation failed"))
  try {
    key("f", { ctrl: true })
    await screen.renderOnce()
    assert.equal(loads, 1)
    await type("ff")
    await until(() => loads === 2)
    esc()
    await until(() => frame().includes("first-child"))
  } finally { gate.resolve() }
  await screen.renderOnce()
  assert.match(frame(), /first-child/)
  assert.doesNotMatch(frame(), /Late failure/)
  assert.equal(loads, 2)
})

test("subagent browser pages, refreshes selection, drills down and respects native dialogs", async t => {
  let inputMode = "context-manager", page = 0, opened = "", descended = "", backed = false
  const api = { theme: themeFixture(), keymap: { mode: { current: () => inputMode, push: () => () => {} } } } as unknown as InspectorUI
  const load = async (cursor?: string) => {
    page++
    const items = cursor ? [child("second-page")] : [child("first-child"), child("nested-child")]
    return { version: VERSION, title: "Parent task", items, next: cursor ? undefined : "next" }
  }
  const screen = await testRender(() => <ChildList api={api} load={load}
    open={id => { opened = id }} descend={id => { descended = id }} back={() => { backed = true }} />, { width: 60, height: 24 })
  t.after(() => screen.renderer.destroy())
  const { frame, find, until, key, type, esc } = controls(screen)
  await until(() => frame().includes("first-child"))
  key(KeyCodes.ARROW_DOWN)
  await screen.renderOnce()
  inputMode = "modal"
  key(KeyCodes.ARROW_UP)
  key("return")
  await screen.renderOnce()
  assert.equal(opened, "")
  inputMode = "context-manager"
  assert.equal((find("cm-subagents") as SelectRenderable).getSelectedIndex(), 1)
  await type("f")
  await until(() => page === 2)
  key("return")
  await screen.renderOnce()
  assert.equal(opened, "nested-child")
  await type("s")
  assert.equal(descended, "nested-child")
  await type("n")
  await until(() => frame().includes("second-page"))
  await type("p")
  await until(() => frame().includes("first-child"))
  esc()
  await until(() => backed)
  assert.equal(page, 4)
})

test("the observer only advertises available actions for deleted ranges and help", async t => {
  const view = await setup(t, 80, 24, ({ data, host }) => {
    Object.assign(host, { readOnly: true })
    data.session.metadata![KEY] = append(emptyPolicy(data.session.id), operation("delete", [turns(data.messages)[0]]))
  })
  await view.until(() => view.frame().includes("DELETED"))
  view.key("return")
  await view.until(() => view.frame().includes("This range is deleted"))
  assert.doesNotMatch(view.frame(), /Ctrl\+E|restore/)
  await view.type("?")
  await view.until(() => view.frame().includes("READ-ONLY CONTEXT"))
  assert.match(view.frame(), /Esc close help/)
  assert.doesNotMatch(view.frame(), /Esc back/)
  view.esc()
  await view.until(() => !!view.find("cm-ranges"))
  assert.deepEqual(view.navigations, [])
})

test("observer preserves open ranges and marks stale snapshots without changing the child", async t => {
  const view = await setup(t, 80, 30, ({ host }) => { Object.assign(host, { readOnly: true }) })
  await view.type(" ")
  await view.type("f")
  await view.until(() => view.frame().includes("+ open"))
  const load = view.controller.load.bind(view.controller)
  view.controller.load = async () => { throw new Error("Session removed") }
  await view.type("f")
  await view.screen.renderOnce()
  assert.match(view.frame(), /Snapshot stale: Error: Session removed/)
  view.controller.load = async () => { throw new Error("Still unavailable") }
  await new Promise(resolve => setTimeout(resolve, 2100))
  await view.until(() => view.frame().includes("Snapshot stale: Error: Still unavailable"))
  assert.match(view.frame(), /Turn 1/)
  assert.equal(view.data.jobs, 0)
  assert.equal(readPolicy(view.data.session).revision, 0)
  view.controller.load = load
  await view.type("f")
  await view.until(() => view.frame().includes("Read-only · refreshes"))
})

test("disposed child browser ignores a pending page and releases its input mode", async () => {
  const gate = deferred<import("../src/rpc.ts").ChildPage>()
  let loads = 0, released = 0, opened = false
  const api = { theme: themeFixture(), keymap: { mode: { current: () => "context-manager", push: () => () => { released++ } } } } as unknown as InspectorUI
  const screen = await testRender(() => <ChildList api={api} load={() => { loads++; return gate.promise }} open={() => { opened = true }} descend={() => { opened = true }} back={() => { opened = true }} />, { width: 60, height: 24 })
  await screen.renderOnce()
  screen.renderer.destroy()
  gate.resolve({ version: VERSION, title: "Late result", items: [] })
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(loads, 1)
  assert.equal(released, 1)
  assert.equal(opened, false)
})

for (const width of [80, 60]) test(`saved pruning opens and restores after a background result at ${width} columns`, async (t) => {
  const view = await setup(t, width, 30, ({ data }) => {
    const { session, native } = nativeFixture()
    session.model = { providerID: data.model.providerID, id: data.model.id }
    data.session = sessionView(session)
    data.messages = transcriptView(session, native)
    data.session.metadata![KEY] = append(emptyPolicy(session.id), operation("tool-prune-all", turns(data.messages.filter(m => !["system", "idle"].includes(m.info.kind)))))
    data.messages.push(...transcriptView(session, [{ id: "msg_child_done", type: "synthetic", text: "CHILD_COMPLETION", time: { created: 100 } }]))
  })
  const original = JSON.stringify(view.data.messages)
  const before = await view.controller.load()
  assert.equal(before.blocks.length, 4)
  await view.type(" ")
  await view.type(" ")
  view.key("e", { ctrl: true })
  await view.until(() => readPolicy(view.data.session).revision === 2)
  const after = await view.controller.load()
  assert.equal(after.blocks[0].allToolsPruned, undefined)
  assert.equal(after.blocks[2].allToolsPruned, true)
  assert.deepEqual(after.blocks[3], before.blocks[3])
  assert.equal(JSON.stringify(view.data.messages), original)
  assert.equal(view.data.jobs, 0)
})

for (const width of [80, 60]) test(`shell-led range summarizes and restores at ${width} columns`, async (t) => {
  const view = await setup(t, width, 24, ({ data }) => {
    const { session, native } = nativeFixture()
    native.unshift({ id: "msg_shell", type: "shell", shellID: "sh_fixture", command: "echo SHELL_FACT", status: "exited", time: { created: 0, completed: 1 } })
    session.model = { providerID: data.model.providerID, id: data.model.id }
    data.session = sessionView(session)
    data.messages = transcriptView(session, native)
  })
  assert.match(view.frame(), /Turn 1 · SHELL/)
  assert.match(view.frame(), /echo SHELL_FACT/)
  const original = JSON.stringify(view.data.messages)
  await view.type(" ")
  await view.type(" ")
  await view.compact(5)
  await view.until(() => readPolicy(view.data.session).revision === 1)
  assert.equal((await view.controller.load()).blocks[0].kind, "brief")
  await view.until(() => view.frame().includes("Summaries applied automatically"))
  view.key("e", { ctrl: true })
  await view.until(() => readPolicy(view.data.session).revision === 2)
  await view.until(() => view.frame().includes("Turn 1 · SHELL"))
  assert.equal(JSON.stringify(view.data.messages), original)
})

for (const width of [80, 60]) test(`reasoning pruning keeps ordinary status and shows protected reasoning in Content at ${width} columns`, async (t) => {
  const view = await setup(t, width, 24, ({ data, host }) => {
    const { session, native } = nativeFixture()
    for (const message of native) if (message.type === "assistant" && ["msg_a0", "msg_a2"].includes(message.id))
      message.error = { type: "aborted", message: "Synthetic failure" }
    data.session = sessionView(session)
    data.messages = transcriptView(session, native)
    const update = host.update
    host.update = async (id, metadata, expected) => {
      validateNativePolicy(native, data.messages, readPolicy({ id, metadata }))
      await update(id, metadata, expected)
    }
  })
  const stats = (index: number) => (view.find(`cm-range-stats-${index}`) as TextRenderable | undefined)?.plainText ?? ""
  assert.doesNotMatch(view.frame(), /Reasoning blocked/)
  const before = JSON.stringify(view.data.messages)
  await view.type(" ")
  view.key(KeyCodes.END)
  await view.type(" ")
  await view.compact(0)
  await view.until(() => readPolicy(view.data.session).revision === 1)
  assert.equal(JSON.stringify(view.data.messages), before)
  assert.equal(view.data.jobs, 0)
  const loaded = await view.controller.load()
  assert.ok(loaded.blocks.every((block) => block.reasonPruned))
  assert.ok(loaded.blocks[0].messages.some((message) => message.parts.some((part) => part.type === "reasoning")))
  assert.ok(loaded.blocks[1].messages.every((message) => message.parts.every((part) => part.type !== "reasoning")))
  assert.equal(stats(0), stats(1))
  assert.match(stats(0), /reasoning removed/)
  assert.doesNotMatch(view.frame(), /Reasoning blocked|Partially pruned/)
  await view.controller.deleteRanges([loaded.blocks[0].sourceIDs])
  await view.type("f")
  await view.until(() => view.frame().includes("DELETED"))
  assert.doesNotMatch(stats(0), /Reasoning blocked/)
  await view.controller.restoreRanges([loaded.blocks[0].sourceIDs])
  await view.type("f")
  await view.until(() => !view.frame().includes("DELETED"))
  assert.equal(stats(0), stats(1))
  assert.doesNotMatch(stats(0), /Reasoning blocked|Partially pruned/)
  await view.type("vv")
  const content = () => (view.screen.renderer.root.findDescendantById("cm-diagnostics") as TextRenderable | undefined)?.plainText ?? ""
  await view.until(() => content().includes("REASON_0"))
  assert.doesNotMatch(content(), /REASON_1/)
})

for (const width of [80, 60]) test(`Delete removes a range and Ctrl+E immediately restores it at ${width} columns`, async (t) => {
  const view = await setup(t, width, 24)
  const before = await view.controller.load()
  await view.type(" ")
  view.key(KeyCodes.ARROW_DOWN)
  await view.type(" ")
  await view.compact(6)
  await view.until(() => view.frame().includes("DELETED") && readPolicy(view.data.session).revision === 1)
  const deleted = await view.controller.load()
  assert.deepEqual(deleted.blocks.map((block) => block.kind), ["deleted", "turn"])
  assert.equal(deleted.blocks[0].messages.length, 0)
  assert.ok(!view.frame().includes("Question 0") && !view.frame().includes("Question 1"))
  view.key("return")
  await view.until(() => view.frame().includes("This range is deleted"))
  view.key("e", { ctrl: true })
  await view.until(() => readPolicy(view.data.session).revision === 2 && !view.frame().includes("DELETED"))
  assert.doesNotMatch(view.frame(), /Restore preview|confirm restore/)
  assert.deepEqual((await view.controller.load()).blocks, before.blocks)
  assert.equal(view.data.jobs, 0)
})

for (const width of [80, 60]) test(`staged revert shows retained raw turns and redo restores the summary at ${width} columns`, async (t) => {
  const view = await setup(t, width, 24, ({ data }) => {
    data.session.metadata![KEY] = append(emptyPolicy(data.session.id), { ...operation("compact", turns(data.messages)), summary: "SAVED_CROSSING_SUMMARY" })
    data.session.revert = { messageID: data.messages[4].info.id }
  })
  assert.deepEqual((await view.controller.load()).blocks.map((block) => block.kind), ["turn", "turn"])
  assert.ok(!view.frame().includes("SUMMARY"))
  const saved = JSON.stringify(view.data.session.metadata)
  await view.type("  ")
  await view.compact(6)
  await view.until(() => view.frame().includes("Undo is pending") && view.frame().includes("/redo"))
  assert.equal(JSON.stringify(view.data.session.metadata), saved)
  delete view.data.session.revert
  await view.type("f")
  await view.until(() => view.frame().includes("SUMMARY"))
  assert.equal((await view.controller.load()).blocks[0].kind, "compact")
  assert.equal(view.data.jobs, 0)
})

test("native modal input ownership blocks inspector actions and resumes cleanly", async (t) => {
  const { state, calls, control } = pausedControl()
  state.pause = undefined
  const view = await setup(t, 80, 24, ({ host }) => { host.auto = control })
  await view.type(" ")
  await view.type(" ")
  view.setInputMode("modal")
  view.key(KeyCodes.END)
  view.key("return")
  await view.type("c")
  await view.type("a")
  view.esc()
  await new Promise((resolve) => setTimeout(resolve, 100))
  await view.screen.renderOnce()
  assert.equal(view.screen.renderer.root.findDescendantById("cm-compaction-config"), undefined)
  assert.equal(view.screen.renderer.root.findDescendantById("cm-strategy-picker"), undefined)
  assert.doesNotMatch(view.frame(), /Turn reader/)
  assert.deepEqual(view.navigations, [])
  assert.deepEqual(calls, [])
  assert.equal(view.data.jobs, 0)
  assert.equal(readPolicy(view.data.session).revision, 0)
  view.setInputMode("context-manager")
  view.key("return")
  await view.until(() => view.frame().includes("Turn reader · Turn 1"))
  view.esc()
  await view.until(() => view.frame().includes("Selected (1)"))
  await view.type("c")
  await view.until(() => !!view.screen.renderer.root.findDescendantById("cm-compaction-config"))
})

test("overview stays quiet, keeps totals visible, and exposes complete diagnostics through v", async (t) => {
  const runtime: RuntimeCapture = {
    sessionID: "ses_test", time: 1, model: { providerID: "test", modelID: "model" }, variant: "high", warnings: [], system: [], tools: [],
    limits: { inputLimit: 168000, threshold: 138000, derived: false },
    budget: { tokens: 100000, local: 80000, source: "provider-matched", added: 0, removed: 0, reported: { messageID: "msg_report", input: 98000, output: 2000 } },
  }
  const view = await setup(t, 120, 30, undefined, {}, runtime)
  const { find } = view
  assert.ok(view.frame().includes("Overview") && view.frame().includes("72%"))
  assert.ok(view.frame().includes("Breakdown") && view.frame().includes("Provider-based estimate"))
  for (const text of ["ses_test", "revision", "Context tokenizer", "Runtime inventory", "Last reported usage", "provider-matched"])
    assert.ok(!view.frame().includes(text), text)
  await view.type("  ")
  await view.until(() => view.frame().includes("Selected (1)") && view.frame().includes("Selected content"))
  assert.ok(find("cm-context-total") && find("cm-selected-total"))
  const guard = (find("cm-guard-count") as TextRenderable).plainText
  await view.type("n")
  await view.until(() => view.frame().includes("Conversation · chars"))
  assert.equal((find("cm-guard-count") as TextRenderable).plainText, guard, "Guard units must remain tokens")
  await view.type("v")
  await view.until(() => !!find("cm-diagnostics"))
  const details = (find("cm-diagnostics") as TextRenderable).plainText
  for (const text of ["LOCAL CONTEXT", "SELECTED RANGES (1)", "Session: ses_test", "Context tokenizer", "provider-matched", "missing is not zero",
    "Captured model: test/model", "Guard capacity: 168,000", "threshold 138,000"])
    assert.ok(details.includes(text), text)
  await view.type("v")
  await view.until(() => (find("cm-diagnostics") as TextRenderable).plainText.startsWith("[user"))
  await view.type("v")
  await view.until(() => (find("cm-diagnostics") as TextRenderable).plainText.includes('"sessionID"'))
  await view.type("v")
  await view.until(() => !!find("cm-overview") && !find("cm-diagnostics"))
  assert.equal(view.data.jobs, 0)
  assert.equal(readPolicy(view.data.session).revision, 0)
})

test("local and selected counts include retained encrypted reasoning only in token mode", async t => {
  const view = await setup(t, 120, 30, ({ data }) => {
    data.messages = messages(data.session.id, 1)
    const reply = data.messages[1]
    const reasoning = reply.parts.find(part => part.type === "reasoning")
    assert.ok(reply.info.role === "assistant" && reasoning)
    reply.info.tokens.reasoning = 789
    reasoning.text = "hint"
    reasoning.metadata = { reasoningEncryptedContent: "opaque" }
  })
  const details = () => (view.find("cm-diagnostics") as TextRenderable | undefined)?.plainText ?? ""
  await view.type("  v")
  await view.until(() => details().includes("SELECTED RANGES (1)"))
  assert.equal(details().match(/Reasoning: 789 ·/g)?.length, 2)
  assert.match(details(), /reported usage to estimate retained encrypted reasoning/)
  await view.type("n")
  await view.until(() => details().includes(" chars"))
  assert.equal(details().match(/Reasoning: 4 ·/g)?.length, 2)
  assert.doesNotMatch(details(), /encrypted reasoning/)
})

test("narrow terminals reveal the wrapped end row across resize and pane remounts without losing ranges", async (t) => {
  const view = await setup(t, 60, 18, ({ data }) => {
    data.messages = messages(data.session.id, 20)
    const part = data.messages.at(-2)!.parts[0]
    if (part.type === "text") part.text = "LAST_WRAPPED_PREVIEW ".repeat(100)
  })
  const cursorVisible = () => {
    const list = view.screen.renderer.root.findDescendantById("cm-ranges") as ScrollBoxRenderable | undefined
    const row = view.screen.renderer.root.findDescendantById("cm-range-19")
    return !!list && !!row && row.height > 0 && list.scrollTop > 0 && list.scrollLeft === 0
      && row.y >= list.viewport.y && row.y + row.height <= list.viewport.y + list.viewport.height
      && row.x >= list.viewport.x && row.x + row.width <= list.viewport.x + list.viewport.width
  }
  await view.type(" ")
  view.key(KeyCodes.ARROW_DOWN)
  await view.type(" ")
  await view.until(() => view.frame().includes("Selected (1)"))
  view.key(KeyCodes.END)
  await view.until(() => cursorVisible() && view.frame().includes("Turn 20"))
  const preview = view.screen.renderer.root.findDescendantById("cm-range-preview-text-19") as TextRenderable
  assert.ok(preview.virtualLineCount > 3)
  const originalList = view.screen.renderer.root.findDescendantById("cm-ranges")!
  view.key(KeyCodes.TAB)
  await view.until(() => view.frame().includes("Overview") && !view.screen.renderer.root.findDescendantById("cm-ranges"))
  assert.equal(originalList.isDestroyed, true)
  assert.ok(view.frame().includes("Local total") && view.frame().includes("Selected (1)"))
  assert.ok(view.frame().includes("Selected content"))
  view.key(KeyCodes.TAB)
  await view.until(cursorVisible)
  assert.notEqual(view.screen.renderer.root.findDescendantById("cm-ranges"), originalList)
  await view.type("v")
  await view.until(() => view.frame().includes("Details") && !view.screen.renderer.root.findDescendantById("cm-ranges"))
  view.key(KeyCodes.TAB)
  await view.until(cursorVisible)
  view.screen.renderer.resize(80, 24)
  await view.until(() => !!view.screen.renderer.root.findDescendantById("cm-context-panel") && cursorVisible())
  for (const [width, height] of [[80, 18], [120, 32], [60, 18]]) {
    view.screen.renderer.resize(width, height)
    await view.until(() => {
      const footer = view.screen.renderer.root.findDescendantById("cm-hotkeys")!
      return cursorVisible() && footer.y + footer.height <= height
    })
    assert.match(view.frame(), /Local total +≈\S+ tokens/)
    assert.match(view.frame(), /Selected \(1\) +≈\S+ tokens/)
  }
  view.key("return")
  await view.until(() => view.frame().includes("Turn reader · Turn 20"))
  assert.equal(view.data.jobs, 0)
})

test("empty conversations show an honest empty state without an invented budget", async (t) => {
  const view = await setup(t, 80, 24, ({ data }) => { data.messages = [] })
  assert.ok(view.frame().includes("No turns to show") && view.frame().includes("No request estimate yet"))
  assert.ok(view.frame().includes("Breakdown"))
  assert.equal(view.screen.renderer.root.findDescendantById("cm-budget-meter"), undefined)
  view.esc()
  await view.until(() => view.navigations.includes("session"))
})

test("Space ranges use configured pruning and compaction autoapplies without recovery shortcuts", async (t) => {
  const { data, frame, until, type, key, compact } = await setup(t)
  assert.ok(frame().includes("Local total"))
  await type("n")
  await until(() => /Local total.* chars/.test(frame()))
  await type("n ")
  key(KeyCodes.ARROW_DOWN)
  await type(" ")
  await compact(1)
  await until(() => readPolicy(data.session).operations.length === 1 && frame().includes("Pruning applied"))
  assert.equal(readPolicy(data.session).operations[0].sourceIDs.length, 4)
  await type("urpb")
  key("u", { ctrl: true })
  assert.equal(readPolicy(data.session).operations.length, 1)
  await compact(4)
  await until(() => frame().includes("Summaries applied automatically"))
  assert.equal(readPolicy(data.session).operations.length, 2)
  assert.equal(data.calls.length, 2)
  assert.match(data.calls[1].text, /too short/)
  assert.equal(data.removed.length, 1)
  assert.ok(!frame().includes("Review/edit") && !frame().includes("apply ALL drafts"))
})

test("compaction configuration combines pruning, forces reasoning for deletion and keeps context totals visible", async (t) => {
  const { data, controller, screen, frame, until, type, key, esc, modeAt } = await setup(t, 120, 32)
  await type("c")
  assert.equal(screen.renderer.root.findDescendantById("cm-compaction-config"), undefined)
  await type("  c")
  await until(() => frame().includes("Compaction configuration"))
  assert.ok(frame().includes("Local total") && frame().includes("Selected (1)"))
  for (const label of ["Prune reasoning", "Prune tools (large)", "Prune tools (all)", "Prune tools (delete)", "Summarize (detailed)", "Summarize (brief)"]) assert.ok(frame().includes(label))
  key(KeyCodes.HOME)
  await type(" ")
  key(KeyCodes.ARROW_DOWN)
  await type(" ")
  const choices = () => (screen.renderer.root.findDescendantById("cm-compaction-modes") as SelectRenderable).options.map((option) => option.name)
  await until(() => choices()[0].startsWith("[+]") && choices()[1].startsWith("[+]"))
  assert.ok(choices()[4].startsWith("[ ]"))
  key(KeyCodes.ARROW_DOWN)
  await type(" ")
  await until(() => choices()[1].startsWith("[ ]") && choices()[2].startsWith("[+]"))
  key("return")
  await until(() => frame().includes("Pruning applied"))
  assert.equal(readPolicy(data.session).operations.length, 1)
  assert.equal(data.jobs, 0)
  assert.equal((screen.renderer.root.findDescendantById("cm-range-stats-0") as TextRenderable).plainText, "1 pruned · reasoning removed")
  assert.match((screen.renderer.root.findDescendantById("cm-range-title-0") as TextRenderable).plainText, /USER/)
  await type("c")
  modeAt(3)
  await type(" ")
  key(KeyCodes.HOME)
  await type(" ")
  await until(() => choices()[0].startsWith("[+]") && choices()[3].startsWith("[+]"))
  esc()
  await until(() => !frame().includes("Compaction configuration"))
  assert.equal(readPolicy(data.session).operations.length, 1, "Cancel must not run pruning")
  await type("c")
  key("return")
  await until(() => frame().includes("Pruning applied") && readPolicy(data.session).operations.length === 2)
  assert.equal((screen.renderer.root.findDescendantById("cm-range-stats-0") as TextRenderable).plainText, "Tools removed · reasoning removed")
  assert.deepEqual((await controller.load()).blocks[1].messages, data.messages.slice(2, 4))
})

for (const mode of [0, 1, 2, 3]) test(`Ctrl+E immediately restores pruning mode ${mode} without a model call`, async (t) => {
  const view = await setup(t, 100, 30)
  const original = structuredClone(view.data.messages)
  await view.type("  ")
  await view.compact(mode)
  await view.until(() => view.frame().includes("Pruning applied"))
  assert.equal(readPolicy(view.data.session).revision, 1)
  view.key("e", { ctrl: true })
  await view.until(() => view.frame().includes("context layers restored"))
  assert.doesNotMatch(view.frame(), /Restore preview|confirm restore/)
  assert.equal(readPolicy(view.data.session).revision, 2)
  assert.deepEqual((await view.controller.load()).blocks[0].messages, original.slice(0, 2))
  assert.equal(view.data.jobs, 0)
  assert.deepEqual(view.data.messages, original)
  view.key("e", { ctrl: true })
  await view.until(() => view.frame().includes("No restorable"))
  assert.equal(readPolicy(view.data.session).revision, 2)
})

test("immediate restoration applies disjoint mixed ranges once and respects native dialog ownership", async (t) => {
  const view = await setup(t, 100, 30, ({ data }) => {
    const blocks = turns(data.messages)
    data.session.metadata![KEY] = append(append(emptyPolicy(data.session.id), {
      ...operation("compact", [blocks[0]]), summary: "Selected summary",
    }), operation("prune-reason", [blocks[2]]))
  })
  await view.type("  ")
  view.key(KeyCodes.END)
  await view.type("  ")
  view.setInputMode("dialog")
  view.key("e", { ctrl: true })
  await view.screen.renderOnce()
  assert.equal(readPolicy(view.data.session).revision, 2)
  view.setInputMode("context-manager")
  const gate = deferred()
  t.after(() => gate.resolve())
  let preparations = 0
  let writes = 0
  const prepare = view.controller.prepareRestore.bind(view.controller)
  view.controller.prepareRestore = async (...args) => {
    preparations++
    const result = await prepare(...args)
    await gate.promise
    return result
  }
  const update = view.host.update
  view.host.update = async (...args) => { writes++; await update(...args) }
  view.key("e", { ctrl: true })
  await view.until(() => preparations === 1)
  view.key("e", { ctrl: true })
  gate.resolve()
  await view.until(() => view.frame().includes("context layers restored"))
  assert.equal(preparations, 1)
  assert.equal(writes, 1)
  assert.equal(readPolicy(view.data.session).revision, 4)
  assert.deepEqual((await view.controller.load()).blocks.map((block) => block.messages), turns(view.data.messages).map((block) => block.messages))
  assert.equal(view.data.jobs, 0)
  assert.doesNotMatch(view.frame(), /Restore preview|confirm restore/)
})

test("immediate restoration still rechecks idle state before applying", async (t) => {
  const view = await setup(t, 100, 30)
  await view.type("  ")
  await view.compact(0)
  await view.until(() => view.frame().includes("Pruning applied"))
  const prepare = view.controller.prepareRestore.bind(view.controller)
  view.controller.prepareRestore = async (...args) => {
    const result = await prepare(...args)
    view.data.idle = false
    return result
  }
  view.key("e", { ctrl: true })
  await view.until(() => view.frame().includes("Wait for the main session to become idle"))
  assert.equal(readPolicy(view.data.session).revision, 1)
  assert.equal(view.data.jobs, 0)
})

for (const providerID of ["openai", "gateway", "custom"]) test(`effort picker distinguishes Persistent from custom variants on ${providerID}`, async t => {
  const view = await setup(t, 140, 40, ({ data }) => {
    data.session.model = { providerID, id: data.model.id, variant: "high" }
    data.model.providerID = providerID
    data.model.variants.push({ id: "persistent" })
    if (providerID === "gateway") data.model.persistentVariant = true
  })
  await view.type("t")
  await view.until(() => view.frame().includes("Choose reasoning effort / variant"))
  assert.equal(view.frame().includes("persistent"), providerID === "custom")
})

test("configuration picker consumes model keys, keeps selection and fits a small terminal", async (t) => {
  const { data, screen, frame, until, type, key, setInputMode, modeAt } = await setup(t, 80, 24, ({ data, host }) => {
    host.models = async () => [data.model, { ...data.model, id: "other", providerID: "alternate", name: "Other", variants: [{ id: "low" }] }]
  })
  await type("  c")
  await until(() => frame().includes("Compaction configuration"))
  const config = screen.renderer.root.findDescendantById("cm-compaction-config")!
  const footer = screen.renderer.root.findDescendantById("cm-hotkeys")!
  assert.ok(config.y + config.height <= footer.y && footer.y + footer.height <= 24)
  await type("m")
  setInputMode("modal")
  await type("blocked")
  key("return")
  await screen.renderOnce()
  assert.match(frame(), /Type to filter/)
  setInputMode("context-manager")
  await type("alternate")
  key("return")
  await until(() => frame().includes("alternate/other"))
  assert.ok(frame().includes("Compaction configuration"))
  assert.equal(data.jobs, 0)
  await type("t")
  await type("low")
  key("return")
  await until(() => frame().includes("Effort: low"))
  screen.renderer.resize(80, 18)
  await until(() => footer.y + footer.height <= 18)
  modeAt(5)
  await type(" ")
  await until(() => frame().includes("[+] Summarize (brief)"))
  screen.renderer.resize(80, 24)
  await until(() => frame().includes("[+] Summarize (brief)") && config.y + config.height <= footer.y)
  key("return")
  await until(() => frame().includes("Summaries applied automatically"))
  assert.deepEqual(data.calls[0].choice, { providerID: "alternate", modelID: "other", variant: "low" })
  assert.equal(data.calls.length, 1)
  assert.match((screen.renderer.root.findDescendantById("cm-range-title-0") as TextRenderable).plainText, /SUMMARY/)
})

for (const width of [80, 60]) for (const isolation of ["head", "total"] as const) test(`summary isolation ${isolation} works in the ${width}-column compaction menu`, async (t) => {
  const view = await setup(t, width, 24, undefined, {}, { sessionID: "ses_test", time: 1, warnings: [], system: ["PRIVATE_RUNTIME"] })
  view.key(KeyCodes.ARROW_DOWN)
  await view.type("  c")
  await view.until(() => !!view.screen.renderer.root.findDescendantById("cm-compaction-config"))
  const modes = view.screen.renderer.root.findDescendantById("cm-compaction-modes") as SelectRenderable
  assert.ok(modes.options[7].name.startsWith("[ ]") && modes.options[8].name.startsWith("[ ]"))
  view.key(KeyCodes.HOME)
  await view.type(" ")
  view.modeAt(8)
  await view.type(" ")
  await view.until(() => modes.options[8].name.startsWith("[-]"))
  view.modeAt(5)
  await view.type(" ")
  view.modeAt(isolation === "head" ? 7 : 8)
  await view.type(" ")
  await view.until(() => modes.options[isolation === "head" ? 7 : 8].name.startsWith("[+]"))
  assert.ok(modes.options[isolation === "head" ? 8 : 7].name.startsWith("[ ]"))
  view.key("return")
  await view.until(() => view.frame().includes("Summaries applied automatically"))
  assert.equal(view.data.calls.length, 1)
  const prompt = view.data.calls[0].text
  assert.ok(prompt.includes("Question 1"))
  assert.equal(prompt.includes("Question 0"), isolation === "head")
  assert.ok(!prompt.includes("Question 2") && !prompt.includes("PRIVATE_RUNTIME"))
})

test("closing a summary preserves the cursor, closed ranges and the open endpoint", async t => {
  const view = await setup(t, 100, 30, ({ data }) => {
    const op = { ...operation("brief", [turns(data.messages)[2]]), summary: "THIRD SUMMARY" }
    data.session.metadata![KEY] = append(emptyPolicy(data.session.id), op)
  })
  await view.type("  ")
  view.key(KeyCodes.ARROW_DOWN)
  await view.type(" ")
  view.key(KeyCodes.ARROW_DOWN)
  view.key("return")
  await view.until(() => view.frame().includes("Summary reader"))
  view.esc()
  await view.until(() => view.frame().includes("Ready."))
  assert.match(view.frame(), /Selected \(1 \+ open\)/)
  await view.type(" ")
  await view.until(() => view.frame().includes("Selected (2)"))
  assert.match(view.title(0), /R1 ·/)
  assert.match(view.title(1), /R2 ·/)
  assert.match(view.title(2), /R2 ·/)
})

test("the inspector owns the refresh after closing a summary, including errors", async t => {
  const view = await setup(t, 100, 30, ({ data }) => {
    const op = { ...operation("brief", [turns(data.messages)[0]]), summary: "FIRST SUMMARY" }
    data.session.metadata![KEY] = append(emptyPolicy(data.session.id), op)
  })
  await view.type("  ")
  view.key("return")
  await view.until(() => view.frame().includes("Summary reader"))
  const gate = deferred()
  const load = view.controller.load.bind(view.controller)
  let loads = 0
  view.controller.load = async () => { loads++; await gate.promise; throw new Error("Cannot reload context") }
  try {
    view.esc()
    await view.until(() => loads === 1 && !!view.find("cm-ranges"))
    await view.type("c")
    assert.equal(!!view.find("cm-compaction-config"), false)
  } finally { gate.resolve() }
  await view.until(() => view.frame().includes("Cannot reload context"))
  assert.equal(loads, 1)
  view.controller.load = load
  await view.type("f")
  await view.until(() => view.frame().includes("Ready."))
})

test("fullscreen summary is read-only until manual edit; save appends a revision without undo", async (t) => {
  const { data, controller, frame, until, type, key, esc, compact } = await setup(t)
  await type("  ")
  await compact(5)
  await until(() => frame().includes("Summaries applied automatically"))
  key("return")
  await until(() => frame().includes("Summary reader"))
  assert.ok(frame().includes("READ-ONLY"))
  assert.ok(!frame().includes("Local total"))
  await type("m")
  await until(() => frame().includes("Choose compaction model"))
  esc()
  await until(() => !frame().includes("Choose compaction model"))
  assert.ok(frame().includes("Summary reader"), "Closing a picker must not also close the reader")
  await type("xyz")
  assert.equal(readPolicy(data.session).operations.length, 1)
  await type("e")
  await until(() => frame().includes("MANUAL EDIT"))
  await type("MANUAL_KEEP ")
  key("s", { ctrl: true })
  await until(() => frame().includes("Summary updated"))
  const id = readPolicy(data.session).operations[0].id
  assert.match((await controller.summary(id)).text, /MANUAL_KEEP/)
  assert.equal(readPolicy(data.session).operations.length, 2)
  assert.equal(data.jobs, 1, "Manual editing must not call a model")
  esc()
  await until(() => frame().includes("Ready."))
  await type("u")
  assert.equal(readPolicy(data.session).operations.length, 2)
  assert.match((await controller.summary(id)).text, /MANUAL_KEEP/)
})

test("summary request shortcuts yield to dialogs and changed routes and expire with the textarea", async t => {
  const view = await setup(t, 80, 24, ({ data }) => {
    const op = { ...operation("brief", [turns(data.messages)[0]]), summary: "SAVED SUMMARY" }
    data.session.metadata![KEY] = append(emptyPolicy(data.session.id), op)
  })
  view.key("return")
  await view.until(() => view.frame().includes("Summary reader"))
  assert.equal(view.layer(), undefined)
  await view.type("r")
  await view.until(() => !!view.find("cm-summary-request"))
  const layer = view.layer()!
  const model = layer.commands!.find(command => command.bind === "ctrl+o")!.run
  const effort = layer.commands!.find(command => command.bind === "ctrl+t")!.run
  assert.equal(layer.mode, "context-manager")
  assert.equal(layer.target?.(), view.find("cm-summary-request"))
  await view.type("Keep")
  view.setInputMode("modal")
  assert.equal(model(), false)
  await view.type("native")
  view.setInputMode("context-manager")
  const route = view.route()
  assert.ok(route.type === "plugin")
  view.setRoute({ ...route, data: { sessionID: "different" } })
  assert.equal(effort(), false)
  view.key("s", { ctrl: true })
  // A bare Escape can arrive after the next frame. Keep the other session active until the key is decoded.
  let escaped = false
  const onKey = (key: KeyEvent) => { if (key.name === "escape") escaped = true }
  view.screen.renderer.keyInput.on("keypress", onKey)
  try {
    view.esc()
    await view.until(() => escaped)
  } finally { view.screen.renderer.keyInput.off("keypress", onKey) }
  assert.ok(view.find("cm-summary-request"))
  view.setRoute(route)
  await view.until(() => !!layer.target?.()?.focused)
  model()
  await view.until(() => view.frame().includes("Choose compaction model"))
  assert.equal(effort(), false)
  await view.type("filter")
  view.esc()
  await view.until(() => view.frame().includes("MODEL REQUEST"))
  await view.type(" this")
  await view.until(() => view.frame().includes("Keep this"))
  view.esc()
  await view.until(() => !view.find("cm-summary-request"))
  assert.equal(view.layer(), undefined)
  await view.type("r")
  await view.until(() => !!view.find("cm-summary-request"))
  assert.equal(model(), false, "A previous request's handler cannot act on a new textarea")
  assert.equal(view.data.jobs, 0)
})

test("model edits use fresh summary-only dialogue, review/revise before apply, then dispose", async (t) => {
  const { data, frame, until, type, key, esc, compact } = await setup(t, 150, 42, ({ data, host }) => {
    host.models = async () => [data.model, { ...data.model, providerID: "alternate", id: "other", name: "Alternate", variants: [{ id: "low" }] }]
    data.responses = ["APPLIED_ONLY", "FIRST_PROPOSAL", "SECOND_PROPOSAL"]
  })
  await type("  ")
  await compact(5)
  await until(() => frame().includes("Summaries applied automatically"))
  key("return")
  await until(() => frame().includes("Summary reader"))
  await type("m")
  await until(() => frame().includes("Choose compaction model"))
  await type("alternate")
  key("return")
  await until(() => frame().includes("alternate/other"))
  await type("t")
  await type("low")
  key("return")
  await type("r")
  await until(() => frame().includes("Requested summary changes"))
  await type("Clarify the summary")
  key("s", { ctrl: true })
  await until(() => frame().includes("FIRST_PROPOSAL"))
  assert.equal(readPolicy(data.session).operations.length, 1)
  assert.equal(data.jobs, 2)
  assert.deepEqual(data.calls[1].choice, { providerID: "alternate", modelID: "other", variant: "low" })
  assert.match(data.calls[1].text, /APPLIED_ONLY/)
  assert.doesNotMatch(data.calls[1].text, /Question 2|selected_range/)
  await type("r")
  await type("Another change")
  key("s", { ctrl: true })
  await until(() => frame().includes("SECOND_PROPOSAL"))
  assert.equal(data.calls[1].sessionID, data.calls[2].sessionID)
  assert.equal(data.removed.length, 1)
  key("s", { ctrl: true })
  await until(() => frame().includes("Summary updated"))
  assert.equal(readPolicy(data.session).operations.length, 2)
  assert.equal(data.removed.length, 2)
  esc()
  await until(() => frame().includes("Ready."))
})

test("reader separators frame scrolling content and keep footer reserved at narrow size", async (t) => {
  const { data, screen, frame, until, type, key, esc } = await setup(t, 80, 24, ({ data }) => {
    const op = { ...operation("brief", select(turns(data.messages), 0, 0)), summary: Array.from({ length: 160 }, (_, n) => `LINE_${String(n).padStart(3, "0")}`).join("\n") }
    data.session.metadata![KEY] = append(emptyPolicy(data.session.id), op)
  })
  key("return")
  await until(() => frame().includes("LINE_000"))
  const scroll = screen.renderer.root.findDescendantById("cm-summary-scroll") as ScrollBoxRenderable
  assert.ok(scroll)
  const headerRule = screen.renderer.root.findDescendantById("cm-summary-header-rule")!
  const footerRule = screen.renderer.root.findDescendantById("cm-summary-footer-rule")!
  assert.ok(headerRule && footerRule)
  assert.equal(headerRule.height, 1)
  assert.equal(footerRule.height, 1)
  assert.ok(headerRule.y + headerRule.height <= scroll.y)
  assert.ok(scroll.y + scroll.height <= footerRule.y)
  const ruleRows = [headerRule.y, footerRule.y]
  const assertRulesVisible = () => {
    for (const rule of [headerRule, footerRule]) assert.ok(frame().split("\n")[rule.y].includes("─".repeat(70)), "Full-width horizontal separator must be visible")
  }
  assertRulesVisible()
  key(KeyCodes.ARROW_DOWN)
  await until(() => scroll.scrollTop === 10)
  key("pagedown")
  await until(() => scroll.scrollTop === 10 + scroll.viewport.height)
  assert.deepEqual([headerRule.y, footerRule.y], ruleRows, "Separators must not scroll with the summary")
  assertRulesVisible()
  key("pageup")
  await until(() => scroll.scrollTop === 10)
  key(KeyCodes.ARROW_UP)
  await until(() => scroll.scrollTop === 0)
  const footer = screen.renderer.root.findDescendantById("cm-hotkeys")!
  assert.ok(footer.y >= footerRule.y + footerRule.height)
  assert.ok(footer.y + footer.height <= 24)
  await type("e")
  await type("UNSAVED ")
  await until(() => frame().includes("UNSAVED"))
  assertRulesVisible()
  esc()
  await until(() => frame().includes("READ-ONLY"))
  assert.ok(!frame().includes("UNSAVED"))
  await type("r")
  await until(() => frame().includes("Requested summary changes"))
  const request = screen.renderer.root.findDescendantById("cm-summary-request")!
  assert.ok(request.y + request.height <= footerRule.y)
  assertRulesVisible()
  assert.equal(readPolicy(data.session).operations.length, 1)
})

for (const width of [80, 60]) test(`batch shows live token estimates even in character view at ${width} columns`, async (t) => {
  const gate = deferred()
  let progress = { output: 0, reasoning: 0, requests: 1 }
  let unavailable = false
  const view = await setup(t, width, 24, ({ host }) => {
    const generate = host.generate
    host.generate = async (...args) => { await gate.promise; return generate(...args) }
    host.progress = async () => { if (unavailable) throw new Error("Fixture progress unavailable"); return progress }
  })
  try {
    await view.type("n  ")
    await view.until(() => view.frame().includes("Conversation · chars"))
    await view.compact(5)
    await view.until(() => view.frame().includes("Waiting for output"))
    progress = { output: 12, reasoning: 34, requests: 1 }
    await view.until(() => view.frame().includes("≈12 output · ≈34 reasoning tokens"))
    const status = () => (view.screen.renderer.root.findDescendantById("cm-batch-status") as TextRenderable).plainText
    assert.match(view.frame(), /0\/1 ready/)
    assert.match(view.frame(), /cancel agents/)
    assert.doesNotMatch(status(), /chars/)
    assert.doesNotMatch(view.frame(), /automatic acceptance|Batch progress|writes already/)
    progress = { output: 123, reasoning: 56, requests: 2 }
    await view.until(() => view.frame().includes("≈123 output · ≈56 reasoning tokens · 2 prompts"))
    assert.doesNotMatch(status(), /chars/)
    unavailable = true
    await view.until(() => view.frame().includes("Progress unavailable"))
    assert.doesNotMatch(status(), /output|reasoning|chars/)
    assert.match(view.frame(), /cancel agents/)
    assert.equal(readPolicy(view.data.session).revision, 0)
  } finally { gate.resolve() }
  await view.until(() => view.frame().includes("Summaries applied automatically"))
})

for (const width of [80, 60]) for (const review of ["too large", "too small"] as const) test(`detailed summary shows ${review} review before applying at ${width} columns`, async (t) => {
  const gate = deferred<void>()
  const first = review === "too large" ? "Retained selected detail. ".repeat(2000) : "Selected fact."
  let requests = 0, writes = 0
  const view = await setup(t, width, 24, ({ data, host }) => {
    data.responses = [first, "Revised selected facts."]
    const generate = host.generate, update = host.update
    host.generate = async (...args) => {
      if (++requests === 2) await gate.promise
      return generate(...args)
    }
    host.update = async (...args) => { writes++; await update(...args) }
  })
  try {
    const selected = (await view.controller.load()).blocks.slice(0, 1)
    const op = operation("compact", selected)
    const after = replacementTokens({ ...op, summary: first }, selected)
    assert.ok(review === "too large" ? after > op.beforeTokens / 2 : after < op.beforeTokens / 20)
    await view.type("  ")
    await view.compact(4)
    await view.until(() => requests === 2 && view.frame().includes(`running · revising: ${review}`))
    assert.match(view.frame(), /0\/1 ready/)
    assert.equal(writes, 0)
    assert.equal(readPolicy(view.data.session).revision, 0)
  } finally { gate.resolve() }
  await view.until(() => view.frame().includes("Summaries applied automatically"))
  assert.doesNotMatch(view.frame(), /revising:/)
  assert.equal(requests, 2)
  assert.equal(writes, 1)
  assert.equal(readPolicy(view.data.session).operations[0].summary, "Revised selected facts.")
})

for (const width of [80, 60]) for (const mapping of ["override", "model"] as const) test(`ready drafts use helper ${mapping} token estimates and failed batches apply only after retry at ${width} columns`, async (t) => {
  const summary = "こんにちは世界。 Привет мир. Summary preserved."
  const choice = { providerID: "azure", modelID: "summary" }
  const { data, host, controller, screen, frame, until, type, key, compact } = await setup(t, width, 30, ({ data, host }) => {
    data.responses = [summary]
    host.models = async () => [data.model, { ...data.model, providerID: choice.providerID, id: choice.modelID, modelID: mapping === "override" ? "gpt-4o" : "gpt-4", name: "Summary" }]
    const generate = host.generate
    let failed = false
    host.generate = async (...args) => {
      const target = args[2].split(/<selected_range_[^>]+>/)[1]?.split("</selected_range_")[0]
      if (!failed && target?.includes("Question 2")) { failed = true; throw new Error("Fixture range failed") }
      return generate(...args)
    }
  }, { summarizer: choice, tokenizer: { overrides: mapping === "override" ? { "azure/summary": "cl100k_base" } : {} } })
  await type("  ")
  key(KeyCodes.ARROW_DOWN)
  key(KeyCodes.ARROW_DOWN)
  await type(" ")
  await until(() => frame().includes("Selected (1 + open)"))
  await type(" ")
  const blocks = turns(data.messages)
  await until(() => frame().includes("Selected (2)"))
  assert.ok(frame().includes(`≈${compactCount(distribution(blocks).total)} tokens`))
  assert.ok(frame().includes(`≈${compactCount(distribution([blocks[0], blocks[2]]).total)} tokens`))
  const loaded = await controller.load()
  const helper = (await host.models()).find(model => model.providerID === choice.providerID && model.id === choice.modelID)
  const basis = tokenBasis(choice, helper, controller.config.tokenizer)
  const expected = tokenCount(summary, basis.encoding, basis.library)
  const parent = tokenCount(summary, loaded.tokenizer.encoding, loaded.tokenizer.library)
  assert.equal(basis.source, mapping === "override" ? "configured override" : "model-name mapping")
  assert.notEqual(expected, parent)
  await type("n")
  await until(() => frame().includes("Conversation · chars"))
  await compact(5)
  await until(() => frame().includes("Fixture range failed") && frame().includes("Batch incomplete"))
  assert.match(frame(), /1\/2 ready/)
  assert.ok(frame().includes(`≈${expected.toLocaleString()} tokens`))
  const status = () => (screen.renderer.root.findDescendantById("cm-batch-status") as TextRenderable).plainText
  assert.ok(status().includes(`\n≈${expected.toLocaleString()} tokens`))
  assert.ok(!status().includes(`≈${parent.toLocaleString()} tokens`))
  assert.doesNotMatch(status(), /chars/)
  assert.match(frame(), /retry failed/)
  assert.equal(readPolicy(data.session).operations.length, 0)
  assert.ok(!frame().includes(summary))
  await type("g")
  await until(() => frame().includes("Summaries applied automatically"))
  assert.equal(readPolicy(data.session).operations.length, 2)
  assert.equal(data.jobs, 3)
  assert.equal(data.removed.length, 3)
  assert.deepEqual(data.calls[0].choice, { ...choice, variant: undefined })
  assert.deepEqual(readPolicy(data.session).operations[0].tokenizer, loaded.tokenizer)
  assert.deepEqual((await controller.load()).blocks[1].messages, data.messages.slice(2, 4))
})

test("immediate summary restoration and contextual help keep the content visible", async (t) => {
  const { data, screen, frame, until, type, key, esc, compact } = await setup(t, 120, 32)
  await type("?")
  await until(() => frame().includes("RANGE MENU HOTKEYS"))
  esc()
  await until(() => !frame().includes("RANGE MENU HOTKEYS"))
  await type("  ")
  await compact(5)
  await until(() => frame().includes("Summaries applied automatically"))
  key("e", { ctrl: true })
  await until(() => readPolicy(data.session).operations.length === 2)
  assert.doesNotMatch(frame(), /Restore preview|confirm restore/)
  assert.ok(frame().includes("Local total"))
  const footer = screen.renderer.root.findDescendantById("cm-hotkeys")!
  assert.ok(footer.y + footer.height <= 32)
})

test("failed projection reports source mismatch without advertising removed recovery actions", async (t) => {
  const { data, frame, until, type } = await renderInspector(t, 140, 35, ({ data }) => {
    const op = operation("tool-prune", select(turns(data.messages), 0, 0), pruneRule())
    data.session.metadata![KEY] = append(emptyPolicy(data.session.id), { ...op, beforeHash: "invalid" })
  })
  await until(() => frame().includes("Saved range content changed"))
  assert.ok(!frame().includes("Undo latest action"))
  await type("ur")
  assert.equal(readPolicy(data.session).operations.length, 1)
})

test("a stable live theme updates mounted text and dialog surfaces without resetting selection", async (t) => {
  const { state, control } = pausedControl()
  state.pause = undefined
  const view = await setup(t, 80, 24, ({ host }) => { host.auto = control })
  await view.type("  a")
  await view.until(() => !!view.screen.renderer.root.findDescendantById("cm-strategy-picker"))
  const total = view.screen.renderer.root.findDescendantById("cm-context-total") as TextRenderable
  const picker = view.screen.renderer.root.findDescendantById("cm-strategy-picker") as BoxRenderable
  for (const mode of ["dark", "light", "dark"] as const) {
    const theme = themeFixture(mode)
    view.setTheme(theme)
    await view.until(() => total.fg.equals(theme.text.base) && picker.backgroundColor.equals(theme.background.base))
    assert.equal(view.screen.renderer.root.findDescendantById("cm-context-total"), total)
    assert.equal(view.screen.renderer.root.findDescendantById("cm-strategy-picker"), picker)
  }
  view.esc()
  await view.until(() => !view.screen.renderer.root.findDescendantById("cm-strategy-picker"))
  assert.match(view.frame(), /Selected \(1\)/)
  assert.equal(view.data.jobs, 0)
  assert.equal(readPolicy(view.data.session).revision, 0)
})

for (const mode of ["dark", "light"] as const) test(`${mode} hotkeys use semantic action colors while labels, separators and notes stay muted`, async () => {
  const primary = "#aaccff"
  const muted = "#8899aa"
  const api = { theme: themeFixture(mode) } as InspectorUI
  const screen = await testRender(() => <Hotkeys api={api} lines={[
    [{ key: "c", label: "configure" }, { key: "Ctrl+E", label: "expand" }, "read-only note"],
  ]} />, { width: 80, height: 6 })
  try {
    await screen.renderOnce()
    const footer = screen.renderer.root.findDescendantById("cm-hotkeys")!
    const line = footer.getChildren()[0] as TextRenderable
    assert.equal(line.plainText, "c configure · Ctrl+E expand · read-only note")
    const chunks = line.textNode.toChunks()
    for (const key of ["c", "Ctrl+E"]) {
      const chunk = chunks.find((chunk) => chunk.text === key)
      assert.ok(chunk, `Missing styled key: ${key}`)
      assert.ok(chunk.fg?.equals(RGBA.fromHex(primary)), `Wrong key color: ${key}`)
    }
    for (const text of ["configure", " · ", "read-only note"]) {
      const chunk = chunks.find((chunk) => chunk.text.includes(text) && chunk.text !== "c" && chunk.text !== "Ctrl+E")
      assert.ok(chunk)
      assert.ok((chunk.fg ?? line.fg).equals(RGBA.fromHex(muted)))
    }
    assert.equal(footer.height, 2)
  } finally { screen.renderer.destroy() }
})

test("Enter on an ordinary turn opens user/final response fullscreen and preserves cursor and open selection", async (t) => {
  const { data, screen, frame, until, type, key, esc, compact } = await setup(t, 120, 32)
  const original = structuredClone(data.messages)
  key(KeyCodes.ARROW_DOWN)
  await type(" ")
  key(KeyCodes.ARROW_DOWN)
  key("return")
  await until(() => frame().includes("Turn reader · Turn 3"))
  assert.ok(frame().includes("Question 2") && frame().includes("Answer 2"))
  assert.ok(!frame().includes("Question 1") && !frame().includes("Local total"))
  assert.ok(!frame().includes("Visible reasoning") && !frame().includes("HEAD_2") && !frame().includes("echo original input"))
  const rule = screen.renderer.root.findDescendantById("cm-turn-message-rule")!
  assert.ok(frame().split("\n")[rule.y].includes("─".repeat(100)))
  await type("epcrmu ")
  key("s", { ctrl: true })
  assert.equal(data.jobs, 0)
  assert.equal(readPolicy(data.session).operations.length, 0)
  assert.deepEqual(data.messages, original)
  esc()
  await until(() => frame().includes("Selected (0 + open)"))
  await type(" ")
  await compact(1)
  await until(() => readPolicy(data.session).operations.length === 1 && frame().includes("Pruning applied"))
  assert.deepEqual(readPolicy(data.session).operations[0].sourceIDs, original.slice(2).map((message) => message.info.id))
})

test("turn reader scrolls long user/final messages with fixed header/footer at 80x24", async (t) => {
  const { data, screen, frame, until, key } = await setup(t, 80, 24, ({ data }) => {
    for (const [index, message] of data.messages.slice(0, 2).entries()) {
      const part = message.parts.find((part) => part.type === "text")!
      if (part.type === "text") part.text = Array.from({ length: 100 }, (_, n) => `${index ? "FINAL" : "USER"}_${n}`).join("\n")
    }
  })
  key("return")
  await until(() => frame().includes("Turn reader"))
  const scroll = screen.renderer.root.findDescendantById("cm-turn-scroll") as ScrollBoxRenderable
  const header = screen.renderer.root.findDescendantById("cm-turn-header-rule")!
  const footerRule = screen.renderer.root.findDescendantById("cm-turn-footer-rule")!
  const footer = screen.renderer.root.findDescendantById("cm-hotkeys")!
  assert.ok(header.y + header.height <= scroll.y)
  assert.ok(scroll.y + scroll.height <= footerRule.y && footerRule.y + footerRule.height <= footer.y)
  assert.ok(footer.y + footer.height <= 24)
  key(KeyCodes.ARROW_DOWN)
  await until(() => scroll.scrollTop === 10)
  key("pagedown")
  await until(() => scroll.scrollTop === 10 + scroll.viewport.height)
  key(KeyCodes.END)
  await until(() => frame().includes("FINAL_99"))
  key(KeyCodes.HOME)
  await until(() => scroll.scrollTop === 0 && frame().includes("USER_0"))
  assert.equal(data.jobs, 0)
})

test("unfinished busy turns can be inspected without treating partial text as the final response", async (t) => {
  const { data, frame, until, key } = await setup(t, 120, 32, ({ data }) => {
    data.idle = false
    const last = data.messages.at(-1)!.info
    if (last.role === "assistant") { last.finish = undefined; last.time.completed = undefined }
  })
  key(KeyCodes.ARROW_DOWN)
  key(KeyCodes.ARROW_DOWN)
  key("return")
  await until(() => frame().includes("Turn reader · Turn 3"))
  assert.ok(frame().includes("Question 2"))
  assert.ok(frame().includes("No completed final assistant response yet"))
  assert.ok(!frame().includes("Answer 2"))
  assert.equal(data.jobs, 0)
})

test("rows use the default four-line maximum, uppercase kinds and sparse stats", async (t) => {
  const { screen, frame, until, type } = await setup(t, 180, 48, ({ data }) => {
    const first = data.messages[0].parts[0]
    if (first.type === "text") first.text = "USER_FIRST\nUSER_SECOND\nUSER_THIRD\nUSER_FOURTH_HIDDEN"
    const op = { ...operation("compact", [turns(data.messages)[1]]), summary: "SUMMARY_FIRST\nSUMMARY_SECOND\nSUMMARY_THIRD\nSUMMARY_FOURTH_HIDDEN" }
    data.session.metadata![KEY] = append(emptyPolicy(data.session.id), op)
  })
  const find = (id: string) => screen.renderer.root.findDescendantById(id)!
  const first = find("cm-range-0")
  const summary = find("cm-range-1")
  const next = find("cm-range-2")
  assert.equal(first.height, 4)
  assert.equal(summary.height, 4)
  assert.equal(summary.y - first.y, 4)
  assert.equal(next.y - summary.y, 4)
  assert.equal(next.height, 3, "A short USER entry must not be padded to the maximum")
  assert.equal(find("cm-range-stats-0").y, first.y + 1)
  assert.equal((find("cm-range-stats-0") as TextRenderable).plainText, "1 tool · 1 large")
  assert.equal(find("cm-range-preview-0").y, first.y + 2)
  assert.equal(find("cm-range-preview-0").height, 2)
  assert.equal(find("cm-range-preview-1").y, summary.y + 1)
  assert.equal(screen.renderer.root.findDescendantById("cm-range-stats-1"), undefined)
  assert.match((find("cm-range-title-0") as TextRenderable).plainText, /^○ Turn 1 · USER$/)
  assert.match((find("cm-range-title-1") as TextRenderable).plainText, / · SUMMARY$/)
  assert.match((find("cm-range-size-0") as TextRenderable).plainText, /^≈/)
  assert.ok(!frame().includes("USER_THIRD") && frame().includes("SUMMARY_THIRD"))
  assert.ok(!frame().includes("USER_FOURTH_HIDDEN") && !frame().includes("SUMMARY_FOURTH_HIDDEN"))
  assert.ok(!frame().includes("Earlier conversation range") && !frame().includes("expand one layer"))
  await type("n")
  await until(() => frame().includes("Conversation · chars"))
  assert.ok(!(find("cm-range-size-0") as TextRenderable).plainText.includes("≈"))
  assert.equal(find("cm-range-1").y - find("cm-range-0").y, 4)
})

test("content-sized list keeps wrapping previews clipped and distant cursor visible across readers", async (t) => {
  const { data, screen, frame, until, type, key, esc, compact } = await setup(t, 80, 24, ({ data }) => {
    data.messages = messages(data.session.id, 20)
    const part = data.messages[0].parts[0]
    if (part.type === "text") part.text = "WRAPPED_PREVIEW ".repeat(100)
  })
  const preview = screen.renderer.root.findDescendantById("cm-range-preview-text-0") as TextRenderable
  assert.ok(preview.virtualLineCount > 3)
  preview.scrollY = 1
  assert.equal(preview.scrollY, 0, "Wheel scrolling must not change which text begins the preview")
  for (let line = 0; line < 2; line++) assert.ok(frame().split("\n")[preview.y + line].includes("WRAPPED_PREVIEW"))
  key(KeyCodes.END)
  await until(() => frame().includes("Turn 20"))
  const list = screen.renderer.root.findDescendantById("cm-ranges") as ScrollBoxRenderable
  const last = screen.renderer.root.findDescendantById("cm-range-19")!
  assert.ok(last.y >= list.viewport.y)
  assert.ok(last.y + last.height <= list.viewport.y + list.viewport.height)
  key("return")
  await until(() => frame().includes("Turn reader · Turn 20"))
  esc()
  await until(() => frame().includes("Turn 20") && !frame().includes("Turn reader"))
  const restoredList = screen.renderer.root.findDescendantById("cm-ranges") as ScrollBoxRenderable
  const restoredLast = screen.renderer.root.findDescendantById("cm-range-19")!
  assert.ok(restoredLast.y >= restoredList.viewport.y && restoredLast.y + restoredLast.height <= restoredList.viewport.y + restoredList.viewport.height)
  screen.renderer.resize(100, 28)
  await until(() => restoredList.viewport.width > 35 && restoredLast.y >= restoredList.viewport.y && restoredLast.y + restoredLast.height <= restoredList.viewport.y + restoredList.viewport.height)
  const page = Math.ceil(restoredList.viewport.height / restoredLast.height)
  key("pageup")
  key("return")
  await until(() => frame().includes(`Turn reader · Turn ${20 - page}`))
  esc()
  await until(() => !frame().includes("Turn reader"))
  key(KeyCodes.END)
  await until(() => frame().includes("Turn 20"))
  await type(" ")
  key(KeyCodes.ARROW_UP)
  await type(" ")
  await compact(1)
  await until(() => readPolicy(data.session).operations.length === 1 && frame().includes("Pruning applied"))
  assert.deepEqual(readPolicy(data.session).operations[0].sourceIDs, data.messages.slice(-4).map((message) => message.info.id))
  assert.equal(data.jobs, 0)
})

for (const limit of [3, 6]) test(`configured ${limit}-line rows shrink to content without blank padding`, async (t) => {
  const { screen, title } = await setup(t, 180, 48, ({ data }) => {
    const first = data.messages[0].parts[0]
    if (first.type === "text") first.text = "One\n\nTwo\n\nThree\nFour\nFive\nSix"
    const op = { ...operation("brief", [turns(data.messages)[1]]), summary: "Short summary" }
    data.session.metadata![KEY] = append(emptyPolicy(data.session.id), op)
  }, { ui: { maxLinesPerTurn: limit } })
  const row = screen.renderer.root.findDescendantById("cm-range-0")!
  const summary = screen.renderer.root.findDescendantById("cm-range-1")!
  const next = screen.renderer.root.findDescendantById("cm-range-2")!
  assert.equal(row.height, limit)
  assert.equal(summary.height, 2)
  assert.equal(summary.y, row.y + row.height)
  assert.equal(next.y, summary.y + summary.height)
  assert.match(title(1), / · SUMMARY$/)
})

test("R labels identify closed/open ranges and unfinished endpoints remain selectable while busy", async (t) => {
  const { data, screen, frame, until, type, key, compact, title } = await setup(t, 180, 48, ({ data }) => {
    const first = data.messages[1].info
    if (first.role === "assistant") { first.finish = "tool-calls"; first.time.completed = undefined }
    data.messages.pop()
    data.idle = false
  })
  await type(" ")
  await until(() => title(0).includes("R1*"))
  await type(" ")
  await until(() => title(0).includes("R1 ·"))
  assert.match(title(0), /● R1 · Turn 1 · USER/)
  key(KeyCodes.END)
  await type(" ")
  await until(() => title(2).includes("R2*"))
  key(KeyCodes.ARROW_UP)
  await type(" ")
  await until(() => title(1).includes("R2 ·") && title(2).includes("R2 ·"))
  assert.ok(title(1).includes("R2 ·") && title(2).includes("R2 ·"))
  assert.equal((screen.renderer.root.findDescendantById("cm-range-stats-2") as TextRenderable).plainText, "Unfinished · 0 tools")
  await compact(5)
  await until(() => frame().includes("Wait for the main session to become idle"))
  assert.equal(data.calls.length, 0)
  data.idle = true
  await compact(5)
  await until(() => frame().includes("Summaries applied automatically"))
  assert.equal(readPolicy(data.session).operations.length, 2)
})

function pausedControl() {
  const state: AutoState = { strategy: "MANUAL", pause: { id: "pause_fixture", userID: "msg_2_u", phase: "manual", tokens: 100, threshold: 50, inputLimit: 20050, derived: false, message: "Reduce earlier context" } }
  const calls: AutoCommand[] = []
  const control: AutoControl = {
    state: async () => structuredClone(state),
    command: async (_id, command) => {
      calls.push(command)
      if (command.action === "strategy") state.strategy = command.strategy
      if (command.action === "run") state.pause!.phase = "auto"
      if (command.action === "resume" || command.action === "abort") state.pause = undefined
      return structuredClone(state)
    },
    commit: async () => { throw new Error("No test context writes expected") },
  }
  return { state, calls, control }
}

test("paused inspector saves strategy without executing and explicit Run starts it", async (t) => {
  const { state, calls, control } = pausedControl()
  const { frame, until, type, key } = await setup(t, 140, 35, ({ host }) => { host.auto = control })
  await until(() => frame().includes("PAUSED"))
  await type("a")
  await until(() => frame().includes("Autocompaction strategy"))
  assert.ok(frame().includes("MANUAL") && frame().includes("AUTO_PER_TURN") && frame().includes("AUTO_SESSION"), "All strategies must be visible together when the terminal has room")
  key(KeyCodes.ARROW_DOWN)
  key(KeyCodes.ARROW_DOWN)
  key("return")
  await until(() => frame().includes("Strategy saved"))
  assert.equal(state.strategy, "AUTO_SESSION")
  assert.deepEqual(calls.map((call) => call.action), ["strategy"])
  await type("g")
  await until(() => frame().includes("PAUSED (auto)"))
  assert.deepEqual(calls.map((call) => call.action), ["strategy", "run"])
})

test("a poll started before Run cannot dismiss the new AUTO state", async t => {
  const { control } = pausedControl()
  const view = await setup(t, 100, 30, ({ host }) => { host.auto = control })
  await view.until(() => view.frame().includes("PAUSED (manual)"))
  const gate = deferred<AutoState>()
  let polling = false
  const read = control.state
  control.state = () => { polling = true; return gate.promise }
  try {
    await view.until(() => polling)
    await view.type("g")
    await view.until(() => view.frame().includes("PAUSED (auto)"))
  } finally {
    control.state = read
    gate.resolve({ strategy: "MANUAL" })
  }
  await gate.promise
  await view.screen.renderOnce()
  assert.deepEqual(view.navigations, [])
  assert.match(view.frame(), /PAUSED \(auto\)/)
})

test("a paused exit command cannot navigate after inspector disposal", async t => {
  const { control, calls } = pausedControl()
  const gate = deferred()
  const command = control.command
  control.command = async (id, input) => {
    const result = await command(id, input)
    await gate.promise
    return result
  }
  const view = await setup(t, 100, 30, ({ host }) => { host.auto = control })
  await view.until(() => view.frame().includes("PAUSED"))
  view.esc()
  await view.until(() => !!view.find("cm-pause-exit"))
  try {
    await view.type("aa")
    assert.deepEqual(calls.map(input => input.action), ["abort"])
    view.screen.renderer.destroy()
  } finally { gate.resolve() }
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.deepEqual(view.navigations, [])
})

test("paused exit only accepts unmodified action keys", async t => {
  const { control, calls, state } = pausedControl()
  state.pause!.tokens = state.pause!.threshold
  const view = await setup(t, 100, 30, ({ host }) => { host.auto = control })
  await view.until(() => view.frame().includes("PAUSED"))
  view.esc()
  await view.until(() => view.frame().includes("Resume and exit"))
  view.key("a", { ctrl: true })
  view.key("r", { ctrl: true })
  await view.screen.renderOnce()
  assert.equal(calls.length, 0)
  assert.ok(view.find("cm-pause-exit"))
  await view.type("r")
  await view.until(() => view.navigations.length === 1)
  assert.deepEqual(calls.map(input => input.action), ["resume"])
})

test("child strategy picker reports MANUAL coercion and displays AUTO_PER_TURN", async (t) => {
  const { state, control } = pausedControl()
  state.pause = undefined
  state.strategy = "AUTO_PER_TURN"
  const command = control.command
  control.command = async (id, input) => command(id, input.action === "strategy" && input.strategy === "MANUAL" ? { ...input, strategy: "AUTO_PER_TURN" } : input)
  const { frame, until, type, key } = await setup(t, 140, 35, ({ host, data }) => { data.session.parentID = "ses_parent"; host.auto = control })
  await type("a")
  await until(() => frame().includes("Autocompaction strategy"))
  key(KeyCodes.ARROW_UP)
  key("return")
  await until(() => frame().includes("Subagents use AUTO_PER_TURN instead of MANUAL"))
  assert.equal(state.strategy, "AUTO_PER_TURN")
})

test("checkpointed turn tail is labeled as a continuation and remains readable", async (t) => {
  const { frame, until, key } = await setup(t, 160, 40, ({ data }) => {
    for (const message of data.messages) message.info.kind = message.info.role
    data.session.metadata![KEY] = append(emptyPolicy(data.session.id), { ...operation("compact", turns(data.messages.slice(0, 1))), checkpoint: true, summary: "The user task is still in progress." })
  })
  await until(() => frame().includes("CONTINUATION"))
  key(KeyCodes.ARROW_DOWN)
  key("return")
  await until(() => frame().includes("Continuation after a saved range boundary"))
  assert.ok(frame().includes("Answer 0"))
})

test("paused inspector distinguishes provider guard, local count, and inclusive reported baseline", async (t) => {
  const { state, control, calls } = pausedControl()
  state.pause!.tokens = 670000
  state.pause!.threshold = 600000
  state.pause!.inputLimit = 620000
  state.pause!.accounting = { tokens: 670000, local: 530000, source: "provider-matched", added: 0, removed: 0, reported: { messageID: "msg_report", input: 660000, output: 10000 } }
  const { frame, screen, until, esc, type } = await setup(t, 120, 32, ({ host }) => { host.auto = control })
  await until(() => frame().includes("Provider-based estimate"))
  assert.ok(frame().includes("112%"))
  assert.ok(frame().includes("≈670k / 600k tokens"))
  assert.ok(!frame().includes("provider-matched"))
  await type("v")
  const scroll = screen.renderer.root.findDescendantById("cm-context-scroll") as ScrollBoxRenderable
  await until(() => scroll.scrollHeight > scroll.viewport.height)
  scroll.scrollTo(scroll.scrollHeight)
  await until(() => frame().includes("provider-matched"))
  assert.ok(frame().includes("Live guard: ≈670,000"))
  assert.ok(frame().includes("Guard local: ≈530,000"))
  assert.ok(frame().includes("Input+cache: 660,000"))
  assert.ok(frame().includes("Output+reasoning: 10,000"))
  esc()
  await until(() => frame().includes("Resume blocked"))
  await type("r")
  assert.equal(calls.length, 0)
})

test("uncalibrated guard shows the local token count in both overview and details", async (t) => {
  const { state, control } = pausedControl()
  state.pause!.accounting = { tokens: 100, local: 100, source: "local-fallback", added: 100, removed: 0 }
  const { frame, screen, until, type } = await setup(t, 120, 32, ({ host }) => { host.auto = control })
  await until(() => frame().includes("Local estimate"))
  assert.match(frame(), /≈100 \/ 50 tokens/)
  assert.doesNotMatch(frame(), /local-fallback|×/)
  await type("v")
  const scroll = screen.renderer.root.findDescendantById("cm-context-scroll") as ScrollBoxRenderable
  await until(() => scroll.scrollHeight > scroll.viewport.height)
  scroll.scrollTo(scroll.scrollHeight)
  await until(() => frame().includes("local-fallback"))
  const details = (screen.renderer.root.findDescendantById("cm-diagnostics") as TextRenderable).plainText
  assert.ok(details.includes("Live guard: ≈100") && details.includes("Guard local: ≈100"))
  assert.ok(details.includes("No matching provider usage"))
  assert.doesNotMatch(details, /×|Provider baseline:/)
})

test("paused exit requires confirmation, blocks over-budget resume, and stays within 80x24", async (t) => {
  const { state, calls, control } = pausedControl()
  const { frame, screen, until, type, esc, navigations } = await setup(t, 80, 24, ({ host }) => { host.auto = control })
  await until(() => frame().includes("PAUSED"))
  esc()
  await until(() => frame().includes("Leave the suspended"))
  const dialog = screen.renderer.root.findDescendantById("cm-pause-exit")!
  assert.ok(dialog.y + dialog.height <= 24)
  await type("r")
  assert.equal(calls.length, 0)
  assert.equal(navigations.length, 0)
  await type("s")
  await until(() => !frame().includes("Leave the suspended"))
  state.pause!.tokens = 40
  await until(() => frame().includes("≈40 / 50"))
  esc()
  await until(() => frame().includes("Resume and exit"))
  await type("r")
  await until(() => navigations.includes("session"))
  assert.deepEqual(calls.map((call) => call.action), ["resume"])
})

test("strategy picker fits all options at 80x24 and scrolls only when the terminal is too short", async (t) => {
  const { state, calls, control } = pausedControl()
  const { frame, screen, until, type, key } = await setup(t, 80, 24, ({ host }) => { host.auto = control })
  await until(() => frame().includes("PAUSED"))
  await type("a")
  await until(() => frame().includes("AUTO_SESSION"))
  const picker = screen.renderer.root.findDescendantById("cm-strategy-picker")!
  const options = screen.renderer.root.findDescendantById("cm-strategy-options")!
  assert.equal(picker.height, 12)
  assert.equal(options.height, 6)
  assert.ok(frame().includes("Top-level only; subagents use AUTO_PER_TURN"))
  assert.ok(frame().includes("Oldest USER, earlier prefix, then last resort"))
  assert.ok(frame().includes("Earlier prefix, then last resort"))
  screen.renderer.resize(80, 12)
  await until(() => picker.height === 9)
  assert.ok(picker.y + picker.height <= 12)
  assert.ok(options.y + options.height <= picker.y + picker.height - 2)
  key(KeyCodes.ARROW_DOWN)
  key(KeyCodes.ARROW_DOWN)
  await until(() => frame().includes("AUTO_SESSION"))
  assert.equal(calls.length, 0)
  screen.renderer.resize(80, 24)
  await until(() => picker.height === 12 && frame().includes("AUTO_PER_TURN"))
  assert.ok(frame().includes("Top-level only; subagents use AUTO_PER_TURN"))
  assert.ok(frame().includes("Earlier prefix, then last resort"))
  key("return")
  await until(() => frame().includes("Strategy saved"))
  assert.equal(state.strategy, "AUTO_SESSION")
  assert.deepEqual(calls.map((call) => call.action), ["strategy"])
})

test("paused exit can abort instead of resuming above threshold", async (t) => {
  const { calls, control } = pausedControl()
  const { frame, until, type, esc, navigations } = await setup(t, 100, 30, ({ host }) => { host.auto = control })
  await until(() => frame().includes("PAUSED"))
  esc()
  await until(() => frame().includes("Leave the suspended"))
  await type("a")
  await until(() => navigations.includes("session"))
  assert.deepEqual(calls.map((call) => call.action), ["abort"])
})

function suspensionEvents(control: () => Promise<AutoControl>) {
  const opened: string[] = []
  const warnings: string[] = []
  let handler: ((event: { data: { sessionID: string; metadata: Record<string, unknown> } }) => Promise<void>) | undefined
  const api = {
    data: { on: (_type: string, fn: typeof handler) => { handler = fn; return () => { handler = undefined } } },
    keymap: { mode: { current: () => "base" } },
    ui: {
      router: { current: () => ({ type: "session", sessionID: "ses_test" }), navigate: (route: { name: string }) => { opened.push(route.name) } },
      toast: { show: ({ message }: { message: string }) => { warnings.push(message) } },
    },
  } as unknown as InspectorUI
  const off = watchSuspensions(api, control)
  const emit = (state?: AutoState) => handler!({ data: { sessionID: "ses_test", metadata: { [AUTO_KEY]: structuredClone(state) } } })
  return { emit, opened, warnings, close: () => { off(); assert.equal(handler, undefined) } }
}

test("automatic inspector opening verifies a live gate and ignores stale metadata", async () => {
  const { state, control } = pausedControl()
  const events = suspensionEvents(async () => control)
  const notice = structuredClone(state)
  state.pause = undefined
  await events.emit(notice)
  assert.deepEqual(events.opened, [])
  state.pause = notice.pause
  await Promise.all([events.emit(notice), events.emit(notice)])
  assert.deepEqual(events.opened, ["context-manager"])
  events.close()
})

for (const reason of ["unsubscribing", "clearing the pause", "starting AUTO"]) test(`${reason} revokes an in-flight suspension check`, async () => {
  const { state, control } = pausedControl()
  const gate = deferred<AutoState>()
  const entered = deferred()
  control.state = () => { entered.resolve(); return gate.promise }
  const events = suspensionEvents(async () => control)
  const pending = events.emit(state)
  await entered.promise
  if (reason === "unsubscribing") events.close()
  else if (reason === "clearing the pause") await events.emit()
  else await events.emit({ ...state, pause: { ...state.pause!, phase: "auto" } })
  gate.resolve(state)
  await pending
  assert.deepEqual(events.opened, [])
  assert.deepEqual(events.warnings, [])
  if (reason !== "unsubscribing") events.close()
})
