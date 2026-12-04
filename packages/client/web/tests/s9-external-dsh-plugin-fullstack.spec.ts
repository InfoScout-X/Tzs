import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@tzs/cordis'
import {
  createClientModuleLoader,
  mountExternalPluginClient,
  TzsLocaleService,
  TzsSlotService,
} from '../src/index.ts'

const DESKTOP_HOST_ENTRY = process.env.TZS_QA_PACKAGED_HOST_ENTRY ?? resolve(import.meta.dirname, '../../../../apps/desktop-host/lib/index.js')
const OFM_PLUGIN_DIR = process.env.TZS_S9_OFM_PLUGIN_DIR
const BILI_PLUGIN_DIR = process.env.TZS_S9_BILI_PLUGIN_DIR
const REQUIRE_REAL_PLUGINS = process.env.TZS_S9_REQUIRE_REAL_PLUGINS === '1'

function requirePluginArtifact(dir: string | undefined, variable: string, entry: string): string {
  if (dir === undefined || dir.trim() === '') throw new Error(variable + ' must point to the explicit plugin artifact')
  const root = resolve(dir)
  if (!existsSync(join(root, entry))) throw new Error(variable + ': required plugin artifact is missing: ' + entry)
  return root
}

async function launchHost(
  stateDir: string,
  extraEnv: Readonly<Record<string, string>> = {},
): Promise<{
  child: ChildProcess
  origin: string
  token: string
  stop: () => Promise<void>
}> {
  const secret = randomBytes(16).toString('hex')
  const webDist = resolve(stateDir, '../web-dist')
  mkdirSync(webDist, { recursive: true })
  writeFileSync(join(webDist, 'index.html'), '<html><head></head><body></body></html>')
  const child = spawn(
    process.execPath,
    [
      DESKTOP_HOST_ENTRY,
      '--state-dir',
      stateDir,
      '--web-dist',
      webDist,
      '--port',
      '0',
      '--version',
      '0.1.0',
      '--build',
      's9-test',
      `--tzs-secret=${secret}`,
    ],
    {
      env: { ...process.env, ...extraEnv },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      windowsHide: true,
    },
  )
  const stderr: string[] = []
  child.stderr?.on('data', (d: Buffer) => stderr.push(d.toString('utf8')))

  const conn = await new Promise<{ origin: string; token: string }>((res, rej) => {
    const timer = setTimeout(() => rej(new Error(`Host timeout: ${stderr.join('')}`)), 15_000)
    child.on('message', (msg: unknown) => {
      if (typeof msg !== 'object' || msg === null) return
      const m = msg as { type?: string; url?: string; token?: string }
      if (m.type === 'starting') child.send({ type: 'secret', secret })
      if (m.type === 'url' && m.url && m.token) {
        clearTimeout(timer)
        res({ origin: m.url, token: m.token })
      }
    })
    child.once('exit', (code) => {
      clearTimeout(timer)
      rej(new Error(`Host exited early (${String(code)}): ${stderr.join('')}`))
    })
  })

  return {
    child,
    origin: conn.origin,
    token: conn.token,
    stop: async () => {
      if (child.exitCode !== null) return
      await new Promise<void>((res) => {
        const t = setTimeout(() => {
          child.kill()
          res()
        }, 5_000)
        child.once('exit', () => {
          clearTimeout(t)
          res()
        })
        if (child.connected) child.send({ type: 'shutdown' })
        else child.kill('SIGTERM')
      })
    },
  }
}

async function withDomGlobals<T>(
  loader: ReturnType<typeof createClientModuleLoader>,
  fn: () => Promise<T> | T,
): Promise<T> {
  const g = globalThis as Record<string, unknown>
  const prevWindow = g['window']
  const prevDoc = g['document']
  const prevLoader = g['__ModuleLoader__']

  const dummyElement = () => ({
    setAttribute: () => {},
    remove: () => {},
    textContent: '',
  })
  g['window'] = g
  g['__ModuleLoader__'] = loader
  g['document'] = {
    documentElement: { lang: 'zh-Hans' },
    head: { appendChild: () => {} },
    createElement: () => dummyElement(),
  }
  try {
    return await fn()
  } finally {
    if (prevWindow === undefined) delete g['window']
    else g['window'] = prevWindow
    if (prevDoc === undefined) delete g['document']
    else g['document'] = prevDoc
    if (prevLoader === undefined) delete g['__ModuleLoader__']
    else g['__ModuleLoader__'] = prevLoader
  }
}

describe('Slice S9: External DSH Plugin Host + Client Full-Stack Loader (Golden Sample L2)', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.()
    }
  })

  it('loads external DSH Host+Client plugin with @deepseek-ai/cordis alias, mounts routes + client slots, and unloads cleanly on toggle', async () => {
    const root = mkdtempSync(join(tmpdir(), 'tzs-s9-fullstack-'))
    const stateDir = join(root, 'state')
    const pluginDir = join(root, 'demo-ext')
    mkdirSync(stateDir, { recursive: true })
    mkdirSync(pluginDir, { recursive: true })
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))

    writeFileSync(
      join(pluginDir, 'package.json'),
      JSON.stringify({
        name: 'demo-ext-plugin',
        version: '1.0.0',
        type: 'module',
        exports: {
          '.': './index.js',
          './client': './client.js',
        },
      }),
      'utf8',
    )
    writeFileSync(
      join(pluginDir, 'index.js'),
      `
import { Service } from '@deepseek-ai/cordis'
export const name = 'demo-ext-plugin'
export const inject = ['webServer', 'llm']
export function apply(ctx) {
  const off = ctx.webServer.register({
    kind: 'prefix',
    path: '/api/demo-ext',
    auth: 'anonymous',
    handler(req, res) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, serviceClass: typeof Service, hasLlm: Boolean(ctx.llm) }))
    },
  })
  ctx.effect(() => off)
}
      `.trim(),
      'utf8',
    )
    writeFileSync(
      join(pluginDir, 'client.js'),
      `
window.__ModuleLoader__.load({
  id: 'demo-ext-client',
  factory: (require) => {
    const React = require('react')
    return {
      name: 'demo-ext-client',
      inject: ['slots', 'locale'],
      apply(ctx) {
        const t = ctx.locale.bind('demo.ext')
        ctx.effect(() => ctx.locale.register('demo.ext', { zh: { nav: '演示插件' }, en: { nav: 'Demo Ext' } }))
        ctx.slots.inject('settings.section', () =>
          ctx.slots.register({ name: 'settings.section', id: 'demo-ext-slot', label: () => t('nav') }, () =>
            React.createElement('div', null, t('nav')),
          ),
        )
      },
    }
  },
})
      `.trim(),
      'utf8',
    )

    const host = await launchHost(stateDir)
    cleanups.push(host.stop)
    const headers = {
      'x-tzs-request': '1',
      authorization: `Bearer ${host.token}`,
      'content-type': 'application/json',
    }

    const regRes = await fetch(`${host.origin}/api/v1/plugins/register-local`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ path: pluginDir }),
    })
    expect(regRes.status).toBe(201)
    const reg = (await regRes.json()) as {
      id: string
      hostLoaded: boolean
      state: string
      routes?: string[]
      clientUrl?: string
    }
    expect(reg.id).toBe('demo-ext-plugin')
    expect(reg.hostLoaded).toBe(true)
    expect(reg.state).toBe('client_mounting')
    expect(reg.routes).toContain('/api/demo-ext')

    // Host HTTP route serves 200 immediately after registration
    const pingRes = await fetch(`${host.origin}/api/demo-ext/ping`)
    expect(pingRes.status).toBe(200)
    const pingBody = (await pingRes.json()) as { ok: boolean; serviceClass: string; hasLlm: boolean }
    expect(pingBody).toEqual({ ok: true, serviceClass: 'function', hasLlm: true })

    // Fetch & mount Client bundle onto Cordis slots, reporting active back to Host
    const bundleRes = await fetch(`${host.origin}${reg.clientUrl!}`)
    expect(bundleRes.status).toBe(200)
    const bundleText = await bundleRes.text()
    const loader = createClientModuleLoader()
    const ctx = new Context()
    ctx.plugin(TzsSlotService)
    ctx.plugin(TzsLocaleService)
    cleanups.push(() => ctx.fiber.dispose())

    const mounted = await withDomGlobals(loader, () =>
      mountExternalPluginClient({
        id: reg.id,
        scriptText: bundleText,
        loader,
        ctx,
        reportStatus: async (id, ok, error) => {
          const res = await fetch(`${host.origin}/api/v1/plugins/client-status`, {
            method: 'POST',
            headers,
            body: JSON.stringify({ id, ok, ...(error === undefined ? {} : { error }) }),
          })
          expect(res.status).toBe(200)
        },
      }),
    )

    expect(ctx.slots.listEntries('settings.section').map(e => e.id)).toContain('demo-ext-slot')
    const listAfterMount = (await (
      await fetch(`${host.origin}/api/v1/plugins`, { headers })
    ).json()) as { items: Array<{ id: string; state?: string }> }
    expect(listAfterMount.items.find(i => i.id === reg.id)?.state).toBe('active')

    // Toggle plugin disabled -> BOTH Host route and Client bundle immediately return 404
    const toggleOff = await fetch(`${host.origin}/api/v1/plugins/toggle`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ id: reg.id, enabled: false }),
    })
    expect(toggleOff.status).toBe(200)
    const toggled = (await toggleOff.json()) as { enabled: boolean; state?: string; hostLoaded?: boolean }
    expect(toggled.enabled).toBe(false)
    expect(toggled.state).toBe('disabled')
    expect(toggled.hostLoaded).toBe(false)

    await mounted.dispose()
    expect(ctx.slots.listEntries('settings.section').map(e => e.id)).not.toContain('demo-ext-slot')
    expect((await fetch(`${host.origin}/api/demo-ext/ping`)).status).toBe(404)
    expect((await fetch(`${host.origin}${reg.clientUrl!}`)).status).toBe(404)
  })

  it('returns 422 plugin-host-load-failed and rolls back partial routes when Host entry throws', async () => {
    const root = mkdtempSync(join(tmpdir(), 'tzs-s9-hostfail-'))
    const stateDir = join(root, 'state')
    const pluginDir = join(root, 'broken-host')
    mkdirSync(stateDir, { recursive: true })
    mkdirSync(pluginDir, { recursive: true })
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))

    writeFileSync(
      join(pluginDir, 'package.json'),
      JSON.stringify({ name: 'broken-host-plugin', version: '1.0.0', type: 'module', main: './index.js' }),
      'utf8',
    )
    writeFileSync(
      join(pluginDir, 'index.js'),
      `
export const inject = ['webServer']
export function apply(ctx) {
  const off = ctx.webServer.register({
    kind: 'prefix',
    path: '/api/broken-partial',
    handler(_req, res) {
      res.writeHead(200)
      res.end('should-never-survive')
    },
  })
  ctx.effect(() => off)
  throw new Error('intentional host apply boom')
}
      `.trim(),
      'utf8',
    )

    const host = await launchHost(stateDir)
    cleanups.push(host.stop)
    const headers = {
      'x-tzs-request': '1',
      authorization: `Bearer ${host.token}`,
      'content-type': 'application/json',
    }

    const res = await fetch(`${host.origin}/api/v1/plugins/register-local`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ path: pluginDir }),
    })
    expect(res.status).toBe(422)
    const envelope = (await res.json()) as { error: { code: string; message: string } }
    expect(envelope.error.code).toBe('plugin-host-load-failed')
    expect((await fetch(`${host.origin}/api/broken-partial/test`)).status).toBe(404)
  })

  it('rolls back Host fiber and routes automatically when Client bundle fails to mount', async () => {
    const root = mkdtempSync(join(tmpdir(), 'tzs-s9-rollback-'))
    const stateDir = join(root, 'state')
    const pluginDir = join(root, 'rollback-plugin')
    mkdirSync(stateDir, { recursive: true })
    mkdirSync(pluginDir, { recursive: true })
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))

    writeFileSync(
      join(pluginDir, 'package.json'),
      JSON.stringify({
        name: 'rollback-ext-plugin',
        version: '1.0.0',
        type: 'module',
        exports: { '.': './index.js', './client': './client.js' },
      }),
      'utf8',
    )
    writeFileSync(
      join(pluginDir, 'index.js'),
      `
export const inject = ['webServer']
export function apply(ctx) {
  const off = ctx.webServer.register({
    kind: 'prefix',
    path: '/api/rollback-ext',
    auth: 'anonymous',
    handler(_req, res) {
      res.writeHead(200)
      res.end('alive')
    },
  })
  ctx.effect(() => off)
}
      `.trim(),
      'utf8',
    )
    writeFileSync(
      join(pluginDir, 'client.js'),
      `
window.__ModuleLoader__.load({
  id: 'rollback-ext-client',
  factory: () => ({
    name: 'rollback-ext-client',
    apply() {
      throw new Error('intentional client mount boom')
    },
  }),
})
      `.trim(),
      'utf8',
    )

    const host = await launchHost(stateDir)
    cleanups.push(host.stop)
    const headers = {
      'x-tzs-request': '1',
      authorization: `Bearer ${host.token}`,
      'content-type': 'application/json',
    }

    const regRes = await fetch(`${host.origin}/api/v1/plugins/register-local`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ path: pluginDir }),
    })
    expect(regRes.status).toBe(201)
    const reg = (await regRes.json()) as { id: string; clientUrl: string }
    expect((await fetch(`${host.origin}/api/rollback-ext/ping`)).status).toBe(200)

    const bundleRes = await fetch(`${host.origin}${reg.clientUrl}`)
    expect(bundleRes.status).toBe(200)
    const bundleText = await bundleRes.text()
    const loader = createClientModuleLoader()
    const ctx = new Context()
    ctx.plugin(TzsSlotService)
    ctx.plugin(TzsLocaleService)
    cleanups.push(() => ctx.fiber.dispose())

    await expect(
      withDomGlobals(loader, () =>
        mountExternalPluginClient({
          id: reg.id,
          scriptText: bundleText,
          loader,
          ctx,
          reportStatus: async (id, ok, error) => {
            await fetch(`${host.origin}/api/v1/plugins/client-status`, {
              method: 'POST',
              headers,
              body: JSON.stringify({ id, ok, ...(error === undefined ? {} : { error }) }),
            })
          },
        }),
      ),
    ).rejects.toThrow(/intentional client mount boom/)

    // Host fiber + routes + client bundle must ALL be rolled back
    expect((await fetch(`${host.origin}/api/rollback-ext/ping`)).status).toBe(404)
    expect((await fetch(`${host.origin}${reg.clientUrl}`)).status).toBe(404)
    const listAfterRollback = (await (
      await fetch(`${host.origin}/api/v1/plugins`, { headers })
    ).json()) as { items: Array<{ id: string; state?: string; hostLoaded?: boolean; enabled: boolean }> }
    const entry = listAfterRollback.items.find(i => i.id === reg.id)
    expect(entry?.state).toBe('failed')
    expect(entry?.hostLoaded).toBe(false)
    expect(entry?.enabled).toBe(false)
  })

  it.skipIf(!REQUIRE_REAL_PLUGINS && OFM_PLUGIN_DIR === undefined)(
    'Golden Sample L2a: activates real external dsh-our-free-model Host + Client full-stack and unloads cleanly',
    { timeout: 30_000 },
    async () => {
      const pluginDir = requirePluginArtifact(OFM_PLUGIN_DIR, 'TZS_S9_OFM_PLUGIN_DIR', 'index.js')

      const root = mkdtempSync(join(tmpdir(), 'tzs-s9-ofm-l2-'))
      const stateDir = join(root, 'state')
      mkdirSync(stateDir, { recursive: true })
      cleanups.push(() => rmSync(root, { recursive: true, force: true }))

      const host = await launchHost(stateDir)
      cleanups.push(host.stop)
      const headers = {
        'x-tzs-request': '1',
        authorization: `Bearer ${host.token}`,
        'content-type': 'application/json',
      }

      const regRes = await fetch(`${host.origin}/api/v1/plugins/register-local`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ path: pluginDir }),
      })
      expect(regRes.status).toBe(201)
      const reg = (await regRes.json()) as {
        id: string
        hostLoaded?: boolean
        hasClientUi: boolean
        clientUrl?: string
        routes?: string[]
        generation?: string
      }
      expect(reg.id).toBe('dsh-our-free-model')
      expect(reg.hostLoaded).toBe(true)
      expect(reg.hasClientUi).toBe(true)
      expect(reg.routes).toContain('/api/our-free-model')

      // Live Host HTTP route contributed by dsh-our-free-model responds 200
      const summaryRes = await fetch(`${host.origin}/api/our-free-model/summary`)
      expect(summaryRes.status).toBe(200)
      const summaryBody = (await summaryRes.json()) as Record<string, unknown>
      expect(summaryBody).toBeTypeOf('object')

      // Mount real client.js into Cordis UI slots
      const bundleRes = await fetch(`${host.origin}${reg.clientUrl!}`)
      expect(bundleRes.status).toBe(200)
      const scriptText = await bundleRes.text()
      const loader = createClientModuleLoader()
      const ctx = new Context()
      ctx.plugin(TzsSlotService)
      ctx.plugin(TzsLocaleService)
      cleanups.push(() => ctx.fiber.dispose())

      const mounted = await withDomGlobals(loader, () =>
        mountExternalPluginClient({
          id: reg.id,
          scriptText,
          loader,
          ctx,
          reportStatus: async (id, ok, error) => {
            const response = await fetch(`${host.origin}/api/v1/plugins/client-status`, {
              method: 'POST',
              headers,
              body: JSON.stringify({ id, ok, error, generation: reg.generation }),
            })
            expect(response.status).toBe(200)
          },
        }),
      )
      expect(ctx.slots.listEntries('settings.section').map(e => e.id)).toContain('our-free-model')

      // Toggle off -> unloads Host routes + /modules/dsh-our-free-model/client.js + client slot
      const offRes = await fetch(`${host.origin}/api/v1/plugins/toggle`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ id: reg.id, enabled: false }),
      })
      expect(offRes.status).toBe(200)
      await mounted.dispose()
      expect(ctx.slots.listEntries('settings.section').map(e => e.id)).not.toContain('our-free-model')
      expect((await fetch(`${host.origin}/api/our-free-model/summary`)).status).toBe(404)
      expect((await fetch(`${host.origin}${reg.clientUrl!}`)).status).toBe(404)
    },
  )

  it.skipIf(!REQUIRE_REAL_PLUGINS && BILI_PLUGIN_DIR === undefined)(
    'Golden Sample L2b: activates real external billion-context Host + Client full-stack and unloads cleanly',
    { timeout: 30_000 },
    async () => {
      const pluginDir = requirePluginArtifact(BILI_PLUGIN_DIR, 'TZS_S9_BILI_PLUGIN_DIR', 'dist/agent/dsh-native.js')

      const root = mkdtempSync(join(tmpdir(), 'tzs-s9-bili-l2-'))
      const stateDir = join(root, 'state')
      mkdirSync(stateDir, { recursive: true })
      cleanups.push(() => rmSync(root, { recursive: true, force: true }))

      const host = await launchHost(stateDir, { NODE_TEST_CONTEXT: '1' })
      cleanups.push(host.stop)
      const headers = {
        'x-tzs-request': '1',
        authorization: `Bearer ${host.token}`,
        'content-type': 'application/json',
      }

      const regRes = await fetch(`${host.origin}/api/v1/plugins/register-local`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ path: pluginDir }),
      })
      expect(regRes.status).toBe(201)
      const reg = (await regRes.json()) as {
        id: string
        hostLoaded?: boolean
        hasClientUi: boolean
        clientUrl?: string
        routes?: string[]
        generation?: string
      }
      expect(reg.id).toBe('billion-context')
      expect(reg.hostLoaded).toBe(true)
      expect(reg.hasClientUi).toBe(true)
      expect(reg.clientUrl).toBe('/modules/billion-context/client.js')
      expect(reg.routes).toContain('/bili/origin')

      // Live Host HTTP route contributed by billion-context responds 200
      const originRes = await fetch(`${host.origin}/bili/origin`)
      expect(originRes.status).toBe(200)
      const originJson = (await originRes.json()) as Record<string, unknown>
      expect('origin' in originJson).toBe(true)

      // Mount real dist/agent/dsh-native-client.js into Cordis UI slots
      const bundleRes = await fetch(`${host.origin}${reg.clientUrl!}`)
      expect(bundleRes.status).toBe(200)
      const scriptText = await bundleRes.text()
      const loader = createClientModuleLoader()
      const ctx = new Context()
      ctx.plugin(TzsSlotService)
      ctx.plugin(TzsLocaleService)
      cleanups.push(() => ctx.fiber.dispose())

      const mounted = await withDomGlobals(loader, () =>
        mountExternalPluginClient({
          id: reg.id,
          scriptText,
          loader,
          ctx,
          reportStatus: async (id, ok, error) => {
            const response = await fetch(`${host.origin}/api/v1/plugins/client-status`, {
              method: 'POST',
              headers,
              body: JSON.stringify({ id, ok, error, generation: reg.generation }),
            })
            expect(response.status).toBe(200)
          },
        }),
      )
      expect(ctx.slots.listEntries('settings.section').map(e => e.id)).toContain('bili')
      expect(ctx.slots.listEntries('conversation.view').map(e => e.id)).toContain('bili-context')

      // Toggle off -> unloads Host routes + /modules/billion-context/client.js + client slots
      const offRes = await fetch(`${host.origin}/api/v1/plugins/toggle`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ id: reg.id, enabled: false }),
      })
      expect(offRes.status).toBe(200)
      await mounted.dispose()
      expect(ctx.slots.listEntries('settings.section').map(e => e.id)).not.toContain('bili')
      expect((await fetch(`${host.origin}/bili/origin`)).status).toBe(404)
      expect((await fetch(`${host.origin}${reg.clientUrl!}`)).status).toBe(404)
    },
  )
})
