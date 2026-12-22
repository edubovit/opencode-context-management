import type { Context } from "@opencode/plugin/tui/context"
import type { KeyEvent } from "@opentui/core"

export type InspectorUI = Pick<Context, "app" | "theme" | "keymap" | "ui" | "data">

export function inputBlocked(api: InspectorUI, key?: KeyEvent) {
  // Kitty reports Super separately from Meta. Leave host shortcuts such
  // as Super+K alone even when no native dialog currently owns the input.
  if (key?.defaultPrevented || key?.super || key?.hyper) return true
  return !["base", "context-manager"].includes(api.keymap.mode.current())
}

export function ownsInspectorInput(api: InspectorUI, sessionID: string) {
  const route = api.ui.router.current()
  return api.keymap.mode.current() === "context-manager" && route.type === "plugin" &&
    route.id === "context-manager" && route.name === "context-manager" && route.data?.sessionID === sessionID
}
