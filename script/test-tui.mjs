import { spawn } from "node:child_process"
import { createRequire } from "node:module"
import { readdirSync } from "node:fs"

const require = createRequire(import.meta.resolve("bun/package.json"))
const platform = process.platform === "win32" ? "windows" : process.platform
const suffix = process.platform === "linux" && !process.report.getReport().header.glibcVersionRuntime ? "-musl" : ""
const executable = require.resolve(`@oven/bun-${platform}-${process.arch === "arm64" ? "aarch64" : process.arch}${suffix}/bin/bun${process.platform === "win32" ? ".exe" : ""}`)
const tests = readdirSync("test").filter(name => name.endsWith(".test.tsx")).map(name => `./test/${name}`)
if (!tests.length) throw new Error("No renderer tests found in test/")
const child = spawn(executable, ["test", "--conditions=browser", "--preload", "@opentui/solid/preload", ...tests], { stdio: "inherit" })
child.on("error", (error) => { console.error(error); process.exitCode = 1 })
child.on("exit", (code) => { process.exitCode = code ?? 1 })
