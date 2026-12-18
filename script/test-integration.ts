import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { readFile } from "node:fs/promises"
import path from "node:path"

const executable = process.argv[2]
if (!executable || !path.isAbsolute(executable) || process.argv.length !== 3)
  throw new Error("Usage: npm run test:integration -- /absolute/path/to/opencode")

// Each suite owns a foreground host, provider, and sometimes a real terminal.
// Run them sequentially so slower machines don't race another suite's startup.
const suites = [
  "host", "usage", "effort", "routed-model", "nested-tool", "subagent", "takeback", "fork", "revert",
  "observation", "shell-summary", "continuation", "auto-range", "subturn", "helper-idle", "helper-model", "session-input",
]
for (const name of suites) {
  const script = `script/${name}-smoke.ts`
  const flags = ["host", "fork", "revert", "subturn"].includes(name) ? ["--tui"] : []
  console.log(`Running ${script}`)
  const child = spawnSync(process.execPath, ["--import", "tsx", script, executable, ...flags], {
    encoding: "utf8", stdio: ["ignore", "pipe", "inherit"],
  })
  if (child.error) throw child.error
  const summary = child.stdout.trim().split(/\r?\n/).at(-1)
  if (child.status !== 0 || !summary) {
    console.error(child.stdout)
    throw new Error(`${script} failed (${child.signal ?? child.status})`)
  }
  const { root } = JSON.parse(summary)
  const file = path.join(root, "result.json")
  const { version, result, cleaned } = JSON.parse(await readFile(file, "utf8"))
  assert.equal(cleaned, true, `Host cleanup failed: ${file}`)
  assert.equal(result.passed, true, `Scenario failed: ${file}`)
  console.log(`Passed on ${version}: ${file}`)
}
