import type { SessionInfo, SessionMessageInfo } from "@opencode/client"
import type { Plugin } from "@opencode/plugin"
import { AUTO_KEY, strategy } from "./auto-state.ts"
import { KEY } from "./config.ts"
import { hash, historyHash } from "./fingerprint.ts"
import { inheritFork } from "./fork.ts"
import type { Host } from "./host-contract.ts"
import { emptyPolicy, readPolicy, type Policy } from "./ledger.ts"
import { requireNoUndo, type Envelope } from "./model.ts"
import { transcriptView } from "./normalize.ts"
import { nativeValidation, validateNativePolicy } from "./projection.ts"
import { rememberPolicy, revertPolicy } from "./revert.ts"

function ledgerIdentity(session: SessionInfo) {
  const { location, parentID, fork, revert, metadata } = session
  // An absent ledger and an explicitly null (invalid) ledger must not compare equal.
  return hash({ location, parentID, fork, revert, ledger: metadata?.[KEY] })
}

type SessionRead = { session: SessionInfo; native?: SessionMessageInfo[]; messages?: Envelope[] }

export function nativeSessions(ctx: Plugin.Context, signal: AbortSignal) {
  const loading = new Map<string, Promise<SessionRead>>()
  const writing = new Set<Promise<void>>()

  function checkMaintenance(current: SessionInfo, checkRevert = true) {
    if (current.location.directory !== ctx.location.directory) throw new Error("Session location changed before context maintenance")
    if (checkRevert) requireNoUndo(current)
  }

  async function checkOwner(sessionID: string) {
    // Admission must bypass any earlier in-flight inspection of the owner.
    checkMaintenance(await ctx.session.get({ sessionID }))
  }

  async function currentForWrite(before: SessionInfo, action: string) {
    const current = await ctx.session.get({ sessionID: before.id })
    if (signal.aborted) throw new Error(`Context manager unloaded before ${action}`)
    if (ledgerIdentity(current) !== ledgerIdentity(before)) throw new Error(`Session changed before ${action}; reopen it`)
    return current
  }

  async function persist(current: SessionInfo, action: string, policy: Policy | undefined, auto: unknown, guard?: () => void) {
    const metadata: NonNullable<SessionInfo["metadata"]> = JSON.parse(JSON.stringify({
      ...current.metadata,
      ...(policy !== undefined ? { [KEY]: policy } : {}),
      ...(auto !== undefined ? { [AUTO_KEY]: auto } : {}),
    }))
    if (signal.aborted) throw new Error(`Context manager unloaded before ${action}`)
    // This is the last revocable point. Do not yield between authorization and native admission.
    guard?.()
    const write = ctx.session.update({ sessionID: current.id, metadata })
    writing.add(write)
    try { await write } finally { writing.delete(write) }
    return { ...current, metadata }
  }

  async function initializeChild(child: SessionInfo, original?: Policy) {
    if (original) {
      const seen = new Set([child.id])
      let ancestor = child.parentID
      while (ancestor && ancestor !== original.sessionID) {
        if (seen.has(ancestor)) throw new Error("Cyclic child session ancestry; original data is preserved")
        seen.add(ancestor)
        ancestor = (await ctx.session.get({ sessionID: ancestor })).parentID
      }
      if (!ancestor) throw new Error("Context-manager ledger does not belong to this child or its ancestors")
    }
    const current = await currentForWrite(child, "child initialization")
    return persist(current, "child initialization", emptyPolicy(child.id), { strategy: strategy(current) })
  }

  // Map the copied snapshot through uninitialized forks without writing any ancestor.
  async function mapFork(target: SessionInfo, copied: SessionMessageInfo[], original: Policy, seen = new Set([target.id])): Promise<Policy> {
    const sessionID = target.fork?.sessionID
    if (!sessionID || seen.has(sessionID)) throw new Error("Fork ledger does not belong to a verified ancestor")
    seen.add(sessionID)
    const source = await ctx.session.get({ sessionID })
    const native = await ctx.session.context({ sessionID })
    const prior = original.sessionID === source.id ? original : await mapFork(source, native, original, seen)
    return inheritFork(source, native, target, copied, prior)
  }

  async function initializeFork(target: SessionInfo, original?: Policy) {
    const sessionID = target.id
    const copied = original ? await ctx.session.context({ sessionID }) : []
    const mapped = original ? await mapFork(target, copied, original) : emptyPolicy(sessionID)
    const native = await ctx.session.context({ sessionID })
    if (copied.length && hash(native.slice(0, copied.length)) !== hash(copied))
      throw new Error("Fork history changed before context initialization; reopen it")
    const current = await currentForWrite(target, "fork initialization")
    const raw = transcriptView(current, native, current.model, mapped)
    validateNativePolicy(native, raw, mapped)
    return persist(current, "fork initialization", mapped, { strategy: strategy(current) })
  }

  async function reconcile(session: SessionInfo, before: Policy, next: Policy) {
    const action = "revert reconciliation"
    await currentForWrite(session, action)
    const native = await ctx.session.context({ sessionID: session.id })
    const current = await currentForWrite(session, action)
    const raw = transcriptView(current, native)
    const checked = current.revert ? before : revertPolicy(raw, before)
    if (hash(rememberPolicy(raw, checked)) !== hash(next)) throw new Error("History changed before revert reconciliation")
    validateNativePolicy(native, raw, next)
    const reset = before.epoch !== next.epoch ? { strategy: strategy(current) } : undefined
    return persist(current, action, next, reset)
  }

  async function sessionHeader(sessionID: string) {
    signal.throwIfAborted()
    const session = await ctx.session.get({ sessionID })
    signal.throwIfAborted()
    if (session.location.directory !== ctx.location.directory)
      throw new Error("Session location changed. Reopen the context manager in its current location.")
    const saved = session.metadata?.[KEY]
    const owner = saved && typeof saved === "object" && "sessionID" in saved ? saved.sessionID : undefined
    const child = session.parentID && !session.metadata?.context_manager_job
    return { session, saved, owner, inherited: (session.fork || child) && owner !== session.id }
  }

  // Quiet polls and helper ownership checks only need metadata. Copied ledgers
  // must still pass through the coalesced initialization path.
  async function metadataSession(sessionID: string) {
    const { session, inherited } = await sessionHeader(sessionID)
    if (inherited) return nativeSession(sessionID)
    readPolicy(session)
    return session
  }

  async function loadSession(sessionID: string, retry = true): Promise<SessionRead> {
    const { session, saved, owner, inherited } = await sessionHeader(sessionID)
    if (inherited) {
      if (saved !== undefined && typeof owner !== "string")
        throw new Error(session.fork ? "Invalid copied fork ledger" : "Invalid inherited context-manager state")
      const original = typeof owner === "string" ? readPolicy({ id: owner, metadata: session.metadata }) : undefined
      const initialized = session.fork ? await initializeFork(session, original) : await initializeChild(session, original)
      return { session: initialized }
    }
    if (saved === undefined) return { session }

    const before = readPolicy(session)
    const native = await ctx.session.context({ sessionID })
    const raw = transcriptView(session, native, session.model, before)
    let next = session.revert ? before : revertPolicy(raw, before)
    const missingTimes = !next.sources || next.sources.some(source => source.created === undefined)
    if (missingTimes && (next.operations.length || next.turnEnds?.length)) next = rememberPolicy(raw, next)
    if (next !== before && hash(next) !== hash(before)) return { session: await reconcile(session, before, next) }

    const current = await ctx.session.get({ sessionID })
    if (signal.aborted) throw new Error("Context manager unloaded during context inspection")
    if (current.time.updated !== session.time.updated || hash(current.revert) !== hash(session.revert) || hash(current.metadata?.[KEY]) !== hash(saved)) {
      if (!retry) throw new Error("Session changed during context inspection; retry after native revert settles")
      return loadSession(sessionID, false)
    }
    if (current.location.directory !== session.location.directory) throw new Error("Session location changed during context inspection")
    const sameModel = session.agent === current.agent && hash(session.model) === hash(current.model)
    return { session: current, native, messages: sameModel ? raw : transcriptView(current, native) }
  }

  // An inspection can reuse the history it already read to reconcile the
  // ledger. Never carry it over to a later refresh or a write admission.
  function read(sessionID: string): Promise<SessionRead> {
    if (signal.aborted) return Promise.reject(signal.reason)
    const pending = loading.get(sessionID)
    if (pending) return pending
    const next = loadSession(sessionID).finally(() => { loading.delete(sessionID) })
    loading.set(sessionID, next)
    return next
  }

  async function nativeSession(sessionID: string) {
    return (await read(sessionID)).session
  }

  // A request owns a snapshot taken after the hook started. Let an older
  // inspection finish any initialization/repair, but never borrow its history.
  async function requestSession(sessionID: string) {
    const pending = loading.get(sessionID)
    if (pending) await pending
    return read(sessionID)
  }

  // Recheck identity even on the ordinary under-budget path. A changed ledger,
  // undo, or newly updated session needs normal reconciliation. This shortcut
  // is local to one request; timestamps are not history revisions.
  async function recheck(initial: SessionInfo): Promise<SessionRead> {
    const current = await ctx.session.get({ sessionID: initial.id })
    signal.throwIfAborted()
    checkMaintenance(current)
    if (current.time.updated === initial.time.updated && ledgerIdentity(current) === ledgerIdentity(initial)) return { session: current }
    const refreshed = await requestSession(initial.id)
    const native = refreshed.native ?? await ctx.session.context({ sessionID: initial.id })
    return { session: refreshed.session, native }
  }

  async function messages(sessionID: string) {
    const current = await read(sessionID)
    return current.messages ?? transcriptView(current.session, await ctx.session.context({ sessionID }))
  }

  const update: Host["update"] = async (id, metadata, expected, guard) => {
    // Checked commits have already reconciled. Bracket the final, independent
    // history read with fresh metadata reads, including same-revision changes.
    const session = expected ? await ctx.session.get({ sessionID: id }) : await nativeSession(id)
    checkMaintenance(session, expected !== undefined)
    const native = await ctx.session.context({ sessionID: id })
    const current = await ctx.session.get({ sessionID: id })
    checkMaintenance(current, expected !== undefined)
    const raw = transcriptView(current, native)
    const saved = metadata[KEY] === undefined ? current.metadata?.[KEY] : metadata[KEY]
    const policy = readPolicy({ id, metadata: { [KEY]: saved } })
    if (expected) {
      const before = readPolicy(current)
      // Both reads could already see an independent same-revision replacement.
      // The submitted operation prefix must still name that exact base.
      const base = { ...policy, revision: expected.revision, operations: policy.operations.slice(0, expected.revision) }
      const signature = hash(before)
      if (before.revision !== expected.revision || signature !== hash(readPolicy(session)) ||
          signature !== hash(base) || historyHash(raw) !== expected.fingerprint)
        throw new Error("Session or policy changed before native maintenance commit")
    }
    let next: Policy | undefined
    if (metadata[KEY] === undefined) validateNativePolicy(native, raw, policy)
    else next = rememberPolicy(raw, policy, nativeValidation(native))
    await persist(current, "native maintenance commit", next, metadata[AUTO_KEY], guard)
  }

  return {
    nativeSession, metadataSession, requestSession, recheck, messages, checkOwner, update,
    drain: () => Promise.allSettled([...loading.values(), ...writing]),
  }
}
