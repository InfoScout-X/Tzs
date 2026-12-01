import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

const roots = process.argv.slice(2)
const needles = ['TzsLocaleService', 'ctx.locale', 'locale']
const skip = new Set(['node_modules', 'dist', 'lib', 'dist-electron', 'dist-renderer'])

function walk(dir, out = []) {
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    const p = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (!skip.has(entry.name)) walk(p, out)
      continue
    }
    if (/\.(ts|tsx)$/u.test(entry.name)) out.push(p)
  }
  return out
}

for (const root of roots) {
  for (const file of walk(root)) {
    const source = readFileSync(file, 'utf8')
    if (!source.includes(needles[0]) && !source.includes(needles[1])) continue
    const lines = source.split(/\r?\n/)
    const hits = []
    lines.forEach((line, index) => {
      if (line.includes(needles[0]) || line.includes(needles[1])) hits.push(`${index + 1}: ${line.trim()}`)
    })
    console.log(`${file}  (${hits.length})`)
    for (const hit of hits.slice(0, 6)) console.log(`   ${hit}`)
  }
}
