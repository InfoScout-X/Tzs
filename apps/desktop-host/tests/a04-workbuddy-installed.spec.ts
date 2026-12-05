/**
 * 复用形态: F4 | 来源: apps/desktop-host/tests/a04-workbuddy-regions.spec.ts
 *
 * 原安装件（不复制、不修补）的 regions 保存验证（T10）。安装树按只读对待：运行前后对
 * package.json / lib / locale / catalog 等随包文件做 路径+大小+mtime 快照并断言一致
 * （跳过 node_modules 与符号链接）。设置写入落在临时 profile 目录，不写安装树。
 * 只写 regions.cn/global 的合成目录名，不带账号、凭据、套餐或配额。
 *
 * 由 TZS_A04_WB_PLUGIN_INSTALLED 守护；实跑记录见 feasibility-study/a04/README.md。
 */
import { mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import type { Context } from '@tzs/cordis'
import { afterEach, describe, expect, it } from 'vitest'
import { DesktopPluginHost } from '../src/plugin-host.ts'

const installed = process.env['TZS_A04_WB_PLUGIN_INSTALLED']
const ID = 'dsh-connect-workbuddy'
const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

interface Settings {
  describe: () => readonly { ns: string; value: Record<string, unknown> }[]
}

/** Path/size/mtime of shipped files, skipping node_modules and symlinked directories. */
function inventory(root: string): string[] {
  const rows: string[] = []
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules') continue
      const path = join(dir, entry.name)
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) { walk(path); continue }
      if (!entry.isFile()) continue
      const stat = statSync(path)
      rows.push(`${relative(root, path)}|${String(stat.size)}|${String(stat.mtimeMs)}`)
    }
  }
  walk(root)
  return rows.sort()
}

async function boot(): Promise<{ host: DesktopPluginHost; settings: Settings }> {
  const dir = mkdtempSync(join(tmpdir(), 'tzs-a04-wb-installed-'))
  const host = new DesktopPluginHost(dir)
  cleanups.push(() => host.dispose())
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  await host.load(installed!, { approved: true })
  const ctx = (host as unknown as { ctx: Context | undefined }).ctx
  expect(ctx).toBeDefined()
  const settings = ctx!.get('settings') as Settings | undefined
  expect(settings).toBeDefined()
  return { host, settings: settings! }
}

async function serve(host: DesktopPluginHost): Promise<string> {
  const server: Server = createServer((req, res) => {
    void host.handleHttp(req, res).then((handled) => {
      if (!handled && !res.writableEnded) {
        res.writeHead(404, { 'content-type': 'text/plain' })
        res.end('Not Found')
      }
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  cleanups.push(() => new Promise<void>(resolve => {
    server.closeAllConnections()
    server.close(() => { resolve() })
  }))
  return `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`
}

describe.skipIf(installed === undefined)('A04 installed WorkBuddy without repairs', () => {
  it('saves regions through the untouched install and survives a restart', async () => {
    const before = inventory(installed!)

    const first = await boot()
    expect(first.settings.describe().some(row => String(row.ns).includes('workbuddy'))).toBe(true)
    const origin = await serve(first.host)

    const cn = { enabled: false, directory: 'synthetic-installed-cn' }
    const global = { enabled: false, directory: 'synthetic-installed-global' }
    const response = await fetch(`${origin}/plugins/${ID}/__save`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ field: 'regions', value: { cn, global } }),
    })
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ ok: true })

    const live = first.settings.describe().find(row => String(row.ns).includes('workbuddy'))
    expect(live?.value['regions']).toMatchObject({ cn, global })

    // Restart on the same temp profile: the value must come back from storage.
    const profileDir = (first.host as unknown as { stateDir: string }).stateDir
    await first.host.dispose()
    const second = new DesktopPluginHost(profileDir)
    cleanups.push(() => second.dispose())
    await second.load(installed!, { approved: true })
    const ctx = (second as unknown as { ctx: Context | undefined }).ctx!
    const settings = ctx.get('settings') as Settings
    expect(settings.describe().find(row => String(row.ns).includes('workbuddy'))?.value['regions'])
      .toMatchObject({ cn, global })

    expect(inventory(installed!)).toEqual(before)
  }, 180_000)
})
