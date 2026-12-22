/** @jsxImportSource @opentui/solid */
import { useKeyboard, useTerminalDimensions } from "@opentui/solid"
import { createMemo, createSignal } from "solid-js"
import { STRATEGIES, type Pause, type Strategy } from "./auto-state.ts"
import { persistentMode, type Model, type ModelChoice } from "./model.ts"
import { inputBlocked, type InspectorUI } from "./ui.ts"

export type Picker = "model" | "effort"
type DialogProps = { api: InspectorUI; busy: boolean; close(): void }

function modelOptions(kind: Picker, models: Model[], current?: ModelChoice) {
  const active = (model: Model) => model.providerID === current?.providerID && model.id === current.modelID
  if (kind === "model") {
    return [...models].sort((a, b) => `${a.providerID}/${a.name}`.localeCompare(`${b.providerID}/${b.name}`))
      .map(model => ({
        name: model.name,
        description: `${model.providerID}/${model.id}`,
        value: {
          providerID: model.providerID, modelID: model.id,
          variant: active(model) && current?.variant && !persistentMode(model, current.variant) ? current.variant : "default",
        },
      }))
  }
  if (!current) return []
  const model = models.find(active)
  const variants = model?.variants.map(variant => variant.id).filter(id => id !== "default" && !persistentMode(model, id)) ?? []
  const defaultLabel = model?.defaultVariant && variants.includes(model.defaultVariant) ? `Default (${model.defaultVariant})` : "Default"
  return ["default", ...variants].map(variant => ({
    name: variant === "default" ? defaultLabel : variant,
    description: variant === "default" ? "Use the model default" : "Model-supported reasoning or configuration variant",
    value: { ...current, variant },
  }))
}

export function ModelPicker(props: DialogProps & {
  kind: Picker; models: Model[]; choice?: ModelChoice; wide: boolean; choose(value: ModelChoice): void
}) {
  const options = createMemo(() => modelOptions(props.kind, props.models, props.choice))
  const [query, setQuery] = createSignal("")
  const initial = options().findIndex(({ value }) =>
    value.providerID === props.choice?.providerID && value.modelID === props.choice.modelID &&
    (props.kind === "model" || value.variant === (props.choice.variant ?? "default")))
  const [index, setIndex] = createSignal(Math.max(0, initial))
  const filtered = createMemo(() => options().filter(option => `${option.name} ${option.description}`.toLowerCase().includes(query())))
  const choose = (position: number) => {
    const option = filtered()[position]
    if (option && !props.busy && !inputBlocked(props.api)) props.choose(option.value)
  }
  useKeyboard(key => {
    if (inputBlocked(props.api, key)) return
    if (!["escape", "up", "down", "return"].includes(key.name)) return
    key.preventDefault()
    if (props.busy) return
    if (key.name === "escape") props.close()
    if (key.name === "up") setIndex(Math.max(0, index() - 1))
    if (key.name === "down") setIndex(Math.max(0, Math.min(filtered().length - 1, index() + 1)))
    if (key.name === "return") choose(index())
  })
  return <box position="absolute" top={2} left={0} width={props.wide ? "85%" : "45%"} height="65%"
    border padding={1} backgroundColor={props.api.theme.background.base} overflow="hidden">
    <text height={1} wrapMode="none" truncate>{props.kind === "model" ? "Choose compaction model" : "Choose reasoning effort / variant"}</text>
    <input placeholder="Type to filter" onInput={value => { setQuery(value.trim().toLowerCase()); setIndex(0) }}
      onKeyDown={key => { if (inputBlocked(props.api)) key.preventDefault() }}
      focused={!props.busy && !inputBlocked(props.api)} />
    <select options={filtered()} selectedIndex={index()} onSelect={choose} flexGrow={1} minHeight={0} showScrollIndicator />
  </box>
}

const strategies = STRATEGIES.map(name => ({
  name,
  description: name === "MANUAL" ? "Top-level only; subagents use AUTO_PER_TURN"
    : name === "AUTO_PER_TURN" ? "Oldest USER, earlier prefix, then last resort" : "Earlier prefix, then last resort",
}))

export function StrategyPicker(props: DialogProps & { current: Strategy; save(value: Strategy): void }) {
  const dimensions = useTerminalDimensions()
  const [index, setIndex] = createSignal(STRATEGIES.indexOf(props.current))
  useKeyboard(key => {
    if (inputBlocked(props.api, key)) return
    key.preventDefault()
    if (props.busy || key.ctrl || key.meta) return
    if (key.name === "escape") props.close()
    if (key.name === "up") setIndex(Math.max(0, index() - 1))
    if (key.name === "down") setIndex(Math.min(STRATEGIES.length - 1, index() + 1))
    if (key.name === "return") props.save(STRATEGIES[index()])
  })
  return <box id="cm-strategy-picker" position="absolute" top={2} left={0} width="85%"
    height={Math.min(6 + strategies.length * 2, Math.max(0, dimensions().height - 3))}
    border padding={1} backgroundColor={props.api.theme.background.base} overflow="hidden">
    <text height={2} flexShrink={0} overflow="hidden">Autocompaction strategy — saving a strategy does not run it.</text>
    <select id="cm-strategy-options" options={strategies} selectedIndex={index()} flexGrow={1} minHeight={0} showScrollIndicator />
  </box>
}

export function PauseExit(props: DialogProps & { pause: Pause; exit(action: "resume" | "abort"): void }) {
  const canResume = () => props.pause.phase === "manual" && props.pause.tokens <= props.pause.threshold
  const act = (action: "stay" | "resume" | "abort") => {
    if (props.busy || inputBlocked(props.api)) return
    if (action === "stay") props.close()
    else if (action === "abort" || canResume()) props.exit(action)
  }
  useKeyboard(key => {
    if (inputBlocked(props.api, key)) return
    key.preventDefault()
    if (key.ctrl || key.meta) return
    if (key.name === "escape" || key.name === "s") act("stay")
    if (key.name === "r") act("resume")
    if (key.name === "a") act("abort")
  })
  return <box id="cm-pause-exit" position="absolute" top={2} left={0} width="95%" height={10}
    border padding={1} backgroundColor={props.api.theme.background.base} overflow="hidden">
    <text height={2}>Leave the suspended session?</text>
    <text height={1} onMouseUp={() => act("stay")}>s / Esc — Stay in menu</text>
    <text height={2} fg={props.api.theme.text.action.primary.state({ disabled: !canResume() })} onMouseUp={() => act("resume")}>
      {canResume() ? "r — Resume and exit (continues the agent loop)" : "Resume blocked: context is above threshold or the run is not ready."}
    </text>
    <text height={1} onMouseUp={() => act("abort")}>a — Abort run and exit (does not resume)</text>
  </box>
}
