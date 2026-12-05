/**
 * 复用形态: F4 | 来源: packages/platform/compat/tests/plugin-integrity.spec.ts
 *
 * 用 OFM 安装件**自己的签名清单**作为 pin，验证完整性门禁会拒绝这份安装件。
 * 只读安装件：镜像目录用符号链接指向原文件，`tzs.integrity.json` 与 package.json
 * 写在临时目录，官方清单不被改写。
 *
 * 由 TZS_A04_OFM_INSTALLED 守护；结果记录在 feasibility-study/a04/README.md。
 */
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { describePluginIntegrityFailure, verifyPluginPackageIntegrity } from '../src/integrity.ts'

const installed = process.env['TZS_A04_OFM_INSTALLED']
const cleanups: string[] = []
afterEach(() => {
  for (const dir of cleanups.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe.skipIf(installed === undefined)('A04 OFM installed package against its signed manifest', () => {
  it('blocks the installed tree when the official pins are the manifest', () => {
    const mirror = mkdtempSync(join(tmpdir(), 'tzs-a04-ofm-mirror-'))
    cleanups.push(mirror)
    const manifest = JSON.parse(readFileSync(join(installed!, 'feed/manifest.json'), 'utf8')) as {
      files: Array<{ path: string; sha256: string }>
    }
    for (const entry of manifest.files) {
      const target = join(installed!, entry.path)
      // A listed file that the install does not ship stays absent: that is the missing-file case.
      if (!existsSync(target)) continue
      const copy = join(mirror, entry.path)
      mkdirSync(dirname(copy), { recursive: true })
      copyFileSync(target, copy)
    }
    writeFileSync(join(mirror, 'tzs.integrity.json'), JSON.stringify({ files: manifest.files }))
    writeFileSync(join(mirror, 'package.json'), JSON.stringify({ name: 'dsh-our-free-model', version: '2.8.0', tzs: { integrity: 'tzs.integrity.json' } }))

    const report = verifyPluginPackageIntegrity(mirror, JSON.parse(readFileSync(join(mirror, 'package.json'), 'utf8')))
    expect(report.ok).toBe(false)
    expect(report.checked).toBe(manifest.files.length)
    expect(report.issues.filter(issue => issue.kind === 'missing-file')).toHaveLength(9)
    expect(report.issues.filter(issue => issue.kind === 'hash-mismatch')).toHaveLength(6)
    expect(describePluginIntegrityFailure(report)).toContain('missing 9 file(s)')
    expect(describePluginIntegrityFailure(report)).toContain('hash mismatch for 6 file(s)')
  })
})
