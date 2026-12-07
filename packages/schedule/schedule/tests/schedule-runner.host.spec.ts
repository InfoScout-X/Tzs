/**
 * Isolated Host suite for the schedule API and runner: a real `ScheduleService` over an
 * in-memory storage domain, a real runtime with its own timer, and a real Agent double.
 *
 * It covers what the acceptance incident ("无法加载任务") touched end to end: list/create,
 * a two-second one-shot fixture reaching a real delivery, run history with state and times,
 * run-now idempotency that leaves `enabled` alone, pause/resume without catch-up, a restart
 * that marks the missed occurrence instead of replaying it, a concurrent edit conflict,
 * overlap refusal, and delete that cancels without claiming to undo a delivery.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@tzs/cordis'
import Storage from '@tzs/storage'
import { DomainFacility } from '@tzs/storage-domain'
import { brandString } from '@tzs/brand'
import type { SessionId } from '@tzs/session'
import { ScheduleService } from '../src/index.ts'
import { MemoryMediaPool, MemoryStorageBackend } from '../../../storage/storage-domain/tests/helpers/memory-backend.ts'

const SESSION = brandString<SessionId>('session-a11-target')

interface FakeMessage { readonly id: string; readonly text: string }

/** Agent double with a controllable idle boundary, so a run can stay "executing" on purpose. */
function fakeAgent(sessionId = SESSION) {
  const inbox = { nextTurn: [] as FakeMessage[], nextStep: [] as FakeMessage[] }
  let release: (() => void) | undefined
  let hold = false
  const agent = {
    session: { id: sessionId, header: { delegationDepth: 0 } },
    options: { subagentDepth: 0 },
    status: 'idle' as 'idle' | 'running',
    inbox: {
      get nextTurn() { return inbox.nextTurn },
      get nextStep() { return inbox.nextStep },
      remove(id: string) { inbox.nextTurn = inbox.nextTurn.filter(message => message.id !== id) },
    },
    /** Whether the next `whenIdle()` waits for `releaseIdle()`. */
    set holdIdle(value: boolean) { hold = value },
    /** Admitted reminders, in delivery order. */
    get delivered() { return inbox.nextTurn },
    followup(message: FakeMessage) { inbox.nextTurn.push(message); agent.status = 'running' },
    inject() {},
    whenIdle() {
      if (!hold) return Promise.resolve()
      return new Promise<void>((resolve) => { release = resolve })
    },
    releaseIdle() {
      const settle = release
      release = undefined
      hold = false
      agent.status = 'idle'
      settle?.()
    },
  }
  return agent
}

const roots: Context[] = []
const agents = new Map<string, ReturnType<typeof fakeAgent>>()

afterEach(async () => {
  await Promise.all(roots.splice(0).map(ctx => ctx.fiber.dispose()))
  agents.clear()
})

interface Harness { readonly service: ScheduleService; readonly ctx: Context; readonly pool: MemoryMediaPool }

/**
 * Boot one Host-like context over an in-memory schedule domain.
 * @param pool - Shared media; pass the same pool to simulate a restart.
 * @param seed - Raw rows written before the domain opens, keyed by table then row key.
 */
async function harness(pool = new MemoryMediaPool(), seed?: { tasks?: Record<string, unknown>; version?: number; activationError?: Error }): Promise<Harness> {
  if (seed?.version !== undefined) pool.versions.set('schedule', seed.version)
  if (seed?.tasks !== undefined) {
    pool.media.set('schedule', {
      tables: new Map([['tasks', new Map(Object.entries(seed.tasks))]]),
      global: null,
    })
  }
  const ctx = new Context()
  roots.push(ctx)
  await ctx.plugin(Storage)
  ctx.storage.backend.register('memory', new MemoryStorageBackend(pool))
  const storageDomain = new DomainFacility(ctx, { backend: 'memory', routes: {} })
  ctx.storage.mount('domain', storageDomain)
  ctx.provide('storageDomain', storageDomain)
  ctx.provide('sessionPersistence', { stat: async (id: SessionId) => id === SESSION ? { id, header: { delegationDepth: 0 } } : undefined } as never)
  ctx.provide('sessions', { flush: async () => true } as never)
  ctx.provide('agents', {
    get: (id: string) => agents.get(id),
    withoutInitiator: <T>(work: () => Promise<T>) => work(),
  } as never)
  const agent = fakeAgent()
  agents.set(SESSION, agent)
  // The build also embeds an activation owner (`schedule/resolve-agent`); stand one up over the doubles.
  ctx.on('schedule/resolve-agent', (sessionId: string, next: () => Promise<never>) => {
    const found = agents.get(sessionId)
    if (found === undefined && seed?.activationError !== undefined) throw seed.activationError
    if (found === undefined) return next()
    return Promise.resolve(found as never)
  })
  if (seed?.activationError !== undefined) {
    ctx.on('schedule/create-session', async sessionId => { agents.set(sessionId, fakeAgent(sessionId)) })
  }
  const service = new ScheduleService(ctx, { embeddedSessionCreation: seed?.activationError !== undefined })
  return { service, ctx, pool }
}

/** Poll until the predicate holds, so timer-driven work is asserted without a fixed sleep. */
async function eventually<T>(probe: () => Promise<T | undefined>, timeoutMs = 5_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await probe()
    if (value !== undefined) return value
    if (Date.now() > deadline) throw new Error('condition was not reached before the timeout')
    await new Promise(resolve => setTimeout(resolve, 50))
  }
}

/** Create one task targeting the fixture Session. */
async function createAt(service: ScheduleService, at: string, extra: { prompt?: string } = {}) {
  const created = await service.create({
    title: 'A11 fixture',
    prompt: extra.prompt ?? 'Run the acceptance fixture',
    timing: { kind: 'at', at },
    target: { kind: 'session', sessionId: SESSION },
  })
  if ('code' in created) throw new Error(`fixture creation failed: ${created.code}`)
  return created
}

describe('schedule API and runner', () => {
  it('runs a two-second one-shot once and records a succeeded run', async () => {
    const { service } = await harness()
    const at = new Date(Date.now() + 2_000).toISOString()
    const created = await createAt(service, at)

    const runs = await eventually(async () => {
      const page = await service.runs({ id: created.id })
      if (!('runs' in page)) return undefined
      const latest = page.runs[0]
      return latest !== undefined && latest.state !== 'queued' && latest.state !== 'running' ? page : undefined
    })
    const run = runs.runs[0]
    expect(run?.trigger).toBe('scheduled')
    expect(run?.state).toBe('succeeded')
    expect(run?.attempts).toBe(1)
    expect(run?.scheduledInstant).toBe(at)
    expect(run?.startedAt).toBeDefined()
    expect(run?.endedAt).toBeDefined()

    const agent = agents.get(SESSION)
    expect(agent?.delivered).toHaveLength(1)
    const view = await service.view({ id: created.id })
    expect('status' in view && view.status).toBe('ended')
    expect('lastDelivery' in view && view.lastDelivery?.scheduledAt).toBe(at)
  })

  it('creates a reserved Session when a foreign RemoteError reports that the Session is missing', async () => {
    const activationError = Object.assign(new Error('not found'), {
      isDSHRemoteError: true, code: 'session/not-found', details: {},
    })
    const { service } = await harness(undefined, { activationError })
    const task = await service.create({
      title: 'Cross-bundle timer', prompt: 'Deliver once',
      timing: { kind: 'after', after_seconds: 1 }, target: { kind: 'new_once' },
    })
    if ('code' in task || task.target.kind !== 'new_once') throw new Error('expected a reserved Session')
    const run = await eventually(async () => {
      const page = await service.runs({ id: task.id })
      return 'runs' in page ? page.runs.find(entry => entry.state === 'succeeded') : undefined
    })
    expect(run.trigger).toBe('scheduled')
    expect(agents.get(task.target.sessionId)?.delivered).toHaveLength(1)
  })

  it('does not create a Session for an unrelated foreign RemoteError', async () => {
    const activationError = Object.assign(new Error('denied'), {
      isDSHRemoteError: true, code: 'gateway/bad-request', details: {},
    })
    const { service } = await harness(undefined, { activationError })
    const task = await service.create({
      title: 'Denied timer', prompt: 'Do not deliver',
      timing: { kind: 'after', after_seconds: 600 }, target: { kind: 'new_once' },
    })
    if ('code' in task || task.target.kind !== 'new_once') throw new Error('expected a reserved Session')
    await expect(service.run({ id: task.id })).rejects.toBe(activationError)
    expect(agents.has(task.target.sessionId)).toBe(false)
  })

  it('answers a repeated run-now request with the same run and leaves the task armed', async () => {
    const { service } = await harness()
    const created = await createAt(service, new Date(Date.now() + 3_600_000).toISOString())

    const first = await service.run({ id: created.id, clientRequestId: 'request-a11' })
    const second = await service.run({ id: created.id, clientRequestId: 'request-a11' })
    expect('code' in first).toBe(false)
    expect('code' in second).toBe(false)
    expect(agents.get(SESSION)?.delivered).toHaveLength(1)

    const page = await service.runs({ id: created.id })
    expect('runs' in page && page.runs).toHaveLength(1)
    expect('runs' in page && page.runs[0]?.requestKey).toBe(`run-now:${created.id}:request-a11`)
    expect('runs' in page && page.runs[0]?.trigger).toBe('run-now')

    const view = await service.view({ id: created.id })
    expect('status' in view && view.status).toBe('active')
    expect('scheduledAt' in view && view.scheduledAt).toBe(created.scheduledAt)
  })

  it('runs a paused task manually without enabling it', async () => {
    const { service } = await harness()
    const created = await createAt(service, new Date(Date.now() + 3_600_000).toISOString())
    const paused = await service.pause({ id: created.id, expectedUpdatedAt: created.updatedAt ?? null })
    expect('status' in paused && paused.status).toBe('paused')
    const before = 'scheduledAt' in paused ? paused.scheduledAt : undefined

    const manual = await service.run({ id: created.id })
    expect('code' in manual).toBe(false)
    expect(agents.get(SESSION)?.delivered).toHaveLength(1)

    const view = await service.view({ id: created.id })
    expect('status' in view && view.status).toBe('paused')
    expect('scheduledAt' in view && view.scheduledAt).toBe(before)
  })

  it('resumes from the next future occurrence without replaying paused history', async () => {
    const { service } = await harness()
    const created = await createAt(service, new Date(Date.now() + 3_600_000).toISOString())
    await service.pause({ id: created.id })

    const resumed = await service.resume({ id: created.id })
    expect('status' in resumed && resumed.status).toBe('active')
    expect(agents.get(SESSION)?.delivered).toHaveLength(0)
    const page = await service.runs({ id: created.id })
    expect('runs' in page && page.runs).toHaveLength(0)
  })

  it('marks the occurrence missed by a Host restart instead of replaying it', async () => {
    const pool = new MemoryMediaPool()
    const first = await harness(pool)
    const created = await createAt(first.service, new Date(Date.now() + 800).toISOString())
    await first.ctx.fiber.dispose()

    await new Promise(resolve => setTimeout(resolve, 1_200))
    const second = await harness(pool)
    const page = await eventually(async () => {
      const runs = await second.service.runs({ id: created.id })
      return 'runs' in runs && runs.runs.length > 0 ? runs : undefined
    })
    expect(agents.get(SESSION)?.delivered).toHaveLength(0)
    expect(page.runs[0]?.state).toBe('skipped')
    expect(page.runs[0]?.skipReason).toBe('missed')
    const view = await second.service.view({ id: created.id })
    expect('status' in view && view.status).toBe('ended')
  })

  it('refuses the second of two edits that read the same revision', async () => {
    const { service } = await harness()
    const created = await createAt(service, new Date(Date.now() + 3_600_000).toISOString())
    const token = created.updatedAt ?? null

    const [left, right] = await Promise.all([
      service.pause({ id: created.id, expectedUpdatedAt: token }),
      service.pause({ id: created.id, expectedUpdatedAt: token }),
    ])
    const codes = [left, right].map(result => ('code' in result ? result.code : 'paused'))
    expect(codes.sort()).toEqual(['paused', 'schedule_conflict'])
  })

  it('records an overlapping run-now as skipped while the first run executes', async () => {
    const { service } = await harness()
    const agent = agents.get(SESSION)
    if (agent === undefined) throw new Error('fixture agent is missing')
    agent.holdIdle = true
    const created = await createAt(service, new Date(Date.now() + 3_600_000).toISOString())

    const first = await service.run({ id: created.id, clientRequestId: 'overlap-one' })
    expect('code' in first).toBe(false)
    const second = await service.run({ id: created.id, clientRequestId: 'overlap-two' })
    expect('code' in second && second.code).toBe('schedule_execution_pending')

    const page = await service.runs({ id: created.id })
    const skipped = 'runs' in page ? page.runs.find(run => run.state === 'skipped') : undefined
    expect(skipped?.skipReason).toBe('overlap')
    expect(agents.get(SESSION)?.delivered).toHaveLength(1)
    agent.releaseIdle()
  })

  it('cancels an in-flight run on delete without undoing the delivered message', async () => {
    const { service } = await harness()
    const agent = agents.get(SESSION)
    if (agent === undefined) throw new Error('fixture agent is missing')
    agent.holdIdle = true
    const created = await createAt(service, new Date(Date.now() + 3_600_000).toISOString())
    await service.run({ id: created.id, clientRequestId: 'delete-during-run' })

    await service.edit({ id: created.id, action: 'delete' })
    agent.releaseIdle()
    await new Promise(resolve => setTimeout(resolve, 50))

    // The message is already in the target inbox: the Host reports the cancellation, not a rollback.
    expect(agent.delivered).toHaveLength(1)
    const view = await service.view({ id: created.id })
    expect('code' in view && view.code).toBe('schedule_not_found')
  })

  it('lists tasks and disabled rows apart, never arming a row that failed to decode', async () => {
    const pool = new MemoryMediaPool()
    const seeded = await harness(pool, {
      version: 2,
      tasks: {
        'broken-task': { record: { id: 'broken-task', title: 'Legacy row' }, status: 'active' },
      },
    })
    const listed = await seeded.service.list()
    expect(listed.items).toHaveLength(0)
    expect(listed.total).toBe(0)
    expect(listed.invalidItems).toHaveLength(1)
    expect(listed.invalidItems[0]?.id).toBe('broken-task')
    expect(listed.invalidItems[0]?.migrationError.length).toBeGreaterThan(0)

    // A v2 medium with one decodable row still reads, so the upgrade neither drops nor re-arms it.
    const created = await createAt(seeded.service, new Date(Date.now() + 3_600_000).toISOString())
    const after = await seeded.service.list()
    expect(after.total).toBe(1)
    expect(after.items[0]?.id).toBe(created.id)
    expect(after.invalidItems).toHaveLength(1)
  })
})
