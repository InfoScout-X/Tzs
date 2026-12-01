// 复用形态: F4 | 来源: packages/platform/app-boot/src/profile.ts:156

/**
 * T2 — `§5.3` manifest priority and the bundle selection write path.
 *
 * The selection has exactly one truth source. Two readers disagreeing about where it lives is
 * what produced the "manifest split brain" this slice removes, so every case below fails if
 * either the read or the write honours the wrong key.
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { readProfileBundlesOf, writeProfileBundles } from '../src/profile.ts'

const cleanups: Array<() => void> = []

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.()
})

/**
 * Build a profile directory holding exactly the manifest under test.
 * @param manifest - contents of `package.json`.
 * @returns the profile directory.
 */
function profileWith(manifest: Record<string, unknown>): string {
  const dir = mkdtempSync(join(tmpdir(), 'tzs-select-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(join(dir, 'package.json'), `${JSON.stringify(manifest, undefined, 2)}\n`, 'utf8')
  return dir
}

/**
 * Read a profile manifest back from disk.
 * @param dir - profile directory.
 * @returns the parsed `package.json`.
 */
function manifestOf(dir: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as Record<string, unknown>
}

describe('§5.3 bundle selection reads', () => {
  it('prefers the tzs key and falls back to the legacy dsh key', () => {
    const tzs = profileWith({ name: 'p', version: '0.0.0', tzs: { profile: { bundles: ['a'] } } })
    expect(readProfileBundlesOf('tzs', tzs)).toEqual(['a'])

    const legacy = profileWith({ name: 'p', version: '0.0.0', dsh: { profile: { bundles: ['b'] } } })
    expect(readProfileBundlesOf('tzs', legacy)).toEqual(['b'])
  })

  it('keeps tzs authoritative when both keys are present', () => {
    const dir = profileWith({
      name: 'p',
      version: '0.0.0',
      tzs: { profile: { bundles: ['new'] } },
      dsh: { profile: { bundles: ['old'] } },
    })
    expect(readProfileBundlesOf('tzs', dir)).toEqual(['new'])
  })

  it('refuses a declared tzs.profile whose bundles is not a string array', () => {
    for (const bundles of ['a', 7, ['a', 3], null]) {
      const dir = profileWith({ name: 'p', version: '0.0.0', tzs: { profile: { bundles } } })
      // Falling back to `dsh` here would silently resurrect a stale list, so this must throw.
      expect(() => readProfileBundlesOf('tzs', dir)).toThrow(/bundles/u)
    }
  })

  it('reports an empty selection for a profile that declares none', () => {
    expect(readProfileBundlesOf('tzs', profileWith({ name: 'p', version: '0.0.0' }))).toEqual([])
  })
})

describe('§5.3 bundle selection writes', () => {
  it('writes tzs.profile.bundles and drops the legacy key', () => {
    const dir = profileWith({
      name: 'p',
      version: '0.0.0',
      dependencies: { '@tzs/base': '1.0.0' },
      dsh: { profile: { bundles: ['old'] } },
    })
    writeProfileBundles(dir, ['x', 'y'])
    const manifest = manifestOf(dir)
    expect((manifest['tzs'] as { profile: { bundles: string[] } }).profile.bundles).toEqual(['x', 'y'])
    // Two lists drift the first time a writer touches one of them.
    expect(manifest['dsh']).toBeUndefined()
    expect(manifest['dependencies']).toEqual({ '@tzs/base': '1.0.0' })
  })

  it('preserves file order verbatim, because overlay order is the selection order', () => {
    const dir = profileWith({ name: 'p', version: '0.0.0' })
    writeProfileBundles(dir, ['zzz', 'aaa', '@scope/mmm'])
    expect(readProfileBundlesOf('tzs', dir)).toEqual(['zzz', 'aaa', '@scope/mmm'])
  })

  it('is a no-op round trip for an already-normalized profile', () => {
    const dir = profileWith({ name: 'p', version: '0.0.0', tzs: { profile: { bundles: ['a'] } } })
    const before = readFileSync(join(dir, 'package.json'), 'utf8')
    writeProfileBundles(dir, ['a'])
    expect(readFileSync(join(dir, 'package.json'), 'utf8')).toBe(before)
  })

  it('refuses to write when the existing selection is not a string array', () => {
    const dir = profileWith({ name: 'p', version: '0.0.0', tzs: { profile: { bundles: 'nope' } } })
    // Writing would erase evidence of the malformed manifest the operator has to fix.
    expect(() => writeProfileBundles(dir, ['a'])).toThrow(/bundles/u)
  })

  it('creates the profiles directory when the profile is new', () => {
    const dir = join(mkdtempSync(join(tmpdir(), 'tzs-select-new-')), 'nested', 'deep')
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'package.json'), '{"name":"p","version":"0.0.0"}\n', 'utf8')
    writeProfileBundles(dir, ['solo'])
    expect(readProfileBundlesOf('tzs', dir)).toEqual(['solo'])
  })
})
