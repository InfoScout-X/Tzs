// One-off audit (not a deliverable): verify every `path:line` citation in
// feasibility-study/handbook resolves to a real file and an in-bounds line range.
import { readdirSync, readFileSync, existsSync, statSync } from 'node:fs'
import { join, dirname, resolve } from 'node:path'

const root = resolve(import.meta.dirname, '..')
const dir = join(root, 'feasibility-study', 'handbook')

// path[:line[-line]] where path looks like a repo-relative file
const CITATION = /`([A-Za-z0-9_./@-]+\.(?:ts|tsx|mjs|js|json|yml|yaml|md))(?::(\d+)(?:[-–](\d+))?(?:,(\d+))?)?`/g

const lineCountCache = new Map()
function lines(abs) {
  if (!lineCountCache.has(abs)) lineCountCache.set(abs, readFileSync(abs, 'utf8').split('\n').length)
  return lineCountCache.get(abs)
}

const problems = []
const seen = new Set()
let checked = 0

for (const name of readdirSync(dir).filter(f => f.endsWith('.md'))) {
  const text = readFileSync(join(dir, name), 'utf8')
  const rows = text.split('\n')
  for (let i = 0; i < rows.length; i++) {
    for (const m of rows[i].matchAll(CITATION)) {
      const [whole, rel, a, b] = m
      if (!rel.includes('/')) continue
      checked++
      const key = `${rel}:${a ?? ''}-${b ?? ''}`
      if (seen.has(key)) continue
      seen.add(key)

      const candidates = [join(root, rel), join(dir, '..', rel), join(dir, rel)]
      const hit = candidates.find(p => existsSync(p) && statSync(p).isFile())
      if (hit === undefined) {
        problems.push({ where: `${name}:${i + 1}`, cite: whole, why: 'FILE NOT FOUND' })
        continue
      }
      if (a !== undefined) {
        const n = lines(hit)
        const from = Number(a)
        const to = b === undefined ? from : Number(b)
        if (from > n || to > n) {
          problems.push({ where: `${name}:${i + 1}`, cite: whole, why: `LINE OUT OF BOUNDS (file has ${n})` })
        }
      }
    }
  }
}

console.log(`citations scanned: ${checked}, unique: ${seen.size}`)
if (problems.length === 0) console.log('OK — every citation resolves in bounds')
else for (const p of problems) console.log(`${p.where}  ${p.cite}  -> ${p.why}`)
