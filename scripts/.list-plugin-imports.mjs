import { readFileSync } from 'node:fs'

const target = process.argv[2]
const source = readFileSync(target, 'utf8')
const pattern = /(?:from\s*|import\s*\(\s*|require\(\s*)['"]([^'"]+)['"]/g
const bare = new Set()
let match
while ((match = pattern.exec(source)) !== null) {
  const specifier = match[1]
  if (specifier.startsWith('.') || specifier.startsWith('/') || specifier.startsWith('node:')) continue
  bare.add(specifier)
}
console.log([...bare].sort().join('\n'))
