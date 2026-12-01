import { createRequire } from "node:module"
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"

const repo = process.cwd()
const req = createRequire(join(repo, "apps/desktop-host/package.json"))
const seen = new Map()
const queue = ["@tzs/schemastery", "@tzs/llm", "@tzs/llm-pi-ai"]
const missing = []
while (queue.length > 0) {
  const name = queue.shift()
  if (seen.has(name)) continue
  let manifestPath
  try { manifestPath = req.resolve(`${name}/package.json`) } catch { missing.push(name); continue }
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"))
  const dir = dirname(manifestPath)
  seen.set(name, { dir, main: manifest.main, exports: manifest.exports?.["."] })
  for (const key of ["dependencies", "peerDependencies", "optionalDependencies"]) {
    for (const dep of Object.keys(manifest[key] ?? {})) {
      if (dep.startsWith("@tzs/")) queue.push(dep)
    }
  }
}
console.log("NEEDED", seen.size)
for (const [name, info] of seen) console.log(name, "|", info.dir, "|main=", info.main, "|exports=", JSON.stringify(info.exports))
console.log("MISSING", JSON.stringify(missing))
