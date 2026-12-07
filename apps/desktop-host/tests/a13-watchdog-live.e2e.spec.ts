// reuse-exempt: Exercises the shipped Host entry rather than injecting Watchdog wiring from a test.
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { launchSecretArgument } from '@tzs/desktop-ipc'
import { createMessagesProvider } from '@tzs/llm-providers'
import { expect, it } from 'vitest'
import { startLoopbackServer } from '../../../packages/platform/updater/tests/helpers.ts'

interface HostReady { readonly url: string; readonly token: string }
interface WorkerState {
  readonly watchdog: { readonly scanTotal?: number; readonly activeWorkers?: number; readonly lastResult?: string }
  readonly workers: {
    readonly running: number
    readonly queued: number
    readonly slotUsage?: { readonly automatic: number; readonly human: number; readonly humanExtra: number }
  }
}

it('scans an actual in-process Worker in the built desktop Host', { timeout: 70_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'tzs-a13-live-'))
  const stateDir = join(directory, 'state')
  const workspaceDir = join(directory, 'workspace')
  const nested = join(workspaceDir, 'nested')
  const other = join(directory, 'other')
  await Promise.all([mkdir(stateDir), mkdir(nested, { recursive: true }), mkdir(other)])
  execFileSync('git', ['init', '--quiet'], { cwd: workspaceDir, windowsHide: true })
  let reachedModel = false
  const modelInputs: string[] = []
  let release = Promise.withResolvers<void>()
  const server = await startLoopbackServer(async (request, response) => {
    if (request.method !== 'POST' || request.url?.endsWith('/messages') !== true) {
      response.writeHead(404).end()
      return
    }
    let input = ''
    for await (const chunk of request) input += String(chunk)
    modelInputs.push(input)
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
      TZS_WORKER_AUTOMATION_SOURCES: 'ci,nightly',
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
    const call = (path: string, data?: unknown, method = data === undefined ? 'GET' : 'POST') => fetch(url + '/api/v1' + path, {
      method,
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
    const initialTicket = await ticket.text()
    expect(ticket.status, initialTicket).toBe(202)
    const { ticketId: initialTicketId } = JSON.parse(initialTicket) as { ticketId: string }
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


    // The human reviews the completed result; the ordinary Host must start one
    // new attempt, advancing the same ticket's lease rather than stranding a queued note.
    const reviewedPath = '/tickets/' + initialTicketId
    const detail = await call(reviewedPath)
    expect(detail.status).toBe(200)
    const beforeReview = await detail.json() as { readonly revision: number; readonly stage: { readonly stage: string; readonly action?: string } }
    expect(beforeReview.stage).toEqual({ stage: 'person', action: 'review' })
    reachedModel = false
    release = Promise.withResolvers<void>()
    const reviewResponse = await fetch(url + '/api/v1' + reviewedPath + '/decide', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'x-tzs-request': '1', 'content-type': 'application/json',
        'if-match': String(beforeReview.revision), 'idempotency-key': 'a13-live-settled-rework' },
      body: JSON.stringify({ action: 'rework', text: 'Give a different short text greeting. Do not call tools.' }),
      signal: AbortSignal.timeout(4_000),
    })
    expect(reviewResponse.status, await reviewResponse.text()).toBe(200)
    await expect.poll(() => reachedModel, { timeout: 8_000 }).toBe(true)
    expect(modelInputs.filter(input => input.includes('Give a different short text greeting. Do not call tools.'))).toHaveLength(1)
    const attemptsDb = new DatabaseSync(join(stateDir, 'orchestrator.sqlite'), { readOnly: true })
    try {
      expect(attemptsDb.prepare('SELECT attempt, lease_epoch, state FROM assignment WHERE ticket_id = ? ORDER BY attempt').all(initialTicketId))
        .toEqual([{ attempt: 1, lease_epoch: 1, state: 'ended' }, { attempt: 2, lease_epoch: 2, state: 'running' }])
    } finally { attemptsDb.close() }
    release.resolve()
    await expect.poll(async () => (await snapshot()).workers.running, { timeout: 8_000 }).toBe(0)

    // Same repo via two distinct workspace paths; a different auto source is not a new repo bucket.
    release = Promise.withResolvers<void>()
    const configured = await call('/settings/superagent-model', { provider, modelId: 'a13-live-fixture' }, 'PUT')
    expect(configured.status, await configured.text()).toBe(200)
    const submitAuto = async (tag: string, workspace: string, source: string, endpoint = '/tasks') => {
      const data = { workspaceDir: workspace, text: tag, automation: true, automationSource: source }
      const response = await call(endpoint, endpoint === '/triggers'
        ? { ...data, source: 'local', thread: tag, externalId: tag }
        : { ...data, provider, modelId: 'a13-live-fixture' })
      const raw = await response.text()
      expect(response.status, raw).toBe(202)
      return (JSON.parse(raw) as { ticketId: string }).ticketId
    }
    const unregistered = await call('/tasks', {
      workspaceDir, text: 'Should not create', automation: true, automationSource: 'unknown',
    })
    expect(unregistered.status).toBe(401)
    const unbound = await call('/triggers', {
      source: 'local', thread: 'unbound', externalId: 'unbound', text: 'Should not create', automation: true,
    })
    expect(unbound.status).toBe(400)

    const first = await submitAuto('repo-one-first', workspaceDir, 'ci')
    const second = await submitAuto('repo-one-second', nested, 'ci', '/triggers')
    await expect.poll(async () => (await snapshot()).workers.slotUsage?.automatic).toBe(2)
    await submitAuto('blocked-by-origin', other, 'ci')
    await submitAuto('blocked-by-repo', nested, 'nightly')
    await expect.poll(async () => {
      const { running, queued, slotUsage } = (await snapshot()).workers
      return { running, queued, slotUsage }
    }, { timeout: 8_000 }).toEqual({ running: 2, queued: 2, slotUsage: { automatic: 2, human: 0, humanExtra: 0 } })

    await submitAuto('eligible-third', other, 'nightly')
    await expect.poll(async () => (await snapshot()).workers.slotUsage?.automatic, { timeout: 8_000 }).toBe(3)
    const human = await call('/tasks', { workspaceDir: other, provider, modelId: 'a13-live-fixture', text: 'human-extra' })
    expect(human.status, await human.text()).toBe(202)
    await expect.poll(async () => {
      const { running, queued, slotUsage } = (await snapshot()).workers
      return { running, queued, slotUsage }
    }, { timeout: 8_000 }).toEqual({ running: 4, queued: 2, slotUsage: { automatic: 3, human: 1, humanExtra: 1 } })

    const db = new DatabaseSync(join(stateDir, 'orchestrator.sqlite'), { readOnly: true })
    try {
      const lookup = db.prepare('SELECT t.value AS ticket, r.value AS trigger, r.human FROM ticket t JOIN trigger r ON t.origin_trigger = r.id WHERE t.id = ?')
      const a = lookup.get(first)
      const b = lookup.get(second)
      const json = (row: typeof a, key: 'ticket' | 'trigger') => JSON.parse(String(row?.[key])) as {
        execution?: { directory: string }; meta?: { workerRepo: string; workerOrigin: string }
      }
      expect(a?.['human']).toBe(0)
      expect(b?.['human']).toBe(0)
      expect(json(a, 'ticket').execution?.directory).toBe(await realpath(workspaceDir))
      expect(json(b, 'ticket').execution?.directory).toBe(await realpath(nested))
      expect(json(a, 'trigger').meta?.workerRepo).toBe(json(b, 'trigger').meta?.workerRepo)
      expect(json(b, 'trigger').meta?.workerOrigin).toBe('automation:root_user:ci')
    } finally { db.close() }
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

