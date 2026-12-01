import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ApiError,
  DeliveryRecord,
  FindingRecord,
  InterventionRecord,
  OutboxRecord,
  TicketRecord,
  valueColumn,
} from '@tzs/contracts'
import { Engine, OutboxService, Queries, type CommandContext, type TriggerInput } from '@tzs/core'
import { Store } from '@tzs/orchestration-store'
import { REDACTION_PLACEHOLDER } from '@tzs/outbound-guard'
import {
  JsonlAuditSink,
  TelemetryCollector,
  TelemetryError,
  applyRetentionPolicy,
  effectsFailureRate,
  inspectTraceChain,
  snapshotEffectsFromStore,
  type ArchiveDocument,
  type ArchivedFindingBundle,
  type ArchivedTicketBundle,
} from '../src/index.ts'

const tempDirs: string[] = []
const openStores: Store[] = []

function makeTempDir(prefix = 'tzs-telemetry-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeStore(): Store {
  const dir = makeTempDir('tzs-telemetry-db-')
  const store = new Store(join(dir, 'orchestration.sqlite'))
  openStores.push(store)
  return store
}

afterEach(() => {
  while (openStores.length > 0) {
    openStores.pop()?.close()
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

describe('TelemetryCollector (local-only, §2.1 #3, §6, §7.3, §8.11)', () => {
  it('enforces local-only remoteEndpoint: null and rejects remote endpoints', () => {
    const now = Date.parse('2026-11-26T08:00:00.000Z')
    const collector = new TelemetryCollector({ now: () => now })
    expect(collector.remoteEndpoint).toBeNull()
    expect(collector.snapshot().remoteEndpoint).toBeNull()
    expect(collector.snapshot().capturedAt).toBe('2026-11-26T08:00:00.000Z')

    // Explicitly passing null is allowed
    const explicitNull = new TelemetryCollector({ remoteEndpoint: null })
    expect(explicitNull.remoteEndpoint).toBeNull()

    // Attempting to configure a remote endpoint throws TelemetryError
    expect(
      () =>
        new TelemetryCollector({
          remoteEndpoint: 'https://telemetry.example.com/v1' as unknown as null,
        }),
    ).toThrow(TelemetryError)
  })

  it('aggregates tokens with unrounded cost accumulation and 6-decimal half-up storage rounding (§7.3)', () => {
    const collector = new TelemetryCollector({ now: () => Date.parse('2026-11-26T08:00:00.000Z') })

    // Initial state has zero tokens and unknown cost (null, never 0)
    expect(collector.tokenUsage()).toStrictEqual({
      input: 0,
      output: 0,
      estimatedCostUsd: null,
    })

    // Each call individually costs 0.0000004 (which would round to 0.000000 if rounded early),
    // but accumulating unrounded gives 0.0000008 -> half-up storage rounded to 0.000001.
    const first = collector.recordTokens({ input: 1, output: 0, unitPriceUsd: 0.0000004 })
    expect(first).toStrictEqual({ input: 1, output: 0, estimatedCostUsd: 0 })
    expect(collector.unroundedCostUsd()).toBeCloseTo(0.0000004, 12)

    const second = collector.recordTokens({ input: 1, output: 0, unitPriceUsd: 0.0000004 })
    expect(second).toStrictEqual({ input: 2, output: 0, estimatedCostUsd: 0.000001 })
    expect(collector.unroundedCostUsd()).toBeCloseTo(0.0000008, 12)

    // Separate input/output unit prices work and accumulate accurately
    const third = collector.recordTokens({
      input: 1000,
      output: 500,
      inputUnitPriceUsd: 0.000001,
      outputUnitPriceUsd: 0.000002,
    })
    // 0.0000008 + 0.001 + 0.001 = 0.0020008 -> rounded half-up to 6 decimals = 0.002001
    expect(third).toStrictEqual({
      input: 1002,
      output: 500,
      estimatedCostUsd: 0.002001,
    })
  })

  it('keeps estimatedCostUsd null whenever a unit price is missing (§7.3, §7.5)', () => {
    const unpriced = new TelemetryCollector()
    expect(unpriced.recordTokens({ input: 100, output: 50 })).toStrictEqual({
      input: 100,
      output: 50,
      estimatedCostUsd: null,
    })
    expect(unpriced.unroundedCostUsd()).toBeNull()

    // Priced call followed by an unpriced call transitions aggregate cost to null (never 0)
    const mixed = new TelemetryCollector()
    expect(mixed.recordTokens({ input: 100, output: 50, unitPriceUsd: 0.0001 })).toStrictEqual({
      input: 100,
      output: 50,
      estimatedCostUsd: 0.015,
    })
    expect(mixed.recordTokens({ input: 20, output: 10, unitPriceUsd: null })).toStrictEqual({
      input: 120,
      output: 60,
      estimatedCostUsd: null,
    })
    // Subsequent priced calls cannot retroactively know the missing cost
    expect(mixed.recordTokens({ input: 10, output: 5, unitPriceUsd: 0.0001 })).toStrictEqual({
      input: 130,
      output: 65,
      estimatedCostUsd: null,
    })
  })

  it('rejects invalid or overflowing token counts and costs atomically without mutating state', () => {
    const collector = new TelemetryCollector()
    collector.recordTokens({ input: 100, output: 50, unitPriceUsd: 0.00001 })

    expect(() => collector.recordTokens({ input: -1, output: 0, unitPriceUsd: 0.00001 })).toThrow(RangeError)
    expect(() => collector.recordTokens({ input: 1.5, output: 0, unitPriceUsd: 0.00001 })).toThrow(RangeError)
    expect(() =>
      collector.recordTokens({ input: Number.MAX_SAFE_INTEGER + 2, output: 0, unitPriceUsd: null }),
    ).toThrow(RangeError)
    expect(() =>
      collector.recordTokens({ input: Number.MAX_SAFE_INTEGER, output: 0, unitPriceUsd: null }),
    ).toThrow(RangeError)
    expect(() =>
      collector.recordTokens({ input: 10, output: 0, unitPriceUsd: 1e15 }),
    ).toThrow(RangeError)

    // Prior valid state must be completely untouched
    expect(collector.tokenUsage()).toStrictEqual({
      input: 100,
      output: 50,
      estimatedCostUsd: 0.0015,
    })
  })

  it('tracks HTTP latency percentiles, session recoveries, effects failure rate, and plugs into Queries.state()', () => {
    const store = makeStore()
    const now = Date.parse('2026-11-26T09:00:00.000Z')
    const collector = new TelemetryCollector({ now: () => now })

    // Record 20 samples on GET /api/v1/tickets: 10, 20, ..., 200 ms
    for (let i = 1; i <= 20; i += 1) {
      collector.recordHttpLatency('GET /api/v1/tickets', i === 20 ? 500 : 200, i * 10)
    }
    collector.recordHttpLatency('POST /api/v1/triggers', 202, 45)

    expect(collector.httpLatency('GET /api/v1/tickets')).toStrictEqual({
      count: 20,
      p50Ms: 100,
      p95Ms: 190,
      maxMs: 200,
    })
    expect(collector.httpLatency('GET /api/v1/missing')).toStrictEqual({
      count: 0,
      p50Ms: 0,
      p95Ms: 0,
      maxMs: 0,
    })

    expect(collector.recordSessionRecovery()).toBe(1)
    expect(collector.recordSessionRecovery(2)).toBe(3)
    expect(collector.sessionRecoveries()).toBe(3)

    expect(effectsFailureRate(0, 0)).toBe(0)
    expect(effectsFailureRate(3, 1)).toBe(0.25)
    expect(collector.effectsFailureRate(0, 4)).toBe(1)
    expect(() => effectsFailureRate(-1, 0)).toThrow(RangeError)

    const effectsSnap = collector.recordEffectsSnapshot({
      pending: 4,
      running: 2,
      done: 15,
      failed: 5,
      cancelled: 1,
    })
    expect(effectsSnap).toStrictEqual({
      queueDepth: 6,
      pending: 4,
      running: 2,
      done: 15,
      failed: 5,
      cancelled: 1,
      failureRate: 0.25,
    })

    collector.recordTokens({ input: 500, output: 250, unitPriceUsd: 0.000002 })

    const snap = collector.snapshot()
    expect(snap.remoteEndpoint).toBeNull()
    expect(snap.sessionRecoveries).toBe(3)
    expect(snap.tokenUsage).toStrictEqual({ input: 500, output: 250, estimatedCostUsd: 0.0015 })
    expect(snap.http.overall.count).toBe(21)
    expect(snap.http.overall.maxMs).toBe(200)
    expect(snap.http.byRoute['GET /api/v1/tickets']?.statusCounts).toStrictEqual({ 200: 19, 500: 1 })
    expect(snap.effects).toStrictEqual(effectsSnap)

    // Verify seamless integration with @tzs/core Queries.state() (§12.4 item 4)
    const queries = new Queries(store, {
      version: '0.1.0',
      build: 'test-build',
      startedAt: '2026-11-26T08:00:00.000Z',
      tokenUsage: () => collector.tokenUsage(),
      sessionRecoveries: () => collector.sessionRecoveries(),
    })
    const state = queries.state()
    expect(state.tokenUsage).toStrictEqual({ input: 500, output: 250, estimatedCostUsd: 0.0015 })
    expect(state.sessionRecoveries).toBe(3)

    // Verify snapshotEffectsFromStore against live effect rows
    store.run(
      `INSERT INTO effect (kind, key, seq, state, attempts, due, since, error, value)
       VALUES ('launch', 'k1', 1, 'pending', 0, 0, ?, '', '{}'),
              ('launch', 'k2', 2, 'done', 1, 0, ?, '', '{}'),
              ('launch', 'k3', 3, 'failed', 2, 0, ?, 'err', '{}')`,
      '2026-11-26T08:00:00.000Z',
      '2026-11-26T08:00:00.000Z',
      '2026-11-26T08:00:00.000Z',
    )
    expect(snapshotEffectsFromStore(store)).toStrictEqual({
      queueDepth: 1,
      pending: 1,
      running: 0,
      done: 1,
      failed: 1,
      cancelled: 0,
      failureRate: 0.5,
    })
  })
})

describe('JsonlAuditSink (§7.2, §7.7, §7.8, T7)', () => {
  it('writes daily UTC JSONL files and scrubs Bearer, Authorization, API keys, and passwords before disk write', () => {
    const dir = makeTempDir('tzs-audit-')
    let clockMs = Date.parse('2026-11-26T23:59:59.000Z')
    const sink = new JsonlAuditSink({ dir, now: () => clockMs })

    const rawBearer = 'tok_super_secret_bearer_999999'
    const rawHeaderSecret = 'raw_auth_header_secret_777'
    const rawApiKey = 'sk-proj-secretApiKey1234567890'
    const rawGhToken = 'ghp_1234567890abcdef1234567890'
    const rawPassword = 'my_plain_password_42'

    const payload: Record<string, unknown> = {
      level: 'info',
      event: 'http.request',
      traceId: 'trace-audit-1',
      message: `Upstream call failed with Authorization: Bearer ${rawBearer} and token ${rawGhToken}`,
      headers: {
        Authorization: `Bearer ${rawBearer}`,
        'Proxy-Authorization': rawHeaderSecret,
        'x-api-key': rawApiKey,
      },
      credentials: {
        apiKey: rawApiKey,
        password: rawPassword,
      },
    }

    const result = sink.write(payload)
    expect(result.date).toBe('2026-11-26')
    expect(result.filePath).toBe(join(dir, 'audit-2026-11-26.jsonl'))
    expect(result.redacted).toBe(true)

    const diskContent = readFileSync(result.filePath, 'utf8')
    expect(diskContent).not.toContain(rawBearer)
    expect(diskContent).not.toContain(rawHeaderSecret)
    expect(diskContent).not.toContain(rawApiKey)
    expect(diskContent).not.toContain(rawGhToken)
    expect(diskContent).not.toContain(rawPassword)
    expect(diskContent).toContain(REDACTION_PLACEHOLDER)

    // Must be valid JSONL and keep non-secret fields intact
    const parsedEntries = sink.readEntries('2026-11-26')
    expect(parsedEntries).toHaveLength(1)
    expect(parsedEntries[0]?.['traceId']).toBe('trace-audit-1')
    expect(parsedEntries[0]?.['event']).toBe('http.request')
    const headers = parsedEntries[0]?.['headers'] as Record<string, string>
    expect(headers['Authorization']).toBe(`Bearer ${REDACTION_PLACEHOLDER}`)
    expect(headers['Proxy-Authorization']).toBe(REDACTION_PLACEHOLDER)
    expect(headers['x-api-key']).toBe(REDACTION_PLACEHOLDER)
    const creds = parsedEntries[0]?.['credentials'] as Record<string, string>
    expect(creds['apiKey']).toBe(REDACTION_PLACEHOLDER)
    expect(creds['password']).toBe(REDACTION_PLACEHOLDER)

    // Original input object must remain untouched
    expect((payload['headers'] as Record<string, string>)['Authorization']).toBe(`Bearer ${rawBearer}`)

    // Advancing clock across UTC midnight opens the next day's JSONL file
    clockMs = Date.parse('2026-11-27T00:00:01.000Z')
    const nextDay = sink.write({ level: 'info', event: 'heartbeat', message: 'Healthy' })
    expect(nextDay.date).toBe('2026-11-27')
    expect(nextDay.filePath).toBe(join(dir, 'audit-2026-11-27.jsonl'))
    expect(nextDay.redacted).toBe(false)
  })

  it('prunes audit logs older than 30 days using calendar math (including leap-year boundaries)', () => {
    const dir = makeTempDir('tzs-audit-prune-')
    // 2024 is a leap year: 2024-03-15 minus 30 calendar days = 2024-02-14 (Feb has 29 days)
    const leapSink = new JsonlAuditSink({
      dir,
      now: () => Date.parse('2024-03-15T12:00:00.000Z'),
    })

    writeFileSync(join(dir, 'audit-2024-02-13.jsonl'), '{"event":"too-old"}\n', 'utf8')
    writeFileSync(join(dir, 'audit-2024-02-14.jsonl'), '{"event":"exact-boundary"}\n', 'utf8')
    writeFileSync(join(dir, 'audit-2024-03-15.jsonl'), '{"event":"today"}\n', 'utf8')
    writeFileSync(join(dir, 'unrelated-notes.txt'), 'keep me\n', 'utf8')

    const pruned = leapSink.pruneOldLogs(30)
    expect(pruned.cutoffDate).toBe('2024-02-14')
    expect(pruned.deleted).toStrictEqual(['audit-2024-02-13.jsonl'])
    expect(pruned.kept).toStrictEqual(['audit-2024-02-14.jsonl', 'audit-2024-03-15.jsonl'])
    expect(existsSync(join(dir, 'audit-2024-02-13.jsonl'))).toBe(false)
    expect(existsSync(join(dir, 'audit-2024-02-14.jsonl'))).toBe(true)
    expect(existsSync(join(dir, 'unrelated-notes.txt'))).toBe(true)

    // Non-leap year check: 2025-03-15 minus 30 calendar days = 2025-02-13 (Feb has 28 days)
    const nonLeapDir = makeTempDir('tzs-audit-nonleap-')
    const nonLeapSink = new JsonlAuditSink({
      dir: nonLeapDir,
      now: () => Date.parse('2025-03-15T12:00:00.000Z'),
    })
    writeFileSync(join(nonLeapDir, 'audit-2025-02-12.jsonl'), '{}\n', 'utf8')
    writeFileSync(join(nonLeapDir, 'audit-2025-02-13.jsonl'), '{}\n', 'utf8')
    const nonLeapResult = nonLeapSink.pruneOldLogs(30)
    expect(nonLeapResult.cutoffDate).toBe('2025-02-13')
    expect(nonLeapResult.deleted).toStrictEqual(['audit-2025-02-12.jsonl'])
    expect(nonLeapResult.kept).toStrictEqual(['audit-2025-02-13.jsonl'])
  })
})

describe('inspectTraceChain (§7.8, §12.4 item 3)', () => {
  it('returns the full chronological Trigger->Decision->Ticket->Assignment->Effect->Outbox chain with secrets scrubbed', async () => {
    const store = makeStore()
    let clockMs = Date.parse('2026-11-26T08:00:00.000Z')
    const engine = new Engine(store, { now: () => clockMs })
    const sharedTrace = 'trace-e2e-audit-001'

    const cmdBase: CommandContext = {
      commandId: '00000000-0000-4000-8000-000000002001',
      traceId: sharedTrace,
      causationId: '00000000-0000-4000-8000-000000002001',
      actor: { source: 'local', id: 'user-1' },
    }
    const trigger: TriggerInput = {
      source: 'local',
      thread: 'demo-thread',
      externalId: 'msg-1',
      text: 'Fix webhook retry backoff',
      actor: { source: 'local', id: 'user-1' },
      human: true,
      addressed: 'direct',
      at: '2026-11-26T08:00:00.000Z',
    }

    const opened = engine.intake(trigger, cmdBase)
    expect(opened.ticketId).toBeDefined()

    const assignmentRow = store.one<{ id: string }>(
      'SELECT id FROM assignment WHERE ticket_id = ?',
      String(opened.ticketId),
    )
    expect(assignmentRow).toBeDefined()

    // Record a decision and effect domain event on the same trace (including a secret payload to prove redaction)
    store.run(
      `INSERT INTO domain_event (
         event_id, aggregate_id, aggregate_seq, actor, command_id, causation_id,
         trace_id, from_state, to_state, reason, revision, at, value
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      '00000000-0000-4000-8000-000000009001',
      'decision-1',
      1,
      JSON.stringify({ source: 'system', Authorization: 'Bearer tok_trace_secret_123456' }),
      '00000000-0000-4000-8000-000000002002',
      cmdBase.commandId,
      sharedTrace,
      null,
      'accept',
      'Admitted via api_key=sk-proj-leakedkey123456789',
      1,
      '2026-11-26T08:00:30.000Z',
      JSON.stringify({
        aggregate: 'decision',
        headers: { Authorization: 'Bearer tok_trace_secret_123456' },
        password: 'super_secret_password',
      }),
    )

    clockMs = Date.parse('2026-11-26T08:01:00.000Z')
    engine.assignmentStarted(String(assignmentRow?.id), {
      ...cmdBase,
      commandId: '00000000-0000-4000-8000-000000002003',
    })

    store.run(
      `INSERT INTO domain_event (
         event_id, aggregate_id, aggregate_seq, actor, command_id, causation_id,
         trace_id, from_state, to_state, reason, revision, at, value
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      '00000000-0000-4000-8000-000000009002',
      'effect-launch-1',
      1,
      JSON.stringify({ source: 'effects', id: 'runner' }),
      '00000000-0000-4000-8000-000000002004',
      '00000000-0000-4000-8000-000000002003',
      sharedTrace,
      'pending',
      'done',
      'Effect completed',
      1,
      '2026-11-26T08:01:30.000Z',
      JSON.stringify({ aggregate: 'effect', kind: 'launch' }),
    )

    clockMs = Date.parse('2026-11-26T08:02:00.000Z')
    const outbox = new OutboxService(
      store,
      {
        async send() {
          return { status: 'sent' }
        },
      },
      { now: () => clockMs },
    )
    outbox.enqueue('local', 'reply-trace-1', { text: 'Accepted' }, {
      ticketId: String(opened.ticketId),
      traceId: sharedTrace,
    })
    await outbox.drain()

    const beforeCount = store.one<{ n: number }>('SELECT count(*) AS n FROM domain_event')?.n
    const inspection = inspectTraceChain(store, sharedTrace)
    const afterCount = store.one<{ n: number }>('SELECT count(*) AS n FROM domain_event')?.n

    // Strictly read-only
    expect(afterCount).toBe(beforeCount)

    expect(inspection.traceId).toBe(sharedTrace)
    expect(inspection.eventCount).toBe(inspection.events.length)
    expect(inspection.eventCount).toBeGreaterThanOrEqual(6)
    expect(inspection.anyRedacted).toBe(true)

    // Full Trigger -> Decision -> Ticket -> Assignment -> Effect -> Outbox chain present
    expect(inspection.aggregates).toContain('trigger')
    expect(inspection.aggregates).toContain('decision')
    expect(inspection.aggregates).toContain('ticket')
    expect(inspection.aggregates).toContain('assignment')
    expect(inspection.aggregates).toContain('effect')
    expect(inspection.aggregates).toContain('outbox')

    // Chronological order verified
    for (let i = 1; i < inspection.events.length; i += 1) {
      expect(inspection.events[i]!.at >= inspection.events[i - 1]!.at).toBe(true)
    }

    // Zero credential leaks anywhere in the serialized trace inspection
    const serialized = JSON.stringify(inspection)
    expect(serialized).not.toContain('tok_trace_secret_123456')
    expect(serialized).not.toContain('sk-proj-leakedkey123456789')
    expect(serialized).not.toContain('super_secret_password')
    expect(serialized).toContain(REDACTION_PLACEHOLDER)

    // Empty / unknown trace returns zero events; blank traceId throws ApiError invalid-params
    expect(inspectTraceChain(store, 'unknown-trace')).toStrictEqual({
      traceId: 'unknown-trace',
      eventCount: 0,
      aggregates: [],
      events: [],
      anyRedacted: false,
    })
    expect(() => inspectTraceChain(store, '   ')).toThrow(ApiError)
  })
})

describe('applyRetentionPolicy (§7.7, §2.1 #12, 12 R13)', () => {
  function seedTicket(
    store: Store,
    params: {
      id: string
      ended: boolean
      updatedAt: string
      successorOf?: string
      withAssignmentAndDelivery?: boolean
    },
  ): void {
    const createdAt = '2026-01-01T00:00:00.000Z'
    const suffix = params.id.slice(-4)
    const assignmentId = `00000000-0000-4000-8000-0000000a${suffix}`
    const triggerId = '00000000-0000-4000-8000-000000000001'
    const ticket = TicketRecord.parse({
      id: params.id,
      title: `Ticket ${params.id}`,
      decisionId: '00000000-0000-4000-8000-000000000002',
      origin: { triggerId, triggerIds: [triggerId] },
      channels: [{ source: 'local', thread: 't1', address: {} }],
      mandate: {
        strength: 'explicit',
        policyVersion: 'v1',
        basis: { via: 'addressed', addressed: 'direct' },
        actor: { source: 'local', id: 'u1' },
        scope: 'local:t1',
      },
      revision: 1,
      createdAt,
      updatedAt: params.updatedAt,
      ...(params.successorOf === undefined ? {} : { successorOf: params.successorOf }),
      ...(params.ended
        ? { ended: { outcome: 'completed', by: 'executor', at: params.updatedAt } }
        : {}),
      assignments: params.withAssignmentAndDelivery
        ? [
            {
              id: assignmentId,
              attempt: 1,
              state: 'ended',
              leaseEpoch: 1,
              createdAt,
              startedAt: createdAt,
              endedAt: params.updatedAt,
              report: { state: 'ready', summary: 'Completed work', at: params.updatedAt },
            },
          ]
        : [],
    })

    store.run(
      `INSERT INTO ticket (id, origin_trigger, successor_of, ended, outcome, outcome_by, revision, created_at, updated_at, value)
       VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ticket.id,
      params.successorOf ?? null,
      params.ended ? 1 : 0,
      params.ended ? 'completed' : null,
      params.ended ? 'executor' : null,
      ticket.revision,
      ticket.createdAt,
      ticket.updatedAt,
      valueColumn(TicketRecord, 'ticket', ticket),
    )

    if (params.withAssignmentAndDelivery) {
      const assignment = ticket.assignments[0]!
      store.run(
        `INSERT INTO assignment (id, ticket_id, attempt, state, report_state, lease_epoch, attention, created_at, started_at, ended_at, value)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        assignment.id,
        ticket.id,
        assignment.attempt,
        assignment.state,
        assignment.report?.state ?? null,
        assignment.leaseEpoch,
        0,
        assignment.createdAt,
        assignment.startedAt ?? null,
        assignment.endedAt ?? null,
        JSON.stringify(assignment),
      )

      const deliveryId = `00000000-0000-4000-8000-0000000d${suffix}`
      const delivery = DeliveryRecord.parse({
        id: deliveryId,
        ticketId: ticket.id,
        assignmentId: assignment.id,
        attempt: 1,
        seq: 1,
        state: 'applied',
        text: 'Initial instruction',
        createdAt,
        deliveredAt: createdAt,
        consumedAt: createdAt,
        appliedAt: params.updatedAt,
      })
      store.run(
        `INSERT INTO delivery (id, ticket_id, assignment_id, attempt, seq, state, created_at, delivered_at, consumed_at, applied_at, value)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        delivery.id,
        delivery.ticketId,
        delivery.assignmentId ?? null,
        delivery.attempt,
        delivery.seq,
        delivery.state,
        delivery.createdAt,
        delivery.deliveredAt ?? null,
        delivery.consumedAt ?? null,
        delivery.appliedAt ?? null,
        valueColumn(DeliveryRecord, 'delivery', delivery),
      )
    }
  }

  function seedFinding(
    store: Store,
    params: {
      id: string
      status: 'open' | 'resolved'
      updatedAt: string
      withIntervention?: boolean
    },
  ): void {
    const finding = FindingRecord.parse({
      id: params.id,
      fingerprint: `fp-${params.id}`,
      kind: 'no_progress',
      status: params.status,
      severity: 'warning',
      leaseEpoch: 1,
      statusRevision: 1,
      occurrenceCount: 1,
      openedAt: '2026-01-01T00:00:00.000Z',
      updatedAt: params.updatedAt,
      evidence: [{ note: 'stalled check' }],
    })
    store.run(
      `INSERT INTO finding (id, fingerprint, kind, status, severity, assignment_id, lease_epoch, status_revision, occurrence_count, opened_at, updated_at, value)
       VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?)`,
      finding.id,
      finding.fingerprint,
      finding.kind,
      finding.status,
      finding.severity,
      finding.leaseEpoch,
      finding.statusRevision,
      finding.occurrenceCount,
      finding.openedAt,
      finding.updatedAt,
      valueColumn(FindingRecord, 'finding', finding),
    )

    if (params.withIntervention) {
      const reqId = `00000000-0000-4000-8000-0000000f${params.id.slice(-4)}`
      const intervention = InterventionRecord.parse({
        requestId: reqId,
        findingId: finding.id,
        action: 'pause',
        state: 'executed',
        createdAt: '2026-01-01T00:05:00.000Z',
        expiresAt: '2026-01-01T01:05:00.000Z',
        decidedAt: '2026-01-01T00:06:00.000Z',
        reason: 'Operator paused stalled run',
      })
      store.run(
        `INSERT INTO intervention (request_id, finding_id, action, state, created_at, expires_at, decided_at, value)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        intervention.requestId,
        intervention.findingId,
        intervention.action,
        intervention.state,
        intervention.createdAt,
        intervention.expiresAt,
        intervention.decidedAt ?? null,
        valueColumn(InterventionRecord, 'intervention', intervention),
      )
    }
  }

  function seedOutbox(
    store: Store,
    params: { id: string; externalId: string; status: 'dead' | 'unroutable' | 'sent'; createdAt: string },
  ): void {
    const record = OutboxRecord.parse({
      id: params.id,
      channel: 'local',
      externalId: params.externalId,
      status: params.status,
      attempts: params.status === 'dead' ? 8 : 1,
      createdAt: params.createdAt,
      body: { text: 'Delivery notice' },
    })
    store.run(
      `INSERT INTO outbox (id, channel, external_id, ticket_id, status, attempts, available_at, created_at, value)
       VALUES (?, ?, ?, NULL, ?, ?, NULL, ?, ?)`,
      record.id,
      record.channel,
      record.externalId,
      record.status,
      record.attempts,
      record.createdAt,
      valueColumn(OutboxRecord, 'outbox', record),
    )
  }

  it('archives >90d ended tickets & >30d resolved findings while preserving active tickets and dead/unroutable outbox indexes', () => {
    const store = makeStore()
    const archiveDir = makeTempDir('tzs-archive-')
    // Reference clock: 2026-11-26T00:00:00.000Z
    // 90d cutoff = 2026-08-28T00:00:00.000Z; 30d cutoff = 2026-10-27T00:00:00.000Z
    const nowMs = Date.parse('2026-11-26T00:00:00.000Z')

    const oldEndedId = '00000000-0000-4000-8000-000000000101'
    const recentEndedId = '00000000-0000-4000-8000-000000000102'
    const oldOpenId = '00000000-0000-4000-8000-000000000103'
    const parentEndedAnchoredId = '00000000-0000-4000-8000-000000000104'
    const activeSuccessorId = '00000000-0000-4000-8000-000000000105'

    seedTicket(store, {
      id: oldEndedId,
      ended: true,
      updatedAt: '2026-08-27T23:59:59.000Z',
      withAssignmentAndDelivery: true,
    })
    seedTicket(store, {
      id: recentEndedId,
      ended: true,
      updatedAt: '2026-08-28T00:00:00.000Z', // Exact boundary -> retained
      withAssignmentAndDelivery: true,
    })
    seedTicket(store, {
      id: oldOpenId,
      ended: false,
      updatedAt: '2026-05-01T00:00:00.000Z', // Old but OPEN -> MUST NOT be touched
    })
    seedTicket(store, {
      id: parentEndedAnchoredId,
      ended: true,
      updatedAt: '2026-06-01T00:00:00.000Z',
    })
    seedTicket(store, {
      id: activeSuccessorId,
      ended: false,
      updatedAt: '2026-11-20T00:00:00.000Z',
      successorOf: parentEndedAnchoredId,
    })

    const oldResolvedFindingId = '00000000-0000-4000-8000-000000000201'
    const recentResolvedFindingId = '00000000-0000-4000-8000-000000000202'
    const oldOpenFindingId = '00000000-0000-4000-8000-000000000203'

    seedFinding(store, {
      id: oldResolvedFindingId,
      status: 'resolved',
      updatedAt: '2026-10-26T23:59:59.000Z',
      withIntervention: true,
    })
    seedFinding(store, {
      id: recentResolvedFindingId,
      status: 'resolved',
      updatedAt: '2026-10-27T00:00:00.000Z',
    })
    seedFinding(store, {
      id: oldOpenFindingId,
      status: 'open',
      updatedAt: '2026-07-01T00:00:00.000Z',
    })

    const oldDeadOutboxId = '00000000-0000-4000-8000-000000000301'
    const oldUnroutableOutboxId = '00000000-0000-4000-8000-000000000302'
    const recentDeadOutboxId = '00000000-0000-4000-8000-000000000303'
    const oldSentOutboxId = '00000000-0000-4000-8000-000000000304'

    seedOutbox(store, { id: oldDeadOutboxId, externalId: 'ext-1', status: 'dead', createdAt: '2026-10-01T00:00:00.000Z' })
    seedOutbox(store, {
      id: oldUnroutableOutboxId,
      externalId: 'ext-2',
      status: 'unroutable',
      createdAt: '2026-10-15T00:00:00.000Z',
    })
    seedOutbox(store, { id: recentDeadOutboxId, externalId: 'ext-3', status: 'dead', createdAt: '2026-11-10T00:00:00.000Z' })
    seedOutbox(store, { id: oldSentOutboxId, externalId: 'ext-4', status: 'sent', createdAt: '2026-10-01T00:00:00.000Z' })

    const result = applyRetentionPolicy(store, {
      archiveDir,
      now: () => nowMs,
    })

    expect(result.archiveDate).toBe('2026-11-26')
    expect(result.cutoffs).toStrictEqual({
      ticketsBefore: '2026-08-28T00:00:00.000Z',
      findingsBefore: '2026-10-27T00:00:00.000Z',
      outboxBefore: '2026-10-27T00:00:00.000Z',
    })

    // Tickets assertion
    expect(result.tickets.archivedCount).toBe(1)
    expect(result.tickets.archivedIds).toStrictEqual([oldEndedId])
    expect(result.tickets.skippedSuccessorParentIds).toStrictEqual([parentEndedAnchoredId])
    expect(result.tickets.archivePath).toBe(join(archiveDir, 'tickets-2026-11-26.json'))

    const ticketArchive = JSON.parse(
      readFileSync(String(result.tickets.archivePath), 'utf8'),
    ) as ArchiveDocument<ArchivedTicketBundle>
    expect(ticketArchive.kind).toBe('tickets')
    expect(ticketArchive.items).toHaveLength(1)
    expect(ticketArchive.items[0]?.ticketId).toBe(oldEndedId)
    expect(ticketArchive.items[0]?.assignments).toHaveLength(1)
    expect(ticketArchive.items[0]?.deliveries).toHaveLength(1)

    // Archived ended ticket + its assignments/deliveries were pruned from active tables
    const remainingTickets = store.all<{ id: string }>('SELECT id FROM ticket ORDER BY id').map(r => r.id)
    expect(remainingTickets).toStrictEqual([
      recentEndedId,
      oldOpenId,
      parentEndedAnchoredId,
      activeSuccessorId,
    ])
    expect(store.all('SELECT id FROM assignment WHERE ticket_id = ?', oldEndedId)).toHaveLength(0)
    expect(store.all('SELECT id FROM delivery WHERE ticket_id = ?', oldEndedId)).toHaveLength(0)

    // Findings assertion
    expect(result.findings.archivedCount).toBe(1)
    expect(result.findings.archivedIds).toStrictEqual([oldResolvedFindingId])
    expect(result.findings.archivePath).toBe(join(archiveDir, 'findings-2026-11-26.json'))

    const findingArchive = JSON.parse(
      readFileSync(String(result.findings.archivePath), 'utf8'),
    ) as ArchiveDocument<ArchivedFindingBundle>
    expect(findingArchive.kind).toBe('findings')
    expect(findingArchive.items).toHaveLength(1)
    expect(findingArchive.items[0]?.findingId).toBe(oldResolvedFindingId)
    expect(findingArchive.items[0]?.interventions).toHaveLength(1)

    const remainingFindings = store.all<{ id: string }>('SELECT id FROM finding ORDER BY id').map(r => r.id)
    expect(remainingFindings).toStrictEqual([recentResolvedFindingId, oldOpenFindingId])

    // Outbox dead/unroutable >30d: preserved in DB (NEVER deleted), count & IDs reported (§7.7)
    expect(result.outbox.preservedDeadOrUnroutableCount).toBe(2)
    expect(result.outbox.preservedIds).toStrictEqual([oldDeadOutboxId, oldUnroutableOutboxId])
    const remainingOutbox = store.all<{ id: string }>('SELECT id FROM outbox ORDER BY id').map(r => r.id)
    expect(remainingOutbox).toStrictEqual([
      oldDeadOutboxId,
      oldUnroutableOutboxId,
      recentDeadOutboxId,
      oldSentOutboxId,
    ])
  })

  it('produces no archive files when nothing is eligible and keeps all error templates strictly English (Line 8)', () => {
    const store = makeStore()
    const archiveDir = makeTempDir('tzs-archive-empty-')

    const result = applyRetentionPolicy(store, {
      archiveDir,
      now: () => Date.parse('2026-11-26T00:00:00.000Z'),
    })
    expect(result.tickets).toStrictEqual({
      archivedCount: 0,
      archivedIds: [],
      skippedSuccessorParentIds: [],
      archivePath: null,
    })
    expect(result.findings).toStrictEqual({
      archivedCount: 0,
      archivedIds: [],
      archivePath: null,
    })
    expect(result.outbox).toStrictEqual({
      preservedDeadOrUnroutableCount: 0,
      preservedIds: [],
    })

    // Verify Line 8 English-only rule on errors thrown by this package
    const cjk = /[\u4e00-\u9fff]/u
    try {
      new TelemetryCollector({ remoteEndpoint: 'https://cloud.example.com' as unknown as null })
    } catch (error) {
      expect(error).toBeInstanceOf(TelemetryError)
      expect(cjk.test((error as Error).message)).toBe(false)
    }
    try {
      applyRetentionPolicy(store, { archiveDir: '   ' })
    } catch (error) {
      expect(error).toBeInstanceOf(RangeError)
      expect(cjk.test((error as Error).message)).toBe(false)
    }
  })
})
