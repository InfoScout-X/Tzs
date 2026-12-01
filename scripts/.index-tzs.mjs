import { createRequire } from "node:module"
import { existsSync, readFileSync, readdirSync } from "node:fs"
import { dirname, join, resolve } from "node:path"

const repo = process.cwd()

// index every workspace @tzs package by scanning package.json files
const index = new Map()
const roots = ["packages", "vendor", "apps"]
const walk = (dir, depth) => {
  if (depth > 4) return
  let entries
  try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
  if (entries.some((e) => e.name === "package.json")) {
    try {
      const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"))
      if (typeof manifest.name === "string" && manifest.name.startsWith("@tzs/") && !index.has(manifest.name)) {
        index.set(manifest.name, { dir, manifest })
      }
    } catch {}
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    if (entry.name === "node_modules" || entry.name === "lib" || entry.name.startsWith(".")) continue
    walk(join(dir, entry.name), depth + 1)
  }
}
for (const root of roots) walk(resolve(repo, root), 0)
console.log("INDEXED", index.size)
console.log("schemastery?", index.has("@tzs/schemastery"), "llm-pi-ai?", index.has("@tzs/llm-pi-ai"), "attachment?", index.has("@tzs/attachment"), "brand?", index.has("@tzs/brand"))
