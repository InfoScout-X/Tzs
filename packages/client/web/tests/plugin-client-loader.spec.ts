import { spawn, type ChildProcess } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Context } from '@tzs/cordis'
import { afterEach, describe, expect, it } from 'vitest'
import { createClientModuleLoader, TzsLocaleService, TzsSlotService } from '../src/index.ts'

const DESKTOP_HOST_ENTRY = resolve(import.meta.dirname, '../../../../apps/desktop-host/lib/index.js')
// The real package is operator-supplied; no machine-specific directory is probed.
const externalOfmDir = process.env['TZS_TEST_OFM_PLUGIN_DIR']
const externalOfmManifestSha256 = process.env['TZS_TEST_OFM_MANIFEST_SHA256']
const sha256 = (value: Buffer): string => createHash('sha256').update(value).digest('hex')

async function launchHost(stateDir: string): Promise<{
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
      'test',
      `--tzs-secret=${secret}`,
    ],
    {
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

describe('Slice 7 DSH external client.js loader & host plugin registry', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.()
    }
  })

  it.each(['intact', 'altered'] as const)('checks the published manifest for a synthetic %s DSH bundle before loading', async (fixture) => {
    const root = mkdtempSync(join(tmpdir(), 'tzs-s7-'))
    const stateDir = join(root, 'state')
    const pluginDir = join(root, 'my-sample-plugin')
    mkdirSync(stateDir, { recursive: true })
    mkdirSync(pluginDir, { recursive: true })
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))

    writeFileSync(
      join(pluginDir, 'package.json'),
      JSON.stringify({
        name: 'my-sample-plugin',
        version: '1.2.3',
        description: 'Sample external DSH plugin UI',
      }),
      'utf8',
    )
    writeFileSync(
      join(pluginDir, 'client.js'),
      `
window.__ModuleLoader__.load({
  id: 'my-sample-plugin-mod',
  factory: (require) => {
    const React = require('react')
    return {
      name: 'my-sample-plugin',
      inject: ['slots', 'locale'],
      apply(ctx) {
        const t = ctx.locale.bind('settings.sample')
        ctx.effect(() => ctx.locale.register('settings.sample', { zh: { nav: '外部示例插件' }, en: { nav: 'Sample Plugin' } }))
        ctx.slots.inject('settings.section', () =>
          ctx.slots.register({ name: 'settings.section', id: 'sample-ext', label: () => t('nav') }, () =>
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

    const feed = join(pluginDir, 'feed')
    const client = join(pluginDir, 'client.js')
    mkdirSync(feed)
    writeFileSync(join(feed, 'manifest.json'), JSON.stringify({ files: [
      { path: 'package.json', sha256: sha256(readFileSync(join(pluginDir, 'package.json'))) },
      { path: 'client.js', sha256: sha256(readFileSync(client)) },
    ] }))
    if (fixture === 'altered') writeFileSync(client, '\n/* different bytes */', { flag: 'a' })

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
    if (fixture === 'altered') {
      expect(regRes.status).toBe(422)
      expect(await regRes.text()).toContain('PLUGIN_INTEGRITY_MISMATCH')
      expect((await fetch(host.origin + '/modules/my-sample-plugin/client.js')).status).toBe(404)
      return
    }
    expect(regRes.status).toBe(201)
    const registered = (await regRes.json()) as { id: string; enabled: boolean; hasClientUi: boolean; clientUrl?: string }
    expect(registered.id).toBe('my-sample-plugin')
    expect(registered.enabled).toBe(true)
    expect(registered.hasClientUi).toBe(true)
    expect(registered.clientUrl).toBe('/modules/my-sample-plugin/client.js')

    const bundleRes = await fetch(`${host.origin}${registered.clientUrl!}`)
    expect(bundleRes.status).toBe(200)
    const scriptText = await bundleRes.text()

    const loader = createClientModuleLoader()
    const ctx = new Context()
    ctx.plugin(TzsSlotService)
    ctx.plugin(TzsLocaleService)

    await withDomGlobals(loader, async () => {
      const before = new Set(loader.loadedIds())
      new Function(scriptText)()
      const added = loader.loadedIds().filter((id) => !before.has(id))
      expect(added).toContain('my-sample-plugin-mod')

      const mod = loader.require('my-sample-plugin-mod')
      const fork = ctx.plugin(mod as unknown as Parameters<Context['plugin']>[0])
      await new Promise<void>((r) => setTimeout(r, 20))

      expect(ctx.slots.listEntries('settings.section').map((e) => e.id)).toContain('sample-ext')
      await fork.dispose()
      expect(ctx.slots.listEntries('settings.section').map((e) => e.id)).not.toContain('sample-ext')
    })

    // Toggle plugin disabled -> /modules/my-sample-plugin/client.js returns 404
    const toggleRes = await fetch(`${host.origin}/api/v1/plugins/toggle`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ id: 'my-sample-plugin', enabled: false }),
    })
    expect(toggleRes.status).toBe(200)
    const disabledFetch = await fetch(`${host.origin}${registered.clientUrl!}`)
    expect(disabledFetch.status).toBe(404)

    await ctx.fiber.dispose()
  })

  if (externalOfmDir !== undefined || externalOfmManifestSha256 !== undefined) {
    it('activates the explicitly authorized OFM client bundle', async () => {
      if (!externalOfmDir || !externalOfmManifestSha256 || !/^[a-f0-9]{64}$/iu.test(externalOfmManifestSha256)) {
        throw new Error('Set TZS_TEST_OFM_PLUGIN_DIR and TZS_TEST_OFM_MANIFEST_SHA256 from an independently verified release.')
      }
      const pluginDir = resolve(externalOfmDir)
      const manifest = join(pluginDir, 'feed', 'manifest.json')
      if (!existsSync(manifest)) throw new Error('The authorized OFM package has no feed/manifest.json.')
      const manifestBytes = readFileSync(manifest)
      expect(sha256(manifestBytes), 'OFM published manifest SHA-256').toBe(externalOfmManifestSha256.toLowerCase())
      const { files } = JSON.parse(manifestBytes.toString('utf8')) as { files?: { path?: string }[] }
      expect(files?.some(file => file.path === 'client.js'), 'client.js must be covered by the official manifest').toBe(true)
      const root = mkdtempSync(join(tmpdir(), 'tzs-s7-ofm-'))
      const stateDir = join(root, 'state')
      mkdirSync(stateDir)
      cleanups.push(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))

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
      const reg = (await regRes.json()) as { id: string; clientUrl?: string }
      expect(reg.clientUrl).toBeTruthy()

      const bundleRes = await fetch(`${host.origin}${reg.clientUrl!}`)
      expect(bundleRes.status).toBe(200)
      const scriptText = await bundleRes.text()

      const loader = createClientModuleLoader()
      const ctx = new Context()
      ctx.plugin(TzsSlotService)
      ctx.plugin(TzsLocaleService)

      await withDomGlobals(loader, async () => {
        const before = new Set(loader.loadedIds())
        new Function(scriptText)()
        const added = loader.loadedIds().filter((id) => !before.has(id))
        expect(added.length).toBeGreaterThan(0)
        const moduleId = added[added.length - 1]!
        const mod = loader.require(moduleId)
        const fork = ctx.plugin(mod as unknown as Parameters<Context['plugin']>[0])
        await new Promise<void>((r) => setTimeout(r, 30))

        const settingsIds = ctx.slots.listEntries('settings.section').map((e) => e.id)
        expect(settingsIds).toContain('our-free-model')
        await fork.dispose()
      })

      await ctx.fiber.dispose()
    })
  }
})
