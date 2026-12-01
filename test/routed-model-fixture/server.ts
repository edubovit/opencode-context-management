import { Plugin } from "@opencode/plugin"
import { Model } from "@opencode/schema/model"

export default Plugin.define({
  id: "context-manager-routed-model-test",
  async setup(ctx) {
    await ctx.model.transform(models => models.update("fixture", "hidden-small", model => {
      model.enabled = false
      model.limit = { context: 24000, input: 12000, output: 12000 }
    }))
    await ctx.session.hook("experimental.model.resolve", event => {
      if (event.kind !== "primary") return
      const id = event.model.id === "router-listed" ? "small" : event.model.id === "router-hidden" ? "hidden-small" : undefined
      if (id) event.model = { providerID: event.model.providerID, id: Model.ID.make(id) }
    }, { providerID: "fixture" })
  },
})
