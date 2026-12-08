/**
 * Real child-process E2E tests for `@tzs/desktop-host` (`§2.1 #4`, `§8.9`, `§8.10`, `§8.13`, `§11.3`, `§12.3`).
 *
 * Spawns the built `apps/desktop-host/lib/index.js` binary with Node IPC, completes the full
 * `§8.13` secret handshake, exercises live management HTTP endpoints over loopback, verifies
 * the `§11.3` single-Host directory lock against a second child process, and asserts strict
 * graceful shutdown via IPC `{ type: 'shutdown' }` -> `{ type: 'shutdown-complete' }` + exit 0.
 */

import { spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, rmdirSync, writeFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { AmeMemoryStore } from '@tzs/ame-memory'
import { launchSecretArgument } from '@tzs/desktop-ipc'
import { lockHeldBySomeone } from '@tzs/orchestration-store'
import { AgentRunStore } from '@tzs/worker-runtime'
import WebSocket from 'ws'

const ROOT = resolve(import.meta.dirname, '../../..')
const HOST_BIN = join(ROOT, 'apps', 'desktop-host', 'lib', 'index.js')
const SECRET = 'e2e-launch-secret-813'

interface SpawnedHost {
  readonly child: ChildProcess
  readonly messages: unknown[]
  readonly stderr: () => string
  readonly stdout: () => string
  readonly waitForMessage: (
    predicate: (message: unknown) => boolean,
    timeoutMs?: number,
  ) => Promise<unknown>
  readonly waitForExit: (timeoutMs?: number) => Promise<{
    readonly code: number | null
    readonly signal: NodeJS.Signals | null
  }>
}

const activeChildren: ChildProcess[] = []
const scratchDirs: string[] = []

function makeScratchDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tzs-desktop-host-e2e-'))
  scratchDirs.push(dir)
  return dir
}

function spawnDesktopHost(args: readonly string[], withIpc = true): SpawnedHost {
  if (!existsSync(HOST_BIN)) {
    throw new Error(`${HOST_BIN} is missing; build apps/desktop-host before running the e2e lane`)
  }
  const child = spawn(process.execPath, [HOST_BIN, ...args], {
    cwd: ROOT,
    stdio: withIpc ? ['pipe', 'pipe', 'pipe', 'ipc'] : ['pipe', 'pipe', 'pipe'],
  })
  activeChildren.push(child)

  const messages: unknown[] = []
  const waiters: Array<{
    readonly predicate: (message: unknown) => boolean
    readonly resolve: (message: unknown) => void
  }> = []

  let stdoutText = ''
  let stderrText = ''
  child.stdout?.on('data', (chunk: Buffer | string) => {
    stdoutText += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
  })
  child.stderr?.on('data', (chunk: Buffer | string) => {
    stderrText += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
  })

  child.on('message', (message: unknown) => {
    messages.push(message)
    for (let index = waiters.length - 1; index >= 0; index -= 1) {
      const waiter = waiters[index]
      if (waiter !== undefined && waiter.predicate(message)) {
        waiters.splice(index, 1)
        waiter.resolve(message)
      }
    }
  })

  const exitPromise = new Promise<{
    readonly code: number | null
    readonly signal: NodeJS.Signals | null
  }>((resolveExit) => {
    child.once('exit', (code, signal) => {
      resolveExit({ code, signal })
    })
  })

  const waitForMessage = (
    predicate: (message: unknown) => boolean,
    timeoutMs = 15_000,
  ): Promise<unknown> => {
    const existing = messages.find(predicate)
    if (existing !== undefined) return Promise.resolve(existing)
    return new Promise<unknown>((resolveMessage, rejectMessage) => {
      const timer = setTimeout(() => {
        rejectMessage(
          new Error(
            `Timed out after ${String(timeoutMs)}ms waiting for IPC message.\n`
              + `Received: ${JSON.stringify(messages)}\nStderr: ${stderrText}`,
          ),
        )
      }, timeoutMs)
      waiters.push({
        predicate,
        resolve: (matched) => {
          clearTimeout(timer)
          resolveMessage(matched)
        },
      })
    })
  }

  const waitForExit = (
    timeoutMs = 15_000,
  ): Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }> => {
    return new Promise((resolveWait, rejectWait) => {
      const timer = setTimeout(() => {
        rejectWait(
          new Error(
            `Child process did not exit within ${String(timeoutMs)}ms.\nStderr: ${stderrText}`,
          ),
        )
      }, timeoutMs)
      void exitPromise.then((result) => {
        clearTimeout(timer)
        resolveWait(result)
      })
    })
  }

  return {
    child,
    messages,
    stderr: () => stderrText,
    stdout: () => stdoutText,
    waitForMessage,
    waitForExit,
  }
}

function apiFetch(
  origin: string,
  token: string,
  path: string,
  init: RequestInit = {},
): Promise<Response> {
  return fetch(`${origin}${path}`, {
    ...init,
    headers: {
      'x-tzs-request': '1',
      authorization: `Bearer ${token}`,
      ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
      ...init.headers,
    },
  })
}

function isMessageType(message: unknown, type: string): boolean {
  return typeof message === 'object' && message !== null && (message as { type?: unknown }).type === type
}

afterEach(async () => {
  for (const child of activeChildren.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL')
      await new Promise<void>((resolveDone) => {
        child.once('exit', () => {
          resolveDone()
        })
      })
    }
  }
  for (const dir of scratchDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

describe('@tzs/desktop-host child-process E2E', () => {
  it('serves profile-backed Typert Settings RPC over the admitted desktop listener', async () => {
    const stateDir = makeScratchDir()
    const host = spawnDesktopHost(['--state-dir', stateDir, launchSecretArgument(SECRET)])
    await host.waitForMessage((msg) => isMessageType(msg, 'starting'))
    host.child.send({ type: 'secret', secret: SECRET })
    const { url, token } = await host.waitForMessage((msg) => isMessageType(msg, 'url')) as {
      url: string; token: string
    }
    const endpoint = '/api/settings/describe'
    const payload = JSON.stringify({
      type: 'client-request', rpcId: 'settings-e2e', method: 'settings/describe', payload: { args: {} },
    })
    const options = { method: 'POST', body: payload } as const
    const denied = await apiFetch(url, 'invalid-token', endpoint, options)
    expect(denied.status).toBe(401)
    const crossOrigin = await apiFetch(url, token, endpoint, { ...options, headers: { origin: 'https://invalid.test' } })
    expect(crossOrigin.status).toBe(401)

    const absent = await apiFetch(url, token, '/api/settings/notRegistered', options)
    expect(absent.status).toBe(404)
    await new Promise<void>((done) => {
      const request = httpRequest(new URL(endpoint, url), {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'x-tzs-request': '1',
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload),
        },
      })
      request.on('error', () => {})
      request.once('close', done)
      request.write(payload.slice(0, 12), () => { request.destroy() })
    })
    const described = await apiFetch(url, token, endpoint, options)
    expect(described.status).toBe(200)
    expect(described.headers.get('x-tzs-trace-id')).toMatch(/^[0-9a-f-]{36}$/u)
    const describedBody = await described.json() as {
      readonly type: string
      readonly rpcId: string
      readonly result: {
        readonly ok: boolean
        readonly value: {
          readonly writable: boolean
          readonly hasDocument: boolean
          readonly namespaces: readonly {
            readonly ns: string
            readonly value: Record<string, unknown>
          }[]
        }
      }
    }
    expect(describedBody.type).toBe('server-response')
    expect(describedBody.rpcId).toBe('settings-e2e')
    expect(describedBody.result.ok).toBe(true)
    expect(describedBody.result.value.writable).toBe(true)
    expect(describedBody.result.value.hasDocument).toBe(true)
    // S18.1 mounts `tzs.plugins` on every Host, so the list is no longer empty; what matters is
    // that the projection is present and answers the §5.5 keys read-only.
    const pluginNamespace = describedBody.result.value.namespaces
      .find(entry => entry.ns === 'tzs.plugins')
    expect(pluginNamespace).toBeDefined()
    expect(Object.keys(pluginNamespace!.value).sort()).toEqual(['bundles', 'enabled', 'local', 'permissions'])
    // S21.2: a cold profile is seeded with the shipped `tzs-base`, so the projection is not empty.
    expect(pluginNamespace!.value.bundles).toEqual(['tzs-base'])
    expect(existsSync(join(stateDir, 'profiles', 'desktop', 'cordis.patch.yml'))).toBe(true)

    const streamUrl = new URL('/api/remote.mux', url)
    const deniedUpgrade = await new Promise<number | undefined>((resolve, reject) => {
      const request = httpRequest(streamUrl, {
        headers: {
          connection: 'Upgrade', upgrade: 'websocket',
          'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
          'sec-websocket-version': '13',
        },
      }, (response) => { response.resume(); resolve(response.statusCode) })
      request.once('error', reject)
      request.end()
    })
    expect(deniedUpgrade).toBe(401)

    streamUrl.protocol = 'ws:'
    const stream = new WebSocket(streamUrl, { headers: { authorization: `Bearer ${token}`, origin: url } })
    await once(stream, 'open')
    const frame = once(stream, 'message')
    stream.send(JSON.stringify({ type: 'open', streamId: 'access', endpoint: 'remoteAccess/follow', payload: { args: {} } }))
    const [message] = await frame
    expect(JSON.parse(String(message))).toMatchObject({
      type: 'item', streamId: 'access', value: { type: 'baseline', owner: true },
    })
    const streamClosed = once(stream, 'close')
    host.child.send({ type: 'shutdown' })
    await streamClosed
    expect((await host.waitForExit()).code).toBe(0)
  })

  it('writes a registered settings namespace through the desktop RPC and rejects a stale revision', async () => {
    const stateDir = makeScratchDir()
    const profileDir = join(stateDir, 'profiles', 'desktop')
    const bundleDir = join(profileDir, 'node_modules', 'settings-rpc-fixture')
    mkdirSync(bundleDir, { recursive: true })
    const defaultModelModule = pathToFileURL(join(ROOT, 'packages', 'agent', 'agent-default-model', 'lib', 'index.js')).href
    writeFileSync(join(profileDir, 'package.json'), JSON.stringify({
      name: 'tzs-profile-desktop', version: '0.0.0', tzs: { profile: { bundles: ['settings-rpc-fixture'] } },
    }))
    writeFileSync(join(bundleDir, 'package.json'), JSON.stringify({
      name: 'settings-rpc-fixture', version: '1.0.0', tzs: { bundle: { patch: 'cordis.patch.yml' } },
    }))
    writeFileSync(join(bundleDir, 'cordis.patch.yml'), JSON.stringify([{ insert: [{
      id: 'rpc-config-probe', name: defaultModelModule, config: { provider: 'fixture', model: 'original' },
    }] }]))

    const host = spawnDesktopHost(['--state-dir', stateDir, launchSecretArgument(SECRET)])
    await host.waitForMessage((msg) => isMessageType(msg, 'starting'))
    host.child.send({ type: 'secret', secret: SECRET })
    const { url, token } = await host.waitForMessage((msg) => isMessageType(msg, 'url')) as { url: string; token: string }
    const rpc = (method: string, args: object, credential = token) =>
      apiFetch(url, credential, '/api/' + method, {
        method: 'POST',
        body: JSON.stringify({ type: 'client-request', rpcId: method, method, payload: { args } }),
      })

    const initial = await (await rpc('settings/describe', {})).json()
    const probe = initial.result.value.namespaces.find((entry: { ns: string }) => entry.ns === 'rpc-config-probe')
    expect(probe).toMatchObject({ value: { provider: 'fixture', model: 'original' }, revision: expect.any(Number) })

    const patchPath = join(profileDir, 'cordis.patch.yml')
    const original = readFileSync(patchPath, 'utf8')
    const write = { ns: 'rpc-config-probe', patch: { model: 'saved-by-rpc' }, expectedRevision: probe.revision }
    expect((await rpc('settings/update', write, 'invalid-token')).status).toBe(401)
    expect(readFileSync(patchPath, 'utf8')).toBe(original)

    const saved = await rpc('settings/update', write)
    expect(saved.headers.get('x-tzs-trace-id')).toMatch(/^[0-9a-f-]{36}$/u)
    const result = await saved.json()
    expect(result, JSON.stringify(result)).toMatchObject({
      result: { ok: true, value: { ns: 'rpc-config-probe', value: { model: 'saved-by-rpc' } } },
    })
    const persisted = readFileSync(patchPath, 'utf8')
    expect(persisted).toContain('saved-by-rpc')

    const stale = await rpc('settings/update', { ...write, patch: { model: 'stale-write' } })
    expect(await stale.json()).toMatchObject({ result: { ok: false, error: { code: 'settings/conflict' } } })
    expect(readFileSync(patchPath, 'utf8')).toBe(persisted)
    host.child.send({ type: 'shutdown' })
    expect((await host.waitForExit()).code).toBe(0)
  })

  it('serves the permission catalog and persists valid new-session defaults through the desktop RPC', async () => {
    const stateDir = makeScratchDir()
    const workspaceDir = join(stateDir, 'workspace')
    mkdirSync(workspaceDir, { recursive: true })
    const launch = async () => {
      const host = spawnDesktopHost(['--state-dir', stateDir, launchSecretArgument(SECRET)])
      await host.waitForMessage((msg) => isMessageType(msg, 'starting'))
      host.child.send({ type: 'secret', secret: SECRET })
      const { url, token } = await host.waitForMessage((msg) => isMessageType(msg, 'url')) as { url: string; token: string }
      const rpc = (method: string, args: object) => apiFetch(url, token, '/api/' + method, {
        method: 'POST',
        body: JSON.stringify({ type: 'client-request', rpcId: method, method, payload: { args } }),
      })
      const create = async () => {
        const response = await rpc('session/create', { request: { cwd: workspaceDir } })
        const body = await response.json()
        expect(body, JSON.stringify(body)).toMatchObject({ result: { ok: true, value: { sessionId: expect.any(String) } } })
        return String(body.result.value.sessionId)
      }
      const currentPreset = async (id: string) => {
        const response = await apiFetch(url, token, '/api/v1/sessions/' + id)
        expect(response.status).toBe(200)
        return (await response.json()).permissionPreset
      }
      return { host, rpc, create, currentPreset }
    }

    const first = await launch()
    const catalog = await first.rpc('permissionPresets/catalog', {})
    expect(catalog.status).toBe(200)
    expect(await catalog.json()).toMatchObject({
      result: { ok: true, value: {
        defaultPreset: 'workspace-write',
        defaultOptions: expect.arrayContaining([{ value: 'danger-full-access', name: expect.any(String), description: expect.any(String) }]),
      } },
    })
    const existing = await first.create()
    expect(await first.currentPreset(existing)).toBe('workspace-write')
    const description = await (await first.rpc('settings/describe', {})).json()
    const permission = description.result.value.namespaces.find((entry: { ns: string }) => entry.ns === 'permission')
    expect(permission).toMatchObject({ revision: expect.any(Number) })
    const update = (value: string, expectedRevision: number) => first.rpc('settings/mutate', {
      ns: 'permission', ops: [{ op: 'set', path: ['defaultPreset'], value }], expectedRevision,
    })
    const accepted = await (await update('danger-full-access', permission.revision)).json()
    expect(accepted, JSON.stringify(accepted)).toMatchObject({
      result: { ok: true, value: { value: { defaultPreset: 'danger-full-access' }, revision: expect.any(Number) } },
    })
    const patch = join(stateDir, 'profiles', 'desktop', 'cordis.patch.yml')
    const saved = readFileSync(patch, 'utf8')
    const rejected = await (await update('not-a-preset', accepted.result.value.revision)).json()
    expect(rejected, JSON.stringify(rejected)).toMatchObject({ result: { ok: false } })
    expect(readFileSync(patch, 'utf8')).toBe(saved)
    expect(await first.currentPreset(existing)).toBe('workspace-write')
    expect(await first.currentPreset(await first.create())).toBe('full-access')
    first.host.child.send({ type: 'shutdown' })
    expect((await first.host.waitForExit()).code).toBe(0)

    const reopened = await launch()
    const after = await (await reopened.rpc('permissionPresets/catalog', {})).json()
    expect(after).toMatchObject({ result: { ok: true, value: { defaultPreset: 'danger-full-access' } } })
    expect(await reopened.currentPreset(existing)).toBe('workspace-write')
    expect(await reopened.currentPreset(await reopened.create())).toBe('full-access')
    reopened.host.child.send({ type: 'shutdown' })
    expect((await reopened.host.waitForExit()).code).toBe(0)
  })

  it('upgrades a legacy workspace database and serves settings through the desktop RPC', async () => {
    const stateDir = makeScratchDir()
    const dbPath = join(stateDir, 'agent-runs.sqlite')
    const selected = { provider: 'workbuddy', modelId: 'hy4-preview' }
    const store = new AgentRunStore(dbPath)
    try {
      store.setDefaultLlmConfig(selected)
      store.db.exec('DROP TABLE workspace_registry; PRAGMA user_version = 1')
    } finally { store.close() }

    const host = spawnDesktopHost(['--state-dir', stateDir, launchSecretArgument(SECRET)])
    await host.waitForMessage(msg => isMessageType(msg, 'starting'))
    host.child.send({ type: 'secret', secret: SECRET })
    const { url, token } = await host.waitForMessage(msg => isMessageType(msg, 'url')) as { url: string; token: string }
    const rpc = (method: string) => apiFetch(url, token, '/api/' + method, {
      method: 'POST',
      body: JSON.stringify({ type: 'client-request', rpcId: method, method, payload: { args: {} } }),
    })
    const listing = await apiFetch(url, token, '/api/v1/workspaces')
    expect(listing.status).toBe(200)
    expect(await listing.json()).toMatchObject({ items: expect.any(Array) })
    const created = await apiFetch(url, token, '/api/v1/workspaces', {
      method: 'POST', body: JSON.stringify({ path: stateDir }),
    })
    expect(created.ok).toBe(true)

    const providers = await rpc('llm/listProviders')
    expect(providers.status).toBe(200)
    expect(await providers.json()).toMatchObject({
      result: { ok: true, value: expect.arrayContaining([expect.objectContaining({ id: 'workbuddy' })]) },
    })
    const configurable = await rpc('llm/listConfigurableProviders')
    expect(configurable.status).toBe(200)
    expect(await configurable.json()).toMatchObject({ result: { ok: true, value: expect.any(Array) } })
    const presets = await rpc('agentPresets/list')
    expect(presets.status).toBe(200)
    expect(await presets.json()).toMatchObject({
      result: { ok: false, error: { code: 'gateway/service-unavailable' } },
    })
    host.child.send({ type: 'shutdown' })
    expect((await host.waitForExit()).code).toBe(0)
    const upgraded = new DatabaseSync(dbPath, { readOnly: true })
    try {
      const row = upgraded.prepare("SELECT value FROM runtime_setting WHERE key = 'default_llm'").get()
      expect(JSON.parse(String(row?.value))).toMatchObject(selected)
    } finally { upgraded.close() }
  })

  it('lists and renames the same persisted Direct Chat session across REST and Typert', async () => {
    const stateDir = makeScratchDir()
    const workspaceDir = join(stateDir, 'workspace')
    mkdirSync(workspaceDir, { recursive: true })

    const launch = async () => {
      const host = spawnDesktopHost(['--state-dir', stateDir, launchSecretArgument(SECRET)])
      await host.waitForMessage((msg) => isMessageType(msg, 'starting'))
      host.child.send({ type: 'secret', secret: SECRET })
      const { url, token } = await host.waitForMessage((msg) => isMessageType(msg, 'url')) as { url: string; token: string }
      return { host, url, token }
    }
    const { host, url, token } = await launch()
    const rpc = (method: string, args: object, credential = token) =>
      apiFetch(url, credential, '/api/' + method, {
        method: 'POST',
        body: JSON.stringify({ type: 'client-request', rpcId: method, method, payload: { args } }),
      })
    const created = await apiFetch(url, token, '/api/v1/sessions', {
      method: 'POST', body: JSON.stringify({ title: 'Created over REST', workspaceDir }),
    })
    expect(created.status).toBe(201)
    const { sessionId } = await created.json() as { sessionId: string }
    const sessionPath = '/api/v1/sessions/' + sessionId
    const address = { kind: 'session', sessionId }

    const list = await rpc('session/list', { _request: {} })
    expect(await list.json()).toMatchObject({
      result: { ok: true, value: { items: [{ sessionId, blank: true, running: false, agentAvailable: false }] } },
    })

    const payload = { request: { sessionId, title: ' Renamed over Typert ' } }
    expect((await rpc('session/rename', payload, 'invalid-token')).status).toBe(401)
    const missing = await rpc('session/rename', { request: { sessionId: 'missing', title: 'Missing' } })
    expect(await missing.json()).toMatchObject({ result: { ok: false, error: { code: 'session/not-found' } } })

    const blocked = join(stateDir, 'sessions', 'direct-sessions.json.tmp')
    mkdirSync(blocked)
    const failed = await rpc('session/rename', payload)
    expect(await failed.json()).toMatchObject({ result: { ok: false, error: { code: 'gateway/internal' } } })
    expect(await (await apiFetch(url, token, sessionPath)).json()).toMatchObject({ title: 'Created over REST', events: [] })
    expect(await (await rpc('session/events', { request: { address } })).json()).toMatchObject({
      result: { ok: true, value: { cursor: -1, records: [] } },
    })
    rmdirSync(blocked)

    const renamed = await rpc('session/rename', payload)
    expect(renamed.headers.get('x-tzs-trace-id')).toMatch(/^[0-9a-f-]{36}$/u)
    expect(await renamed.json()).toMatchObject({ result: { ok: true, value: { title: 'Renamed over Typert', seq: 0 } } })
    expect(await (await rpc('session/events', { request: { address, throughSeq: 0 } })).json()).toMatchObject({
      result: { ok: true, value: { cursor: 0, records: [{ event: {
        seq: 0, type: 'session/title', data: { title: 'Renamed over Typert', source: { kind: 'user' } },
      } }] } },
    })
    expect(await (await apiFetch(url, token, sessionPath)).json()).toMatchObject({
      title: 'Renamed over Typert', events: [{ seq: 1, kind: 'title-updated' }],
    })

    host.child.send({ type: 'shutdown' })
    expect((await host.waitForExit()).code).toBe(0)
    // Restore the compatibility index to the state written immediately before
    // the native commit, leaving the durable v4 event intact.
    const indexPath = join(stateDir, 'sessions', 'direct-sessions.json')
    const index = JSON.parse(readFileSync(indexPath, 'utf8')) as { sessionId: string }[]
    Object.assign(index.find(record => record.sessionId === sessionId)!, {
      title: 'Created over REST', events: [], nextSeq: 1,
      pendingNativeTitle: { title: 'Renamed over Typert', offset: 0 },
    })
    writeFileSync(indexPath, JSON.stringify(index), 'utf8')
    const restart = await launch()
    expect(await (await apiFetch(restart.url, restart.token, sessionPath)).json()).toMatchObject({
      sessionId, title: 'Renamed over Typert', events: [{ seq: 1, kind: 'title-updated' }],
    })
    const repaired = (JSON.parse(readFileSync(indexPath, 'utf8')) as { sessionId: string }[])
      .find(record => record.sessionId === sessionId)
    expect(repaired).toMatchObject({ title: 'Renamed over Typert', nextSeq: 2 })
    expect(repaired).not.toHaveProperty('pendingNativeTitle')
    restart.host.child.send({ type: 'shutdown' })
    expect((await restart.host.waitForExit()).code).toBe(0)
  })

  it('creates and cancels Direct Chat sessions through the same desktop write entry', async () => {
    const stateDir = makeScratchDir()
    const cwd = join(stateDir, 'workspace')
    const otherCwd = join(stateDir, 'other-workspace')
    mkdirSync(cwd)
    mkdirSync(otherCwd)
    writeFileSync(join(cwd, 'catalog-target.txt'), 'workspace fixture')
    mkdirSync(join(cwd, '.tzs', 'skills'), { recursive: true })
    writeFileSync(join(cwd, '.tzs', 'skills', 'packaged-catalog-proof.md'),
      '---\nname: packaged-catalog-proof\ndescription: Packaged catalog fixture\n---\nBody\n')
    const host = spawnDesktopHost(['--state-dir', stateDir, launchSecretArgument(SECRET)])
    await host.waitForMessage((msg) => isMessageType(msg, 'starting'))
    host.child.send({ type: 'secret', secret: SECRET })
    const { url, token } = await host.waitForMessage((msg) => isMessageType(msg, 'url')) as { url: string; token: string }
    const rpc = async (method: string, request: object) => {
      const response = await apiFetch(url, token, '/api/' + method, {
        method: 'POST',
        body: JSON.stringify({ type: 'client-request', rpcId: method, method, payload: { args: { request } } }),
      })
      return response.json()
    }

    const sessionId = 'session-explicit-id'
    const failedCreate = { cwd, sessionId: 'session-failed-write' }
    const indexBlocker = join(stateDir, 'sessions', 'direct-sessions.json.tmp')
    mkdirSync(indexBlocker)
    expect(await rpc('session/create', failedCreate))
      .toMatchObject({ result: { ok: false, error: { code: 'gateway/internal' } } })
    expect((await apiFetch(url, token, '/api/v1/sessions/' + failedCreate.sessionId)).status).toBe(404)
    expect(await (await apiFetch(url, token, '/api/v1/workspaces')).json()).toMatchObject({ items: [] })
    rmdirSync(indexBlocker)

    const created = await Promise.all([rpc('session/create', { cwd, sessionId }), rpc('session/create', { cwd, sessionId })])
    for (const answer of created) {
      expect(answer).toMatchObject({ result: { ok: true, value: { sessionId } } })
    }
    expect(await (await apiFetch(url, token, '/api/v1/sessions')).json())
      .toMatchObject({ items: [{ sessionId, ownerKind: 'direct', messageCount: 0 }] })
    expect(await rpc('session/create', { cwd: otherCwd, sessionId }))
      .toMatchObject({ result: { ok: false, error: { code: 'session/conflict' } } })
    expect(await rpc('session/create', { cwd, sessionId: 'worker-reserved-id' }))
      .toMatchObject({ result: { ok: false, error: { code: 'session/not-found' } } })
    expect(await rpc('session/create', { cwd, workspaceId: 'workspace-id' }))
      .toMatchObject({ result: { ok: false, error: { code: 'gateway/bad-request' } } })
    expect(await rpc('session/create', { workspaceId: 'workspace-id' }))
      .toMatchObject({ result: { ok: false, error: { code: 'workspace/not-found' } } })
    expect(await rpc('session/cancel', { sessionId }))
      .toMatchObject({ result: { ok: true, value: { accepted: true } } })
    expect(await rpc('session/cancel', { sessionId: 'unknown' }))
      .toMatchObject({ result: { ok: false, error: { code: 'session/not-found' } } })
    const address = { kind: 'session', sessionId }
    for (const method of ['session/events', 'session/page']) {
      expect(await rpc(method, { address })).toMatchObject({
        result: { ok: true, value: { cursor: -1, records: [], hasMore: false } },
      })
    }
    expect(await rpc('session/events', { address, throughSeq: 1 }))
      .toMatchObject({ result: { ok: false, error: { code: 'gateway/bad-request' } } })
    expect(await rpc('session/projections', { sessionId })).toMatchObject({
      result: { ok: true, value: {
        kind: 'sequenced', asOfSeq: -1, values: { permissions: { currentValue: 'workspace-write' } },
      } },
    })
    expect(await rpc('session/state', { sessionId })).toMatchObject({
      result: { ok: true, value: { cursor: -1, active: false, running: false, queue: null, pendingInput: [] } },
    })
    expect(await rpc('session/wait', { sessionId })).toMatchObject({
      result: { ok: true, value: { reason: 'idle', state: { cursor: -1 }, output: { records: [], truncated: false } } },
    })
    expect(await rpc('session/prompt', {
      sessionId, requestId: 'invalid-time-zone', mode: 'queue',
      clientTimeZone: 'Mars/Olympus', content: [{ type: 'text', text: 'validation only' }],
    })).toMatchObject({ result: { ok: false, error: { code: 'session/invalid-time-zone' } } })
    expect(await rpc('session/updateQueue', {
      sessionId, itemId: 'missing-queue-item', action: { kind: 'remove' },
    })).toMatchObject({ result: { ok: false, error: { code: 'session/queue-item-not-found' } } })
    expect(await rpc('session/search', { query: 'empty desktop history' }))
      .toMatchObject({ result: { ok: true, value: { items: [], hasMore: false } } })
    expect(await rpc('session/fork', { sessionId }))
      .toMatchObject({ result: { ok: false, error: { code: 'session/fork-unavailable' } } })
    expect(await rpc('session/openWorkspacePath', { path: stateDir }))
      .toMatchObject({ result: { ok: false, error: { code: 'gateway/bad-request' } } })
    expect(await rpc('skills/list', { sessionId })).toMatchObject({ result: { ok: true, value: {
      skills: expect.arrayContaining([expect.objectContaining({ name: 'packaged-catalog-proof', modelInvocable: true })]),
    } } })

    const streamUrl = new URL('/api/remote.mux', url)
    streamUrl.protocol = 'ws:'
    const stream = new WebSocket(streamUrl, { headers: { authorization: `Bearer ${token}`, origin: url } })
    try {
      await once(stream, 'open')
      const frame = once(stream, 'message', { signal: AbortSignal.timeout(5_000) })
      stream.send(JSON.stringify({
        type: 'open', streamId: 'created-session-follow', endpoint: 'session/follow',
        payload: { args: { request: { address, assistantStream: true } } },
      }))
      expect(JSON.parse(String((await frame)[0]))).toMatchObject({
        type: 'item', streamId: 'created-session-follow', value: {
          type: 'snapshot', header: { id: sessionId }, cursor: -1, records: [],
          projections: { asOfSeq: -1, values: { permissions: { currentValue: 'workspace-write' } } }, assistantStream: { revision: 0 },
        },
      })
      const control = once(stream, 'message', { signal: AbortSignal.timeout(5_000) })
      stream.send(JSON.stringify({ type: 'open', streamId: 'control', endpoint: 'session/control', payload: { args: {} } }))
      expect(JSON.parse(String((await control)[0]))).toMatchObject({
        type: 'item', streamId: 'control', value: { type: 'baseline', value: { projections: {} } },
      })
    } finally {
      stream.terminate()
    }

    const upload = await apiFetch(url, token, '/api/fileUploads/upload', {
      method: 'POST',
      body: JSON.stringify({
        type: 'client-request', rpcId: 'desktop-file', method: 'fileUploads/upload',
        payload: { args: { agentId: sessionId, request: { data: 'cmVhZHk=', name: 'packaged.txt' } } },
      }),
    })
    expect(upload.status).toBe(200)
    expect(await upload.json()).toMatchObject({ result: { ok: true, value: {
      receiptId: expect.any(String), file: { name: 'packaged.txt', bytes: 5 },
    } } })
    const files = await apiFetch(url, token, '/api/fileReferences/list', {
      method: 'POST',
      body: JSON.stringify({
        type: 'client-request', rpcId: 'desktop-file-references', method: 'fileReferences/list',
        payload: { args: { agentId: sessionId, query: 'catalog-target' } },
      }),
    })
    expect(files.status).toBe(200)
    expect(files.headers.get('x-tzs-trace-id')).toMatch(/^[0-9a-f-]{36}$/u)
    expect(await files.json()).toMatchObject({ result: { ok: true, value: [{ path: 'catalog-target.txt', kind: 'file' }] } })

    host.child.send({ type: 'shutdown' })
    expect((await host.waitForExit()).code).toBe(0)
  })

  it('resolves a persisted Workspace RPC identity through the existing Desktop registry', async () => {
    const stateDir = makeScratchDir()
    const path = join(stateDir, 'workspace')
    mkdirSync(path)
    const launch = async () => {
      const host = spawnDesktopHost(['--state-dir', stateDir, launchSecretArgument(SECRET)])
      await host.waitForMessage((msg) => isMessageType(msg, 'starting'))
      host.child.send({ type: 'secret', secret: SECRET })
      const { url, token } = await host.waitForMessage((msg) => isMessageType(msg, 'url')) as { url: string; token: string }
      return {
        url, token,
        async rpc(method: string, request: object, credential = token) {
          return apiFetch(url, credential, '/api/' + method, {
            method: 'POST',
            body: JSON.stringify({ type: 'client-request', rpcId: method, method, payload: { args: { request } } }),
          })
        },
        async stop() {
          host.child.send({ type: 'shutdown' })
          expect((await host.waitForExit()).code).toBe(0)
        },
      }
    }

    const first = await launch()
    expect((await first.rpc('workspace/create', { path }, 'invalid-token')).status).toBe(401)
    expect(await (await first.rpc('workspace/create', { path: '.' })).json())
      .toMatchObject({ result: { ok: false, error: { code: 'workspace/invalid-path' } } })
    expect(await (await apiFetch(first.url, first.token, '/api/v1/workspaces')).json()).toEqual({ items: [] })

    const legacy = await apiFetch(first.url, first.token, '/api/v1/workspaces', {
      method: 'POST', body: JSON.stringify({ path, name: 'Existing Desktop workspace' }),
    })
    expect(legacy.status).toBe(201)
    const registration = await (await first.rpc('workspace/create', { path })).json()
    expect(registration).toMatchObject({
      result: { ok: true, value: { created: false, workspace: { title: 'Existing Desktop workspace', sessionIds: [] } } },
    })
    const { workspaceId, path: canonicalPath } = registration.result.value.workspace as { workspaceId: string; path: string }
    expect(workspaceId).toMatch(/^[0-9a-f-]{36}$/u)
    await first.stop()

    const restart = await launch()
    const created = await (await restart.rpc('session/create', { workspaceId, sessionId: 'workspace-rpc-session' })).json()
    expect(created).toMatchObject({ result: { ok: true, value: { sessionId: 'workspace-rpc-session' } } })
    const session = await apiFetch(restart.url, restart.token, '/api/v1/sessions/workspace-rpc-session')
    expect(await session.json()).toMatchObject({ workspaceDir: canonicalPath })
    expect(await (await restart.rpc('workspace/create', { path })).json()).toMatchObject({
      result: { ok: true, value: { created: false, workspace: { workspaceId, sessionIds: ['workspace-rpc-session'] } } },
    })

    expect(await (await apiFetch(restart.url, restart.token,
      '/api/v1/workspaces?path=' + encodeURIComponent(canonicalPath), { method: 'DELETE' })).json())
      .toMatchObject({ removed: true })
    expect(await (await restart.rpc('session/create', { workspaceId })).json())
      .toMatchObject({ result: { ok: false, error: { code: 'workspace/not-found' } } })

    const reopened = await Promise.all([restart.rpc('workspace/create', { path }), restart.rpc('workspace/create', { path })])
    const replies = await Promise.all(reopened.map(response => response.json()))
    expect(replies.map(reply => reply.result.value.created).sort()).toEqual([false, true])
    const identities = new Set(replies.map(reply => reply.result.value.workspace.workspaceId))
    expect(identities.size).toBe(1)
    expect(identities.has(workspaceId)).toBe(false)
    await restart.stop()
  })

  it('creates the first-use Workspace from an empty profile and never duplicates it', async () => {
    const stateDir = makeScratchDir()
    const documentsDir = join(stateDir, 'Documents')
    const launch = async () => {
      const host = spawnDesktopHost([
        '--state-dir', stateDir, '--documents-dir', documentsDir, launchSecretArgument(SECRET),
      ])
      await host.waitForMessage((msg) => isMessageType(msg, 'starting'))
      host.child.send({ type: 'secret', secret: SECRET })
      const { url, token } = await host.waitForMessage((msg) => isMessageType(msg, 'url')) as { url: string; token: string }
      return {
        url, token,
        async initializeDefault(credential = token) {
          return apiFetch(url, credential, '/api/workspace/initializeDefault', {
            method: 'POST',
            body: JSON.stringify({
              type: 'client-request',
              rpcId: 'workspace/initializeDefault',
              method: 'workspace/initializeDefault',
              payload: { args: {} },
            }),
          })
        },
        async stop() {
          host.child.send({ type: 'shutdown' })
          expect((await host.waitForExit()).code).toBe(0)
        },
      }
    }

    const first = await launch()
    expect((await first.initializeDefault('invalid-token')).status).toBe(401)
    expect(await (await apiFetch(first.url, first.token, '/api/v1/workspaces')).json()).toEqual({ items: [] })

    const initialized = await (await first.initializeDefault()).json()
    expect(initialized).toMatchObject({
      result: { ok: true, value: { workspace: { path: join(documentsDir, 'deepseek-harness', 'default-workspace') } } },
    })
    const { path: createdPath } = initialized.result.value.workspace as { path: string }
    expect(existsSync(createdPath)).toBe(true)

    // Concurrent and repeat calls in the same launch adopt the same Workspace.
    const repeats = await Promise.all([first.initializeDefault(), first.initializeDefault(), first.initializeDefault()])
    for (const reply of await Promise.all(repeats.map(response => response.json()))) {
      expect(reply).toMatchObject({ result: { ok: true } })
    }
    const listed = await (await apiFetch(first.url, first.token, '/api/v1/workspaces')).json() as {
      items: { path: string }[]
    }
    expect(listed.items).toHaveLength(1)
    expect(listed.items[0]).toMatchObject({ path: createdPath })
    await first.stop()

    // A restart recovers the Workspace instead of creating a second one.
    const restart = await launch()
    expect(await (await restart.initializeDefault()).json()).toMatchObject({ result: { ok: true } })
    const recovered = await (await apiFetch(restart.url, restart.token, '/api/v1/workspaces')).json() as {
      items: { path: string }[]
    }
    expect(recovered.items).toHaveLength(1)
    expect(recovered.items[0]).toMatchObject({ path: createdPath })
    await restart.stop()
  })

  it('completes §8.13 handshake, serves §8 HTTP routes, enforces §11.3 single-Host lock, and shuts down cleanly over IPC', async () => {
    const stateDir = makeScratchDir()
    const memoryDir = join(stateDir, 'memory')
    const manifestsDir = join(stateDir, 'plugin-manifests')

    // Seed one memory entry containing "重试" so GET /api/v1/memory/search?q=重试 exercises the live LIKE path.
    const seededMemory = new AmeMemoryStore(join(memoryDir, 'ame.sqlite'))
    try {
      seededMemory.applyOperation({
        opType: 'create',
        actor: 'e2e-seed',
        reason: 'Seed Chinese memory entry for desktop-host e2e search test',
        candidate: {
          type: 'fact',
          scope: 'workspace:demo',
          excerpt: '修复 webhook 重试退避逻辑',
          evidenceRefs: [{ sessionId: 'sess-e2e-1', seqRange: [1, 2] }],
        },
      })
    } finally {
      seededMemory.close()
    }

    // Stage a local plugin manifest with incompatible `engines.dsh` for §8.10 preflight testing.
    mkdirSync(manifestsDir, { recursive: true })
    writeFileSync(
      join(manifestsDir, 'incompat-plugin.json'),
      JSON.stringify({
        name: 'incompat-plugin',
        version: '1.0.0',
        engines: { dsh: '>=9.0.0' },
      }),
      'utf8',
    )

    // Pre-seed a Channel-Pack vault credential before spawning desktop-host to verify live bootstrapFromVault() + secret/path redaction.
    const ofmVaultDir = join(stateDir, 'llm', 'our-free-model', 'vault')
    mkdirSync(ofmVaultDir, { recursive: true })
    const seededSecret = 'e2e_zcode_secret_never_leak_4242'
    writeFileSync(
      join(ofmVaultDir, 'ZCODE_ACCOUNT_e2e1.json'),
      JSON.stringify({
        schemaVersion: 1,
        accountId: 'ZCODE_ACCOUNT_e2e1',
        provider: 'zcode',
        label: 'E2E ZCode',
        createdAt: '2026-11-26T00:00:00.000Z',
        updatedAt: '2026-11-26T00:00:00.000Z',
        data: { apiKey: seededSecret },
      }),
      'utf8',
    )

    // 1. Spawn real built desktop-host binary with IPC + launch secret + state directory.
    const host = spawnDesktopHost([
      '--state-dir',
      stateDir,
      launchSecretArgument(SECRET),
    ])

    // 2. Full §8.13 handshake: starting -> send secret -> receive url + token.
    const startingMsg = await host.waitForMessage((msg) => isMessageType(msg, 'starting'))
    expect(startingMsg).toStrictEqual({ type: 'starting' })

    host.child.send({ type: 'secret', secret: SECRET })

    const urlMsg = (await host.waitForMessage((msg) => isMessageType(msg, 'url'))) as {
      readonly type: 'url'
      readonly url: string
      readonly token: string
    }
    expect(urlMsg.type).toBe('url')
    expect(urlMsg.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/u)
    expect(urlMsg.token).toMatch(/^[0-9a-f]{32}$/u)

    const { url: origin, token } = urlMsg

    // A freshly ingested ticket has no verified delivery: acceptance must be refused.
    const triggerRes = await apiFetch(origin, token, '/api/v1/triggers', {
      method: 'POST',
      body: JSON.stringify({
        source: 'local',
        thread: 'desktop-e2e',
        externalId: 'e2e-msg-1',
        text: 'Fix webhook retry handling',
      }),
    })
    expect(triggerRes.status).toBe(202)
    const triggerBody = (await triggerRes.json()) as {
      readonly triggerId: string
      readonly disposition: string
      readonly ticketId?: string
    }
    expect(triggerBody.disposition).toBe('accepted')
    expect(triggerBody.ticketId).toBeTypeOf('string')
    const ticketId = triggerBody.ticketId ?? ''
    expect(ticketId.length).toBeGreaterThan(0)

    const listRes = await apiFetch(origin, token, '/api/v1/tickets')
    expect(listRes.status).toBe(200)
    const listBody = (await listRes.json()) as {
      readonly items: ReadonlyArray<{ readonly ticketId: string }>
    }
    expect(listBody.items.some((item) => item.ticketId === ticketId)).toBe(true)

    const detailRes = await apiFetch(origin, token, `/api/v1/tickets/${ticketId}`)
    expect(detailRes.status).toBe(200)
    const detailBody = (await detailRes.json()) as {
      readonly ticketId: string
      readonly stage: { readonly stage: string }
    }
    expect(detailBody.ticketId).toBe(ticketId)

    const decideRes = await apiFetch(origin, token, `/api/v1/tickets/${ticketId}/decide`, {
      method: 'POST',
      body: JSON.stringify({ action: 'accept' }),
    })
    const refusal: unknown = await decideRes.json()
    expect(decideRes.status, JSON.stringify(refusal)).toBe(409)
    expect(refusal).toMatchObject({ error: { code: 'TICKET_ACCEPTANCE_NOT_READY' } })
    const afterDecision = await apiFetch(origin, token, `/api/v1/tickets/${ticketId}`)
    expect(afterDecision.status).toBe(200)
    expect(await afterDecision.json()).not.toMatchObject({ stage: { stage: 'ended' } })

    // 4. §8.9 Memory search: 2-char Chinese query (200) and empty query (400 empty-query).
    const searchOkRes = await apiFetch(
      origin,
      token,
      `/api/v1/memory/search?q=${encodeURIComponent('重试')}`,
    )
    expect(searchOkRes.status).toBe(200)
    const searchOkBody = (await searchOkRes.json()) as {
      readonly items: ReadonlyArray<{ readonly excerpt: string }>
      readonly nextCursor: string | null
    }
    expect(searchOkBody.items.length).toBeGreaterThanOrEqual(1)
    expect(searchOkBody.items[0]?.excerpt).toContain('重试')

    const searchEmptyRes = await apiFetch(origin, token, '/api/v1/memory/search?q=')
    expect(searchEmptyRes.status).toBe(400)
    const searchEmptyBody = (await searchEmptyRes.json()) as {
      readonly error: { readonly code: string }
    }
    expect(searchEmptyBody.error.code).toBe('empty-query')

    // 5. §8.10 Plugin install: invalid spec (400) and incompatible engines.dsh (422).
    const invalidPluginRes = await apiFetch(origin, token, '/api/v1/plugins/install', {
      method: 'POST',
      body: JSON.stringify({ spec: 'bad spec; rm -rf /' }),
    })
    expect(invalidPluginRes.status).toBe(400)
    const invalidPluginBody = (await invalidPluginRes.json()) as {
      readonly error: { readonly code: string }
    }
    expect(invalidPluginBody.error.code).toBe('invalid-params')

    const incompatPluginRes = await apiFetch(origin, token, '/api/v1/plugins/install', {
      method: 'POST',
      body: JSON.stringify({ spec: 'incompat-plugin@1.0.0' }),
    })
    expect(incompatPluginRes.status).toBe(422)
    const incompatPluginBody = (await incompatPluginRes.json()) as {
      readonly error: { readonly code: string }
    }
    expect(incompatPluginBody.error.code).toBe('compat-preflight-failed')

    // 6. §8.11 Health and State.
    const healthRes = await apiFetch(origin, token, '/api/v1/health')
    expect(healthRes.status).toBe(200)
    const healthBody = (await healthRes.json()) as { readonly status: string }
    expect(healthBody.status).toBe('ok')

    const stateRes = await apiFetch(origin, token, '/api/v1/state')
    expect(stateRes.status).toBe(200)
    const stateBody = (await stateRes.json()) as {
      readonly watchdog: { readonly status: string }
    }
    expect(stateBody.watchdog.status).toBe('healthy')

    // 6b. Mounted LLM providers, models, context profiles, and redacted account pools.
    const llmProvidersRes = await apiFetch(origin, token, '/api/v1/llm/providers')
    expect(llmProvidersRes.status).toBe(200)
    const llmProvidersBody = (await llmProvidersRes.json()) as {
      readonly items: ReadonlyArray<{ readonly id: string }>
    }
    expect(llmProvidersBody.items.map((p) => p.id)).toEqual(expect.arrayContaining([
      'lm-studio',
      'ollama',
      'our-free-model',
      'our-free-model-region',
      'qoder',
      'qodercn',
      'trae',
      'workbuddy',
      'workbuddy-global',
      'zcode',
    ]))
    const failover = await apiFetch(origin, token, '/api/v1/llm/failover')
    expect(failover.status).toBe(200)
    expect(await failover.json()).toMatchObject({ autoFailoverEnabled: false, failoverChain: [] })
    const llmHealth = await apiFetch(origin, token, '/api/v1/llm/health')
    expect(llmHealth.status).toBe(200)
    expect(await llmHealth.json()).toMatchObject({ sealing: {
      available: expect.any(Boolean), degraded: expect.any(Boolean),
    } })

    const llmModelsRes = await apiFetch(origin, token, '/api/v1/llm/models')
    expect(llmModelsRes.status).toBe(200)
    const llmModelsBody = (await llmModelsRes.json()) as {
      readonly items: ReadonlyArray<{ readonly provider: string; readonly id: string }>
    }
    expect(llmModelsBody.items.length).toBeGreaterThanOrEqual(100)
    expect(llmModelsBody.items.some((m) => m.provider === 'workbuddy' && m.id === 'deepseek-v4-pro')).toBe(true)
    expect(llmModelsBody.items.some((m) => m.provider === 'workbuddy-global' && m.id === 'deepseek-v4.1-flash')).toBe(true)
    expect(llmModelsBody.items.some((m) => m.provider === 'our-free-model' && m.id === 'jev-1.13-free')).toBe(true)
    expect(llmModelsBody.items.some((m) => m.provider === 'zcode' && m.id === 'GLM-5.3-Flash')).toBe(true)

    const llmProfileRes = await apiFetch(
      origin,
      token,
      '/api/v1/llm/models/qodercn/dmodel/context-profile',
    )
    expect(llmProfileRes.status).toBe(200)
    const llmProfileBody = (await llmProfileRes.json()) as {
      readonly profile: { readonly effectiveContextWindow: number }
    }
    expect(llmProfileBody.profile.effectiveContextWindow).toBe(850_000)

    const llmPoolsRes = await apiFetch(origin, token, '/api/v1/llm/pools')
    expect(llmPoolsRes.status).toBe(200)
    const llmPoolsText = await llmPoolsRes.text()
    expect(llmPoolsText).not.toContain(seededSecret)
    expect(llmPoolsText).not.toContain('vaultDir')
    expect(llmPoolsText).not.toContain('probeStorePath')
    const llmPoolsBody = JSON.parse(llmPoolsText) as {
      readonly pools: Readonly<Record<string, { readonly totalAccounts?: number }>>
    }
    expect(Object.keys(llmPoolsBody.pools).sort()).toEqual([
      'qoder',
      'qodercn',
      'trae',
      'workbuddy',
      'workbuddy-global',
      'zcode',
    ])
    // Verify pre-seeded vault account was recovered via bootstrapFromVault() on Host startup.
    expect(llmPoolsBody.pools['zcode']?.totalAccounts).toBe(1)

    // 7. §11.3 Single-Host lock: second child against same --state-dir exits non-zero fast.
    const secondStart = Date.now()
    const secondHost = spawnDesktopHost(
      ['--state-dir', stateDir, launchSecretArgument('second-secret')],
      false,
    )
    const secondExit = await secondHost.waitForExit(10_000)
    const secondElapsedMs = Date.now() - secondStart
    expect(secondExit.code).not.toBe(0)
    expect(secondElapsedMs).toBeLessThan(8_000)
    expect(secondHost.stderr().toLowerCase()).toContain('state directory')

    // 8. §8.13 Graceful shutdown via IPC: send { type: 'shutdown' } -> receive shutdown-complete + exit 0 + lock released.
    host.child.send({ type: 'shutdown' })
    const shutdownComplete = await host.waitForMessage((msg) =>
      isMessageType(msg, 'shutdown-complete'),
    )
    expect(shutdownComplete).toStrictEqual({ type: 'shutdown-complete' })

    const exitResult = await host.waitForExit(10_000)
    expect(exitResult.code).toBe(0)
    expect(await lockHeldBySomeone(stateDir)).toBe(false)
  })

  it('refuses a launch when the Shell sends the wrong secret and releases the state directory lock', async () => {
    const stateDir = makeScratchDir()
    const host = spawnDesktopHost([
      '--state-dir',
      stateDir,
      launchSecretArgument(SECRET),
    ])

    await host.waitForMessage((msg) => isMessageType(msg, 'starting'))
    host.child.send({ type: 'secret', secret: 'wrong-secret' })

    const exitResult = await host.waitForExit(10_000)
    expect(exitResult.code).not.toBe(0)
    expect(host.messages.some((msg) => isMessageType(msg, 'url'))).toBe(false)
    expect(host.stderr()).toContain('launch refused')
    expect(await lockHeldBySomeone(stateDir)).toBe(false)
  })

  it('exits with code 2 and English usage on invalid CLI flags', async () => {
    const host = spawnDesktopHost(['--port', '99999'], false)
    const exitResult = await host.waitForExit(10_000)
    expect(exitResult.code).toBe(2)
    expect(host.stderr()).toContain('usage: tzs-desktop-host')
  })
})
