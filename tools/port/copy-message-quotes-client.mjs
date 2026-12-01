// One-shot: copy the upstream browser plugin and map every package specifier
// through the compat alias table, so the plugin resolves against this tree.
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const aliasSrc = readFileSync('packages/platform/compat/src/module-aliases.ts', 'utf8')
const aliases = new Map()
for (const m of aliasSrc.matchAll(/^\s*'(@deepseek-ai\/[^']+)':\s*'(@tzs\/[^']+)',$/gm)) aliases.set(m[1], m[2])

function mapSpec(spec) {
  if (aliases.has(spec)) return aliases.get(spec)
  const bare = spec.replace(/\/.*$/, '')
  if (aliases.has(bare)) return aliases.get(bare) + spec.slice(bare.length)
  if (spec.startsWith('@deepseek-ai/')) return '@tzs/' + spec.slice('@deepseek-ai/'.length).replace(/^dsh-/, '')
  return spec
}

const srcRoot = '../deepseek-harness-master/packages/session/message-quotes/src/client'
const dstRoot = 'packages/session/message-quotes/src/client'
mkdirSync(dstRoot, { recursive: true })

let rewritten = 0
for (const name of readdirSync(srcRoot)) {
  let text = readFileSync(join(srcRoot, name), 'utf8')
  const before = text
  text = text.replace(/(from\s*')([^']+)(')/g, (m, a, spec, b) => {
    const mapped = mapSpec(spec)
    if (mapped !== spec) rewritten++
    return a + mapped + b
  })
  text = text.replace(/(declare module ')([^']+)(')/g, (m, a, spec, b) => {
    const mapped = mapSpec(spec)
    if (mapped !== spec) rewritten++
    return a + mapped + b
  })
  text = text.replace(/@module @deepseek-ai\/dsh-([a-z0-9-]+)/g, '@module @tzs/$1')
  writeFileSync(join(dstRoot, name), text)
  console.log(`copied ${name} (${text.length}B${before === text ? '' : ', rewritten'})`)
}
console.log(`rewritten specifiers: ${rewritten}`)
