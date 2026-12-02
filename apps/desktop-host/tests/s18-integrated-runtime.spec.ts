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
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, expect, it } from 'vitest'
import { AmeMemoryStore } from '@tzs/ame-memory'
import { startHost, type ContextHealthView, type RunningHost } from '@tzs/api'
import { initProfile } from '@tzs/app-boot'
import { BundleInstaller } from '@tzs/compat'
import { Context } from '@tzs/cordis'
import { LlmService, type ModelDescriptor } from '@tzs/llm'
import { Session, SessionId } from '@tzs/session'
import { AgentRunStore, ReactLoopWorkerAdapter } from '@tzs/worker-runtime'
import { ContextRuntime } from '../src/context-runtime.ts'
import { DirectChatService } from '../src/direct-chat.ts'

const model: ModelDescriptor = {
  id: 'integrated-test',
  provider: 'workbuddy',
  displayName: 'Integrated runtime test',
  wire: 'openai-chat',
  contextWindow: 128_000,
  maxOutputTokens: 4096,
  wireOverheadTokens: 16,
  vision: false,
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
  writeFileSync(join(dir, 'pnpm'), `#!/bin/sh\nexec node "${shim}" "$PWD" "$@"\n`, 'utf8')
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
  readonly runStore: AgentRunStore
  readonly memory: AmeMemoryStore
  readonly directTree: { ctx?: Context }
  readonly workerTree: { ctx?: Context }
  call(path: string): Promise<Response>
  health(): Promise<Record<string, unknown>>
}

async function boot(): Promise<Fixture> {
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
  const llm = llmContext.llm
  llm.registerProvider({
    id: model.provider,
    displayName: model.displayName,
    routes: [model.provider],
    listModels: () => [model],
    resolveModel: id => id === model.id ? model : undefined,
    complete: async () => { throw new Error('Expected a streamed request') },
    async * stream(request) {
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
          : 'Recorded.',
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
    root, stateDir, workspace, runtime, directChat, workerAdapter, host, llmContext,
    runStore, memory, directTree, workerTree, call,
    health: async () => (await (await call('/health')).json()) as Record<string, unknown>,
  }
}

async function launchWorker(fixture: Fixture): Promise<string> {
  const id = randomUUID()
  const originId = randomUUID()
  const timestamp = new Date().toISOString()
  const workerId = `worker-${id}`
  fixture.runStore.setTicketConfig({ ticketId: id, workspaceDir: fixture.workspace, provider: model.provider, modelId: model.id })
  const result = await fixture.workerAdapter.launchTurn({
    ticketId: id, sessionId: workerId, attempt: 1, assignmentId: randomUUID(), leaseEpoch: 1,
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
