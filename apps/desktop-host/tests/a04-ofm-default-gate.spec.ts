/**
 * 复用形态: F4 | 来源: apps/desktop-host/tests/a04-workbuddy-installed.spec.ts
 *
 * 默认门禁：真实安装的 OFM 在 `DesktopPluginHost.load` 就被拒绝，不需要安装件声明
 * `tzs.integrity`，也不改写它的 `feed/manifest.json`。只读安装件，状态目录用临时目录。
 *
 * 由 TZS_A04_OFM_PLUGIN 守护；结论见 feasibility-study/a04/README.md。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { DesktopPluginHost } from '../src/plugin-host.ts'

const installed = process.env['TZS_A04_OFM_PLUGIN']
const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

it.skipIf(installed === undefined)('refuses the installed OFM before it mounts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tzs-a04-ofm-gate-'))
  const host = new DesktopPluginHost(dir)
  cleanups.push(() => host.dispose())
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))

  const failure = await host.load(installed!, { approved: true }).then(
    () => undefined,
    (error: unknown) => error as { code?: string; message?: string; details?: unknown },
  )
  expect(failure?.code).toBe('PLUGIN_INTEGRITY_MISMATCH')
  expect(failure?.message).toContain('missing 9 file(s)')
  expect(failure?.message).toContain('hash mismatch for 6 file(s)')
  expect(failure?.message).toContain('feed/manifest.json')

  const record = host.listStatuses().find(row => row.id.startsWith('dsh-our-free-model'))
  expect(record?.state).toBe('failed')
  expect(record?.hostLoaded).toBe(false)
  expect(record?.integrity?.ok).toBe(false)
  expect(record?.integrity?.checked).toBe(77)
}, 120_000)
