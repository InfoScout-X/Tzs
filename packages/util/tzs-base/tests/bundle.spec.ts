/**
 * Static contract for the builtin bundle: the manifest points at a patch that exists, the patch
 * parses with the Loader's own YAML schema, and the rows it declares are the rows this package
 * publishes as its contract.
 *
 * <p>Every assertion here fails on a specific drift that only shows up at boot otherwise: a
 * `tzs.bundle.patch` pointing at a renamed file, a row that names a package the manifest forgot
 * to depend on, a `disabled: true` gate that lost its flag and would import a hook module with no
 * bridge to receive it.
 */
import { readFileSync, existsSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseEntryYaml } from '@tzs/cordis-plugin-include'
import { describe, expect, it } from 'vitest'
import { TZS_BASE_BUNDLE_NAME, TZS_BASE_GATED_ROW_IDS, TZS_BASE_PATCH, TZS_BASE_ROW_IDS } from '../src/index.ts'

const PACKAGE_DIR = resolve(import.meta.dirname, '..')
const REPO_ROOT = resolve(PACKAGE_DIR, '../../..')

interface Row {
  readonly id?: string
  readonly name?: string
  readonly disabled?: boolean
  readonly config?: unknown
}

function readManifest(): Record<string, any> {
  return JSON.parse(readFileSync(join(PACKAGE_DIR, 'package.json'), 'utf8')) as Record<string, any>
}

/** Parse the shipped patch the way the Loader does, then flatten to the inserted rows. */
function readRows(): readonly Row[] {
  const patches = parseEntryYaml(readFileSync(join(PACKAGE_DIR, TZS_BASE_PATCH), 'utf8')) as Row[]
  return patches.flatMap(patch => (patch as { insert?: Row[] }).insert ?? [])
}

describe('the tzs-base bundle manifest', () => {
  it('declares the patch path this package publishes', () => {
    const bundle = readManifest().tzs?.bundle
    expect(bundle?.patch).toBe(TZS_BASE_PATCH)
    expect(existsSync(join(PACKAGE_DIR, TZS_BASE_PATCH))).toBe(true)
  })

  it('stays inside the §9 patch-file budget', () => {
    const patch = readManifest().tzs.bundle.patch as string | string[]
    expect(Array.isArray(patch) ? patch.length : 1).toBeLessThanOrEqual(8)
  })

  it('depends on every package its rows mount', () => {
    const dependencies = Object.keys(readManifest().dependencies ?? {})
    const mounted = readRows()
      .filter(row => row.disabled !== true)
      .map(row => row.name)
      .filter(name => name?.startsWith('@tzs/'))
    expect(mounted.length).toBeGreaterThan(0)
    expect(mounted.filter(name => !dependencies.includes(name as string))).toEqual([])
  })

  it('leaves the echo row to the profile root config', () => {
    expect(readRows().some(row => row.name === '@tzs/echo')).toBe(false)
  })
})

describe('the tzs-base patch', () => {
  it('inserts exactly the rows this package publishes', () => {
    const ids = readRows().map(row => row.id)
    expect(ids).toEqual([...TZS_BASE_ROW_IDS, ...TZS_BASE_GATED_ROW_IDS])
  })

  it('gives every row an id, because a patch cannot address an anonymous row later', () => {
    expect(readRows().filter(row => typeof row.id !== 'string' || row.id === '')).toEqual([])
  })

  it('gates each governance hook module behind disabled: true', () => {
    const gated = readRows().filter(row => TZS_BASE_GATED_ROW_IDS.includes(row.id as never))
    expect(gated).toHaveLength(TZS_BASE_GATED_ROW_IDS.length)
    expect(gated.filter(row => row.disabled !== true)).toEqual([])
  })

  it('points each gated row at a hook module that exists', () => {
    const gated = readRows().filter(row => TZS_BASE_GATED_ROW_IDS.includes(row.id as never))
    const missing = gated
      .map(row => resolve(PACKAGE_DIR, row.name as string))
      .filter(path => !existsSync(path))
    expect(missing).toEqual([])
  })

  it('resolves every mounted package name from this package', () => {
    const missing = readRows()
      .filter(row => row.disabled !== true && row.name?.startsWith('@tzs/'))
      .map(row => join(PACKAGE_DIR, 'node_modules', ...(row.name as string).split('/'), 'package.json'))
      .filter(path => !existsSync(path))
    expect(missing).toEqual([])
  })
})

describe('the §9 client module budget', () => {
  it('counts fewer client modules than the specification allows', () => {
    const declaring: string[] = []
    for (const scope of readdirSync(join(REPO_ROOT, 'packages'))) {
      for (const name of readdirSync(join(REPO_ROOT, 'packages', scope))) {
        const manifestPath = join(REPO_ROOT, 'packages', scope, name, 'package.json')
        if (!existsSync(manifestPath)) continue
        const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, any>
        if (manifest.tzs?.client !== undefined) declaring.push(manifest.name as string)
      }
    }
    expect(declaring.length).toBeLessThanOrEqual(200)
  })
})

describe('the builtin bundle name', () => {
  it('is the name a profile selects', () => {
    expect(TZS_BASE_BUNDLE_NAME).toBe('tzs-base')
  })
})
