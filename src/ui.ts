import type { Context } from "@opencode/plugin/tui/context"

export type InspectorUI = Pick<Context, "app" | "theme" | "keymap" | "ui" | "data">

export function inputBlocked(api: InspectorUI) {
  return !["base", "context-manager"].includes(api.keymap.mode.current())
}

export function ownsInspectorInput(api: InspectorUI, sessionID: string) {
  const route = api.ui.router.current()
  return api.keymap.mode.current() === "context-manager" && route.type === "plugin" &&
    route.id === "context-manager" && route.name === "context-manager" && route.data?.sessionID === sessionID
}
