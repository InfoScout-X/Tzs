// reuse-exempt: Boots the real Cordis tree and the built Host over loopback HTTP; the launcher mirrors the existing host specs.
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, onTestFinished } from 'vitest'
import { Context } from '@tzs/cordis'
import { RemoteError } from '@tzs/typert-protocol'
import { TypertRegistry } from '@tzs/typert-registry'
import { validateTypertManifest } from '@tzs/typert-loader'
import { TYPERT as remoteAccessDescriptors } from '@tzs/api-remote-access/typert'
import { TYPERT as agentPresetDescriptors } from '@tzs/agent-preset-registry/typert'
import { RemoteAccessService } from '@tzs/api-remote-access'
import { WebRuntime } from '@tzs/web'
import {
  DESKTOP_CAPABILITIES, canRequest, capabilityHealth, classifyRemoteFailure, createCapabilityHttpHandler,
  liveRemoteEndpoints, readCapabilities,
  type CapabilityReport,
} from '../src/capability-manifest.ts'

const HOST_ENTRY = resolve(import.meta.dirname, '../lib/index.js')

function entry(report: CapabilityReport, endpoint: string) {
  return [...report.required, ...report.optional].find(candidate => candidate.endpoint === endpoint)
}

/** Launch the built Host exactly as the desktop Shell does, with a random bearer token. */
async function launchHost(stateDir: string) {
  const secret = randomBytes(16).toString('hex')
  const child = spawn(process.execPath, [
    HOST_ENTRY, '--state-dir', stateDir, '--port', '0', '--version', 'test', '--build', 'test',
    `--tzs-secret=${secret}`,
  ], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'], windowsHide: true })
  const stderr: string[] = []
  child.stderr?.on('data', (chunk: Buffer) => stderr.push(chunk.toString('utf8')))
  const ready = new Promise<{ origin: string; token: string }>((done, reject) => {
    const timer = setTimeout(() => reject(new Error(`Host timeout: ${stderr.join('')}`)), 30_000)
    child.on('message', (message: unknown) => {
      const frame = message as { type?: string; url?: string; token?: string }
      if (frame.type === 'starting') child.send({ type: 'secret', secret })
      if (frame.type === 'url' && frame.url !== undefined && frame.token !== undefined) {
        clearTimeout(timer)
        done({ origin: frame.url, token: frame.token })
      }
    })
    child.once('exit', code => {
      clearTimeout(timer)
      reject(new Error(`Host exited early (${String(code)}): ${stderr.join('')}`))
    })
  })
  const { origin, token } = await ready
  const stop = async (): Promise<void> => {
    if (child.exitCode !== null) return
    await new Promise<void>(done => {
      const timer = setTimeout(() => { child.kill(); done() }, 8_000)
      child.once('exit', () => { clearTimeout(timer); done() })
      if (child.connected) child.send({ type: 'shutdown' })
      else child.kill()
    })
  }
  return { origin, token, stop, stderr: () => stderr.join('') }
}

/** POST a well-formed envelope with empty args: a claimed endpoint answers its own typed result. */
async function probeRemote(origin: string, token: string, endpoint: string) {
  const response = await fetch(`${origin}/api/${endpoint}`, {
    method: 'POST',
    headers: { 'x-tzs-request': '1', authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'client-request', rpcId: 'a02-probe', method: endpoint, payload: { args: {} } }),
    signal: AbortSignal.timeout(10_000),
  })
  return { status: response.status, body: await response.text() }
}

describe('capability manifest: live registry semantics', () => {
  const contexts: Context[] = []
  afterEach(async () => {
    while (contexts.length > 0) await contexts.pop()?.fiber.dispose()
  })

  async function emptyTree(): Promise<Context> {
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(TypertRegistry)
    return ctx
  }

  it('reads a registered endpoint as unavailable until its Service mounts, and follows disposal', async () => {
    const ctx = await emptyTree()
    ctx.typert.register(validateTypertManifest('@tzs/api-remote-access', remoteAccessDescriptors))

    let report = readCapabilities(ctx, 0)
    expect(report.status).toBe('failed')
    expect(report.missingRequired).toContain('remoteAccess.follow')
    expect(entry(report, 'remoteAccess/follow')).toMatchObject({
      state: 'unavailable', reason: 'service-not-mounted', requestPolicy: 'do-not-send',
    })
    expect(canRequest(report, 'remoteAccess/follow')).toBe(false)
    expect(capabilityHealth(report)).toMatchObject({ name: 'capabilities', status: 'down' })

    const fiber = await ctx.plugin(RemoteAccessService)
    report = readCapabilities(ctx, 0)
    expect(entry(report, 'remoteAccess/follow')).toMatchObject({ state: 'available', requestPolicy: 'send' })
    expect(canRequest(report, 'remoteAccess/follow')).toBe(true)
    expect(report.missingRequired).not.toContain('remoteAccess.follow')
    // Other required endpoints stay missing, so readiness is still failed and the diagnostic is not redacted away.
    expect(report.status).toBe('failed')
    expect(report.diagnostics.some(line => line.includes('session/list'))).toBe(true)

    await fiber.dispose()
    report = readCapabilities(ctx, 0)
    expect(entry(report, 'remoteAccess/follow')).toMatchObject({
      state: 'unavailable', reason: 'service-not-mounted', requestPolicy: 'do-not-send',
    })
  })

  it('makes an optional entry actionable only while its Service is mounted', async () => {
    const ctx = await emptyTree()
    const before = readCapabilities(ctx, 0)
    expect(entry(before, 'web/listProviders')).toMatchObject({
      requirement: 'optional', state: 'unavailable', requestPolicy: 'do-not-send',
    })
    expect(canRequest(before, 'web/listProviders')).toBe(false)

    const fiber = await ctx.plugin(WebRuntime)
    const mounted = readCapabilities(ctx, 0)
    expect(liveRemoteEndpoints(ctx).has('web/listProviders')).toBe(true)
    expect(entry(mounted, 'web/listProviders')).toMatchObject({ state: 'available', requestPolicy: 'send' })
    expect(canRequest(mounted, 'web/listProviders')).toBe(true)
    // Mounting an optional entry never changes readiness.
    expect(mounted.missingRequired).toStrictEqual(before.missingRequired)

    await fiber.dispose()
    expect(canRequest(readCapabilities(ctx, 0), 'web/listProviders')).toBe(false)
  })

  it('reports a registered-but-unmounted optional Service as unavailable, not as a missing resource', async () => {
    const ctx = await emptyTree()
    // The shipped desktop registers the preset descriptors but composes no preset roster.
    ctx.typert.register(validateTypertManifest('@tzs/agent-preset-registry', agentPresetDescriptors))
    const report = readCapabilities(ctx, 0)
    expect(entry(report, 'agentPresets/list')).toMatchObject({
      state: 'unavailable', reason: 'service-not-mounted', requestPolicy: 'do-not-send',
    })
    expect(report.status).toBe('failed')
  })
})

describe('capability failure classification', () => {
  it('separates unavailability, permission refusal, and a missing resource', () => {
    expect(classifyRemoteFailure(new RemoteError('gateway/invocation-unavailable', 'no route', { endpoint: 'web/listProviders' }))).toBe('unavailable')
    expect(classifyRemoteFailure({ code: 'gateway/service-unavailable', message: 'absent' })).toBe('unavailable')
    expect(classifyRemoteFailure({ code: 'gateway/internal', message: 'client api: web/listProviders failed: HTTP 404' })).toBe('unavailable')
    expect(classifyRemoteFailure({ code: 'remote-access/denied', message: 'access denied (session)' })).toBe('forbidden')
    expect(classifyRemoteFailure({ code: 'gateway/internal', message: 'HTTP 403' })).toBe('forbidden')
    expect(classifyRemoteFailure({ code: 'session-status/not-found', message: 'Session no longer exists' })).toBe('not-found')
    expect(classifyRemoteFailure({ code: 'not-found' })).toBe('not-found')
    expect(classifyRemoteFailure(new Error('boom'))).toBe('other')
  })
})

describe('capability HTTP entry', () => {
  it('serves the report and readiness flag without leaking paths', async () => {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    await ctx.plugin(TypertRegistry)
    const handler = createCapabilityHttpHandler({ read: () => readCapabilities(ctx, 0) })
    const server = createServer((request, response) => {
      if (!handler(request, response)) {
        response.writeHead(404, { 'content-type': 'text/plain' })
        response.end('not found')
      }
    })
    await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
    onTestFinished(() => new Promise<void>(done => server.close(() => { done() })))
    const { port } = server.address() as AddressInfo
    const base = `http://127.0.0.1:${String(port)}`

    const response = await fetch(`${base}/api/v1/capabilities`)
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('no-store')
    const text = await response.text()
    const payload = JSON.parse(text) as {
      status: string; readiness: { ready: boolean }; required: unknown[]; optional: unknown[]; diagnostics: string[]
    }
    expect(payload.status).toBe('failed')
    expect(payload.readiness.ready).toBe(false)
    expect(payload.required.length).toBeGreaterThan(0)
    expect(payload.optional.length).toBeGreaterThan(0)
    expect(payload.diagnostics.join('\n')).toContain('session/list')
    expect(text).not.toMatch(/[A-Za-z]:\\|\\Users\\|\/home\//)

    const wrong = await fetch(`${base}/api/v1/capabilities`, { method: 'POST', body: '{}' })
    expect(wrong.status).toBe(405)
    expect(wrong.headers.get('allow')).toBe('GET')

    const other = await fetch(`${base}/api/v1/not-capabilities`)
    expect(other.status).toBe(404)
  })
})

describe('production entry: declared capabilities against the built Host', () => {
  const dirs: string[] = []
  afterEach(() => {
    while (dirs.length > 0) {
      try {
        rmSync(dirs.pop() as string, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
      } catch {
        // The stopped Host may still release a log handle; the temp directory is disposable.
      }
    }
  })

  it('answers every required endpoint and keeps optional entries either typed-unavailable or unclaimed', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'tzs-a02-state-'))
    dirs.push(stateDir)
    const first = await launchHost(stateDir)
    let second: Awaited<ReturnType<typeof launchHost>> | undefined
    try {
      const results: Array<{ endpoint: string; status: number; body: string }> = []
      for (const declaration of DESKTOP_CAPABILITIES.filter(candidate => candidate.requirement === 'required')) {
        results.push({ endpoint: declaration.endpoint, ...await probeRemote(first.origin, first.token, declaration.endpoint) })
      }
      for (const result of results) {
        // A claimed endpoint always answers with a typed envelope; a 404 would mean the method is not mounted.
        expect(result.status, `${result.endpoint} → ${String(result.status)} ${result.body.slice(0, 120)}`).toBe(200)
        expect(result.body, result.endpoint).toContain('"type":"server-response"')
        expect(result.body, result.endpoint).not.toContain('gateway/invocation-unavailable')
      }

      const capabilities = await fetch(`${first.origin}/api/v1/capabilities`, {
        headers: { 'x-tzs-request': '1', authorization: `Bearer ${first.token}` },
        signal: AbortSignal.timeout(10_000),
      })
      expect(capabilities.status).toBe(200)
      const report = await capabilities.json() as {
        status: string; readiness: { ready: boolean }; required: Array<{ endpoint: string; state: string }>
        optional: Array<{ endpoint: string; state: string; reason?: string; requestPolicy: string }>
      }
      expect(report.status).toBe('ready')
      expect(report.readiness.ready).toBe(true)
      expect(report.required.every(entry => entry.state === 'available')).toBe(true)
      for (const endpoint of ['web/listProviders', 'dynamicCordisRunner/inventory', 'dynamicCordisRunner/syncInspectManifest']) {
        expect(report.optional.find(entry => entry.endpoint === endpoint)).toMatchObject({
          state: 'unavailable', reason: 'not-registered', requestPolicy: 'do-not-send',
        })
      }
      expect(report.optional.find(entry => entry.endpoint === 'agentPresets/list')).toMatchObject({
        state: 'unavailable', reason: 'service-not-mounted', requestPolicy: 'do-not-send',
      })

      const health = await fetch(`${first.origin}/api/v1/health`, {
        headers: { 'x-tzs-request': '1', authorization: `Bearer ${first.token}` },
        signal: AbortSignal.timeout(10_000),
      })
      const healthBody = await health.json() as { checks: Array<{ name: string; status: string }> }
      expect(healthBody.checks.find(check => check.name === 'capabilities')?.status).toBe('ok')

      const optional = await Promise.all(
        DESKTOP_CAPABILITIES.filter(candidate => candidate.requirement === 'optional')
          .map(async candidate => ({ endpoint: candidate.endpoint, ...await probeRemote(first.origin, first.token, candidate.endpoint) })),
      )
      const byEndpoint = new Map(optional.map(result => [result.endpoint, result]))
      // These three are not composed in the shipped desktop: the Gateway claims no method, so the page must not ask.
      expect(byEndpoint.get('web/listProviders')?.status).toBe(404)
      expect(byEndpoint.get('dynamicCordisRunner/inventory')?.status).toBe(404)
      expect(byEndpoint.get('dynamicCordisRunner/syncInspectManifest')?.status).toBe(404)
      // The preset roster is declared to the Gateway but has no Service: a typed unavailable, not a 404.
      expect(byEndpoint.get('agentPresets/list')?.status).toBe(200)
      expect(byEndpoint.get('agentPresets/list')?.body).toContain('gateway/service-unavailable')

      // Restart on the same state directory: the same capabilities, no drift from persisted state.
      await first.stop()
      second = await launchHost(stateDir)
      const afterRestart = await probeRemote(second.origin, second.token, 'session/list')
      expect(afterRestart.status).toBe(200)
      expect((await probeRemote(second.origin, second.token, 'web/listProviders')).status).toBe(404)
    } finally {
      await first.stop()
      await second?.stop()
    }
  }, 180_000)
})
