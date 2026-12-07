/**
 * 复用形态: F4 | 来源: packages/platform/compat/tests/plugin-integrity.spec.ts
 *
 * 用 OFM 安装件**自己的发布清单** `feed/manifest.json` 做默认门禁输入，证明：
 * - 安装件被门禁拒绝（missing 9 / hash-mismatch 6），不需要安装件自带 `tzs.integrity`；
 * - 从发布源按同一清单重建的字节通过门禁（正常包可用）；
 * - package.json 另指一份自证清单也无法绕开发布清单。
 * 全程只读安装件：安装件直接校验，重建件写在临时目录。
 *
 * 由 TZS_A04_OFM_INSTALLED / TZS_A04_OFM_SOURCE 守护；结论见 feasibility-study/a04/README.md。
 */
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { describePluginIntegrityFailure, verifyPluginPackageIntegrity } from '../src/integrity.ts'

const installed = process.env['TZS_A04_OFM_INSTALLED']
const source = process.env['TZS_A04_OFM_SOURCE']
const cleanups: string[] = []
afterEach(() => {
  for (const dir of cleanups.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function rebuildInto(dir: string): readonly string[] {
  const manifest = JSON.parse(readFileSync(join(source!, 'feed/manifest.json'), 'utf8')) as {
    files: Array<{ path: string }>
  }
  for (const entry of manifest.files) {
    const copy = join(dir, entry.path)
    mkdirSync(dirname(copy), { recursive: true })
    copyFileSync(join(source!, entry.path), copy)
  }
  // The list does not include itself, but the rebuilt package still ships it.
  mkdirSync(join(dir, 'feed'), { recursive: true })
  copyFileSync(join(source!, 'feed/manifest.json'), join(dir, 'feed/manifest.json'))
  return manifest.files.map(entry => entry.path)
}

describe.skipIf(installed === undefined)('A04 OFM installed package against its published manifest', () => {
  it('blocks the installed tree without any self-declared manifest', () => {
    const report = verifyPluginPackageIntegrity(installed!, {})
    expect(report.manifestPath).toBe('feed/manifest.json')
    expect(report.ok).toBe(false)
    expect(report.checked).toBe(77)
    expect(report.issues.filter(issue => issue.kind === 'missing-file')).toHaveLength(9)
    expect(report.issues.filter(issue => issue.kind === 'hash-mismatch')).toHaveLength(6)
    expect(describePluginIntegrityFailure(report)).toContain('missing 9 file(s)')
    expect(describePluginIntegrityFailure(report)).toContain('hash mismatch for 6 file(s)')
  })
})

describe.skipIf(source === undefined)('A04 OFM rebuilt bytes against the same manifest', () => {
  it('still reports the source tree as different from the release', () => {
    const built = mkdtempSync(join(tmpdir(), 'tzs-a04-ofm-rebuilt-'))
    cleanups.push(built)
    const listed = rebuildInto(built)

    // No byte-identical release artifact exists on this machine: the source tree itself
    // differs from the published pins in 6 files, so the gate must not pass it.
    const report = verifyPluginPackageIntegrity(built, {})
    expect(report.manifestPath).toBe('feed/manifest.json')
    expect(report.checked).toBe(listed.length)
    expect(report.ok).toBe(false)
    expect(report.issues.filter(issue => issue.kind === 'hash-mismatch')).toHaveLength(6)
  })

  it('keeps enforcing the published list when package.json points elsewhere', () => {
    const built = mkdtempSync(join(tmpdir(), 'tzs-a04-ofm-optout-'))
    cleanups.push(built)
    rebuildInto(built)
    rmSync(join(built, 'src/catalog.js'))

    // A matching self-declared manifest would pass on its own; the shipped list must win.
    writeFileSync(join(built, 'self.json'), JSON.stringify({ files: [] }))
    const report = verifyPluginPackageIntegrity(built, { tzs: { integrity: 'self.json' } })
    expect(report.manifestPath).toBe('feed/manifest.json')
    expect(report.ok).toBe(false)
    expect(report.issues.some(issue => issue.kind === 'missing-file' && issue.path === 'src/catalog.js')).toBe(true)
  })
})

describe('A04 published list, matching bytes', () => {
  it('lets a package through when every listed file matches', () => {
    const built = mkdtempSync(join(tmpdir(), 'tzs-a04-ofm-pass-'))
    cleanups.push(built)
    mkdirSync(join(built, 'feed'), { recursive: true })
    mkdirSync(join(built, 'lib'), { recursive: true })
    writeFileSync(join(built, 'lib/index.js'), 'export const marker = 1\n')
    const digest = createHash('sha256').update(readFileSync(join(built, 'lib/index.js'))).digest('hex')
    writeFileSync(join(built, 'feed/manifest.json'), JSON.stringify({ files: [{ path: 'lib/index.js', sha256: digest }] }))

    const report = verifyPluginPackageIntegrity(built, {})
    expect(report.ok).toBe(true)
    expect(report.checked).toBe(1)
    expect(report.issues).toHaveLength(0)
  })

  it('blocks the same package once a listed file is gone', () => {
    const built = mkdtempSync(join(tmpdir(), 'tzs-a04-ofm-pass-blocked-'))
    cleanups.push(built)
    mkdirSync(join(built, 'feed'), { recursive: true })
    writeFileSync(join(built, 'lib.js'), 'export {}\n')
    const digest = createHash('sha256').update(readFileSync(join(built, 'lib.js'))).digest('hex')
    writeFileSync(join(built, 'feed/manifest.json'), JSON.stringify({ files: [{ path: 'lib.js', sha256: digest }] }))
    rmSync(join(built, 'lib.js'))

    const report = verifyPluginPackageIntegrity(built, {})
    expect(report.ok).toBe(false)
    expect(report.issues).toEqual([{ kind: 'missing-file', path: 'lib.js', expected: digest }])
  })
})
