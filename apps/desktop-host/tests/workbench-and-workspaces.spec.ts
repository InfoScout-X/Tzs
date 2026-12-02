import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AgentRunStore } from '@tzs/worker-runtime'
import { createDesktopWorkbench } from '../src/workbench.ts'
import { DesktopPluginHost } from '../src/plugin-host.ts'

const DESKTOP_HOST_ENTRY = resolve(import.meta.dirname, '../lib/index.js')

async function launchHost(stateDir: string, webDistDir?: string): Promise<{
  child: ChildProcess
  origin: string
  token: string
  stop: () => Promise<void>
}> {
  const secret = randomBytes(16).toString('hex')
  const args = [
    DESKTOP_HOST_ENTRY,
    '--state-dir',
    stateDir,
    '--port',
    '0',
    '--version',
    '0.1.0',
    '--build',
    'test',
    `--tzs-secret=${secret}`,
    ...(webDistDir === undefined ? [] : ['--web-dist', webDistDir]),
  ]
  const child = spawn(process.execPath, args, {
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    windowsHide: true,
  })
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

describe('Slice 3 workspace persistence, file guard, and plugin workbench', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()
      await fn?.()
    }
  })

  it('persists workspace_registry entries across AgentRunStore close/reopen without touching orchestrator.sqlite', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tzs-ws-store-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const dbPath = join(dir, 'agent-runs.sqlite')

    const s1 = new AgentRunStore(dbPath)
    s1.addWorkspace(dir, 'demo-java-app')
    expect(s1.listWorkspaces().map((w) => w.name)).toStrictEqual(['demo-java-app'])
    s1.close()

    const s2 = new AgentRunStore(dbPath)
    expect(s2.listWorkspaces()).toHaveLength(1)
    expect(s2.listWorkspaces()[0]?.path).toBe(dir)
    expect(s2.removeWorkspace(dir)).toBe(true)
    expect(s2.listWorkspaces()).toHaveLength(0)
    s2.close()
  })

  it('registers local DSH plugin client bundle and lists built-in MCP presets', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tzs-wb-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const pluginDir = join(dir, 'my-plugin')
    mkdirSync(pluginDir, { recursive: true })
    writeFileSync(
      join(pluginDir, 'package.json'),
      JSON.stringify({ name: '@test/sample-plugin', version: '1.2.3', description: 'Sample' }),
    )
    writeFileSync(join(pluginDir, 'client.js'), 'window.__ModuleLoader__.load({ id: "sample", factory: () => ({}) });')

    const store = new AgentRunStore(join(dir, 'agent-runs.sqlite'))
    cleanups.push(() => store.close())
    const wb = createDesktopWorkbench({ stateDir: dir, runStore: store })

    const registered = (await wb.registerLocalPlugin!(pluginDir)) as { id: string; hasClientUi: boolean; clientUrl?: string }
    expect(registered.id).toBe('test__sample-plugin')
    expect(registered.hasClientUi).toBe(true)
    expect(registered.clientUrl).toBe('/modules/test__sample-plugin/client.js')
    expect(wb.getClientModules().map((m) => m.id)).toContain('test__sample-plugin')

    const toggled = (await wb.togglePlugin('tzs-ame-memory', false)) as { enabled: boolean }
    expect(toggled.enabled).toBe(false)
    expect(wb.listMcpPresets!().length).toBeGreaterThan(0)
  })

  it('S16 E rejects stale client generations and keeps an unrelated active plugin when a mount times out', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tzs-s16-plugin-generation-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const store = new AgentRunStore(join(dir, 'agent-runs.sqlite'))
    cleanups.push(() => store.close())
    const pluginHost = new DesktopPluginHost(dir)
    cleanups.push(() => pluginHost.dispose())
    const wb = createDesktopWorkbench({ stateDir: dir, runStore: store, pluginHost })
    const fixture = (id: string): string => {
      const path = join(dir, id)
      mkdirSync(path)
      writeFileSync(join(path, 'package.json'), JSON.stringify({
        name: id, version: '1.0.0', tzs: { client: { platform: 'web' } },
      }))
      writeFileSync(join(path, 'client.js'), 'window.__ModuleLoader__.load({ id: "s16-fixture", factory: () => ({ apply() {} }) });')
      return path
    }

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const healthy = await wb.registerLocalPlugin(fixture('healthy-s16-plugin'))
      expect(healthy.generation).toEqual(expect.any(String))
      const active = await wb.reportClientPluginStatus(healthy.id, true, undefined, healthy.generation)
      expect(active).toMatchObject({ state: 'active', generation: healthy.generation })
      await expect(wb.reportClientPluginStatus(healthy.id, true, undefined, healthy.generation)).resolves.toEqual(active)

      const waiting = await wb.registerLocalPlugin(fixture('waiting-s16-plugin'))
      expect(waiting).toMatchObject({ state: 'client_mounting', generation: expect.any(String) })
      await vi.advanceTimersByTimeAsync(30_001)
      expect(wb.listPlugins().find(item => item.id === waiting.id)).toMatchObject({ state: 'failed' })
      await expect(wb.reportClientPluginStatus(waiting.id, true, undefined, waiting.generation)).rejects.toThrow()
      expect(wb.listPlugins().find(item => item.id === waiting.id)).toMatchObject({ state: 'failed' })
      expect(wb.listPlugins().find(item => item.id === healthy.id)).toMatchObject({ state: 'active' })

      const retried = await wb.togglePlugin(waiting.id, true)
      expect(retried).toMatchObject({ state: 'client_mounting', generation: expect.any(String) })
      expect(retried.generation).not.toBe(waiting.generation)
      await expect(wb.reportClientPluginStatus(waiting.id, true, undefined, waiting.generation)).rejects.toThrow()
      await expect(wb.reportClientPluginStatus(waiting.id, true, undefined, retried.generation)).resolves.toMatchObject({ state: 'active' })
    } finally {
      vi.useRealTimers()
    }
  })

  it('serves /workspaces, enforces path-traversal sandbox on /workspaces/files & /file, and serves registered /modules/*', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tzs-host-s3-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const stateDir = join(dir, 'state')
    const workspaceDir = join(dir, 'project')
    const outsideSecret = join(dir, 'outside-secret.txt')
    const pluginDir = join(dir, 'ext-plugin')
    const webDist = join(dir, 'web-dist')
    mkdirSync(join(workspaceDir, 'src'), { recursive: true })
    mkdirSync(pluginDir, { recursive: true })
    mkdirSync(webDist, { recursive: true })

    writeFileSync(join(workspaceDir, 'src', 'Main.java'), 'public class Main {}')
    writeFileSync(outsideSecret, 'SECRET_OUTSIDE_WORKSPACE')
    writeFileSync(join(pluginDir, 'package.json'), JSON.stringify({ name: 'ext-ui', version: '0.1.0' }))
    writeFileSync(join(pluginDir, 'client.js'), 'console.log("ext-ui-loaded");')
    writeFileSync(join(webDist, 'index.html'), '<!doctype html><html><head><title>Tzs</title></head><body></body></html>')

    const host = await launchHost(stateDir, webDist)
    cleanups.push(() => host.stop())
    const headers = {
      'x-tzs-request': '1',
      authorization: `Bearer ${host.token}`,
      'content-type': 'application/json',
    }

    // Add workspace
    const addRes = await fetch(`${host.origin}/api/v1/workspaces`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ path: workspaceDir }),
    })
    expect(addRes.status).toBe(201)

    // List files inside workspace
    const filesRes = await fetch(
      `${host.origin}/api/v1/workspaces/files?workspace=${encodeURIComponent(workspaceDir)}`,
      { headers },
    )
    expect(filesRes.status).toBe(200)
    const filesBody = (await filesRes.json()) as { items: Array<{ name: string; kind: string }> }
    expect(filesBody.items.some((e) => e.name === 'src' && e.kind === 'dir')).toBe(true)

    // Read file inside workspace
    const readRes = await fetch(
      `${host.origin}/api/v1/workspaces/file?workspace=${encodeURIComponent(workspaceDir)}&path=src/Main.java`,
      { headers },
    )
    expect(readRes.status).toBe(200)
    const readBody = (await readRes.json()) as { content: string }
    expect(readBody.content).toContain('public class Main')

    // Refuse traversal outside workspace
    const travRes = await fetch(
      `${host.origin}/api/v1/workspaces/file?workspace=${encodeURIComponent(workspaceDir)}&path=../outside-secret.txt`,
      { headers },
    )
    expect(travRes.status).toBe(400)

    // Register local plugin and verify `/modules/ext-ui/client.js` serves cleanly
    const regRes = await fetch(`${host.origin}/api/v1/plugins/register-local`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ path: pluginDir }),
    })
    expect(regRes.status).toBe(201)
    const modRes = await fetch(`${host.origin}/modules/ext-ui/client.js`)
    expect(modRes.status).toBe(200)
    expect(await modRes.text()).toContain('ext-ui-loaded')
  })

  it('rejects stale, missing, and post-terminal client-status reports with 409 over HTTP', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tzs-host-s16-b3-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const stateDir = join(dir, 'state')
    const pluginDir = join(dir, 'b3-plugin')
    const webDist = join(dir, 'web-dist')
    mkdirSync(pluginDir, { recursive: true })
    mkdirSync(webDist, { recursive: true })
    writeFileSync(
      join(pluginDir, 'package.json'),
      JSON.stringify({ name: 'b3-ui', version: '0.1.0', tzs: { client: { platform: 'web' } } }),
    )
    writeFileSync(
      join(pluginDir, 'client.js'),
      'window.__ModuleLoader__.load({ id: "b3-ui", factory: () => ({ apply() {} }) });',
    )
    writeFileSync(
      join(webDist, 'index.html'),
      '<!doctype html><html><head><title>Tzs</title></head><body></body></html>',
    )

    const host = await launchHost(stateDir, webDist)
    cleanups.push(() => host.stop())
    const headers = {
      'x-tzs-request': '1',
      authorization: `Bearer ${host.token}`,
      'content-type': 'application/json',
    }
    const report = async (body: Record<string, unknown>): Promise<Response> =>
      fetch(`${host.origin}/api/v1/plugins/client-status`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
      })

    const regRes = await fetch(`${host.origin}/api/v1/plugins/register-local`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ path: pluginDir }),
    })
    expect(regRes.status).toBe(201)
    const registered = (await regRes.json()) as { id: string; state: string; generation: string }
    expect(registered.state).toBe('client_mounting')
    expect(typeof registered.generation).toBe('string')

    // A report from an older generation is refused before it can reactivate the entry.
    const stale = await report({ id: registered.id, ok: true, generation: `${registered.generation}-stale` })
    expect(stale.status).toBe(409)
    expect(((await stale.json()) as { error: { code: string } }).error.code).toBe('conflict')
    // `conflict` carries no retryAfterMs, so the wire must not invent a retry-after hint.
    expect(stale.headers.get('retry-after')).toBeNull()

    // A report with no generation at all is equally stale.
    const missing = await report({ id: registered.id, ok: true })
    expect(missing.status).toBe(409)
    expect(((await missing.json()) as { error: { code: string } }).error.code).toBe('conflict')

    // The matching generation activates the plugin.
    const active = await report({ id: registered.id, ok: true, generation: registered.generation })
    expect(active.status).toBe(200)
    expect(await active.json()).toMatchObject({ state: 'active', generation: registered.generation })

    // The same generation and result replay idempotently.
    const replay = await report({ id: registered.id, ok: true, generation: registered.generation })
    expect(replay.status).toBe(200)
    expect(await replay.json()).toMatchObject({ state: 'active', generation: registered.generation })

    // A late failure cannot demote a plugin that already reached its terminal state.
    const late = await report({
      id: registered.id,
      ok: false,
      error: 'late client failure',
      generation: registered.generation,
    })
    expect(late.status).toBe(409)
    expect(((await late.json()) as { error: { code: string } }).error.code).toBe('conflict')

    const list = await fetch(`${host.origin}/api/v1/plugins`, { headers })
    expect(list.status).toBe(200)
    const items = ((await list.json()) as { items: Array<{ id: string; state: string }> }).items
    expect(items.find((entry) => entry.id === registered.id)).toMatchObject({ state: 'active' })
  })
})

/**
 * S21.2 — the shipped `tzs-base` bundle: deselect, restart, restore.
 *
 * Sample C (`19-...spec.md`:1059) asks for the full round trip on a real Host: removing the base
 * bundle must only drop the selection, must survive a restart without the bundle reappearing, and
 * must leave every other piece of user state alone so re-adding it restores the desktop.
 */
describe('S21.2 built-in tzs-base disable, restart and restore', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()
      await fn?.()
    }
  })

  it('keeps the deselect across a restart and restores the selection on re-install', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tzs-s21-base-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const stateDir = join(dir, 'state')
    const workspaceDir = join(dir, 'project')
    mkdirSync(workspaceDir, { recursive: true })
    writeFileSync(join(workspaceDir, 'notes.txt'), 'keep me')

    const baseBundleDir = resolve(import.meta.dirname, '../../../packages/util/tzs-base')
    const manifestPath = join(stateDir, 'profiles', 'desktop', 'package.json')
    const bundlesOf = (): string[] =>
      (JSON.parse(readFileSync(manifestPath, 'utf8')) as {
        tzs: { profile: { bundles: string[] } }
      }).tzs.profile.bundles

    const first = await launchHost(stateDir)
    cleanups.push(() => first.stop())
    const headers = {
      'x-tzs-request': '1',
      authorization: `Bearer ${first.token}`,
      'content-type': 'application/json',
    }
    const list = async (origin: string, token: string): Promise<{
      items: Array<{ name: string; selected: boolean; active: boolean; source: string }>
    }> => {
      const response = await fetch(`${origin}/api/v1/plugins/bundles`, {
        headers: { 'x-tzs-request': '1', authorization: `Bearer ${token}` },
      })
      expect(response.status).toBe(200)
      return (await response.json()) as {
        items: Array<{ name: string; selected: boolean; active: boolean; source: string }>
      }
    }

    // A cold profile is seeded with the bundle, and it is really loaded — not a `not-bundle` row.
    expect(await list(first.origin, first.token)).toMatchObject({
      items: [{ name: 'tzs-base', selected: true, active: true, source: 'builtin' }],
    })
    expect(bundlesOf()).toEqual(['tzs-base'])

    const added = await fetch(`${first.origin}/api/v1/workspaces`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ path: workspaceDir }),
    })
    expect(added.status).toBe(201)

    const removed = await fetch(`${first.origin}/api/v1/plugins/bundles/tzs-base`, {
      method: 'DELETE',
      headers,
    })
    expect(removed.status).toBe(200)
    expect(await removed.json()).toEqual({ status: 'removed' })
    // §6.1: deselection only. The shipped package stays on disk for the re-install to find.
    expect(existsSync(join(baseBundleDir, 'cordis.patch.yml'))).toBe(true)
    expect(bundlesOf()).toEqual([])
    await first.stop()

    // The restart is the point: a fresh launch must not treat the empty list as a cold profile.
    const second = await launchHost(stateDir)
    cleanups.push(() => second.stop())
    expect(bundlesOf()).toEqual([])
    expect((await list(second.origin, second.token)).items).toEqual([])
    const workspaces = await fetch(`${second.origin}/api/v1/workspaces`, {
      headers: { 'x-tzs-request': '1', authorization: `Bearer ${second.token}` },
    })
    expect(workspaces.status).toBe(200)
    const workspaceBody = (await workspaces.json()) as { items: Array<{ path: string }> }
    expect(workspaceBody.items.map(entry => entry.path)).toEqual([workspaceDir])

    const restored = await fetch(`${second.origin}/api/v1/plugins/bundles`, {
      method: 'POST',
      headers: {
        'x-tzs-request': '1',
        authorization: `Bearer ${second.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ name: 'tzs-base' }),
    })
    expect(restored.status).toBe(200)
    // No HMR on this host, so the layer is selected and on disk but only active after a restart.
    expect(await restored.json()).toMatchObject({ status: 'restart-required', restartReason: 'no-hmr' })
    expect(bundlesOf()).toEqual(['tzs-base'])
    await second.stop()

    const third = await launchHost(stateDir)
    cleanups.push(() => third.stop())
    expect(await list(third.origin, third.token)).toMatchObject({
      items: [{ name: 'tzs-base', selected: true, active: true, source: 'builtin' }],
    })
  }, 60_000)
})
