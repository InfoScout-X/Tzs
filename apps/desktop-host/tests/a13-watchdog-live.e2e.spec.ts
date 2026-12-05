// reuse-exempt: Exercises the shipped Host entry rather than injecting Watchdog wiring from a test.
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { launchSecretArgument } from '@tzs/desktop-ipc'
import { createMessagesProvider } from '@tzs/llm-providers'
import { expect, it } from 'vitest'
import { startLoopbackServer } from '../../../packages/platform/updater/tests/helpers.ts'

interface HostReady { readonly url: string; readonly token: string }
interface WorkerState {
  readonly watchdog: { readonly scanTotal?: number; readonly activeWorkers?: number; readonly lastResult?: string }
  readonly workers: { readonly running: number }
}

it('scans an actual in-process Worker in the built desktop Host', { timeout: 35_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'tzs-a13-live-'))
  const stateDir = join(directory, 'state')
  const workspaceDir = join(directory, 'workspace')
  await Promise.all([mkdir(stateDir), mkdir(workspaceDir)])
  let reachedModel = false
  const release = Promise.withResolvers<void>()
  const server = await startLoopbackServer(async (request, response) => {
    if (request.method !== 'POST' || request.url?.endsWith('/messages') !== true) {
      response.writeHead(404).end()
      return
    }
    for await (const _chunk of request) { /* consume the synthetic request only */ }
    reachedModel = true
    await release.promise
    if (response.destroyed) return
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    for (const event of [
      { type: 'message_start', message: { usage: { input_tokens: 4, output_tokens: 0 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Synthetic A13 complete.' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 4 } },
      { type: 'message_stop' },
    ]) response.write('data: ' + JSON.stringify(event) + '\n\n')
    response.end()
  })
  const root = resolve(import.meta.dirname, '../../..')
  const secret = 'watchdog-host-loopback-fixture'
  const child = spawn(process.execPath, [
    join(root, 'apps/desktop-host/lib/index.js'), '--state-dir', stateDir, '--port', '0', launchSecretArgument(secret),
  ], {
    cwd: root,
    env: {
      ...process.env,
      ANTHROPIC_API_KEY: 'loopback-fixture-key',
      TZS_MESSAGES_BASE_URL: server.origin,
      TZS_MESSAGES_MODEL: 'a13-live-fixture',
      TZS_MESSAGES_CONTEXT_WINDOW: '32768',
    },
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  })
  const exited = once(child, 'exit')
  let stderr = ''
  child.stderr?.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk })
  const ready = Promise.withResolvers<HostReady>()
  child.on('message', (message: { type?: string } & Partial<HostReady>) => {
    if (message.type === 'starting') child.send({ type: 'secret', secret })
    if (message.type === 'url' && message.url !== undefined && message.token !== undefined) {
      ready.resolve({ url: message.url, token: message.token })
    }
  })
  void exited.then(([code]) => ready.reject(new Error('Host exited ' + String(code) + '\n' + stderr)))
  const bootTimer = setTimeout(() => ready.reject(new Error('Host readiness timed out\n' + stderr)), 12_000)
  try {
    const { url, token } = await ready.promise.finally(() => clearTimeout(bootTimer))
    const call = (path: string, data?: unknown) => fetch(url + '/api/v1' + path, {
      method: data === undefined ? 'GET' : 'POST',
      headers: { authorization: 'Bearer ' + token, 'x-tzs-request': '1', 'content-type': 'application/json' },
      ...(data === undefined ? {} : { body: JSON.stringify(data) }),
      signal: AbortSignal.timeout(4_000),
    })
    const snapshot = async (): Promise<WorkerState> => {
      const response = await call('/state')
      expect(response.status).toBe(200)
      return await response.json() as WorkerState
    }
    await expect.poll(async () => (await snapshot()).watchdog.scanTotal ?? 0, { timeout: 7_500 }).toBeGreaterThan(0)
    const started = await snapshot()

    const provider = createMessagesProvider({ baseUrl: server.origin, apiKey: 'loopback-fixture-key', models: [] }).id
    const ticket = await call('/tasks', {
      workspaceDir, provider, modelId: 'a13-live-fixture', text: 'Return a short text greeting. Do not call tools.',
    })
    expect(ticket.status, await ticket.text()).toBe(202)
    await expect.poll(() => reachedModel, { timeout: 6_000 }).toBe(true)
    await expect.poll(async () => {
      const state = await snapshot()
      return {
        scanAdvanced: (state.watchdog.scanTotal ?? 0) > (started.watchdog.scanTotal ?? 0),
        active: state.watchdog.activeWorkers,
        status: state.watchdog.lastResult,
        running: state.workers.running,
      }
    }, { timeout: 8_000 }).toEqual({ scanAdvanced: true, active: 1, status: 'healthy', running: 1 })
    release.resolve()
    await expect.poll(async () => {
      const state = await snapshot()
      return [state.watchdog.activeWorkers, state.workers.running]
    }, { timeout: 8_000 }).toEqual([0, 0])
  } finally {
    clearTimeout(bootTimer)
    release.resolve()
    if (child.connected) child.send({ type: 'shutdown' }, error => { if (error && child.exitCode === null) child.kill() })
    const stopTimer = setTimeout(() => { child.kill() }, 4_000)
    await exited.finally(() => clearTimeout(stopTimer))
    await server.close()
    await rm(directory, { recursive: true, force: true, maxRetries: 4, retryDelay: 40 })
  }
})

