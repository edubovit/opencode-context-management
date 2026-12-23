import type { Envelope, Model, ModelChoice, Session } from "./model.ts"
import type { AutoControl, AutoState, Expected } from "./auto-state.ts"
import type { RuntimeCapture } from "./storage.ts"
import type { SummaryProgress } from "./summary-progress.ts"
import type { ProjectedView } from "./inspection.ts"

export type HelperPurpose = "summary" | "edit"
export type HelperTrigger = "manual" | "auto"
export type SessionSnapshot = {
  session: Session
  messages: Envelope[]
  models: Model[]
  runtime?: RuntimeCapture
  auto?: AutoState
  idle?: boolean
}

export interface Host {
  readonly readOnly?: boolean
  inspect?(): Promise<SessionSnapshot>
  view?(): Promise<ProjectedView>
  dump?(): Promise<string>
  auto?: AutoControl
  session(id: string): Promise<Session>
  messages(id: string): Promise<Envelope[]>
  progress?(id: string): Promise<SummaryProgress>
  idle(id: string): Promise<boolean>
  // Merge supplied namespaces into the latest metadata. A pause notice never owns the ledger.
  update(id: string, metadata: Record<string, unknown>, expected?: Expected, guard?: () => void): Promise<void>
  models(): Promise<Model[]>
  configured(): Promise<boolean>
  createJob(purpose?: HelperPurpose, ownerID?: string, trigger?: HelperTrigger): Promise<string>
  generate(id: string, model: ModelChoice, text: string, purpose?: HelperPurpose): Promise<string>
  abort(id: string): Promise<void>
  remove(id: string): Promise<void>
}
