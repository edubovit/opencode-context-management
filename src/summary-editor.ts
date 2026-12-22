import { Controller, type SummaryView } from "./controller.ts"
import type { ModelChoice } from "./model.ts"

export class SummaryEditor {
  draft?: string
  private worker: Controller
  private pending?: Promise<unknown>
  private closed = false
  private cancelled = false
  private cleanupNeeded = false
  constructor(private readonly owner: Controller, public view: SummaryView) {
    this.worker = new Controller(owner.host, owner.sessionID, owner.config, owner.storage, "edit")
  }

  get text() { return this.draft ?? this.view.text }

  async request(instruction: string, model: ModelChoice) {
    return this.exclusive(async () => {
      await this.owner.checkSnapshot(this.view)
      if (this.cleanupNeeded) { await this.worker.discard(); this.cleanupNeeded = false }
      this.check()
      // An interrupted prompt can remain queued. Never wake that dialogue
      // with a retry; the last usable draft is already held here.
      this.cleanupNeeded = true
      const text = await this.worker.rewrite(this.text, instruction, model)
      this.check()
      this.draft = text
      this.cleanupNeeded = false
    })
  }

  async apply(text = this.draft) {
    return this.exclusive(async () => {
      if (text === undefined) throw new Error("No summary changes to apply")
      this.view = await this.owner.editSummary(this.view, text, () => this.check())
      this.draft = undefined
      this.cleanupNeeded = true
      try { await this.worker.discard(); this.cleanupNeeded = false }
      catch { return "Summary updated, but edit dialogue cleanup failed. Close the reader to retry cleanup." }
    })
  }

  async cancel() { this.cancelled = true; await this.worker.cancel() }

  async dispose() {
    this.closed = true
    await this.cancel().catch(() => {})
    await this.pending?.catch(() => {})
    await this.worker.dispose()
  }

  private check() {
    if (this.closed || this.cancelled) throw new Error("Summary edit cancelled")
  }

  private async exclusive<T>(work: () => Promise<T>) {
    if (this.closed) throw new Error("Summary reader is closed")
    if (this.pending) throw new Error("Wait for the current summary edit to finish")
    this.cancelled = false
    const pending = Promise.resolve().then(work)
    this.pending = pending
    try { return await pending } finally { this.pending = undefined }
  }
}
