import { Plugin } from "@opencode/plugin/effect"
import { Effect } from "effect"

export const payload = "CHILD_HEAD\n" + "child data\n".repeat(200) + "CHILD_MIDDLE\n" + "child data\n".repeat(200) + "CHILD_TAIL"
export const betweenLimits = "DIRECT_START\n" + "direct ".repeat(9000) + "\nDIRECT_END"

export default Plugin.define({
  id: "context-manager-nested-tool-test",
  effect: ctx => ctx.tool.transform(tools => {
    tools.add({
      name: "fixture_direct", description: "Return text between the host default and the configured larger limit",
      input: { type: "object", properties: {} }, options: { codemode: false },
      execute: () => Effect.succeed({ content: [{ type: "text", text: betweenLimits }] }),
    })
    tools.add({
      name: "fixture_inner", description: "Return the complete synthetic payload",
      input: { type: "object", properties: {} }, options: { codemode: false },
      execute: () => Effect.succeed({ content: payload }),
    })
    tools.add({
      name: "fixture_outer", description: "Consume the complete synthetic payload",
      input: { type: "object", properties: {} }, options: { codemode: false },
      execute: (_, context) => Effect.gen(function* () {
        const inner = yield* context.tool.call("fixture_inner", {})
        const text = typeof inner.content === "string" ? inner.content : inner.content?.map(p => p.type === "text" ? p.text : "").join("")
        if (text !== payload) throw new Error("Nested tool output changed before the parent received it")
        return { content: "OUTER_VERIFIED_COMPLETE_CHILD" }
      }),
    })
  }).pipe(Effect.asVoid),
})
