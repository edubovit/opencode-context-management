import { z } from "zod"
import { KEY } from "./config.ts"
import type { Session } from "./model.ts"
import { ENCODINGS, TOKENIZER_LIBRARIES } from "./tokens.ts"

export const POLICY_VERSION = 15
export type Mode = "tool-prune" | "tool-prune-all" | "tool-delete" | "prune-reason" | "compact" | "brief" | "delete"

export function isSummaryMode(mode: string) {
  return mode === "compact" || mode === "brief" || mode === "revise"
}

const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)
const encoding = z.enum(ENCODINGS)
const tokenizer = z.object({
  encoding, library: z.enum(TOKENIZER_LIBRARIES), source: z.enum(["model-name mapping", "configured override", "fallback"]),
  providerID: z.string().optional(), modelID: z.string().optional(), apiModelID: z.string().optional(),
}).strict()
const rule = z.object({
  unit: z.literal("tokens"), encoding, library: z.enum(TOKENIZER_LIBRARIES), threshold: count.positive(), head: count, tail: count,
}).strict().refine((value) => value.head + value.tail < value.threshold, "Invalid saved pruning budget")
const ids = z.array(z.string().min(1)).nonempty().refine((value) => new Set(value).size === value.length, "Duplicate source identity")
const pruneTargets = z.array(z.object({ operationID: z.string().min(1), sourceIDs: ids }).strict()).nonempty()
  .refine((targets) => {
    const sources = targets.flatMap((target) => target.sourceIDs)
    return new Set(sources).size === sources.length
  }, "Overlapping pruning restoration targets")
const operation = z.object({
  id: z.string().min(1), mode: z.enum(["tool-prune", "tool-prune-all", "tool-delete", "prune-reason", "compact", "brief", "delete", "expand", "revise", "partition"]),
  sourceIDs: ids, beforeHash: z.string().min(1), beforeChars: count, beforeTokens: count, tokenizer, created: count,
  summary: z.string().refine((text) => text.trim().length > 0, "Empty summary").optional(), summaryFormat: z.literal(2).exactOptional(),
  rule: rule.optional(), summaryIDs: ids.optional(), targetID: z.string().min(1).optional(),
  pruneReason: z.literal(true).optional(), checkpoint: z.literal(true).optional(), pruneTargets: pruneTargets.optional(), deletedIDs: ids.optional(),
  cuts: z.array(z.string().min(1)).optional(),
}).strict().superRefine((op, ctx) => {
  const reject = (message: string) => ctx.addIssue({ code: "custom", message })
  if (op.mode === "tool-prune" && !op.rule) reject("Missing saved token pruning rule")
  if (op.rule && op.mode !== "tool-prune") reject("Only large-output pruning accepts a rule")
  if (op.pruneReason && !["tool-prune", "tool-prune-all", "tool-delete"].includes(op.mode)) reject("Invalid reasoning pruning combination")
  if (op.mode === "tool-delete" && !op.pruneReason) reject("Deleting tools requires pruning reasoning")
  if (isSummaryMode(op.mode)) {
    if (!op.summary) reject("Missing saved summary")
  } else if (op.summaryFormat !== undefined) reject("Only summary creation and revision accept a summary format")
  if (op.mode === "revise" && !op.targetID) reject("Missing summary revision target")
  if (op.mode === "expand" && !op.summaryIDs && !op.pruneTargets && !op.deletedIDs) reject("Missing restoration targets")
  if (op.deletedIDs && op.mode !== "expand") reject("Deletion restoration targets require expansion")
  if (op.mode === "delete" && (op.summary || op.summaryIDs || op.targetID)) reject("Deletion cannot include summary content or targets")
  if (op.pruneTargets && op.mode !== "expand") reject("Pruning restoration targets require expansion")
  if (op.pruneTargets) {
    const sources = new Set(op.sourceIDs)
    if (op.pruneTargets.some(target => target.sourceIDs.some(id => !sources.has(id)))) reject("Pruning restoration target is outside the selected range")
  }
  if (op.checkpoint && op.mode !== "compact") reject("Invalid last-resort checkpoint")
  if (op.mode === "partition") {
    if (!op.cuts) reject("Missing structural partition cuts")
    if (op.summary || op.rule || op.summaryIDs || op.targetID || op.pruneReason || op.checkpoint || op.pruneTargets || op.deletedIDs)
      reject("Structural partitions cannot change content or restoration layers")
    let previous = -1
    for (const cut of op.cuts ?? []) {
      const index = op.sourceIDs.indexOf(cut, previous + 1)
      if (index <= previous || index >= op.sourceIDs.length - 1) reject("Partition cuts must be ordered internal source endpoints")
      previous = index
    }
  } else if (op.cuts !== undefined) reject("Partition cuts require a structural operation")
})

export type Operation = z.infer<typeof operation>
export const policySchema = z.object({
  version: z.literal(POLICY_VERSION), sessionID: z.string().min(1), revision: count, operations: z.array(operation), turnEnds: ids.optional(), subturnOrigins: ids.optional(),
  sources: z.array(z.object({ id: z.string().min(1), hash: z.string().length(64), user: z.boolean(), created: count.optional() }).strict()).nonempty().optional(), epoch: z.string().min(1).optional(),
}).strict().superRefine((policy, ctx) => {
  if (policy.revision !== policy.operations.length || new Set(policy.operations.map((op) => op.id)).size !== policy.operations.length)
    ctx.addIssue({ code: "custom", message: "Invalid operation identity or revision" })
  if (policy.sources) {
    const sourceIDs = new Set(policy.sources.map((source) => source.id))
    if (sourceIDs.size !== policy.sources.length)
      ctx.addIssue({ code: "custom", message: "Invalid saved source manifest" })
  }
})
export type Policy = z.infer<typeof policySchema>

export function emptyPolicy(sessionID: string): Policy {
  return { version: POLICY_VERSION, sessionID, revision: 0, operations: [] }
}

export function readPolicy(session: Pick<Session, "id" | "metadata">): Policy {
  const value = session.metadata?.[KEY]
  if (value === undefined) return emptyPolicy(session.id)
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid context-manager state")
  if (!("sessionID" in value) || value.sessionID !== session.id)
    throw new Error("Context-manager ledger belongs to another session or has no owner; original data is preserved")
  if (!("version" in value) || typeof value.version !== "number" || !Number.isInteger(value.version) || value.version < 7 || value.version > POLICY_VERSION)
    throw new Error(`Unsupported context-manager ledger; only V2 formats 7–${POLICY_VERSION} are supported. Original data is preserved.`)
  if (value.version === POLICY_VERSION) return policySchema.parse(value)
  if (value.version < 14 && "subturnOrigins" in value) throw new Error("Subturn provenance requires ledger format 14; original data is preserved")
  if ("operations" in value && Array.isArray(value.operations)) {
    for (const op of value.operations) {
      if (!op || typeof op !== "object") continue
      if (value.version < 15 && "summaryFormat" in op) throw new Error("Summary format requires ledger format 15; original data is preserved")
      if (value.version < 14 && ("cuts" in op || op.mode === "partition"))
        throw new Error("Structural partitions require ledger format 14; original data is preserved")
    }
  }
  if (value.version >= 12) {
    if (value.version < 13 && ("sources" in value || "epoch" in value)) throw new Error("Revert provenance requires ledger format 13")
    return policySchema.parse({ ...value, version: POLICY_VERSION })
  }
  const saved = z.object({ version: z.union([z.literal(7), z.literal(8), z.literal(9), z.literal(10), z.literal(11)]), sessionID: z.string(), revision: count, cursor: count.optional(), operations: z.array(operation) }).strict().parse(value)
  if (saved.version < 11 && saved.operations.some((op) => op.mode === "delete" || op.deletedIDs)) throw new Error("Range deletion requires ledger format 11; original data is preserved")
  if ((saved.version < 9 ? saved.cursor !== saved.operations.length : saved.cursor !== undefined) || (saved.version === 7 && saved.operations.some((op) => op.checkpoint)))
    throw new Error("Invalid saved V2 ledger cursor or checkpoint; original data is preserved")
  if (saved.version < 10 && saved.operations.some((op) => op.pruneTargets)) throw new Error("Pruning restoration requires ledger format 10; original data is preserved")
  return policySchema.parse({ version: POLICY_VERSION, sessionID: saved.sessionID, revision: saved.revision, operations: saved.operations })
}

export function append(policy: Policy, op: Operation): Policy {
  return { ...policy, revision: policy.revision + 1, operations: [...policy.operations, op] }
}
