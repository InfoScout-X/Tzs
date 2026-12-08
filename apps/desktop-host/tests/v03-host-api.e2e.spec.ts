// reuse-exempt: Exercises the built desktop Host, its HTTP routes and the built CLI with shared state fixtures.
import { execFile, spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, readdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { AmeMemoryStore } from '@tzs/ame-memory'
import { V03_ERROR_CODES, type PagedSessionPage } from '@tzs/contracts'
import { Context } from '@tzs/cordis'
import { createUserMessage } from '@tzs/llm/message'
import { SESSION_FORMAT_VERSION, SessionId, SessionSeq, type SessionEvent } from '@tzs/session'
import * as sqlitePersistence from '@tzs/session-persistence-sqlite'
import { launchSecretArgument } from '@tzs/desktop-ipc'
import { createMessagesProvider } from '@tzs/llm-providers'
import { sessionLayout } from '@tzs/turn-checkpoint'
import { startLoopbackServer } from '../../../packages/platform/updater/tests/helpers.ts'

import { startAutoloop } from '../src/autoloop-runtime.ts'

const root = resolve(import.meta.dirname, '../../..')
const hostEntry = join(root, 'apps/desktop-host/lib/index.js')
const cliEntry = join(root, 'apps/cli/lib/bin.js')

async function scratch() {
  const dir = await mkdtemp(join(tmpdir(), 'tzs-w3a-host-'))
  onTestFinished(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 }))
  const state = join(dir, 'state')
  const workspace = join(dir, 'workspace')
  await Promise.all([mkdir(state), mkdir(workspace)])
  return { dir, state, workspace }
}

async function startHost(state: string, options: {
  args?: string[]; env?: NodeJS.ProcessEnv; entry?: string; nodeArgs?: string[]; executable?: string
} = {}) {
  const secret = randomBytes(24).toString('hex')
  const child = spawn(options.executable ?? process.execPath, [
    ...options.nodeArgs ?? [], options.entry ?? hostEntry, '--state-dir', state, '--port', '0', launchSecretArgument(secret),
    ...options.args ?? [],
  ], { cwd: root, env: { ...process.env, ...options.env }, stdio: ['ignore', 'ignore', 'pipe', 'ipc'] })
  const exit = once(child, 'exit')
  let stderr = ''
  child.stderr?.setEncoding('utf8').on('data', chunk => { stderr += String(chunk) })
  const stop = async () => {
    if (child.connected) {
      child.send({ type: 'shutdown' }, error => { if (error && child.exitCode === null) child.kill() })
    }
    const timer = setTimeout(() => { child.kill() }, 5000)
    try { await exit } finally { clearTimeout(timer) }
  }
  onTestFinished(stop)

  const events: Array<Record<string, unknown>> = []
  const ready = Promise.withResolvers<{ url: string; token: string }>()
  child.on('message', (message: { type: string; url: string; token: string }) => {
    if (message.type === 'starting') child.send({ type: 'secret', secret })
    if (message.type === 'url') ready.resolve(message)
    events.push(message)
  })
  void exit.then(([code]) => ready.reject(new Error('Host exited ' + String(code) + '\n' + stderr)))
  const timer = setTimeout(() => ready.reject(new Error('Host handshake timed out\n' + stderr)), 15_000)
  const { url, token } = await ready.promise.finally(() => clearTimeout(timer))
  const call = (path: string, method = 'GET', data?: unknown) => fetch(url + '/api/v1' + path, {
    method,
    headers: { 'x-tzs-request': '1', authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    signal: AbortSignal.timeout(8000),
    ...(data === undefined ? {} : { body: JSON.stringify(data) }),
  })
  return { call, stop, url, token, events, child, stderr: () => stderr }
}

function cli(...args: string[]) {
  return new Promise<{ code: number; data: Record<string, unknown> }>((done, reject) => {
    execFile(process.execPath, [cliEntry, ...args, '--json'], { cwd: root, timeout: 20_000 }, (error, stdout, stderr) => {
      if (error !== null && typeof error.code !== 'number') {
        reject(error)
        return
      }
      try {
        done({ code: error?.code as number | undefined ?? 0, data: JSON.parse(stdout) })
      } catch {
        reject(new Error('Invalid CLI response\n' + stderr + '\n' + stdout))
      }
    })
  })
}

async function json(response: Response, status = 200): Promise<Record<string, unknown>> {
  const body = await response.text()
  expect(response.status, body).toBe(status)
  return JSON.parse(body) as Record<string, unknown>
}

function sendMessages(res: import('node:http').ServerResponse, frames: readonly unknown[], reason = 'end_turn') {
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  for (const frame of [
    { type: 'message_start', message: { usage: { input_tokens: 4, output_tokens: 0 } } },
    ...frames,
    { type: 'message_delta', delta: { stop_reason: reason }, usage: { output_tokens: 4 } },
    { type: 'message_stop' },
  ]) res.write('data: ' + JSON.stringify(frame) + '\n\n')
  res.end()
}

function toolCall(index: number, id: string, name: string, input: object) {
  return [
    { type: 'content_block_start', index, content_block: { type: 'tool_use', id, name, input: {} } },
    { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) } },
    { type: 'content_block_stop', index },
  ]
}

const textFrame = (text: string) => ({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } })
const messageEnv = (origin: string) => ({
  TZS_MESSAGES_BASE_URL: origin, TZS_MESSAGES_MODEL: 'fixture', TZS_MESSAGES_CONTEXT_WINDOW: '262144',
  ANTHROPIC_API_KEY: 'loopback-fixture-key',
})

it.each(['SUCCESS', 'DENIED', 'MISSING'] as const)('G-SA-%s: verifies the declared delivery through the built Host', async (scenario) => {
  const { state, workspace, dir } = await scratch()
  const path = 'sa-smoke.txt'
  const content = 'SA-QA-20261204'
  let call = 0
  let sawDeclaredCheck = false
  const server = await startLoopbackServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(Buffer.from(chunk))
    const body = Buffer.concat(chunks).toString('utf8')
    sawDeclaredCheck ||= body.includes('Declared file delivery checks') && body.includes(content)
    call += 1
    if (scenario !== 'MISSING' && call === 1) {
      sendMessages(res, toolCall(0, 'toolu_sa_smoke', 'write_file', {
        path: scenario === 'DENIED' ? '../sa-smoke.txt' : path, content,
      }), 'tool_use')
      return
    }
    sendMessages(res, [textFrame('Created and verified sa-smoke.txt')])
  })
  onTestFinished(() => server.close())

  const hostOptions = { env: messageEnv(server.origin) }
  const host = await startHost(state, hostOptions)
  const provider = createMessagesProvider({ baseUrl: server.origin, apiKey: 'loopback-fixture-key', models: [] }).id
  const created = await json(await host.call('/tasks', 'POST', {
    workspaceDir: workspace, provider, modelId: 'fixture', text: 'Create the requested smoke file.',
    deliveryContract: { revision: 1, checks: [{ kind: 'file', path, expectedText: content }] },
  }), 202)
  const ticket = '/tickets/' + String(created['ticketId'])
  const eligible = scenario === 'SUCCESS'
  await expect.poll(async () => {
    const snapshot = await json(await host.call(ticket))
    return (snapshot['latestReport'] as { state?: string } | undefined)?.state
  }, { timeout: 15_000 }).toBe(eligible ? 'ready' : 'blocked')
  expect(sawDeclaredCheck).toBe(true)
  const finished = await json(await host.call(ticket))
  expect(finished).toMatchObject({
    acceptanceEligible: eligible,
    verification: {
      status: eligible ? 'passed' : 'failed', contractRevision: 1,
      checks: [eligible ? { kind: 'file', path, status: 'passed' }
        : { kind: 'file', path, status: 'failed', errorCode: 'ARTIFACT_MISSING' }],
      changedFiles: eligible ? [path] : [],
    },
  })
  if (eligible) expect(await readFile(join(workspace, path), 'utf8')).toBe(content)
  else await expect(readFile(join(workspace, path))).rejects.toMatchObject({ code: 'ENOENT' })
  await expect(readFile(join(dir, path))).rejects.toMatchObject({ code: 'ENOENT' })

  const log = await json(await host.call(ticket + '/run-log'))
  const events = log['events'] as { kind: string; payload: Record<string, unknown> }[]
  const toolEvents = events.filter(event => event.kind === 'tool-end')
  const receipts = toolEvents.map(({ payload }) => {
    const value = (payload['value'] ?? payload) as Record<string, unknown>
    return value['receipt']
  })
  if (eligible) {
    expect(receipts).toContainEqual(expect.objectContaining({ toolName: 'write_file', status: 'succeeded', path }))
  } else if (scenario === 'DENIED') {
    expect(receipts).toContainEqual(expect.objectContaining({
      toolName: 'write_file', status: 'denied', errorCode: 'SANDBOX_PATH_DENIED',
      policyId: 'workspace-fs', ruleId: 'workspace-containment',
    }))
  } else {
    expect(receipts).toHaveLength(0)
  }

  await host.stop()
  const restarted = await startHost(state, hostOptions)
  const review = await json(await restarted.call(ticket))
  expect(review['verification']).toEqual(finished['verification'])
  expect(review['acceptanceEligible']).toBe(eligible)
  const decide = (revision: number, key: string) => fetch(restarted.url + '/api/v1' + ticket + '/decide', {
    method: 'POST',
    headers: {
      'x-tzs-request': '1', 'authorization': 'Bearer ' + restarted.token, 'content-type': 'application/json',
      'if-match': String(revision), 'idempotency-key': key,
    },
    body: JSON.stringify({ action: 'accept' }),
    signal: AbortSignal.timeout(8_000),
  })
  const currentRevision = Number(review['revision'])
  await json(await decide(currentRevision - 1, 'stale-verdict'), 409)
  if (eligible) {
    const [first, duplicate] = await Promise.all([
      decide(currentRevision, 'qa-verdict').then(response => json(response)),
      decide(currentRevision, 'qa-verdict').then(response => json(response)),
    ])
    expect(duplicate).toEqual(first)
    expect((await json(await restarted.call(ticket)))['outcome']).toBe('completed')
  } else {
    const refusal = await json(await decide(currentRevision, 'qa-verdict'), 409)
    expect(refusal['error']).toMatchObject({ code: 'TICKET_ACCEPTANCE_NOT_READY' })
    expect((await json(await restarted.call(ticket)))['outcome']).toBeUndefined()
  }

  console.info('G-SA-' + scenario, JSON.stringify({
    toolStatus: eligible ? 'succeeded' : scenario === 'DENIED' ? 'denied' : 'no-call',
    artifactPresent: eligible, acceptanceEligible: eligible, decideStatus: eligible ? 200 : 409,
    restartPreservedEvidence: true,
  }))
}, 60_000)

it('K/V: rolls back three Host turns across 20 files and serves bounded read-only history', async () => {
  const { state, workspace } = await scratch()
  const names = Array.from({ length: 20 }, (_, i) => 'note-' + String(i).padStart(2, '0') + '.txt')
  await Promise.all(names.map(name => writeFile(join(workspace, name), 'initial:' + name)))
  let pending = ''
  let toolTurn = false
  let advertised: string[] = []
  const server = await startLoopbackServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(Buffer.from(chunk))
    const request = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { tools?: { name: string }[] }
    if (toolTurn) {
      advertised = request.tools?.map(tool => tool.name) ?? []
      toolTurn = false
      const writeTool = advertised.includes('write_file') ? 'write_file' : 'write'
      sendMessages(res, names.flatMap((name, i) => toolCall(i, pending + '-' + i, writeTool, {
        ...(writeTool === 'write_file' ? { path: name } : { file_path: join(workspace, name) }),
        content: pending + ':' + name,
      })), 'tool_use')
      return
    }
    sendMessages(res, [textFrame('Saved ' + pending + ' ' + '中'.repeat(24_000))])
  })
  onTestFinished(() => server.close())
  const host = await startHost(state, { env: messageEnv(server.origin) })
  const created = await json(await host.call('/sessions', 'POST', {
    workspaceDir: workspace, modelId: 'fixture', permissionPreset: 'full-access',
    provider: createMessagesProvider({ baseUrl: server.origin, apiKey: 'loopback-fixture-key', models: [] }).id,
  }), 201)
  const id = String(created['sessionId'])
  const session = '/sessions/' + id
  const checkpointRoute = session + '/checkpoints'
  const hashes = async () => Promise.all(names.map(async name =>
    createHash('sha256').update(await readFile(join(workspace, name))).digest('hex')))
  const initial = await hashes()
  let turnSeq: number | undefined
  for (const turn of ['one', 'two', 'three']) {
    pending = turn
    toolTurn = true
    await json(await host.call(session + '/messages', 'POST', { text: 'Write turn ' + turn }), 202)
    await expect.poll(async () => (await json(await host.call(session)))['turnState'], { timeout: 12_000 }).toMatch(/^(?:idle|error)$/u)
    const result = await json(await host.call(session))
    const events = (result['events'] as { kind: string }[]).filter(event => /error|fail|tool/u.test(event.kind))
    expect(result['turnState'], JSON.stringify(events).slice(0, 3000)).toBe('idle')
    expect(advertised).toEqual(
      expect.arrayContaining([expect.stringMatching(/^write(?:_file)?$/u)]),
    )
    await expect.poll(async () => {
      const items = (await json(await host.call(checkpointRoute)))['items'] as { turnSeq: number; entries: unknown[] }[]
      return items.at(-1)
    }, { timeout: 15_000, message: 'Expected file snapshots from the completed Host turn' }).toMatchObject({ turnSeq: expect.any(Number), entries: expect.arrayContaining(
      names.map(path => expect.objectContaining({ path })),
    ) })
    await expect.poll(async () => (await json(await host.call(session)))['turnState'], { timeout: 15_000 }).toBe('idle')
    expect(await readFile(join(workspace, names.at(-1)!), 'utf8')).toBe(turn + ':' + names.at(-1)!)
    const items = (await json(await host.call(checkpointRoute)))['items'] as { turnSeq: number }[]
    turnSeq ??= items[0]!.turnSeq
  }
  const dirty = names[7]!
  await writeFile(join(workspace, dirty), 'operator edit')
  const latest = await hashes()
  const refused = await json(await host.call(checkpointRoute + '/rollback', 'POST', { turnSeq }), 409)
  expect(refused).toMatchObject({ error: { code: V03_ERROR_CODES.E16, conflicts: [{ path: dirty, reason: 'modified-externally' }] } })
  const rollback = ['rollback', id, '--turn', String(turnSeq), '--state-dir', state]
  expect(await cli(...rollback)).toMatchObject({ code: 1, data: { code: V03_ERROR_CODES.E16, error: expect.stringContaining(dirty) } })
  expect(await hashes()).toEqual(latest)
  const restored = await cli(...rollback, '--force')
  expect(restored).toMatchObject({ code: 0, data: { restoredFiles: names, conflicts: [{ path: dirty, reason: 'modified-externally' }] } })
  expect(await hashes()).toEqual(initial)
  await json(await host.call(checkpointRoute + '/redo', 'POST', { checkpointId: restored.data['undoCheckpointId'] }))
  expect(await hashes()).toEqual(latest)

  const indexText = await (await host.call(session + '/index')).text()
  expect(Buffer.byteLength(indexText)).toBeLessThanOrEqual(512 * 1024)
  const index = JSON.parse(indexText) as { items: { seq: number; preview: string }[] }
  const answers = index.items.filter(item => item.preview.startsWith('Saved '))
  expect(answers).toHaveLength(3)
  const pagePath = session + '/pages?seqs=' + answers.map(item => item.seq).join(',')
  const page = await host.call(pagePath)
  expect(page.status).toBe(200)
  const firstPage = await page.text()
  expect(Buffer.byteLength(firstPage)).toBeLessThanOrEqual(128 * 1024)
  expect(firstPage).toContain('Saved one')
  type Page = { items: { seq: number }[]; nextCursor: string | null }
  let current = JSON.parse(firstPage) as Page
  expect(current.nextCursor).toMatch(/^\d+$/u)
  const sequences = current.items.map(item => item.seq)
  const cursors = new Set<string>()
  while (current.nextCursor !== null) {
    const cursor = current.nextCursor
    expect(cursors.has(cursor)).toBe(false)
    cursors.add(cursor)
    expect(cursors.size).toBeLessThan(answers.length)
    const response = await host.call(pagePath + '&cursor=' + cursor)
    expect(response.status).toBe(200)
    const body = await response.text()
    expect(Buffer.byteLength(body)).toBeLessThanOrEqual(128 * 1024)
    current = JSON.parse(body) as Page
    expect(current.items.length).toBeGreaterThan(0)
    sequences.push(...current.items.map(item => item.seq))
  }
  expect(sequences).toEqual(answers.map(item => item.seq))

  const meta = join(sessionLayout(state, id).sessionDir, 'session.meta.json')
  await writeFile(meta, '{ broken metadata')
  for (const path of [session + '/index', pagePath]) {
    expect(await json(await host.call(path), 422)).toMatchObject({ error: { code: V03_ERROR_CODES.E32 } })
    expect(await readFile(meta, 'utf8')).toBe('{ broken metadata')
  }
  expect(await hashes()).toEqual(latest)
})

it('Q: scopes AME queries and reverses a 100-entry decay merge through Host HTTP', async () => {
  const { state } = await scratch()
  const store = new AmeMemoryStore(join(state, 'memory', 'ame.sqlite'))
  const scope = 'workspace:fixture'
  const foreign = 'workspace:foreign'
  const ids = Array.from({ length: 100 }, (_, i) => 'old-' + String(i))
  const seed = (id: string, selected: string) => store.applyOperation({
    opType: 'create', memoryId: id, actor: 'fixture', reason: 'seed v03 memory',
    candidate: {
      scope: selected, type: 'fact', entity: 'scheduler', attribute: 'policy', valueText: 'shared policy',
      excerpt: 'Scheduler policy ' + id, evidenceRefs: [{ sessionId: 'fixture', seqRange: [1, 1] }],
    },
  })
  try {
    for (const id of [...ids, 'pinned', 'recent']) seed(id, scope)
    seed('foreign', foreign)
    store.run("UPDATE memory_entry SET created_at = ?, updated_at = ?, last_accessed_at = NULL, decay_score = 0 WHERE scope = ?",
      '2020-01-01T00:00:00.000Z', '2020-01-01T00:00:00.000Z', scope)
    store.run('UPDATE memory_entry SET pinned = 1 WHERE id = ?', 'pinned')
    store.run('UPDATE memory_entry SET last_accessed_at = ? WHERE id = ?', new Date().toISOString(), 'recent')
  } finally { store.close() }
  const host = await startHost(state)
  const entry = (id: string, selected = scope) => '/memory/entries?' + new URLSearchParams({ scope: selected, memoryId: id })
  const load = async (id: string) => (await json(await host.call(entry(id))))['items']
  expect(await json(await host.call(entry(ids[0]!, foreign)), 404)).toHaveProperty('error')
  expect(await json(await host.call('/memory/archive', 'POST', { scope: foreign, memoryId: ids[0] }), 404)).toHaveProperty('error')
  const raw = await host.call('/memory/consolidate', 'POST', { scope })
  const merged = await raw.json() as { consolidatedEntryId: string; archivedEntryIds: string[] }[]
  expect(raw.status, JSON.stringify(merged)).toBe(200)
  expect(merged.flatMap(group => group.archivedEntryIds).sort()).toEqual(ids.sort())
  for (const id of ['recent', 'pinned']) expect(await load(id)).toMatchObject([{ id, status: 'active' }])
  expect(await load(ids[0]!)).toMatchObject([{ status: 'archived' }])
  for (const { consolidatedEntryId } of merged) {
    await json(await host.call('/memory/rollback', 'POST', { scope, memoryId: consolidatedEntryId }))
  }
  const stats = await json(await host.call('/memory/stats?scope=' + encodeURIComponent(scope)))
  expect(stats).toMatchObject({ scope, total: expect.any(Number) })
  const originals = await Promise.all(ids.map(id => load(id)))
  expect(originals.every((items, i) => Array.isArray(items)
    && items[0]?.id === ids[i] && items[0]?.status === 'active' && items[0]?.consolidatedInto === null)).toBe(true)
  expect(await json(await host.call(entry('foreign', foreign)))).toMatchObject({ items: [{ id: 'foreign', status: 'active' }] })
})

it('O: CLI status reads the live Host store without taking the callback listener', async () => {
  const { state, workspace } = await scratch()
  let subscribers = 0
  const host = await startAutoloop(state, workspace, {
    workspaceDir: workspace,
    feishu: { userId: 'fixture-user', answerers: ['fixture-user'] },
  }, async () => { throw new Error('No jobs should run during an inspection') }, () => {}, {
    async *watchCardActions(signal) {
      subscribers++
      if (!signal.aborted) {
        await new Promise<void>(done => signal.addEventListener('abort', () => done(), { once: true }))
      }
      yield undefined
    },
    async sendCardMessage() { throw new Error('Status must not send a card') },
    async patchCardMessage() { throw new Error('Status must not change a card') },
  })
  try {
    const lock = join(state, 'autoloop-feishu.lock')
    const before = await readFile(lock, 'utf8')
    await expect.poll(() => host.status()).toMatchObject({ feishu: 'listening' })
    expect(await cli('autoloop', 'status', '--state-dir', state)).toMatchObject({
      code: 0, data: { ok: true, openCards: 0 },
    })
    expect(await readFile(lock, 'utf8')).toBe(before)
    expect(subscribers).toBe(1)
    expect(host.status()).toMatchObject({ feishu: 'listening' })
  } finally {
    await host.close()
  }
})

it('V: serves a 50 MiB SQLite history across authenticated Host cursors', async () => {
  const { state, workspace } = await scratch()
  const packagedExe = process.env['TZS_QA_PACKAGED_EXE']
  const model = process.env['TZS_M22_LOCAL_MODEL']
  const runElectron = packagedExe !== undefined || process.env['TZS_M22_ELECTRON'] !== undefined
  if (model !== undefined && !runElectron) throw new Error('Local KV probe requires the Electron run')
  const local = model === undefined ? undefined : (await import('./s34-local-kv-probe.ts')).createLocalM22Probe(model)
  let modelCalls = 0
  const provider = await startLoopbackServer(async (request, response) => {
    modelCalls++
    if (local === undefined) { sendMessages(response, [textFrame('fixture')]); return }
    for await (const _chunk of request) { /* Do not forward Host text; the local input is synthetic. */ }
    const generated = await local.generate('Tzs M22 synthetic setup. Reply yes.')
    sendMessages(response, [textFrame(generated.response || 'fixture')])
  })
  onTestFinished(() => provider.close())
  const env = messageEnv(provider.origin)
  const hostOptions = packagedExe === undefined ? { env } : {
    env: { ...env, ELECTRON_RUN_AS_NODE: '1' },
    entry: join(dirname(packagedExe), 'resources', 'primary-runtime', 'index.mjs'),
    executable: packagedExe,
  }
  const first = await startHost(state, hostOptions)
  const { sessionId } = await json(await first.call('/sessions', 'POST', {
    workspaceDir: workspace, modelId: 'fixture',
    provider: createMessagesProvider({ baseUrl: provider.origin, apiKey: 'loopback-fixture-key', models: [] }).id,
  }), 201)
  const id = SessionId(String(sessionId))
  await json(await first.call('/sessions/' + id + '/messages', 'POST', { text: 'M22 fixture setup' }), 202)
  await expect.poll(async () => (await json(await first.call('/sessions/' + id)))['turnState'], { timeout: local === undefined ? 15_000 : 75_000 }).toBe('idle')
  const baselineCalls = modelCalls
  expect(baselineCalls).toBeGreaterThan(0)
  await first.stop()
  const ctx = new Context()
  const count = 1000
  const MiB = 1024 * 1024
  let eventBytes = 0
  let firstSeq = 0
  try {
    await ctx.plugin(sqlitePersistence, { root: join(state, 'sessions'), compression: 'none', frameEvents: 16 })
    const stored = await ctx.sessionPersistence.stat(id)
    firstSeq = stored?.eventCount ?? 0
    await using handle = stored === undefined ? await ctx.sessionPersistence.create({
      id, version: SESSION_FORMAT_VERSION, createdAt: Date.now(), cwd: workspace,
      isSeeded: false, delegationDepth: 0, ownerKind: 'direct',
    }) : await ctx.sessionPersistence.open(id, 'write')
    const time = Date.now()
    for (let start = 0; start < count; start += 16) {
      const rows: SessionEvent[] = []
      for (let n = start; n < Math.min(count, start + 16); n++) {
        const seq = SessionSeq(firstSeq + n)
        const marker = 'M22 record ' + n + ':'
        const size = n === 0 ? 2 * MiB - 4096 : n <= 49 ? MiB : 1024
        const row = { type: 'user/message', seq, time: time + n, surfaceOp: 'append',
          ...(n === 1 || n === 2 ? { sourceEventSeqs: [SessionSeq(firstSeq)] } : {}),
          data: createUserMessage({ content: [{ type: 'text', text: marker + 'X'.repeat(size - marker.length) }], source: { kind: 'user' } }),
        } as const
        eventBytes += Buffer.byteLength(JSON.stringify(row))
        rows.push(row)
      }
      await handle.append(rows)
    }
    await handle.flush()
  } finally {
    await ctx.fiber.dispose()
  }
  expect(eventBytes).toBeGreaterThanOrEqual(50 * MiB)
  const host = await startHost(state, hostOptions)
  const route = '/sessions/' + id
  const anonymous = await fetch(host.url + '/api/v1' + route + '/index', { headers: { 'x-tzs-request': '1' } })
  expect(anonymous.status).toBe(401)
  const expected = Array.from({ length: count }, (_, n) => firstSeq + n)
  let maxIndexBytes = 0, maxPageBytes = 0
  const indexStart = performance.now()
  for (const kind of ['index', 'full'] as const) {
    const seen: number[] = []
    let cursor: string | null = null
    do {
      const params = new URLSearchParams({ limit: kind === 'index' ? '100' : '20' })
      if (cursor !== null) params.set('cursor', cursor)
      const response = await host.call(route + (kind === 'index' ? '/index?' : '/pages?') + params)
      const body = await response.text()
      expect(response.status, body.slice(0, 512)).toBe(200)
      const bytes = Buffer.byteLength(body)
      if (kind === 'index') maxIndexBytes = Math.max(maxIndexBytes, bytes)
      else maxPageBytes = Math.max(maxPageBytes, bytes)
      const page = JSON.parse(body) as PagedSessionPage
      expect(page.kind).toBe(kind)
      expect(page.items.length).toBeGreaterThan(0)
      for (const item of page.items) {
        if (item.seq < firstSeq) continue
        seen.push(item.seq)
        const prefix = 'M22 record ' + (item.seq - firstSeq) + ':X'
        expect(item.preview.startsWith(prefix)).toBe(true)
        if ('parts' in item) expect(item.parts[0]).toMatchObject({ kind: 'text', text: expect.stringContaining(prefix) })
      }
      if (page.nextCursor !== null) {
        expect(page.nextCursor).toBe(String(page.items.at(-1)!.seq))
        expect(Number(page.nextCursor)).toBeGreaterThan(cursor === null ? -1 : Number(cursor))
      }
      cursor = page.nextCursor
    } while (cursor !== null)
    expect(seen).toEqual(expected)
    if (kind === 'index') console.info('S34 Host index traversal ms: ' + (performance.now() - indexStart).toFixed(1))
  }
  expect(maxIndexBytes).toBeLessThanOrEqual(512 * 1024)
  expect(maxPageBytes).toBeLessThanOrEqual(128 * 1024)
  expect((await readdir(state)).filter(name => name.startsWith('.paged-session-'))).toEqual([])
  console.info('S34 Host M22 ' + JSON.stringify({ eventBytes, count, maxIndexBytes, maxPageBytes }))
  if (runElectron) {
    await host.stop()
    const { probeElectron } = await import('./s34-electron-probe.ts')
    const run = () => probeElectron({ state, root, id, env, firstSeq, ...(packagedExe === undefined ? {} : { packagedExe }) })
    if (local === undefined) await run()
    else await local.measure(run, () => modelCalls)
    expect(modelCalls - baselineCalls).toBe(0)
    console.info('S34 Electron model calls during history/map/fork: ' + (modelCalls - baselineCalls))
  }
}, 240_000)

it('reads and hot-reloads managed Autoloop settings over the actual Desktop Host API', async () => {
  const { state, workspace } = await scratch()
  const host = await startHost(state)
  const get = () => host.call('/autoloop/config')
  expect(await json(await get())).toMatchObject({ config: { enabled: false }, feishu: 'off', probe: null, readOnly: false })
  const forbidden = await fetch(host.url + '/api/v1/autoloop/config', { headers: { 'x-tzs-request': '1' } })
  expect([401, 403]).toContain(forbidden.status)
  const later = new Date(Date.now() + 30 * 60_000)
  const schedule = { cron: `${later.getUTCMinutes()} ${later.getUTCHours()} * * *`, timeZone: 'UTC' }
  const input = {
    enabled: true, workspaceDir: workspace, feishu: { enabled: false, userId: '', answerers: [] },
    rules: [
      { enabled: true, name: 'read events', prompt: 'Summarize a local event.', when: { source: 'test', type: 'fixture.ready' } },
      { enabled: true, name: 'local schedule', prompt: 'Summarize a local workspace.', when: schedule },
    ],
  }
  const put = (value: unknown) => host.call('/autoloop/config', 'PUT', value)
  expect(await json(await put(input))).toMatchObject({ config: input, feishu: 'off' })
  expect(await json(await host.call('/autoloop/status'))).toMatchObject({
    schedules: { 'local schedule': schedule },
  })
  const persisted = await readFile(join(state, 'autoloop-config.json'), 'utf8')
  const rejected = await put({ ...input, feishu: { ...input.feishu, secret: 'test-secret-never-returned' } })
  expect(rejected.ok).toBe(false)
  expect(await rejected.text()).not.toContain('test-secret-never-returned')
  expect(await readFile(join(state, 'autoloop-config.json'), 'utf8')).toBe(persisted)
  const result = await json(await host.call('/autoloop/feishu/probe', 'POST', { larkCliPath: join(workspace, 'not-approved.exe') }))
  expect(result).toMatchObject({ available: false, eventConsume: false, authenticated: false, reason: 'unapproved' })
  await host.stop()

  const restarted = await startHost(state)
  expect(await json(await restarted.call('/autoloop/config'))).toMatchObject({ config: input, feishu: 'off' })
  expect(await json(await restarted.call('/autoloop/status'))).toMatchObject({
    schedules: { 'local schedule': schedule },
  })
})

it.each([
  ['workspace Host', hostEntry],
  ['bundled Host', join(root, 'apps/desktop/dist-runtime/primary-runtime/index.mjs')],
])('toggles installed model packages through the %s and preserves explicit selections', async (_name, entry) => {
  const { state, workspace } = await scratch()
  const env = {
    ANTHROPIC_API_KEY: 'a07-synthetic-local-fixture',
    TZS_MESSAGES_BASE_URL: 'http://127.0.0.1:1',
    TZS_MESSAGES_MODEL: 'model-plugin-fixture',
  }
  const host = await startHost(state, { env, entry })
  const catalog = async () => await json(await host.call('/plugins'))
  const initialModels = (await json(await host.call('/llm/models')))['items'] as Array<{ id: string; provider: string }>
  const fixture = initialModels.find(model => model.id === 'model-plugin-fixture')
  if (fixture === undefined) throw new Error('BYOK fixture model not registered')
  const modelPath = '/llm/models?provider=' + encodeURIComponent(fixture.provider)
  const models = async () => await json(await host.call(modelPath))
  expect((await catalog())['items']).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: 'llm-provider-byok', kind: 'bundled', installed: true, enabled: true }),
  ]))
  expect((await models())['items']).toEqual(expect.arrayContaining([
    expect.objectContaining({ provider: fixture.provider, id: 'model-plugin-fixture' }),
  ]))
  const id = 'llm-provider-byok'
  const selection = { provider: fixture.provider, modelId: 'model-plugin-fixture' }
  await json(await host.call('/llm/defaults', 'PUT', selection))
  const session = await json(await host.call('/sessions', 'POST', { workspaceDir: workspace, ...selection }), 201)
  expect(session).toMatchObject(selection)
  expect(await json(await host.call('/plugins/toggle', 'POST', { id, enabled: false })))
    .toMatchObject({ enabled: false, hostLoaded: false })
  expect((await models())['items']).toEqual([])
  expect(await json(await host.call('/llm/defaults'))).toMatchObject({ defaults: selection })
  const method = 'session/prompt'
  const post = await fetch(host.url + '/api/' + method, {
    method: 'POST', headers: {
      'x-tzs-request': '1', authorization: 'Bearer ' + host.token, 'content-type': 'application/json',
    },
    body: JSON.stringify({ type: 'client-request', rpcId: method, method, payload: { args: { request: {
      sessionId: session['sessionId'], requestId: 'disabled-model-fixture', mode: 'queue',
      content: [{ type: 'text', text: 'Do not route this request to a different model.' }],
    } } } }),
    signal: AbortSignal.timeout(8_000),
  })
  expect(await post.json()).toMatchObject({ result: { ok: false, error: { code: 'session/model-unavailable' } } })
  expect(await json(await host.call('/plugins/bundled/' + id, 'DELETE')))
    .toMatchObject({ installed: false, enabled: false })
  await host.stop()

  const restarted = await startHost(state, { env, entry })
  expect((await json(await restarted.call('/plugins')))['items']).toEqual(expect.arrayContaining([
    expect.objectContaining({ id, installed: false, enabled: false }),
  ]))
  expect((await json(await restarted.call(modelPath)))['items']).toEqual([])
  const installed = (await json(await restarted.call('/plugins')))['items'] as Array<{ id: string; kind: string; enabled: boolean }>
  for (const bundled of installed.filter(plugin => plugin.kind === 'bundled' && plugin.enabled)) {
    await json(await restarted.call('/plugins/toggle', 'POST', { id: bundled.id, enabled: false }))
  }
  expect((await json(await restarted.call('/llm/models')))['items']).toEqual([])
  expect(await json(await restarted.call('/llm/defaults'))).toMatchObject({ defaults: null })
  expect(await json(await restarted.call('/plugins/toggle', 'POST', { id, enabled: true })))
    .toMatchObject({ installed: true, enabled: true })
  expect((await json(await restarted.call(modelPath)))['items'])
    .toEqual(expect.arrayContaining([expect.objectContaining({ id: 'model-plugin-fixture' })]))
  expect(await json(await restarted.call('/llm/defaults'))).toMatchObject({ defaults: selection })
}, 60_000)
