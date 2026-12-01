/**
 * Contract lane: every vendored package's declared entry points must exist on
 * disk after a build.
 *
 * This is the failure mode that is invisible to type checking and to unit
 * tests: `exports` is metadata, so a package can declare `lib/index.mjs`,
 * build only `lib/index.js`, and still type-check — then fail at runtime with
 * `ERR_MODULE_NOT_FOUND` the first time something imports it. Pinning the
 * manifest against the artifact plane turns that into a named failure.
 * @module @tzs/app-boot/tests/vendor-artifacts
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const VENDOR_DIR = resolve(import.meta.dirname, '../../../../vendor')

/** Every conditional target a `"."` export may declare. */
const ENTRY_CONDITIONS = ['types', 'import', 'require', 'default'] as const

interface VendorPackage {
  readonly dir: string
  readonly name: string
}

function vendorPackages(): VendorPackage[] {
  return readdirSync(VENDOR_DIR, { withFileTypes: true })
    .filter(entry => entry.isDirectory())
    .map(entry => ({ dir: entry.name, name: entry.name }))
    .filter(entry => existsSync(join(VENDOR_DIR, entry.dir, 'package.json')))
}

/**
 * Read one package's declared entry targets.
 * @param packageDir - absolute package directory.
 * @returns `condition → relative target` pairs declared under `exports["."]`,
 * plus the legacy `main`/`module`/`types` fields when no `exports` exists.
 */
function entryTargets(packageDir: string): Map<string, string> {
  const manifest: {
    main?: string
    module?: string
    types?: string
    exports?: Record<string, string | Record<string, string>>
  } = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8'))
  const targets = new Map<string, string>()
  const root = manifest.exports?.['.']
  if (typeof root === 'string') {
    targets.set('default', root)
  } else if (root !== undefined) {
    for (const condition of ENTRY_CONDITIONS) {
      const target = root[condition]
      if (target !== undefined) targets.set(condition, target)
    }
  }
  if (targets.size === 0) {
    for (const [condition, target] of [['main', manifest.main], ['module', manifest.module], ['types', manifest.types]] as const) {
      if (target !== undefined) targets.set(condition, target)
    }
  }
  return targets
}

describe('vendored package entry points', () => {
  it('declares at least one entry per vendored package', () => {
    const packages = vendorPackages()
    expect(packages.length).toBeGreaterThan(0)
    for (const entry of packages) {
      expect(entryTargets(join(VENDOR_DIR, entry.dir)).size, entry.dir).toBeGreaterThan(0)
    }
  })

  it.each(vendorPackages().map(entry => entry.dir))('%s: every declared target exists after a build', (dir) => {
    const packageDir = join(VENDOR_DIR, dir)
    const missing = [...entryTargets(packageDir)]
      .filter(([, target]) => !existsSync(join(packageDir, target)))
      .map(([condition, target]) => `${condition} → ${target}`)
    expect(missing, `${dir} is missing build output; run pnpm build`).toEqual([])
  })
})
