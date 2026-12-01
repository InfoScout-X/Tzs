/**
 * S13 / S16-5 e4 + e5 — unload and re-enable an external plugin over the real
 * Desktop Host HTTP surface.
 *
 * e4 (spec §8.1 unload order): `POST /api/v1/plugins/toggle { enabled: false }`
 * leaves the record `state: 'disabled'`, `hostLoaded: false`, and both the Host
 * route and the Client bundle answer 404.
 * e5: re-enabling goes `disabled` → `client_mounting` (fresh generation) →
 * `active`, with routes and bundle served again.
 *
 * Everything is a tmpdir fixture — no external plugin artifact is required, so
 * this is the self-contained form of the `demo-ext` toggle assertions that live
 * in `packages/client/web/tests/s9-external-dsh-plugin-fullstack.spec.ts`.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

const DESKTOP_HOST_ENTRY = resolve(import.meta.dirname, '../lib/index.js')
const PLUGIN_ID = 's16-toggle-plugin'
const ROUTE_PREFIX = '/api/s16-toggle'

interface HostHandle {
  child: ChildProcess
  origin: string
  token: string
  stop: () => Promise<void>
}

async function launchHost(stateDir: string, webDistDir: string): Promise<HostHandle> {
  const secret = randomBytes(16).toString('hex')
  const child = spawn(
    process.execPath,
    [
      DESKTOP_HOST_ENTRY,
      '--state-dir',
      stateDir,
      '--port',
      '0',
      '--web-dist',
      webDistDir,
      '--version',
      '0.1.0',
      '--build',
      's16-toggle',
      `--tzs-secret=${secret}`,
    ],
    {
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      windowsHide: true,
    },
  )
  const stderr: string[] = []
  child.stderr?.on('data', (chunk: Buffer) => stderr.push(chunk.toString('utf8')))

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
    child.once('exit', code => {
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
      await new Promise<void>(res => {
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

describe('S16-5 e4/e5 external plugin unload and re-enable', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.()
    }
  })

  it(
    'e4 disables the plugin (routes + bundle 404) and e5 re-activates it with a fresh generation',
    { timeout: 60_000 },
    async () => {
      const root = mkdtempSync(join(tmpdir(), 'tzs-s16-toggle-'))
      const stateDir = join(root, 'state')
      const pluginDir = join(root, 'toggle-ext')
      const webDist = join(root, 'web-dist')
      mkdirSync(stateDir, { recursive: true })
      mkdirSync(pluginDir, { recursive: true })
      mkdirSync(webDist, { recursive: true })
      cleanups.push(() => rmSync(root, { recursive: true, force: true }))

      writeFileSync(
        join(webDist, 'index.html'),
        '<html><head></head><body><div id="root"></div></body></html>',
        'utf8',
      )

      writeFileSync(
        join(pluginDir, 'package.json'),
        JSON.stringify({
          name: PLUGIN_ID,
          version: '1.0.0',
          type: 'module',
          exports: { '.': './index.js', './client': './client.js' },
          tzs: { client: { platform: 'web' } },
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
    path: '${ROUTE_PREFIX}',
    auth: 'anonymous',
    handler(_req, res) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
    },
  })
  ctx.effect(() => off)
}
        `.trim(),
        'utf8',
      )
      writeFileSync(
        join(pluginDir, 'client.js'),
        `window.__ModuleLoader__.load({ id: 's16-toggle-client', factory: () => ({ apply() {} }) });`,
        'utf8',
      )

      const host = await launchHost(stateDir, webDist)
      cleanups.push(host.stop)
      const headers = {
        'x-tzs-request': '1',
        authorization: `Bearer ${host.token}`,
        'content-type': 'application/json',
      }
      const bundlePath = `/modules/${PLUGIN_ID}/client.js`
      const statusOf = async (path: string): Promise<number> =>
        (await fetch(`${host.origin}${path}`)).status

      // --- Register: host entry loads, routes appear, client waits -----------
      const regRes = await fetch(`${host.origin}/api/v1/plugins/register-local`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ path: pluginDir }),
      })
      expect(regRes.status).toBe(201)
      const registered = (await regRes.json()) as {
        id: string
        state: string
        hostLoaded: boolean
        routes?: string[]
        generation?: string
      }
      expect(registered.id).toBe(PLUGIN_ID)
      expect(registered.hostLoaded).toBe(true)
      expect(registered.state).toBe('client_mounting')
      expect(registered.routes).toContain(ROUTE_PREFIX)
      expect(typeof registered.generation).toBe('string')
      const firstGeneration = registered.generation as string

      expect(await statusOf(`${ROUTE_PREFIX}/ping`)).toBe(200)
      expect(await statusOf(bundlePath)).toBe(200)

      const activeReport = await fetch(`${host.origin}/api/v1/plugins/client-status`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ id: PLUGIN_ID, ok: true, generation: firstGeneration }),
      })
      expect(activeReport.status).toBe(200)
      expect(((await activeReport.json()) as { state: string }).state).toBe('active')

      // --- e4: toggle off ----------------------------------------------------
      const toggleOff = await fetch(`${host.origin}/api/v1/plugins/toggle`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ id: PLUGIN_ID, enabled: false }),
      })
      expect(toggleOff.status).toBe(200)
      const disabled = (await toggleOff.json()) as {
        enabled: boolean
        state: string
        hostLoaded: boolean
        routes?: string[]
      }
      expect(disabled.enabled).toBe(false)
      expect(disabled.state).toBe('disabled')
      expect(disabled.hostLoaded).toBe(false)
      expect(disabled.routes ?? []).toEqual([])

      expect(await statusOf(`${ROUTE_PREFIX}/ping`)).toBe(404)
      expect(await statusOf(bundlePath)).toBe(404)

      const listedAfterOff = (await (
        await fetch(`${host.origin}/api/v1/plugins`, { headers })
      ).json()) as { items: Array<{ id: string; state?: string; hostLoaded?: boolean }> }
      const offRow = listedAfterOff.items.find(item => item.id === PLUGIN_ID)
      expect(offRow?.state).toBe('disabled')
      expect(offRow?.hostLoaded).toBe(false)

      // --- e5: toggle back on ------------------------------------------------
      const toggleOn = await fetch(`${host.origin}/api/v1/plugins/toggle`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ id: PLUGIN_ID, enabled: true }),
      })
      expect(toggleOn.status).toBe(200)
      const reenabled = (await toggleOn.json()) as {
        enabled: boolean
        state: string
        hostLoaded: boolean
        routes?: string[]
        generation?: string
      }
      expect(reenabled.enabled).toBe(true)
      expect(reenabled.state).toBe('client_mounting')
      expect(reenabled.hostLoaded).toBe(true)
      expect(reenabled.routes).toContain(ROUTE_PREFIX)
      expect(typeof reenabled.generation).toBe('string')
      const secondGeneration = reenabled.generation as string
      expect(secondGeneration).not.toBe(firstGeneration)

      expect(await statusOf(`${ROUTE_PREFIX}/ping`)).toBe(200)
      expect(await statusOf(bundlePath)).toBe(200)

      const secondReport = await fetch(`${host.origin}/api/v1/plugins/client-status`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ id: PLUGIN_ID, ok: true, generation: secondGeneration }),
      })
      expect(secondReport.status).toBe(200)
      expect(((await secondReport.json()) as { state: string }).state).toBe('active')

      const listedAfterOn = (await (
        await fetch(`${host.origin}/api/v1/plugins`, { headers })
      ).json()) as { items: Array<{ id: string; state?: string; generation?: string }> }
      const onRow = listedAfterOn.items.find(item => item.id === PLUGIN_ID)
      expect(onRow?.state).toBe('active')
      expect(onRow?.generation).toBe(secondGeneration)
    },
  )
})
