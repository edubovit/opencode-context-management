import { effectiveMessages, requireNoUndo, type Model, type ModelChoice, type Session } from "./model.ts"
import { KEY, type Settings } from "./config.ts"
import { Replay, blockMessages, hash, historyHash, activeMessages, operation, project, readPolicy, summaryRangeStart, splitOperation, validatePartition, type Block, type Envelope, type Operation, type Policy } from "./context.ts"
import { requireSiblings } from "./operations.ts"
import { pruneBlocks } from "./pruning.ts"
import { validatePruning, type Isolation, type Pruning } from "./compaction.ts"
import { generateSummary, inputEstimate, summaryEditPrompt, SUMMARIZER_SYSTEM, type SummaryReview } from "./summarize.ts"
import type { Artifacts, RuntimeCapture } from "./storage.ts"
import { snapshot } from "./snapshot.ts"
import { bindPruneRule, type PruneRule } from "./text.ts"
import { tokenBasis, type TokenBasis } from "./tokens.ts"
import { lastReportedUsage } from "./metrics.ts"
import { resolveRanges } from "./ranges.ts"
import { revertPolicy } from "./revert.ts"
import type { AutoState, Expected } from "./auto-state.ts"
import { summaryProgress } from "./summary-progress.ts"
import type { HelperPurpose, HelperTrigger, Host, SessionSnapshot } from "./host-contract.ts"

export type Loaded = { session: Session; raw: Envelope[]; policy: Policy; blocks: Block[]; fingerprint: string; runtime?: RuntimeCapture; models: Model[]; tokenizer: TokenBasis; pruneRule: PruneRule; usage?: ReturnType<typeof lastReportedUsage>; auto?: AutoState; idle?: boolean }
export type Draft = Expected & { operation: Operation; attempts: number; model: ModelChoice; jobID: string }
export type SummaryView = { id: string; text: string; block: Block; revision: number; fingerprint: string; tokenizer: TokenBasis }
export type RestorePlan = Expected & { operations: Operation[] }

export class Controller {
  private job?: string
  private jobTokenizer?: TokenBasis
  private cleanup?: Promise<void>
  private cancelled = false
  private cancellation = 0
  private working = false
  private disposed = false
  constructor(readonly host: Host, readonly sessionID: string, readonly config: Settings, readonly storage: Artifacts, private readonly purpose: HelperPurpose = "summary", private readonly trigger: HelperTrigger = "manual") {}

  private async inspect(): Promise<SessionSnapshot> {
    if (this.host.inspect) return this.host.inspect()
    const [session, messages, runtime, models, auto, idle] = await Promise.all([
      this.host.session(this.sessionID), this.host.messages(this.sessionID), this.storage.capture(this.sessionID),
      this.host.models(), this.host.auto?.state(this.sessionID), this.host.readOnly ? this.host.idle(this.sessionID) : undefined,
    ])
    return { session, messages, runtime, models, auto, idle }
  }

  async load(): Promise<Loaded> {
    return this.fromSnapshot(await this.inspect())
  }

  fromSnapshot({ session, messages: raw, runtime, models, auto, idle }: SessionSnapshot): Loaded {
    const saved = readPolicy(session)
    const policy = session.revert ? revertPolicy(raw, saved, session.revert.messageID) : saved
    const tokenizer = auto?.pause?.tokenizer ?? this.mainTokenizer(session, raw, models)
    return {
      session, raw, policy, blocks: project(activeMessages(raw, session.revert), policy), fingerprint: historyHash(raw),
      runtime, models, tokenizer, pruneRule: bindPruneRule(this.config.prune, tokenizer), usage: lastReportedUsage(raw), auto, idle,
    }
  }

  private mainTokenizer(session: Session, raw: Envelope[], models: Model[]) {
    const choice = sessionModel(session, raw, models)
    const model = models.find(model => model.id === choice?.modelID && model.providerID === choice.providerID)
    return tokenBasis(choice, model, this.config.tokenizer)
  }

  async requireIdle() {
    this.requireOpen()
    if (this.host.readOnly) throw new Error("This context observer is read-only")
    if (!await this.host.configured()) throw new Error("Server plugin is not active. Enable the plugin directory and reload OpenCode.")
    if (!await this.host.idle(this.sessionID)) throw new Error("Wait for the main session to become idle")
  }

  async prune(ids: string[], options: Pruning = { reasoning: false, tools: "large" }) {
    return this.pruneRanges([ids], options)
  }

  private async selection(ranges: string[][], structural = false) {
    const check = this.writeGuard()
    await this.requireIdle()
    const loaded = await this.load()
    check()
    requireNoUndo(loaded.session)
    const groups = resolveRanges(loaded.blocks, ranges)
    if (!structural) this.requireUnprotected(loaded, ranges.flat())
    return { groups, loaded, expected: { revision: loaded.policy.revision, fingerprint: loaded.fingerprint } }
  }

  async splitTurn(ids: string[], requested: number): Promise<number> {
    const { groups: [selected], loaded, expected } = await this.selection([ids], true)
    if (selected.length !== 1) throw new Error("Select exactly one ordinary turn or subturn to split")
    const result = splitOperation(selected[0], requested, loaded.tokenizer, this.config.subturns)
    await this.applyOperations([result.operation], expected)
    return result.parts
  }

  async mergeSubturns(ids: string[]): Promise<void> {
    const { groups: [selected], loaded, expected } = await this.selection([ids], true)
    requireSiblings(selected)
    await this.applyOperations([{ ...operation("partition", selected, undefined, loaded.tokenizer), cuts: [] }], expected)
  }

  async pruneRanges(ranges: string[][], options: Pruning = { reasoning: false, tools: "large" }) {
    validatePruning(options)
    const { groups, loaded, expected } = await this.selection(ranges)
    const mode = options.tools === "large" ? "tool-prune" : options.tools === "all" ? "tool-prune-all" : options.tools === "delete" ? "tool-delete" : "prune-reason"
    const visibleHash = (blocks: Block[]) => historyHash(effectiveMessages(blockMessages(blocks)))
    // Ranges are disjoint. Check each local edit instead of replaying the
    // entire session once for every no-op candidate.
    const operations = groups.flatMap(blocks => {
      const op = operation(mode, blocks, options.tools === "large" ? loaded.pruneRule : undefined, loaded.tokenizer)
      if (options.reasoning && mode !== "prune-reason") op.pruneReason = true
      return visibleHash(pruneBlocks(blocks, op)) === visibleHash(blocks) ? [] : [op]
    })
    if (!operations.length) throw new Error("No eligible content for the selected pruning modes")
    await this.applyOperations(operations, expected)
  }

  async deleteRanges(ranges: string[][]) {
    const { groups, loaded, expected } = await this.selection(ranges)
    const operations = groups.filter((blocks) => blocks.some((block) => block.kind !== "deleted"))
      .map((blocks) => operation("delete", blocks, undefined, loaded.tokenizer))
    if (!operations.length) throw new Error("Selected ranges are already deleted")
    await this.applyOperations(operations, expected)
  }

  async prepareRestore(ranges: string[][]): Promise<RestorePlan> {
    if (this.job) throw new Error("Apply or discard the summary draft before restoring context")
    const { groups, loaded, expected } = await this.selection(ranges)
    const operations = groups.map((blocks) => operation("expand", blocks, undefined, loaded.tokenizer)).filter((op) => op.summaryIDs?.length || op.pruneTargets?.length || op.deletedIDs?.length)
    if (!operations.length) throw new Error("No restorable summaries, pruning or deleted ranges in the selection")
    return { operations, ...expected }
  }

  async restoreRanges(ranges: string[][]) {
    const plan = await this.prepareRestore(ranges)
    await this.applyOperations(plan.operations, plan)
  }

  async checkSnapshot(expected: Expected) {
    await this.requireIdle()
    const loaded = await this.load()
    requireNoUndo(loaded.session)
    if (loaded.policy.revision !== expected.revision || loaded.fingerprint !== expected.fingerprint)
      throw new Error("Session changed; refresh and select again.")
    return loaded
  }

  private writeGuard(guard?: () => void) {
    const cancellation = this.cancellation
    return () => {
      this.requireOpen()
      if (this.cancellation !== cancellation) throw new Error("Context operation cancelled")
      guard?.()
    }
  }

  async applyOperations(operations: Operation[], expected: Expected, guard?: () => void) {
    if (!operations.length) throw new Error("No operations to apply")
    const authorize = this.writeGuard(guard)
    const loaded = await this.checkSnapshot(expected)
    const pending = { ...loaded.policy, revision: expected.revision + operations.length, operations: [...loaded.policy.operations, ...operations] }
    const next = readPolicy({ id: this.sessionID, metadata: { [KEY]: pending } })
    const blocks = this.validateEdits(loaded.raw, next, expected.revision, loaded.tokenizer)
    this.requireUnprotected(loaded, operations.filter(op => op.mode !== "partition").flatMap((op) => op.sourceIDs))
    await this.save(loaded, next, authorize)
    return blocks
  }

  private validateEdits(raw: Envelope[], next: Policy, revision: number, basis: TokenBasis) {
    const replay = new Replay(activeMessages(raw), next)
    for (const [index, op] of next.operations.entries()) {
      if (index >= revision && op.mode === "partition") validatePartition(op, replay.blocks, basis, this.config.subturns)
      replay.apply(op)
    }
    return replay.blocks
  }

  async summary(id: string): Promise<SummaryView> {
    const loaded = await this.load()
    const block = loaded.blocks.find((block) => block.summaryID === id)
    const op = loaded.policy.operations.findLast((op) => op.id === id || (op.mode === "revise" && op.targetID === id))
    if (!block || op?.summary === undefined) throw new Error("This summary is no longer visible. Refresh and select it again.")
    return { id, text: op.summary, block, revision: loaded.policy.revision, fingerprint: loaded.fingerprint, tokenizer: op.tokenizer }
  }

  async editSummary(view: SummaryView, text: string, guard?: () => void) {
    if (!text.trim()) throw new Error("Summary cannot be empty")
    const authorize = this.writeGuard(guard)
    const loaded = await this.checkSnapshot(view)
    const block = loaded.blocks.find((block) => block.summaryID === view.id)
    if (!block || historyHash(block.messages) !== historyHash(view.block.messages)) throw new Error("Summary changed; reopen it before editing")
    if (text.trim() === view.text) return view
    const op = { ...operation("revise", [block], undefined, view.tokenizer), targetID: view.id, summary: text.trim() }
    const blocks = await this.applyOperations([op], view, authorize)
    const edited = blocks.find(block => block.summaryID === view.id)!
    return { ...view, text: op.summary, block: edited, revision: view.revision + 1 }
  }

  async rewrite(summary: string, instruction: string, choice: ModelChoice) {
    this.beginWork()
    try {
      if (this.purpose !== "edit") throw new Error("Use a summary-edit worker")
      if (!instruction.trim()) throw new Error("Describe the changes you want first")
      const model = await this.resolveModel(choice)
      return await this.request(choice, model, summaryEditPrompt(summary, instruction))
    } finally {
      this.working = false
      if (this.disposed) await this.releaseJob()
    }
  }

  async summarize(mode: "compact" | "brief", ids: string[], override?: ModelChoice, frozen?: Loaded, isolation: Isolation = "off", onReview?: (reason: SummaryReview) => void): Promise<Draft> {
    if (this.job) throw new Error("Apply or discard the current draft before starting another compaction")
    this.beginWork()
    try {
      await this.requireIdle()
      const loaded = frozen ?? await this.load()
      requireNoUndo(loaded.session)
      const selected = resolveRanges(loaded.blocks, [ids])[0]
      this.requireUnprotected(loaded, ids)
      if (!summaryRangeStart(selected)) throw new Error("Summary range must start with a visible user message, settled shell input or verified subturn")
      const op = operation(mode, selected, undefined, loaded.tokenizer)
      const chosen = override ?? this.defaultModel(loaded)
      if (!chosen) throw new Error("Choose a compaction model first")
      const choice = { ...chosen }
      const model = await this.resolveModel(choice)
      const result = await generateSummary(op, loaded.blocks, selected, (text) => this.request(choice, model, text), isolation === "off" && loaded.runtime ? JSON.stringify(loaded.runtime) : undefined, isolation, onReview)
      return { ...result, revision: loaded.policy.revision, fingerprint: loaded.fingerprint, model: choice, jobID: this.job! }
    } catch (error) {
      await this.releaseJob()
      throw error
    } finally {
      this.working = false
      if (this.disposed) await this.releaseJob()
    }
  }

  async dump(hostVersion: string) {
    const loaded = await this.load()
    const value = snapshot(this.sessionID, hostVersion, loaded.blocks, loaded.policy, loaded.runtime, loaded.tokenizer, loaded.usage)
    return this.storage.write(`dump-${Date.now()}-${hash(this.sessionID).slice(0, 8)}.json`, value)
  }

  async summaryProgress() {
    const job = this.job
    if (!job || !this.jobTokenizer) return undefined
    const progress = this.host.progress ? await this.host.progress(job) : summaryProgress(await this.host.messages(job), this.jobTokenizer)
    if (this.job !== job) return undefined
    return progress
  }

  async cancel() {
    this.cancelled = true
    this.cancellation++
    if (this.working && this.job) await this.host.abort(this.job)
  }

  async discard() {
    if (this.working) throw new Error("Cancel the summary request and wait before discarding")
    await this.releaseJob()
  }

  async dispose() {
    this.disposed = true
    await this.cancel()
    if (!this.working) await this.releaseJob()
  }

  defaultModel(loaded: Loaded): ModelChoice | undefined {
    const model = sessionModel(loaded.session, loaded.raw, loaded.models)
    if (!model && !this.config.summarizer.modelID) return undefined
    return {
      providerID: this.config.summarizer.providerID ?? model!.providerID,
      modelID: this.config.summarizer.modelID ?? model!.modelID,
      variant: this.config.summarizer.variant ?? (this.config.summarizer.modelID ? undefined : model?.variant),
    }
  }

  private beginWork() {
    this.requireOpen()
    if (this.working) throw new Error("A summary is already running")
    this.working = true
    this.cancelled = false
  }

  private async resolveModel(choice: ModelChoice) {
    if (!choice.providerID || !choice.modelID) throw new Error("Choose a compaction model first")
    const model = (await this.host.models()).find((m) => m.id === choice.modelID && m.providerID === choice.providerID)
    if (!model) throw new Error("Summarizer model is unavailable; select a connected provider/model")
    if (choice.variant && choice.variant !== "default" && !model.variants.some((variant) => variant.id === choice.variant))
      throw new Error(`Unsupported reasoning variant: ${choice.variant}`)
    return model
  }

  private async request(choice: ModelChoice, model: Model, text: string) {
    if (this.cancelled) throw new Error("Summary cancelled")
    await this.requireIdle()
    if (this.trigger === "auto") {
      const history = this.job ? await this.host.messages(this.job) : []
      const basis = tokenBasis(choice, model, this.config.tokenizer)
      const estimate = inputEstimate(text, basis, history, SUMMARIZER_SYSTEM)
      const limit = model.limit.input || model.limit.context
      if (!limit || estimate > limit)
        throw new Error(`Automatic summary conversation may not fit summarizer: estimated ${estimate} input tokens, input limit ${limit || "unknown"}.`)
    }
    if (this.cancelled) throw new Error("Summary cancelled")
    this.jobTokenizer = tokenBasis(choice, model, this.config.tokenizer)
    this.job ??= await this.host.createJob(this.purpose, this.sessionID, this.trigger)
    if (this.cancelled) throw new Error("Summary cancelled")
    const summary = (await this.host.generate(this.job, choice, text, this.purpose)).trim()
    if (this.cancelled) throw new Error("Summary cancelled")
    if (!summary) throw new Error("Summarizer returned an empty result")
    return summary
  }

  private async releaseJob() {
    if (this.cleanup) return this.cleanup
    if (!this.job) return
    const id = this.job
    this.cleanup = this.host.remove(id).then(() => { this.job = undefined }).finally(() => { this.cleanup = undefined })
    return this.cleanup
  }

  private requireOpen() {
    if (this.disposed) throw new Error("Context inspector is closed")
  }

  private requireUnprotected(loaded: Loaded, ids: string[]) {
    const pause = loaded.auto?.pause
    if (pause && ids.some(id => (pause.protectedIDs ?? [pause.userID]).includes(id)))
      throw new Error("This selection includes protected input. Choose earlier turns or subturns.")
  }

  private async save(loaded: Loaded, next: Policy, authorize: () => void) {
    await this.requireIdle()
    const [session, raw] = await Promise.all([this.host.session(this.sessionID), this.host.messages(this.sessionID)])
    requireNoUndo(session)
    const { revision } = loaded.policy
    if (hash(readPolicy(session)) !== hash(loaded.policy) || historyHash(raw) !== loaded.fingerprint)
      throw new Error("Session or policy changed; refresh before applying")
    if (next.operations.slice(revision).some(op => op.mode === "partition")) {
      // The routed model can differ from the session selector. The server
      // independently verifies the live gate and its pinned basis at admission.
      const basis = loaded.auto?.pause?.tokenizer ?? this.mainTokenizer(session, raw, await this.host.models())
      this.validateEdits(raw, next, revision, basis)
    }
    authorize()
    await this.host.update(this.sessionID, { ...session.metadata, [KEY]: next }, { revision, fingerprint: loaded.fingerprint }, authorize)
  }
}

function sessionModel(session: Session, raw: Envelope[], models: Model[]): ModelChoice | undefined {
  const active = session.model
  if (active) return { providerID: active.providerID, modelID: active.id, variant: active.variant }
  // An unselected session can continue on its own last model, independently of the server default.
  const history = activeMessages(raw, session.revert)
  const last = history.findLast(message => message.info.kind === "assistant")?.info
  if (last?.role === "assistant") {
    const { providerID, modelID, variant } = last
    if (models.some(model => model.providerID === providerID && model.id === modelID)) return { providerID, modelID, variant }
    return undefined
  }
  const user = history.findLast(message => message.info.role === "user")?.info
  return user?.role === "user" && user.model.providerID && user.model.modelID ? user.model : undefined
}
