// 复用形态: F5 | 来源: agent-autoloop-main/sim/random.ts:8-105 (MIT)
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, it } from 'vitest'
import { AutoloopKernel, type Snapshot } from '../src/index.ts'

const STEPS = 100_000
const WINDOW = 250
const fence = (data: unknown): string => '```agent-autoloop\n' + JSON.stringify(data) + '\n```'

function random(seed: number) {
  let state = seed
  return (limit: number) => {
    state ^= state << 13
    state ^= state >>> 17
    state ^= state << 5
    return (state >>> 0) % limit
  }
}

function invariants(snapshot: Snapshot, accepted: Set<string>): void {
  const runs = Object.values(snapshot.runs)
  const events = Object.values(snapshot.events)
  assert.equal(new Set(events.map(event => JSON.stringify([event.source, event.key]))).size, events.length)
  for (const id of accepted) assert.ok(snapshot.events[id], 'accepted event disappeared')
  const holding = runs.filter(run => run.state === 'claimed')
  assert.equal(new Set(holding.map(run => JSON.stringify([run.rule, run.lane]))).size, holding.length)
  for (const run of runs) {
    const event = snapshot.events[run.eventId]
    assert.ok(event !== undefined && !event.blocked && event.hops <= 8)
  }
  for (const event of events) {
    if (event.parentEventId === undefined) continue
    const parent = snapshot.events[event.parentEventId]
    assert.ok(parent, 'parent event disappeared')
    assert.equal(event.rootEventId, parent.rootEventId)
    assert.equal(event.hops, parent.hops + (event.source.startsWith('autoloop.') ? 0 : 1))
    assert.equal(event.blocked, event.hops > 8)
  }
  for (const card of Object.values(snapshot.cards)) {
    if (card.fyi) assert.equal(card.state, 'closed')
    assert.ok(snapshot.runs[card.runId])
  }
}

it('executes 100,000 seeded commands across disconnects, duplicates, leases, cooldowns and rebuilds', () => {
  const directory = mkdtempSync(join(tmpdir(), 'tzs-autoloop-sim-'))
  const rng = random(0x5eed27)
  const faults = { duplicate: 0, lostReceipt: 0, rebuild: 0, disconnected: 0, unknown: 0, cancelled: 0, cooled: 0, recovered: 0 }
  let steps = 0
  let now = 1_800_000_000_000
  try {
    for (let window = 0; window < STEPS / WINDOW; window++) {
      const database = new DatabaseSync(':memory:')
      const kernel = new AutoloopKernel(directory, {
        database, now: () => now, leaseMs: 1_000, answerers: ['owner'],
        rules: [{
          name: 'worker', agent: 'local', prompt: 'Handle fixture.', parallel: true,
          when: { source: 'app', type: 'work' }, emits: { source: 'app', types: ['work'] },
        }],
      })
      try {
        const accepted = new Set<string>()
        const terminal = new Map<string, string>()
        let last = kernel.snapshot()
        for (let i = 0; i < WINDOW; i++, steps++) {
          now += rng(100)
          const op = rng(12)
          const runs = Object.values(last.runs)
          const live = runs.filter(run => run.state === 'claimed' || (run.state === 'unknown' && run.claim !== null))
          const selected = live[rng(Math.max(live.length, 1))]
          if (op <= 2) {
            const input = { source: 'app', key: `key-${String(rng(20))}`, type: 'work', subject: `lane-${String(rng(4))}` }
            const result = kernel.ingest(input)
            accepted.add(result.eventId)
            if (kernel.ingest(input).duplicate) faults.duplicate++
          } else if (op === 3 || op === 4) {
            const run = kernel.claimNext()
            if ((last.cooldowns['local']?.until ?? 0) > now) assert.equal(run, null)
          } else if (op === 5 && selected?.claim != null) {
            const quota = rng(3) === 0
            const receipt = fence(quota ? { outcome: 'failed', limitedUntil: new Date(now + 1_500).toISOString() }
              : { events: [{ id: `from-${selected.id}`, type: 'work', subject: selected.lane }],
                  ...(rng(5) === 0 ? { ask: [{ key: selected.id, title: 'Choose', text: 'Prompt', options: ['Yes'] }] } : {}) })
            kernel.reportConnectionError(selected.id, selected.claim)
            const session = selected.sessionId ?? `session-${selected.id}`
            const result = kernel.submitReceipt(selected.id, selected.claim, session, receipt)
            assert.deepEqual(kernel.submitReceipt(selected.id, selected.claim, session, receipt), result)
            faults.lostReceipt++
            if (quota && !selected.cancelRequested) faults.cooled++
            if (!quota && !selected.cancelRequested) {
              assert.equal(kernel.getRun(selected.id)?.error, null)
              faults.recovered++
            }
          } else if (op === 6) {
            now += 2_000
            kernel.tick()
            faults.disconnected++
          } else if (op === 7 && selected?.claim != null) {
            if (kernel.cancel(selected.id)) {
              if (selected.state === 'claimed') {
                kernel.submitReceipt(selected.id, selected.claim, selected.sessionId ?? 'stopped', fence({ outcome: 'failed' }))
              }
              assert.equal(kernel.getRun(selected.id)?.state, 'cancelled')
              faults.cancelled++
            }
          } else if (op === 8) {
            const card = kernel.pendingDeliveries()[0]
            if (card !== undefined) {
              if (rng(2) === 0) kernel.retryDelivery(card.id, card.version)
              else {
                const ref = `om_${card.id}`
                kernel.recordDelivery(card.id, card.version, ref)
                if (card.state === 'open') kernel.answerCard(card.id, { by: 'owner', ref, choice: 0 })
              }
            }
          } else if (op === 9) {
            if (last.pauses['worker'] === undefined) kernel.pauseRule('worker')
            else { kernel.resumeRule('worker'); kernel.replaySkipped('worker', now - 3_000) }
          } else if (op === 10 && i % 13 === 0) {
            const before = kernel.snapshot()
            kernel.rebuild()
            assert.deepEqual(kernel.snapshot(), before)
            faults.rebuild++
          } else {
            kernel.tick()
          }
          last = kernel.snapshot()
          invariants(last, accepted)
          for (const run of Object.values(last.runs)) {
            if (terminal.has(run.id)) assert.equal(run.state, terminal.get(run.id), 'a terminal run restarted')
            if (run.state === 'done' || run.state === 'nothing' || run.state === 'cancelled') terminal.set(run.id, run.state)
            if (run.state === 'unknown') faults.unknown++
          }
        }
        kernel.rebuild()
        assert.deepEqual(kernel.snapshot(), last)
        faults.rebuild++
      } finally { kernel.close() }
    }
  } finally {
    rmSync(directory, { recursive: true, force: true, maxRetries: 3 })
  }
  expect(steps).toBe(STEPS)
  for (const [fault, count] of Object.entries(faults)) expect(count, fault).toBeGreaterThan(0)
}, 180_000)
