// 复用形态: F4 | 来源: packages/platform/compat/tests/compat.spec.ts:1-35
/**
 * A04 / T10 / §7.8 `PLUGIN_INTEGRITY_MISMATCH`: a package that declares an
 * integrity manifest cannot be enabled when a listed file is missing or its
 * SHA-256 differs. A package without a manifest keeps loading, so the gate is
 * opt-in and never rewrites anyone's recorded digests.
 */
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@tzs/cordis'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ExternalPluginHostLoader,
  describePluginIntegrityFailure,
  verifyPluginPackageIntegrity,
} from '../src/index.ts'

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex')

interface PackageOptions {
  readonly entry?: string
  readonly extra?: Readonly<Record<string, string>>
  readonly manifest?: readonly { path: string; sha256: string }[] | undefined
}

/** Create a synthetic plugin package; the manifest lists `extra` and the host entry. */
function packageDir(options: PackageOptions = {}): string {
  const dir = mkdtempSync(join(tmpdir(), 'tzs-a04-integrity-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const entry = options.entry ?? 'export function apply() {}\n'
  const extra = options.extra ?? { 'lib/helper.js': 'export const answer = 42\n' }
  writeFileSync(join(dir, 'index.js'), entry)
  for (const [path, text] of Object.entries(extra)) {
    mkdirSync(join(dir, path, '..'), { recursive: true })
    writeFileSync(join(dir, path), text)
  }
  const manifest = options.manifest ?? [
    { path: 'index.js', sha256: sha256(entry) },
    ...Object.entries(extra).map(([path, text]) => ({ path, sha256: sha256(text) })),
  ]
  writeFileSync(join(dir, 'package.json'), JSON.stringify({
    name: 'a04-integrity-fixture',
    version: '1.0.0',
    tzs: { integrity: 'integrity.json' },
  }))
  writeFileSync(join(dir, 'integrity.json'), JSON.stringify({ files: manifest }))
  return dir
}

function loader(): ExternalPluginHostLoader {
  return new ExternalPluginHostLoader({ hostContext: new Context() })
}

describe('A04 plugin package integrity', () => {
  it('accepts a package whose listed files all match', () => {
    const dir = packageDir()
    const report = verifyPluginPackageIntegrity(dir, { tzs: { integrity: 'integrity.json' } })
    expect(report).toMatchObject({ ok: true, checked: 2, manifestPath: 'integrity.json' })
    expect(report.issues).toEqual([])
  })

  it('blocks a package with one missing listed file and names it', async () => {
    const dir = packageDir()
    writeFileSync(join(dir, 'integrity.json'), JSON.stringify({
      files: [{ path: 'index.js', sha256: sha256('export function apply() {}\n') }, { path: 'lib/absent.js', sha256: sha256('gone') }],
    }))

    const blocked = verifyPluginPackageIntegrity(dir, { tzs: { integrity: 'integrity.json' } })
    expect(blocked.ok).toBe(false)
    expect(blocked.issues).toEqual([{ kind: 'missing-file', path: 'lib/absent.js', expected: sha256('gone') }])
    const message = describePluginIntegrityFailure(blocked)
    expect(message).toContain('missing 1 file(s): lib/absent.js')
    expect(message).not.toMatch(/tamper/i)

    const host = loader()
    await expect(host.load(dir)).rejects.toMatchObject({
      code: 'PLUGIN_INTEGRITY_MISMATCH',
      status: 422,
      details: { pluginId: 'a04-integrity-fixture', manifestPath: 'integrity.json' },
    })
    expect(host.getStatus('a04-integrity-fixture')).toMatchObject({
      state: 'failed',
      hostLoaded: false,
      lastError: expect.stringContaining('missing 1 file(s): lib/absent.js') as unknown,
    })
  })

  it('blocks a package with one wrong hash and reports expected vs actual', async () => {
    const dir = packageDir()
    writeFileSync(join(dir, 'lib/helper.js'), 'export const answer = 43\n')
    const report = verifyPluginPackageIntegrity(dir, { tzs: { integrity: 'integrity.json' } })
    expect(report.ok).toBe(false)
    expect(report.issues).toEqual([{
      kind: 'hash-mismatch',
      path: 'lib/helper.js',
      expected: sha256('export const answer = 42\n'),
      actual: sha256('export const answer = 43\n'),
    }])
    expect(describePluginIntegrityFailure(report)).toContain('hash mismatch for 1 file(s): lib/helper.js')

    const host = loader()
    await expect(host.load(dir)).rejects.toMatchObject({ code: 'PLUGIN_INTEGRITY_MISMATCH' })
    expect(host.getStatus('a04-integrity-fixture')?.state).toBe('failed')
  })

  it('keeps a package without a manifest usable', async () => {
    const dir = packageDir()
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'a04-integrity-fixture', version: '1.0.0' }))
    const host = loader()
    const record = await host.load(dir)
    expect(record).toMatchObject({ state: 'active', hostLoaded: true })
    expect(record.integrity).toBeUndefined()
  })

  it('treats a declared but unreadable manifest as a failure, not a pass', () => {
    const dir = packageDir()
    writeFileSync(join(dir, 'integrity.json'), '{ not json')
    const report = verifyPluginPackageIntegrity(dir, { tzs: { integrity: 'integrity.json' } })
    expect(report.ok).toBe(false)
    expect(report.issues[0]?.kind).toBe('manifest-invalid')
  })
})
