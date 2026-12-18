import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"
import { randomUUID } from "node:crypto"
import { hash } from "./fingerprint.ts"
import type { ModelChoice } from "./model.ts"
import { budgetStateSchema, type BudgetState, type BudgetReading } from "./budget.ts"
import type { inputBudget } from "./auto-state.ts"

export type RuntimeCapture = {
  time: number
  sessionID: string
  model?: ModelChoice
  variant?: string
  agent?: string
  historyHash?: string
  system?: string[]
  tools?: { id: string; description: string; parameters: unknown }[]
  warnings: string[]
  budget?: BudgetReading
  limits?: ReturnType<typeof inputBudget>
}

export type Artifacts = Pick<Storage, "capture" | "write">

async function writeAtomic(root: string, name: string, text: string) {
  await mkdir(root, { recursive: true })
  const target = path.join(root, name)
  const tmp = `${target}.${randomUUID()}.tmp`
  try {
    await writeFile(tmp, text, { mode: 0o600 })
    await rename(tmp, target)
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => {})
    throw error
  }
  return target
}

export class Storage {
  readonly root: string
  constructor(directory: string, base = path.join(homedir(), ".local", "state", "opencode-context-manager")) {
    this.root = path.join(base, hash(path.resolve(directory)).slice(0, 24))
  }
  async write(name: string, data: unknown) {
    return writeAtomic(this.root, name, JSON.stringify(data, null, 2))
  }
  async read<T>(name: string): Promise<T | undefined> {
    try { return JSON.parse(await readFile(path.join(this.root, name), "utf8")) as T }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
      throw error
    }
  }
  async capture(sessionID: string) {
    const capture = await this.read<RuntimeCapture>(`capture-${hash(sessionID)}.json`)
    // A previous release's scaled forecast would be misleading under the
    // current labels. Keep the rest of the observation and leave disk intact.
    if (capture?.budget && "multiplier" in capture.budget) {
      delete capture.budget
      capture.warnings.push("The previous request used older accounting. The next request will refresh the forecast.")
    }
    return capture
  }
  saveCapture(value: RuntimeCapture) { return this.write(`capture-${hash(value.sessionID)}.json`, value) }
  async budget(sessionID: string): Promise<BudgetState | undefined> {
    const value = await this.read<unknown>(`budget-${hash(sessionID)}.json`)
    return value === undefined ? undefined : budgetStateSchema.parse(value)
  }
  saveBudget(sessionID: string, value: BudgetState) { return this.write(`budget-${hash(sessionID)}.json`, value) }
  async spill(text: string) {
    return writeAtomic(this.root, `output-${randomUUID()}.txt`, text)
  }
  async cleanupOutputs() {
    await mkdir(this.root, { recursive: true })
    const cutoff = Date.now() - 7 * 86400000
    for (const name of await readdir(this.root)) {
      if (!/^output-[\da-f-]+\.txt$/.test(name)) continue
      const file = path.join(this.root, name)
      try {
        if ((await stat(file)).mtimeMs < cutoff) await rm(file, { force: true })
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
      }
    }
  }
}
