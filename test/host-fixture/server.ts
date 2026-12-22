import { Plugin } from "@opencode/plugin"
import { syntheticImage } from "../media-fixture.ts"
import { setTimeout } from "node:timers/promises"

export default Plugin.define({
  id: "context-manager-test-tools",
  async setup(ctx) {
    await ctx.session.hook("context", event => {
      const last = event.messages.at(-1)
      if (last?.role !== "user" || !last.content.some(part => part.type === "text" && part.text === "First request after pruning restoration")) return
      const restored = event.messages.filter(message => message.id === "msg_only_reasoning")
      if (restored.length !== 1 || !restored[0].content.some(part => part.type === "reasoning" && part.text === "FINISHED_REASONING_ONLY"))
        throw new Error("Missing reasoning-only assistant at the canonical hook after restoration")
    })
    await ctx.tool.transform((tools) => tools.add({
      name: "fixture_tool", description: "Return synthetic output", input: { type: "object", properties: { small: { type: "boolean" }, image: { type: "boolean" } } }, options: { codemode: false },
      execute: async (input) => input && typeof input === "object" && "image" in input && input.image === true
        ? { content: [{ type: "text", text: "Synthetic screenshot attached." }, { ...syntheticImage, name: "fixture-screenshot.png" }] }
        : { content: `HEAD_FIXTURE\n${"Synthetic tool line 0123456789\n".repeat(input && typeof input === "object" && "small" in input && input.small === true ? 100 : 4000)}TAIL_FIXTURE` },
    }))
    await ctx.tool.transform((tools) => tools.add({
      name: "fixture_wait", description: "Wait for synthetic interruption", input: { type: "object", properties: {} }, options: { codemode: false },
      execute: async (_input, context) => {
        await setTimeout(30000, undefined, { signal: context.signal })
        return { content: "Wait completed" }
      },
    }))
  },
})
