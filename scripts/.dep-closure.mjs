// Enumerate the runtime dependency closure of @tzs/desktop-host and report
// how many @tzs/* packages it contains versus third-party packages, plus which
// @tzs/* packages lack a built lib entry (they could not be shipped as files).
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const require = createRequire(import.meta.url)
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const ENTRY_IMPORTER = join(REPO_ROOT, 'apps/desktop-host/package.json')

const seen = new Map()
const thirdParty = new Map()
const missingLib = []
const queue = []

const readManifest = (manifestPath) => {
  try {
    return JSON.parse(readFileSync(manifestPath, 'utf8'))
  } catch {
    return undefined
  }
}

const enqueueDeps = (manifestPath, manifest) => {
  for (const key of ['dependencies', 'optionalDependencies']) {
    for (const name of Object.keys(manifest[key] ?? {})) {
      if (!seen.has(name) && !thirdParty.has(name)) queue.push({ name, from: manifestPath })
    }
  }
}

const rootManifest = readManifest(ENTRY_IMPORTER)
enqueueDeps(ENTRY_IMPORTER, rootManifest)

while (queue.length > 0) {
  const { name, from } = queue.shift()
  let located
  try {
    located = require.resolve(`${name}/package.json`, { paths: [dirname(from)] })
  } catch {
    try {
      located = require.resolve(name, { paths: [dirname(from)] })
    } catch {
      missingLib.push(`${name} (unresolvable from ${from})`)
      continue
    }
  }
  const manifestPath = located.endsWith('package.json') ? located : join(dirname(located), 'package.json')
  const manifest = readManifest(manifestPath)
  if (manifest === undefined) {
    missingLib.push(`${name} (no package.json at ${manifestPath})`)
    continue
  }
  const isWorkspace = manifest.name?.startsWith('@tzs/')
  if (isWorkspace) {
    if (seen.has(manifest.name)) continue
    seen.set(manifest.name, manifestPath)
    const mainEntry = manifest.main ?? manifest.exports?.['.']?.default
    if (typeof mainEntry === 'string' && !existsSync(resolve(dirname(manifestPath), mainEntry)) && !existsSync(resolve(dirname(manifestPath), mainEntry.replace(/\.js$/, '.mjs')))) {
      missingLib.push(`${manifest.name} → ${mainEntry} missing at ${dirname(manifestPath)}`)
    }
    enqueueDeps(manifestPath, manifest)
  } else {
    if (thirdParty.has(manifest.name)) continue
    thirdParty.set(manifest.name, manifestPath)
    enqueueDeps(manifestPath, manifest)
  }
}

console.log('WORKSPACE PACKAGES', seen.size)
console.log([...seen.keys()].sort().join('\n'))
console.log('\nTHIRD PARTY', thirdParty.size)
console.log([...thirdParty.keys()].sort().join('\n'))
console.log('\nPROBLEMS', missingLib.length)
console.log(missingLib.join('\n'))
