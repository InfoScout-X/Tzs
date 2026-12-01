/**
 * OutboxService state machine and dispatcher tests (`§7.7`, `§9.3`, `§10.7`, `§11.5`).
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ApiError } from '@tzs/contracts'
import { DATABASE_FILE, Store } from '@tzs/orchestration-store'
import { THRESHOLDS, effectAvailableAt } from '@tzs/core'
import { HealthBoard } from '../src/health.ts'
import {
  OutboxService,
  type OutboxReconcileResult,
  type OutboxSendResult,
  type OutboxTransport,
} from '../src/outbox.ts'

const scratch: string[] = []
const stores: Store[] = []

afterEach(() => {
  for (const store of stores.splice(0)) store.close()
  for (const directory of scratch.splice(0)) rmSync(directory, { recursive: true, force: true })
})

function openStore(): Store {
  const directory = mkdtempSync(join(tmpdir(), 'tzs-outbox-'))
  scratch.push(directory)
  const store = new Store(join(directory, DATABASE_FILE))
  stores.push(store)
  return store
}

const START = Date.parse('2026-11-26T08:30:00.000Z')

describe('OutboxService', () => {
  it('enqueues idempotently on (channel, externalId) and delivers pending rows to sent', async () => {
    const store = openStore()
    const sentIds: string[] = []
    const transport: OutboxTransport = {
      async send(row) {
        sentIds.push(row.id)
        return { status: 'sent', externalId: 'remote-msg-1' }
      },
    }
    const outbox = new OutboxService(store, transport, { now: () => START })

    const first = outbox.enqueue('feishu', 'ext-1', { text: 'Hello' }, { traceId: 'trace-outbox-1' })
    const duplicate = outbox.enqueue('feishu', 'ext-1', { text: 'Different body' })
    expect(duplicate.id).toBe(first.id)
    expect(outbox.list()).toHaveLength(1)

    expect(await outbox.drain()).toBe(1)
    expect(sentIds).toStrictEqual([first.id])
    const stored = outbox.get(first.id)
    expect(stored?.status).toBe('sent')
    expect(stored?.attempts).toBe(1)
    expect(stored?.body.receiptExternalId).toBe('remote-msg-1')

    // Draining again does not resend an already sent row.
    expect(await outbox.drain()).toBe(0)
    expect(sentIds).toHaveLength(1)
  })

  it('persists deterministic backoff available_at and transitions to dead after 8 attempts (§10.7)', async () => {
    let now = START
    const store = openStore()
    const healthBoard = new HealthBoard({ now: () => now })
    const transport: OutboxTransport = {
      async send() {
        return { status: 'failed', reason: 'Upstream 503' }
      },
    }
    const outbox = new OutboxService(store, transport, { now: () => now, healthBoard })
    const row = outbox.enqueue('github', 'comment-1', { text: 'Update' })

    for (let attempt = 1; attempt < THRESHOLDS.outboxMaxAttempts; attempt += 1) {
      const sentBefore = now
      expect(await outbox.drain()).toBe(1)
      const current = outbox.get(row.id)
      expect(current?.status).toBe('retry_wait')
      expect(current?.attempts).toBe(attempt)
      const expectedAvailableAt = new Date(
        effectAvailableAt('reply', row.id, attempt, sentBefore),
      ).toISOString()
      expect(current?.availableAt).toBe(expectedAvailableAt)

      // Before `availableAt`, draining does not retry early.
      const dueMs = Date.parse(expectedAvailableAt)
      if (dueMs > sentBefore) {
        now = dueMs - 1
        expect(await outbox.drain()).toBe(0)
      }
      now = dueMs
    }

    // Attempt 8 exhausts the budget and transitions directly to `dead`.
    expect(await outbox.drain()).toBe(1)
    const finalRow = outbox.get(row.id)
    expect(finalRow?.status).toBe('dead')
    expect(finalRow?.attempts).toBe(THRESHOLDS.outboxMaxAttempts)
    expect(healthBoard.get('outbox')?.status).toBe('degraded')

    // Never retries past `dead`.
    now += 120_000
    expect(await outbox.drain()).toBe(0)
  })

  it('marks unroutable rows without retrying and allows manual requeueDead on a new key', async () => {
    let now = START
    const store = openStore()
    let mode: OutboxSendResult = { status: 'unroutable', reason: 'Origin channel no longer exists' }
    const transport: OutboxTransport = {
      async send() {
        return mode
      },
    }
    const outbox = new OutboxService(store, transport, { now: () => now })
    const original = outbox.enqueue('feishu', 'msg-missing-origin', { text: 'Report ready' })

    expect(await outbox.drain()).toBe(1)
    expect(outbox.get(original.id)?.status).toBe('unroutable')

    // Requeue onto a reachable channel creates a new row on a new key and preserves the original.
    now = START + 5_000
    const requeued = outbox.requeueDead(original.id, { channel: 'local' })
    expect(requeued.id).not.toBe(original.id)
    expect(requeued.externalId).not.toBe(original.externalId)
    expect(requeued.channel).toBe('local')
    expect(requeued.status).toBe('pending')
    expect(requeued.attempts).toBe(0)
    expect(requeued.body.requeuedFrom).toBe(original.id)
    expect(outbox.get(original.id)?.status).toBe('unroutable')

    mode = { status: 'sent' }
    expect(await outbox.drain()).toBe(1)
    expect(outbox.get(requeued.id)?.status).toBe('sent')

    // Requeuing a sent row is refused with `not-terminal`, and unknown id with `not-found`.
    try {
      outbox.requeueDead(requeued.id)
      expect.unreachable()
    } catch (error) {
      expect(error).toBeInstanceOf(ApiError)
      expect((error as ApiError).code).toBe('not-terminal')
    }
    try {
      outbox.requeueDead('00000000-0000-4000-8000-0000000000ff')
      expect.unreachable()
    } catch (error) {
      expect(error).toBeInstanceOf(ApiError)
      expect((error as ApiError).code).toBe('not-found')
    }
  })

  it('holds outcome_unknown rows until reconciled and transitions through sent, retry_wait, or dead', async () => {
    let now = START
    const store = openStore()
    const verdicts = new Map<string, OutboxReconcileResult>()
    const transport: OutboxTransport = {
      async send() {
        return { status: 'outcome_unknown', reason: 'Connection reset before HTTP response' }
      },
      async reconcile(row) {
        return verdicts.get(row.id) ?? 'unsent'
      },
    }
    const outbox = new OutboxService(store, transport, { now: () => now })

    const a = outbox.enqueue('feishu', 'u-1', { text: 'A' })
    const b = outbox.enqueue('feishu', 'u-2', { text: 'B' })
    const c = outbox.enqueue('feishu', 'u-3', { text: 'C' })

    expect(await outbox.drain()).toBe(3)
    expect(outbox.get(a.id)?.status).toBe('outcome_unknown')
    expect(outbox.get(b.id)?.status).toBe('outcome_unknown')
    expect(outbox.get(c.id)?.status).toBe('outcome_unknown')

    // `drain()` must NOT blindly resend `outcome_unknown` rows (§11.5).
    expect(await outbox.drain()).toBe(0)

    verdicts.set(a.id, 'sent')
    verdicts.set(b.id, 'unsent')
    verdicts.set(c.id, 'dead')
    now = START + 10_000
    expect(await outbox.reconcileUnknown()).toBe(3)

    expect(outbox.get(a.id)?.status).toBe('sent')
    expect(outbox.get(b.id)?.status).toBe('retry_wait')
    expect(outbox.get(b.id)?.availableAt).toBe(
      new Date(effectAvailableAt('reply', b.id, 1, now)).toISOString(),
    )
    expect(outbox.get(c.id)?.status).toBe('dead')
  })

  it('reclaims crashed sending rows into outcome_unknown', () => {
    const store = openStore()
    const transport: OutboxTransport = {
      async send() {
        return { status: 'sent' }
      },
    }
    const outbox = new OutboxService(store, transport, { now: () => START })
    const row = outbox.enqueue('local', 'mid-flight', { text: 'In progress' })
    store.run(
      `UPDATE outbox SET status = 'sending', attempts = 1, value = ? WHERE id = ?`,
      JSON.stringify({ ...row, status: 'sending', attempts: 1 }),
      row.id,
    )

    expect(outbox.reclaimStale()).toBe(1)
    expect(outbox.get(row.id)?.status).toBe('outcome_unknown')
  })
})
