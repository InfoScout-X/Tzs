// 复用形态: F2 | 来源: apps/desktop-host/tests/s13-cf-direct-chat.spec.ts:79
/**
 * `§S18.6` — one Host, two context modes, one aggregate.
 *
 * The Host is booted the way production boots it: a single {@link ContextRuntime} owns the
 * `TokenCalibrator` and the `SelectionLedger`, both Cordis trees mount their own spill/prune/
 * compaction stack through it, and the same object answers `/api/v1/health`. The assertions follow
 * what an operator can see: `bundles` and `context` side by side, counters that move independently
 * per mode, ledger rows that survive a restart, and a diagnostics surface that cannot leak a path,
 * a session id or a token.
 */
import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, expect, it } from 'vitest'
import { AmeMemoryStore } from '@tzs/ame-memory'
import { startHost, type ContextHealthView, type RunningHost } from '@tzs/api'
import { initProfile } from '@tzs/app-boot'
import LocalAttachmentStore from '@tzs/attachment-local'
import { BundleInstaller } from '@tzs/compat'
import { Context } from '@tzs/cordis'
import { CONTEXT_WINDOW_EXCEEDED_CODE, LlmError, LlmService, createUserMessage, type LlmRequest, type ModelDescriptor } from '@tzs/llm'
import { Session, SessionId } from '@tzs/session'
import { AgentRunStore, ReactLoopWorkerAdapter } from '@tzs/worker-runtime'
import { ContextRuntime } from '../src/context-runtime.ts'
import { DirectChatService } from '../src/direct-chat.ts'
import { startDesktopLlmRuntime } from '../src/llm-runtime.ts'

const model: ModelDescriptor = {
  id: 'integrated-test',
  provider: 'workbuddy',
  displayName: 'Integrated runtime test',
  wire: 'openai-chat',
  contextWindow: 128_000,
  maxOutputTokens: 4096,
  wireOverheadTokens: 16,
  // A vision model on purpose: a text-only descriptor makes the registry project images away
  // before the adapter bridge ever resolves them, so the P1 regression below could never fail.
  vision: true,
  isFree: true,
  reasoning: { supported: false, canDisable: true, efforts: ['off'], defaultEffort: 'off', dialect: 'reasoning_effort', alwaysThinkingFactor: 1 },
  caching: { mode: 'none', accounting: 'inclusive', perAccountIsolated: false },
  pricing: { kind: 'free' },
  quirks: {
    disallowDeveloperRole: false,
    requireSystemHead: false,
    disallowToolChoiceNone: false,
    dsmlRecovery: false,
    requiresStreamIncludeUsage: false,
  },
}

/** A `pnpm` on `PATH` that performs the one side effect the transaction then verifies. */
const SHIM = `import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
const [, profile, ...rest] = process.argv.slice(2)
const manifestPath = join(profile, 'package.json')
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
manifest.dependencies ??= {}
const spec = rest[1] ?? ''
const at = spec.lastIndexOf('@')
const split = at > 0 ? { name: spec.slice(0, at), version: spec.slice(at + 1) } : { name: spec, version: '1.0.0' }
if (rest[0] === 'add') {
  const dir = join(profile, 'node_modules', ...split.name.split('/'))
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: split.name, version: split.version, tzs: { bundle: {} } }) + '\\n')
  manifest.dependencies[split.name] = split.version
}
writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\\n')
`

const scratch: string[] = []
const restores: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (restores.length > 0) await restores.pop()?.()
  while (scratch.length > 0) rmSync(scratch.pop()!, { recursive: true, force: true })
})

function shimOnPath(): void {
  const dir = mkdtempSync(join(tmpdir(), 'tzs-s18-integrated-shim-'))
  scratch.push(dir)
  const shim = join(dir, 'shim.mjs')
  writeFileSync(shim, SHIM, 'utf8')
  writeFileSync(join(dir, 'pnpm.cmd'), `@node "${shim}" "%CD%" %*\r\n`, 'utf8')
  writeFileSync(join(dir, 'pnpm.ps1'), `& node '${shim}' (Get-Location).Path @args\n`, 'utf8')
  const posix = join(dir, 'pnpm')
  writeFileSync(posix, `#!/bin/sh\nexec node "${shim}" "$PWD" "$@"\n`, 'utf8')
  if (process.platform !== 'win32') chmodSync(posix, 0o755)
  const previous = process.env['PATH'] ?? ''
  process.env['PATH'] = `${dir}${delimiter}${previous}`
  restores.push(() => {
    process.env['PATH'] = previous
  })
}

interface Fixture {
  readonly root: string
  readonly stateDir: string
  readonly workspace: string
  readonly runtime: ContextRuntime
  readonly directChat: DirectChatService
  readonly workerAdapter: ReactLoopWorkerAdapter
  readonly host: RunningHost
  readonly llmContext: Context
  readonly llmRequests: LlmRequest[]
  readonly runStore: AgentRunStore
  readonly memory: AmeMemoryStore
  readonly directTree: { ctx?: Context }
  readonly workerTree: { ctx?: Context }
  call(path: string): Promise<Response>
  health(): Promise<Record<string, unknown>>
}

interface BootOptions {
  readonly attachments?: boolean
  readonly workerOverflow?: boolean
}

/** Boot the production shape: one `LlmService` owned by the LLM tree, shared with both
 * conversation trees. `attachments: false` reproduces the pre-fix Host, where the service
 * tree had no attachment store — the state §S18.2's shared service must never be in.
 */
async function boot(options: BootOptions = {}): Promise<Fixture> {
  const root = mkdtempSync(join(tmpdir(), 'tzs-s18-integrated-'))
  scratch.push(root)
  const stateDir = join(root, 'state')
  const spillDir = join(root, 'spill')
  const workspace = join(root, 'workspace')
  mkdirSync(stateDir, { recursive: true })
  mkdirSync(spillDir, { recursive: true })
  mkdirSync(workspace, { recursive: true })
  shimOnPath()

  const profileDir = join(stateDir, 'profiles', 'desktop')
  initProfile(profileDir, [])

  const runStore = new AgentRunStore(join(stateDir, 'agent-runs.sqlite'))
  const memory = new AmeMemoryStore(join(stateDir, 'ame.sqlite'))
  const llmContext = new Context()
  await llmContext.plugin(LlmService)
  // P1: `LlmService` resolves image bytes through its OWN tree's `attachments` service, so the
  // store has to live here — not only in the conversation trees that share the service.
  if (options.attachments !== false) {
    await llmContext.plugin(LocalAttachmentStore, { dshHome: resolve(spillDir) })
  }
  const llm = llmContext.llm
  const llmRequests: LlmRequest[] = []
  let turnRequests = 0
  llm.registerProvider({
    id: model.provider,
    displayName: model.displayName,
    routes: [model.provider],
    listModels: () => [model],
    resolveModel: id => id === model.id ? model : undefined,
    complete: async () => { throw new Error('Expected a streamed request') },
    async * stream(request) {
      llmRequests.push(request)
      if (request.purpose !== 'compaction') turnRequests += 1
      if (options.workerOverflow === true && request.purpose !== 'compaction' && turnRequests === 2) {
        yield { type: 'error', error: new LlmError('Fixture exceeded context window', CONTEXT_WINDOW_EXCEEDED_CODE) }
        return
      }
      yield {
        type: 'text-delta',
        text: request.purpose === 'compaction'
          ? JSON.stringify({
            schemaVersion: 1,
            summary: 'Carry forward REQUIREMENT-173 and DECISION-614.',
            keyFacts: ['The original turn established these markers.'],
            openQuestions: [],
            evidenceRefs: ['source-1'],
            tokenCount: 40,
          })
          : options.workerOverflow === true && turnRequests === 1 ? 'OLD-WORKER-CONTEXT ' + 'Synthetic history detail. '.repeat(600) : 'Recorded.',
      }
      yield {
        type: 'finish',
        finishReason: 'stop',
        usage: {
          inputTokens: 50, outputTokens: 3, totalPromptTokens: 50, totalTokens: 53,
          cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0,
        },
      }
    },
  })

  const runtime = new ContextRuntime({ stateDir, spillDir })
  const directTree: { ctx?: Context } = {}
  const workerTree: { ctx?: Context } = {}
  const directChat = new DirectChatService({
    stateDir, spillDir, runStore, llm, llmService: llm, memory,
    contextForge: runtime.forge,
    configureContext: async ctx => {
      await runtime.configure('direct')(ctx)
      directTree.ctx = ctx
    },
  })
  const workerAdapter = new ReactLoopWorkerAdapter({
    stateDir, runStore, llm, llmService: llm, memory,
    contextForge: runtime.forge,
    configureContext: async ctx => {
      await runtime.configure('worker')(ctx)
      workerTree.ctx = ctx
    },
  })

  const installer = new BundleInstaller({ profileDir, pnpmCommand: 'pnpm' })
  const host = await startHost({
    stateDirectory: stateDir,
    spillDirectory: spillDir,
    directChat: directChat.port,
    pluginBundles: {
      listBundles: async () => await installer.list(),
      installBundle: async (request, context) => await installer.install(request, {
        principal: context.principal,
        traceId: context.traceId,
        ...(context.idempotencyKey === undefined ? {} : { idempotencyKey: context.idempotencyKey }),
        ...(context.ifMatch === undefined ? {} : { ifMatch: context.ifMatch }),
      }),
      removeBundle: async (name, context) => await installer.remove(name, {
        principal: context.principal,
        traceId: context.traceId,
        ...(context.idempotencyKey === undefined ? {} : { idempotencyKey: context.idempotencyKey }),
        ...(context.ifMatch === undefined ? {} : { ifMatch: context.ifMatch }),
      }),
      bundleHealth: async () => await installer.summary(),
    },
    contextHealth: runtime,
    listen: { port: 0 },
  })

  const call = (path: string) => fetch(`${host.ready.origin}/api/v1${path}`, {
    headers: { authorization: `Bearer ${host.ready.token}`, 'x-tzs-request': '1' },
  })

  restores.push(async () => {
    await host.shutdown()
    await workerAdapter.dispose()
    await directChat.dispose()
    runtime.close()
    await llmContext.fiber.dispose()
    memory.close()
    runStore.close()
  })

  return {
    root, stateDir, workspace, runtime, directChat, workerAdapter, host, llmContext, llmRequests,
    runStore, memory, directTree, workerTree, call,
    health: async () => (await (await call('/health')).json()) as Record<string, unknown>,
  }
}

async function launchWorker(fixture: Fixture, id: string = randomUUID(), attempt = 1, adapter = fixture.workerAdapter): Promise<string> {
  const originId = randomUUID()
  const timestamp = new Date().toISOString()
  const workerId = `worker-${id}`
  fixture.runStore.setTicketConfig({ ticketId: id, workspaceDir: fixture.workspace, provider: model.provider, modelId: model.id })
  const result = await adapter.launchTurn({
    ticketId: id, sessionId: workerId, attempt, assignmentId: randomUUID(), leaseEpoch: 1,
    inputs: [], toolSurface: [],
    ticket: {
      id, title: 'Integrated worker turn', decisionId: randomUUID(),
      origin: { triggerId: originId, triggerIds: [originId] },
      channels: [], assignments: [], createdAt: timestamp, updatedAt: timestamp, revision: 1,
      mandate: {
        strength: 'explicit', policyVersion: 'test', basis: { via: 'addressed', addressed: 'direct' },
        actor: { id: 'test', source: 'local' }, scope: 'workspace',
      },
    },
  })
  expect(result.report, result.summary).toBe('ready')
  return workerId
}

it('S18.6 reports both modes side by side over one ledger and survives a restart', async () => {
  const fixture = await boot()

  // 1. A fresh Host is healthy, and the two diagnostic blocks sit next to each other.
  const fresh = await fixture.health()
  expect(fresh['status']).toBe('ok')
  expect(fresh['bundles']).toMatchObject({ available: true, revision: 1, recoveryRequired: false })
  // Neither tree has mounted its compaction stack yet, which is a healthy state, not a defect.
  expect(fresh['context']).toMatchObject({ available: true, compactionReady: true, ledgerReady: true })
  expect((await fixture.call('/plugins/bundles')).headers.get('etag')).toBe('"1"')

  // 2. Direct Chat: one answered turn, then a real `/compact` through the mounted engine.
  const session = await fixture.directChat.port.createSession({
    title: 'Integrated direct session', workspaceDir: fixture.workspace, provider: model.provider, modelId: model.id,
  })
  await fixture.directChat.port.sendMessage(session.sessionId, { text: 'Direct context detail. '.repeat(400) })
  await expect.poll(async () => (await fixture.directChat.port.getSession(session.sessionId)).turnState, { timeout: 15_000 })
    .toBe('idle')
  const compacted = await fixture.directChat.port.sendMessage(session.sessionId, { text: '/compact' })
  expect(compacted.commandResult).toMatch(/^Compacted/u)

  // 3. Worker: a real SuperAgent turn on the same shared state.
  const workerId = await launchWorker(fixture)

  const busy = await fixture.health()
  const context = busy['context'] as ContextHealthView
  expect(busy['status']).toBe('ok')
  expect(context.compactionReady).toBe(true)
  expect(context.ledgerReady).toBe(true)
  expect(context.byMode.direct.requests).toBeGreaterThan(0)
  expect(context.byMode.worker.requests).toBeGreaterThan(0)
  expect(context.byMode.direct.calibratorSamples).toBeGreaterThan(0)
  expect(context.byMode.worker.calibratorSamples).toBeGreaterThan(0)
  // The engine ran once and committed, so the direct side reports a success and no failure.
  expect(context.byMode.direct.compactionSucceeded).toBe(1)
  expect(context.byMode.direct.compactionFailed).toBe(0)
  expect(context.byMode.direct.ledgerRows).toBeGreaterThan(0)
  expect(context.byMode.worker.ledgerRows).toBeGreaterThan(0)

  // 4. Owner isolation: each tree resolves scopes only for its own session and workspace.
  const live = fixture.directTree.ctx!.sessions.get(SessionId(session.sessionId))!
  const elsewhere = Session.create(live.id, undefined, { ...live.header, cwd: join(fixture.workspace, 'elsewhere') })
  expect(fixture.directTree.ctx!.get('ameScopes')?.(elsewhere)).toEqual([])
  expect(fixture.workerTree.ctx!.get('ameScopes')?.(live)).toEqual([])

  // 5. Nothing in the diagnostics block can carry a path, a session id or a credential.
  const wire = JSON.stringify(busy)
  expect(wire).not.toContain(fixture.stateDir)
  expect(wire).not.toContain(fixture.root)
  expect(wire).not.toContain('dc-')
  expect(wire).not.toContain('worker-')
  expect(wire).not.toContain(fixture.host.ready.token)
  expect(wire).not.toContain(workerId)

  // 6. Ledger rows are per-mode in the database itself, and they survive a restart.
  const db = new DatabaseSync(join(fixture.stateDir, 'context-ledger.sqlite'))
  try {
    const rows = db.prepare('SELECT session_id AS id FROM context_selection_ledger').all() as Array<{ id: string }>
    expect(rows.length).toBeGreaterThan(0)
    for (const row of rows) expect(row.id.startsWith('dc-') || row.id.startsWith('worker-')).toBe(true)
  } finally {
    db.close()
  }
  const directRows = context.byMode.direct.ledgerRows
  const workerRows = context.byMode.worker.ledgerRows
  fixture.runtime.close()
  const restarted = new ContextRuntime({ stateDir: fixture.stateDir, spillDir: join(fixture.root, 'spill') })
  try {
    const after = restarted.contextHealth()
    expect(after.byMode.direct.ledgerRows).toBe(directRows)
    expect(after.byMode.worker.ledgerRows).toBe(workerRows)
    expect(after.ledgerReady).toBe(true)
  } finally {
    restarted.close()
  }
})

it('S18.4 recovers a real Worker turn from provider overflow and records one checkpoint', async () => {
  const fixture = await boot({ workerOverflow: true })
  const ticketId = randomUUID()
  await launchWorker(fixture, ticketId)
  const workerId = await launchWorker(fixture, ticketId, 2)
  const requests = fixture.llmRequests.filter(request => request.purpose !== 'compaction')
  expect(requests).toHaveLength(3)
  expect(JSON.stringify(requests[1]?.messages)).toContain('OLD-WORKER-CONTEXT')
  expect(JSON.stringify(requests[2]?.messages)).toContain('REQUIREMENT-173')
  expect(JSON.stringify(requests[2]?.messages)).not.toContain('OLD-WORKER-CONTEXT')
  const summaries = fixture.llmRequests.filter(request => request.purpose === 'compaction')
  expect(summaries.length).toBeGreaterThan(0)
  expect(summaries.every(request => request.reasoningEffort === undefined)).toBe(true)
  // Reopen the actual Worker adapter on the same durable session, not the live in-memory agent.
  await fixture.workerAdapter.dispose()
  const reopened = new ReactLoopWorkerAdapter({
    stateDir: fixture.stateDir, runStore: fixture.runStore,
    llm: fixture.llmContext.llm, llmService: fixture.llmContext.llm, memory: fixture.memory,
    contextForge: fixture.runtime.forge, configureContext: fixture.runtime.configure('worker'),
  })
  restores.push(() => reopened.dispose())
  await launchWorker(fixture, ticketId, 3, reopened)
  expect(fixture.llmRequests.filter(request => request.purpose === 'compaction')).toHaveLength(summaries.length)
  expect(JSON.stringify(fixture.llmRequests.at(-1)?.messages)).toContain('REQUIREMENT-173')
  expect(JSON.stringify(fixture.llmRequests.at(-1)?.messages)).not.toContain('OLD-WORKER-CONTEXT')
  const health = (await fixture.health())['context'] as ContextHealthView
  expect(health.byMode.worker).toMatchObject({ compactionSucceeded: 1, compactionFailed: 0 })
  expect(health.byMode.direct).toMatchObject({ requests: 0, compactionSucceeded: 0 })
  const db = new DatabaseSync(join(fixture.stateDir, 'context-ledger.sqlite'))
  try {
    const rows = db.prepare("SELECT build_id FROM context_selection_ledger WHERE session_id = ? AND build_id LIKE 'checkpoint:%'").all(workerId)
    expect(rows).toHaveLength(1)
  } finally {
    db.close()
  }
})

it('S18.2 keeps attachment access on the shared LlmService', async () => {
  // The pre-fix Host shared one `LlmService` across trees but mounted the attachment store only
  // in the conversation trees, so every image request died inside the provider bridge with
  // `Image attachment storage is unavailable`. Both halves below ride the real bridge: the
  // adapter request is inspected after `toCanonicalMessages` replaced the block with base64.
  const shared = await boot()
  const logo = readFileSync(resolve(import.meta.dirname, '../../web/public/tzs-logo.png'))
  const ref = await shared.llmContext.attachments.saveImage({
    data: logo, mediaType: 'image/png', name: 'tzs-logo.png',
  })
  const imageTurn = createUserMessage({
    source: { kind: 'user' },
    content: [
      { type: 'text', text: 'What is in this picture?' },
      { type: 'image', attachment: ref },
    ],
  })

  const chunks: unknown[] = []
  for await (const chunk of shared.llmContext.llm.stream({
    provider: model.provider, model: model.id, messages: [imageTurn],
  })) chunks.push(chunk)
  expect(chunks.some(chunk => (chunk as { type?: string }).type === 'finish')).toBe(true)
  expect(chunks.filter(chunk => (chunk as { reason?: { kind?: string } }).reason?.kind === 'error')).toEqual([])

  const delivered = shared.llmRequests.at(-1)!.messages.at(-1)!.content
  const image = Array.isArray(delivered) ? delivered.find(part => part.type === 'image') : undefined
  expect(image).toMatchObject({ type: 'image', mimeType: 'image/png' })
  // The adapter received the stored bytes, not a placeholder: recompute the digest the store
  // names the object by. `saveImage` normalizes, so only the read-back bytes can match.
  const base64 = image?.type === 'image' ? image.data : undefined
  expect(base64).toBeTypeOf('string')
  expect(`sha256:${createHash('sha256').update(Buffer.from(base64!, 'base64')).digest('hex')}`)
    .toBe(String(ref.attachmentId))

  // And the regression is real: drop the store and the same request fails at the bridge.
  const orphan = await boot({ attachments: false })
  const failed: unknown[] = []
  for await (const chunk of orphan.llmContext.llm.stream({
    provider: model.provider, model: model.id, messages: [imageTurn],
  })) failed.push(chunk)
  const finish = failed.find(chunk => (chunk as { type?: string }).type === 'finish') as
    { reason?: { kind?: string; failure?: { message?: string } } } | undefined
  expect(finish?.reason?.kind).toBe('error')
  expect(finish?.reason?.failure?.message).toBe('Image attachment storage is unavailable')
  expect(orphan.llmRequests).toEqual([])
})

it('S18.2 mounts the attachment store in the tree that owns the production LlmService', async () => {
  // The fixture above proves the mechanism; this one proves the production boot actually wires it.
  // Without the `spillDir` hand-off in `startDesktopLlmRuntime`, the real Host serves image
  // requests through a tree that has no `attachments` service and P1 comes back.
  const directory = mkdtempSync(join(tmpdir(), 'tzs-s18-llm-runtime-'))
  scratch.push(directory)
  const spillDir = join(directory, 'spill')
  const runtime = await startDesktopLlmRuntime({ stateDir: directory, spillDir })
  restores.push(() => runtime.dispose())
  expect(runtime.ctx.get('attachments')).toBeDefined()
  const readPath = runtime.ctx.get('attachmentReadPath')
  expect(readPath?.({ attachmentId: 'sha256:abc' } as never)).toBe('attachment:sha256:abc')
})

it('S18.6 degrades the whole health board when the context runtime cannot answer', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'tzs-s18-degraded-'))
  scratch.push(directory)
  const host = await startHost({
    stateDirectory: directory,
    contextHealth: { contextHealth: () => { throw new Error('unreachable-diagnostics-marker') } },
    listen: { port: 0 },
  })
  restores.push(async () => await host.shutdown())
  const response = await fetch(`${host.ready.origin}/api/v1/health`, {
    headers: { authorization: `Bearer ${host.ready.token}`, 'x-tzs-request': '1' },
  })
  expect(response.status).toBe(200)
  const body = await response.json() as Record<string, unknown>
  expect(body['status']).toBe('degraded')
  expect(body['context']).toMatchObject({ available: false, compactionReady: false, ledgerReady: false })
  expect(JSON.stringify(body)).not.toContain('unreachable-diagnostics-marker')
})
