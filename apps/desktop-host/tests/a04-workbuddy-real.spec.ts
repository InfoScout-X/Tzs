/**
 * 复用形态: F4 | 来源: apps/desktop-host/tests/a04-workbuddy-regions.spec.ts
 *
 * 真实 WorkBuddy 包的 regions 保存验证（T10）。安装件先整包复制到临时目录：
 * 插件可能写自己的 catalog 文件，安装树必须保持只读。只写 regions.cn/global，
 * 不带任何真实账号、凭据、套餐或配额数据。
 *
 * 由 TZS_A04_WB_PLUGIN 环境变量守护；实跑记录见 feasibility-study/a04/README.md。
 */
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import type { Context } from '@tzs/cordis'
import { afterEach, describe, expect, it } from 'vitest'
import { DesktopPluginHost } from '../src/plugin-host.ts'

const source = process.env['TZS_A04_WB_PLUGIN']
const existing = process.env['TZS_A04_WB_DIR']
const ID = 'dsh-connect-workbuddy'
const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

interface Settings {
  describe: () => readonly { ns: string; value: Record<string, unknown> }[]
}

/** Recreate the pnpm public-hoist links the shipped tree omits (copy only). */
function healHoistedLinks(pluginDir: string): number {
  const modules = join(pluginDir, 'node_modules')
  const store = join(modules, '.pnpm')
  if (!existsSync(store)) return 0
  let linked = 0
  for (const entry of readdirSync(store)) {
    const at = entry.lastIndexOf('@')
    if (at <= 0) continue
    const name = entry.slice(0, at).replace('+', '/')
    const target = join(store, entry, 'node_modules', name)
    const link = join(modules, name)
    if (!existsSync(target) || existsSync(link)) continue
    mkdirSync(dirname(link), { recursive: true })
    symlinkSync(target, link, 'junction')
    linked += 1
  }
  return linked
}

async function boot(dir: string): Promise<{ host: DesktopPluginHost; settings: Settings }> {
  const host = new DesktopPluginHost(dir)
  cleanups.push(() => host.dispose())
  const pluginDir = existing ?? join(dir, 'plugin', basename(source!))
  if (existing === undefined) cpSync(source!, pluginDir, { recursive: true })
  healHoistedLinks(pluginDir)
  await host.load(pluginDir, { approved: true })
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

describe.skipIf(source === undefined)('A04 real WorkBuddy regions save', () => {
  it('saves a synthetic regions map through the real plugin and survives a restart', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tzs-a04-wb-real-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))

    const first = await boot(dir)
    expect(first.settings.describe().some(row => String(row.ns).includes('workbuddy'))).toBe(true)
    const origin = await serve(first.host)

    const cn = { enabled: false, directory: 'synthetic-real-cn' }
    const global = { enabled: false, directory: 'synthetic-real-global' }
    const response = await fetch(`${origin}/plugins/${ID}/__save`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ field: 'regions', value: { cn, global } }),
    })
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ ok: true })

    const live = first.settings.describe().find(row => String(row.ns).includes('workbuddy'))
    expect(live?.value['regions']).toMatchObject({ cn, global })

    await first.host.dispose()
    const second = await boot(dir)
    const reopened = second.settings.describe().find(row => String(row.ns).includes('workbuddy'))
    expect(reopened?.value['regions']).toMatchObject({ cn, global })
  }, 180_000)
})
