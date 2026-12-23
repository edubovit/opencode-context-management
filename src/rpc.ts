import { Rpc } from "@opencode/plugin/rpc"
import { z } from "zod"
import { policySchema } from "./ledger.ts"
import type { AutoState } from "./auto-state.ts"
import type { Settings } from "./config.ts"
import type { Envelope, Model, Session } from "./model.ts"
import type { RuntimeCapture } from "./storage.ts"
import type { ProjectedView } from "./inspection.ts"

const id = z.string().startsWith("ses_")
const session = z.object({ sessionID: id }).strict()
const checkedSession = session.extend({ version: z.string().optional(), settingsHash: z.string().optional() })
const job = z.object({ sessionID: id, jobID: id }).strict()
const model = z.object({ providerID: z.string().min(1), modelID: z.string().min(1), variant: z.string().min(1).optional() }).strict()
const errors = { rejected: z.null() }
export type Inspection = { version: string; settings: Settings; session: Session; messages: Envelope[]; models: Model[]; runtime?: RuntimeCapture; auto: AutoState }
export type Observation = Inspection & { idle: boolean }
export type InspectorResponse = { version: string; settings: Settings; view: ProjectedView }
export type ChildPage = { version: string; title: string; items: { id: string; title: string; agent: string; model: string; status: string }[]; next?: string }

export const ContextManager = Rpc.define({
  id: "context-manager",
  methods: {
    inspect: { input: session, output: z.custom<Inspection>(), errors },
    observe: { input: session, output: z.custom<Observation>(), errors },
    inspectView: { input: session, output: z.custom<InspectorResponse>(), errors },
    observeView: { input: session, output: z.custom<InspectorResponse>(), errors },
    models: { input: checkedSession, output: z.custom<Model[]>(), errors },
    children: { input: session.extend({ cursor: z.string().min(1).optional() }).strict(), output: z.custom<ChildPage>(), errors },
    idle: { input: session, output: z.boolean(), errors },
    state: { input: session, output: z.custom<AutoState>(), errors },
    commit: { input: session.extend({ policy: policySchema, expected: z.object({ revision: z.number().int().nonnegative(), fingerprint: z.string().min(1) }).strict() }).strict(), output: z.null(), errors },
    command: { input: session.extend({ command: z.discriminatedUnion("action", [
      z.object({ action: z.literal("strategy"), strategy: z.enum(["MANUAL", "AUTO_PER_TURN", "AUTO_SESSION"]) }).strict(),
      z.object({ action: z.literal("run"), pauseID: z.string().min(1), model: model.optional() }).strict(),
      z.object({ action: z.literal("resume"), pauseID: z.string().min(1) }).strict(),
      z.object({ action: z.literal("abort"), pauseID: z.string().min(1) }).strict(),
    ]) }).strict(), output: z.custom<AutoState>(), errors },
    createJob: { input: session.extend({ purpose: z.enum(["summary", "edit"]) }).strict(), output: id, errors },
    jobHistory: { input: job, output: z.custom<Envelope[]>(), errors },
    jobProgress: { input: job, output: z.object({ output: z.number().int().nonnegative(), reasoning: z.number().int().nonnegative(), requests: z.number().int().nonnegative() }).strict(), errors },
    generate: { input: job.extend({ model, text: z.string().min(1), purpose: z.enum(["summary", "edit"]) }).strict(), output: z.string(), errors },
    abortJob: { input: job, output: z.null(), errors },
    removeJob: { input: job, output: z.null(), errors },
    dump: { input: checkedSession, output: z.string(), errors },
  },
  events: {
    changed: { schema: z.object({ sessionID: id }) },
    warning: { schema: z.object({ sessionID: id, pauseID: z.string().min(1), message: z.string().min(1) }).strict() },
  },
})

export function errorMessage(error: unknown) {
  return error && typeof error === "object" && "message" in error && typeof error.message === "string" ? error.message : String(error)
}
