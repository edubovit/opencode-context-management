import { randomUUID } from "node:crypto"
import { Controller, type Loaded } from "./controller.ts"
import type { Host } from "./host-contract.ts"
import { requireNoUndo, summaryModel, type Model, type ModelChoice, type Session } from "./model.ts"
import { AUTO_KEY, STRATEGIES, inputBudget, strategy, unavailableLimits, type AutoCommand, type AutoControl, type AutoState, type AutoWarning, type Expected, type Pause, type Strategy } from "./auto-state.ts"
import { nextCleanup, type AutoMode } from "./auto-plan.ts"
import { checkpointProtection, initialProtection, maintenanceChanges, matchesProtection, structuralProtection, type Protection } from "./auto-protection.ts"
import { AGENT, EDIT_AGENT, KEY, type Settings } from "./config.ts"
import { append, hash, historyHash, activeMessages, operation, project, readPolicy, splitOperation, type Envelope, type Policy } from "./context.ts"
import { distribution } from "./metrics.ts"
import { tokenBasis, type TokenBasis } from "./tokens.ts"
import { bindPruneRule } from "./text.ts"
import type { Storage } from "./storage.ts"
import type { BudgetReading } from "./budget.ts"
import { LastResort, lastResortRange } from "./last-resort.ts"
export { perTurnRange } from "./auto-plan.ts"

export type RequestOwner = { busySince?: number; check(): void; release(): void }
type PendingRequest = RequestOwner & { endedAt?: number }
type RequestBudget = {
  session?: Session
  model: ModelChoice
  effectiveModel?: Model | null
  protectedIDs: string[]
  estimate: (policy: Policy) => number | BudgetReading
  valid?: () => Promise<boolean>
}

type Gate = {
  sessionID: string
  readonly fingerprint: string
  basis: TokenBasis
  helperModel?: ModelChoice
  protection: Protection
  pause: Omit<Pause, "userID" | "protectedIDs">
  estimate?: RequestBudget["estimate"]
  valid?: RequestBudget["valid"]
  active: boolean
  resolve(): void
  reject(error: Error): void
  worker?: Pick<Controller, "cancel" | "dispose">
}

function notice(strategy: Strategy, gate?: Gate): AutoState {
  if (!gate?.active) return { strategy }
  const protectedIDs = gate.protection.ids
  return { strategy, pause: structuredClone({ ...gate.pause, userID: protectedIDs[0], protectedIDs }) }
}

function tokensOf(estimate: number | BudgetReading) {
  return typeof estimate === "number" ? estimate : estimate.tokens
}

function candidateTokens(gate: Gate, loaded: Loaded, policy: Policy) {
  // The hook estimate already replays this policy against the canonical request.
  if (gate.estimate) return tokensOf(gate.estimate(policy))
  const blocks = project(activeMessages(loaded.raw, loaded.session.revert), policy)
  return distribution(blocks, loaded.runtime, gate.basis).total
}

export class Autocompaction implements AutoControl {
  private requests = new Map<string, PendingRequest>()
  private gates = new Map<string, Gate>()
  private queues = new Map<string, Promise<unknown>>()
  private closed = false
  constructor(private host: Host, private config: Settings, private storage: Storage,
    private warn: (warning: AutoWarning) => void | Promise<void> = warning => { console.warn("Context manager last resort:", JSON.stringify(warning)) }) {}

  observe(session: Session): AutoState {
    return notice(strategy(session), this.gates.get(session.id))
  }

  private locked<T>(id: string, run: () => Promise<T>): Promise<T> {
    const next = (this.queues.get(id) ?? Promise.resolve()).catch(() => {}).then(run)
    this.queues.set(id, next)
    void next.finally(() => { if (this.queues.get(id) === next) this.queues.delete(id) }).catch(() => {})
    return next
  }

  async state(sessionID: string, inspected?: Session): Promise<AutoState> {
    const gate = this.gates.get(sessionID)
    const session = inspected ?? await this.host.session(sessionID)
    if (gate && this.live(gate)) {
      const changed = session.revert || (gate.valid && !await gate.valid()) || await this.host.idle(sessionID) || historyHash(await this.host.messages(sessionID)) !== gate.fingerprint
      if (changed && this.live(gate)) {
        if (gate.pause.phase === "auto") {
          gate.active = false
          gate.reject(new Error("Automatic compaction cancelled: session or model configuration changed"))
          void gate.worker?.cancel().catch(() => {})
          return { strategy: strategy(session) }
        }
        gate.pause.phase = "invalid"
        gate.pause.message = "The suspended request no longer matches current session state. Abort this run; do not resume it."
        void gate.worker?.cancel().catch(() => {})
        await this.publish(gate)
      }
    }
    return notice(strategy(session), gate)
  }

  private publish(gate: Gate, expected?: Expected) { return this.locked(gate.sessionID, () => this.publishLocked(gate, expected)) }

  private async publishLocked(gate: Gate, expected?: Expected) {
    const current = this.gates.get(gate.sessionID)
    if (current && current !== gate) return
    const session = await this.host.session(gate.sessionID)
    if (this.gates.get(gate.sessionID) !== current) return
    const active = gate.active
    if (!active && (session.metadata?.[AUTO_KEY] as AutoState | undefined)?.pause?.id !== gate.pause.id) return
    await this.host.update(gate.sessionID, { [AUTO_KEY]: notice(strategy(session), gate) }, expected, () => {
      if (this.gates.get(gate.sessionID) !== current || gate.active !== active) throw new Error("Suspended session stopped")
    })
  }

  private controller(gate: Gate) {
    const host: Host = {
      ...this.host,
      auto: this,
      idle: async id => id === gate.sessionID ? this.live(gate) : this.host.idle(id),
      update: (id, metadata, expected, guard) => {
        if (!expected) throw new Error("Missing maintenance source check")
        return this.locked(id, () => this.write(id, metadata, expected, gate, false, guard))
      },
    }
    return new Controller(host, gate.sessionID, this.config, this.storage, "summary", "auto")
  }

  private live(gate: Gate) {
    return !this.closed && this.gates.get(gate.sessionID) === gate && gate.active && (gate.pause.phase === "manual" || gate.pause.phase === "auto")
  }

  private requireGate(gate: Gate) {
    if (!this.live(gate)) throw new Error("Suspended run is no longer active")
  }

  private async loaded(gate: Gate): Promise<Loaded> {
    this.requireGate(gate)
    if (gate.valid && !await gate.valid()) throw new Error("Model/provider configuration changed while paused. Abort this run before continuing.")
    if (await this.host.idle(gate.sessionID)) throw new Error("The host no longer has a suspended run; abort or reopen the inspector")
    const loaded = await new Controller(this.host, gate.sessionID, this.config, this.storage).load()
    this.requireGate(gate)
    if (loaded.session.revert) throw new Error("Session was reverted while suspended. Abort this run before continuing.")
    if (loaded.fingerprint !== gate.fingerprint) throw new Error("Session source changed while suspended. Abort this run before continuing.")
    if (!matchesProtection(loaded.blocks, gate.protection)) throw new Error("The protected active turn changed. Abort this run before continuing.")
    loaded.tokenizer = gate.basis
    loaded.pruneRule = bindPruneRule(this.config.prune, gate.basis)
    const estimate = gate.estimate ? gate.estimate(loaded.policy) : distribution(loaded.blocks, loaded.runtime, gate.basis).total
    gate.pause.tokens = tokensOf(estimate)
    gate.pause.accounting = typeof estimate === "number" ? undefined : estimate
    return loaded
  }

  // Stop may arrive during the hook's first native read, before there is a gate to cancel.
  beginRequest(sessionID: string): RequestOwner {
    if (this.closed) throw new Error("Context manager has been unloaded")
    const previous = this.requests.get(sessionID)
    // A successor may start before a stopped hook's first native read returns.
    if (previous && previous.endedAt === undefined) throw new Error("A context suspension already owns this session")
    const owner: PendingRequest = {
      check: () => {
        if (this.closed) throw new Error("Context manager unloaded before context suspension could be acquired")
        if (this.requests.get(sessionID) === owner && owner.endedAt !== undefined && "busySince" in owner) {
          const endedAt = owner.endedAt
          delete owner.endedAt
          this.cancel(sessionID, endedAt)
        }
        if (this.requests.get(sessionID) !== owner) throw new Error("The host stopped before context suspension could be acquired")
      },
      release: () => {
        if (this.requests.get(sessionID) === owner) this.requests.delete(sessionID)
      },
    }
    this.requests.set(sessionID, owner)
    return owner
  }

  async beforeRequest(messages: Envelope[], input?: RequestBudget, request?: RequestOwner) {
    if (this.closed) throw new Error("Context manager has been unloaded")
    if (input?.effectiveModel === null) throw new Error(unavailableLimits(input.model))
    const user = messages.findLast((message) => message.info.role === "user")?.info
    const sessionID = user?.sessionID ?? messages[0]?.info.sessionID
    if (!sessionID || (user && [AGENT, EDIT_AGENT, "title", "summary", "compaction"].includes(user.agent))) return
    // The primary hook supplies both values, so its estimate is synchronous.
    // Other callers may expose mutable history across the first await.
    const entered = input?.session && input.effectiveModel ? undefined : historyHash(messages)
    const owner = request ?? this.beginRequest(sessionID)
    let gate: Gate | undefined
    try {
      const session = input?.session ?? await this.host.session(sessionID)
      if (!("busySince" in owner)) owner.busySince = session.time.busy
      owner.check()
      if (session.metadata?.context_manager_job) return
      const choice = input?.model ?? (user?.role === "user" ? user.model : undefined)
      if (!choice) return
      const model = input?.effectiveModel ?? (await this.host.models()).find((model) => model.id === choice.modelID && model.providerID === choice.providerID)
      owner.check()
      if (!model) throw new Error(unavailableLimits(choice))
      const budget = inputBudget(model, this.config.autocompaction.headroom)
      const basis = tokenBasis(choice, model, this.config.tokenizer)
      const policy = readPolicy(session)
      const estimate = input
        ? input.estimate(policy)
        : distribution(project(activeMessages(messages), policy), await this.storage.capture(sessionID), basis).total
      owner.check()
      const tokens = tokensOf(estimate)
      if (tokens <= budget.threshold) return
      if (!user || user.role !== "user") throw new Error("Context exceeds the budget but has no USER turn to protect. Reduce the synthetic input through its owner or use a fresh session.")
      const incomingFingerprint = entered ?? historyHash(messages)
      const raw = await this.host.messages(sessionID)
      owner.check()
      const fingerprint = historyHash(raw)
      // The hook always supplies the full transcript. Local estimates can omit control records.
      if (fingerprint !== incomingFingerprint && (input || historyHash(activeMessages(raw)) !== incomingFingerprint))
        throw new Error("Session source changed before context suspension could be acquired")
      const protection = initialProtection(raw, policy, user.id, input?.protectedIDs ?? [user.id])
      if (await this.host.idle(sessionID)) throw new Error("The host stopped before context suspension could be acquired")
      owner.check()
      let resolve!: () => void
      let reject!: (error: Error) => void
      const waiting = new Promise<void>((yes, no) => { resolve = yes; reject = no })
      void waiting.catch(() => {})
      const selectedStrategy = strategy(session)
      gate = {
        sessionID, active: true, resolve, reject, basis, protection,
        helperModel: summaryModel(choice, this.config.summarizer, model),
        fingerprint, estimate: input?.estimate, valid: input?.valid,
        pause: {
          id: randomUUID(), tokenizer: basis,
          phase: selectedStrategy === "MANUAL" ? "manual" : "auto", tokens, ...(typeof estimate === "number" ? {} : { accounting: estimate }), ...budget,
          message: "Context threshold exceeded. Reduce earlier history; active execution input and the final active subturn are protected.",
        },
      }
      this.gates.set(sessionID, gate)
      await this.publish(gate, { revision: policy.revision, fingerprint })
      if (gate.active && selectedStrategy !== "MANUAL") this.start(gate, selectedStrategy)
      await waiting
    } finally {
      if (!request) owner.release()
      if (gate) {
        gate.active = false
        if (this.gates.get(sessionID) === gate) this.gates.delete(sessionID)
        await this.disposeWorker(gate).catch(() => {})
        await this.publish(gate).catch(() => {})
      }
    }
  }

  private start(gate: Gate, mode: AutoMode, choice?: ModelChoice) {
    this.requireGate(gate)
    void this.automatic(gate, mode, choice ?? gate.helperModel).catch((error) => {
      if (!gate.active) return
      gate.active = false
      gate.reject(new Error(`Automatic context reduction failed: ${error instanceof Error ? error.message : String(error)}`))
    })
  }

  private async disposeWorker(gate: Gate) {
    const worker = gate.worker
    if (!worker) return
    await worker.dispose()
    if (gate.worker === worker) gate.worker = undefined
  }

  private async automatic(gate: Gate, mode: AutoMode, choice?: ModelChoice) {
    const attempts = { ranges: new Set<string>(), splits: new Set<string>(), prefix: false }
    let failed = false
    while (this.live(gate)) {
      const loaded = await this.loaded(gate)
      if (!this.live(gate)) return
      if (gate.pause.tokens <= gate.pause.threshold) return this.locked(gate.sessionID, () => this.resume(gate))
      const step = failed ? undefined : nextCleanup(mode, loaded.blocks, gate.protection, attempts, gate.basis, this.config.autocompaction)
      if (!step) return this.lastResort(gate, loaded, choice)
      if (step.kind === "split") {
        for (const id of step.block.sourceIDs) attempts.splits.add(id)
        let plan: ReturnType<typeof splitOperation>
        try { plan = splitOperation(step.block, step.requested, gate.basis, this.config.subturns) }
        catch { continue } // An impossible split still leaves the whole block eligible for summary.
        gate.pause.message = `Splitting an oversized USER turn into ${plan.parts} safe subturns before cleanup.`
        const next = append(loaded.policy, plan.operation)
        const expected = { revision: loaded.policy.revision, fingerprint: loaded.fingerprint }
        await this.locked(gate.sessionID, () => this.write(gate.sessionID, { [KEY]: next }, expected, gate))
        continue
      }
      const ids = step.selected.flatMap(block => block.sourceIDs)
      if (step.kind === "prefix") {
        attempts.prefix = true
        gate.pause.message = "Compacting the whole earlier prefix (one fallback pass)."
      } else {
        for (const id of ids) attempts.ranges.add(id)
        gate.pause.message = `Compacting ${step.selected.length} earlier turn/subturn block${step.selected.length === 1 ? "" : "s"}.`
      }
      await this.publish(gate)
      if (!this.live(gate)) return
      const worker = this.controller(gate)
      gate.worker = worker
      try {
        const draft = await worker.summarize("compact", ids, choice, { ...loaded, blocks: step.blocks })
        if (!this.live(gate)) return
        const after = candidateTokens(gate, loaded, append(loaded.policy, draft.operation))
        if (after < gate.pause.tokens) await worker.applyOperations([draft.operation], draft)
      } catch {
        // Revalidate the suspended request and recount before falling back.
        failed = true
      } finally {
        await this.disposeWorker(gate)
      }
    }
  }

  private async lastResort(gate: Gate, loaded: Loaded, choice?: ModelChoice) {
    await this.warn({ sessionID: gate.sessionID, pauseID: gate.pause.id, message: "Normal automatic cleanup could not fit this request. Attempting last-resort prefix summarization; it may summarize part of the active turn while retaining the newest tail." })
    if (!this.live(gate)) return
    const range = lastResortRange(loaded.blocks, this.config.autocompaction.lastResortKeepTokens, gate.basis)
    const selectedModel = choice ?? this.controller(gate).defaultModel(loaded)
    if (!selectedModel) throw new Error("Last-resort summary model is unavailable")
    gate.pause.message = `Last-resort prefix summary; preserving the newest ≈${range.tokens} tokens unchanged.`
    await this.publish(gate)
    if (!this.live(gate)) return
    const worker = new LastResort(this.host, gate.sessionID, this.config)
    gate.worker = worker
    try {
      const summary = await worker.summarize(range.selected, selectedModel)
      if (!this.live(gate)) return
      const op = { ...operation("compact", range.selected, undefined, gate.basis), checkpoint: true as const, summary }
      const next = append(loaded.policy, op)
      const tokens = candidateTokens(gate, loaded, next)
      if (tokens >= gate.pause.tokens || tokens > gate.pause.threshold) throw new Error("Last-resort summary cannot fit the request while preserving the exempt tail. Use a smaller task, a larger model, or a smaller lastResortKeepTokens setting.")
      await this.locked(gate.sessionID, async () => {
        await this.loaded(gate)
        await this.write(gate.sessionID, { [KEY]: next }, { revision: loaded.policy.revision, fingerprint: loaded.fingerprint }, gate, true)
        await this.resume(gate)
      })
    } finally {
      await this.disposeWorker(gate)
    }
  }

  // Stage the notice without changing the live phase. Rejected native admission
  // must leave a manual pause usable; an admitted command belongs to the gate.
  private async saveCommand(session: Session, gate: Gate | undefined, selected: Strategy, guard?: () => void, nextPhase?: "auto" | "resuming") {
    const phase = gate?.pause.phase
    const authorize = () => {
      if (this.closed) throw new Error("Context manager has been unloaded")
      if (this.gates.get(session.id) !== gate || gate?.pause.phase !== phase || (gate && !gate.active))
        throw new Error("This suspension is no longer active")
      if (gate && nextPhase) this.requireGate(gate)
      guard?.()
    }
    const state = notice(selected, gate)
    if (state.pause && nextPhase) state.pause.phase = nextPhase
    authorize()
    await this.host.update(session.id, { [AUTO_KEY]: state }, undefined, authorize)
    if (gate && nextPhase) {
      this.requireGate(gate)
      gate.pause.phase = nextPhase
    }
  }

  private async resume(gate: Gate, guard?: () => void) {
    await this.loaded(gate)
    if (gate.pause.tokens > gate.pause.threshold) throw new Error(`Resume blocked: remove at least ≈${gate.pause.tokens - gate.pause.threshold} more tokens`)
    const session = await this.host.session(gate.sessionID)
    await this.saveCommand(session, gate, strategy(session), guard, "resuming")
    gate.resolve()
  }

  async command(sessionID: string, command: AutoCommand, guard?: () => void): Promise<AutoState> {
    const gate = this.gates.get(sessionID)
    await this.locked(sessionID, async () => {
      guard?.()
      if (this.gates.get(sessionID) !== gate) throw new Error("This suspension is no longer active")
      if (command.action === "strategy") {
        if (!STRATEGIES.includes(command.strategy)) throw new Error("Unknown autocompaction strategy")
        if (gate?.pause.phase === "auto") throw new Error("Wait for automatic compaction to finish or abort the run")
        const session = await this.host.session(sessionID)
        const selected = strategy({ ...session, metadata: { [AUTO_KEY]: { strategy: command.strategy } } })
        await this.saveCommand(session, gate, selected, guard)
        return
      }
      if (!gate?.active || gate.pause.id !== command.pauseID) throw new Error("This suspension is no longer active")
      if (command.action === "abort") {
        gate.pause.phase = "aborting"
        gate.active = false
        void gate.worker?.cancel().catch(() => {})
        try { await this.host.abort(sessionID) }
        finally { gate.reject(new Error("Suspended run aborted")) }
        return
      }
      if (gate.pause.phase !== "manual") throw new Error("Wait for automatic compaction to finish or abort the run")
      if (command.action === "resume") await this.resume(gate, guard)
      else if (command.action === "run") {
        const session = await this.host.session(sessionID)
        const selected = strategy(session)
        if (selected === "MANUAL") throw new Error("Choose an AUTO strategy first")
        await this.saveCommand(session, gate, selected, guard, "auto")
        this.start(gate, selected, command.model)
      } else throw new Error("Unknown autocompaction action")
    })
    return this.state(sessionID)
  }

  async commit(sessionID: string, metadata: Record<string, unknown>, expected: Expected, guard?: () => void) {
    const gate = this.gates.get(sessionID)
    return this.locked(sessionID, async () => {
      guard?.()
      if (this.gates.get(sessionID) !== gate) throw new Error("Suspension changed before maintenance commit")
      if (gate?.active && gate.pause.phase !== "manual") throw new Error("The suspended run is not available for manual changes")
      await this.write(sessionID, metadata, expected, gate, false, guard)
    })
  }

  private async write(sessionID: string, metadata: Record<string, unknown>, expected: Expected, gate?: Gate, checkpoint = false, guard?: () => void) {
    if (this.closed) throw new Error("Context manager has been unloaded")
    const phase = gate?.pause.phase
    if (!gate?.active && !await this.host.idle(sessionID)) throw new Error("Main session is running; no live suspension permits editing")
    const [session, raw] = await Promise.all([this.host.session(sessionID), this.host.messages(sessionID)])
    const before = readPolicy(session)
    const fingerprint = historyHash(raw)
    if (before.revision !== expected.revision || fingerprint !== expected.fingerprint) throw new Error("Session or policy changed before maintenance commit")
    if (gate && (!this.live(gate) || fingerprint !== gate.fingerprint)) throw new Error("Suspension changed before maintenance commit")
    const next = readPolicy({ id: sessionID, metadata })
    const { operations, structural } = maintenanceChanges(before, next, checkpoint, gate?.protection)
    requireNoUndo(session)
    if (gate?.valid && !await gate.valid()) throw new Error("Model/provider configuration changed while paused. Abort this run before continuing.")
    let protection = gate?.protection
    if (structural) {
      const checked = gate ? await this.loaded(gate) : await new Controller(this.host, sessionID, this.config, this.storage).load()
      if (checked.fingerprint !== expected.fingerprint || hash(checked.policy) !== hash(before)) throw new Error("Session or policy changed before structural maintenance commit")
      requireNoUndo(checked.session)
      if (!gate && !await this.host.idle(sessionID)) throw new Error("Main session is running; no live suspension permits editing")
      protection = structuralProtection(checked, operations, this.config.subturns, protection)
    } else {
      const active = activeMessages(raw)
      const projected = project(active, next)
      if (checkpoint) {
        if (!gate?.active || gate.pause.phase !== "auto") throw new Error("Invalid last-resort authority")
        const range = lastResortRange(project(active, before), this.config.autocompaction.lastResortKeepTokens, gate.basis)
        protection = checkpointProtection(range, projected, operations[0], gate.protection)
      } else if (protection && !matchesProtection(projected, protection)) throw new Error("The protected active turn cannot change")
    }
    if (!await this.host.configured()) throw new Error("Context manager has been unloaded")
    if (gate?.valid && !await gate.valid()) throw new Error("Model/provider configuration changed before maintenance commit")
    const idle = await this.host.idle(sessionID)
    if (gate ? idle : !idle) throw new Error("Session activity changed before maintenance commit")
    const [current, currentRaw] = await Promise.all([this.host.session(sessionID), this.host.messages(sessionID)])
    const checkOwner = () => {
      if (this.closed) throw new Error("Context manager unloaded before maintenance commit")
      if (this.gates.get(sessionID) !== gate) throw new Error("Suspension changed before maintenance commit")
      if (gate) {
        this.requireGate(gate)
        if (gate.pause.phase !== phase) throw new Error("Suspension phase changed before maintenance commit")
      }
    }
    const authorize = () => {
      checkOwner()
      guard?.()
    }
    authorize()
    requireNoUndo(current)
    if (historyHash(currentRaw) !== expected.fingerprint || hash(readPolicy(current)) !== hash(before)) throw new Error("Session or policy changed before maintenance commit")
    await this.host.update(sessionID, { ...current.metadata, [KEY]: next, [AUTO_KEY]: current.metadata?.[AUTO_KEY] ?? { strategy: strategy(current) } }, expected, authorize)
    if (gate) {
      // Persistence succeeded. Caller cancellation can no longer veto reconciliation.
      checkOwner()
      if (protection) gate.protection = protection
      await this.loaded(gate)
      await this.publishLocked(gate)
    }
  }

  cancel(sessionID: string, endedAt?: number) {
    const owner = this.requests.get(sessionID)
    if (owner && endedAt !== undefined) {
      // An absent property means the first read is pending. An explicitly
      // undefined timestamp means the host cannot establish an older event.
      if (!("busySince" in owner)) {
        owner.endedAt = Math.max(owner.endedAt ?? endedAt, endedAt)
        return
      }
      if (owner.busySince !== undefined && endedAt < owner.busySince) return
    }
    this.requests.delete(sessionID)
    const gate = this.gates.get(sessionID)
    if (!gate) return
    this.gates.delete(sessionID)
    gate.active = false
    void gate.worker?.cancel().catch(() => {})
    gate.reject(new Error("Suspended session stopped"))
  }
  close() {
    this.closed = true
    this.requests.clear()
    for (const id of this.gates.keys()) this.cancel(id)
  }
}
