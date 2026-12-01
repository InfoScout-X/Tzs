import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { Engine, HealthBoard, WatchdogService, type CommandContext } from '@tzs/core'
import { Store } from '@tzs/orchestration-store'
import {
  listResiduals,
  stopBackground,
  type BackgroundResourcePort,
} from '../src/index.ts'

function openTempStore(): { store: Store; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'tzs-worker-bg-'))
  const store = new Store(join(dir, 'orchestrator.sqlite'))
  return {
    store,
    cleanup: () => {
      store.close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

function cmd(): CommandContext {
  const id = randomUUID()
  return {
    commandId: id,
    traceId: randomUUID(),
    causationId: id,
    actor: { source: 'local', id: 'tester' },
    principal: 'root_user',
  }
}

describe('stopBackground (§11.1, §11.5)', () => {
  it('converges cleanly when both arms succeed and report every resource gone', async () => {
    const { store, cleanup } = openTempStore()
    const now = Date.parse('2026-11-26T11:00:00.000Z')
    const healthBoard = new HealthBoard({ now: () => now })
    try {
      const port: BackgroundResourcePort = {
        async killJobs() {
          return [{ resourceRef: 'job:build-1', state: 'gone', observedState: 'exited 0' }]
        },
        async drainDescendants() {
          return [{ resourceRef: 'subagent:review-1', state: 'gone', observedState: 'drained' }]
        },
      }

      const result = await stopBackground({
        ticketId: 'ticket-clean',
        port,
        store,
        healthBoard,
        now: () => now,
      })

      expect(result.converged).toBe(true)
      expect(result.residuals).toEqual([])
      expect(result.errors).toEqual([])
      expect(listResiduals(store)).toEqual([])
      expect(healthBoard.status()).toBe('ok')
    } finally {
      cleanup()
    }
  })

  it('aggregates partial failure concurrently without blocking the other arm, persists Residuals, degrades HealthBoard, and alerts Watchdog', async () => {
    const { store, cleanup } = openTempStore()
    const now = Date.parse('2026-11-26T11:05:00.000Z')
    const healthBoard = new HealthBoard({ now: () => now })
    const engine = new Engine(store, { now: () => now })
    const watchdog = new WatchdogService(store, { now: () => now, healthBoard })
    try {
      const disp = engine.intake(
        {
          source: 'local',
          thread: 'bg-test',
          externalId: 'bg-1',
          text: 'Stop stubborn background worker',
          actor: { source: 'local', id: 'alice' },
          human: true,
          addressed: 'direct',
        },
        cmd(),
      )
      const ticketId = disp.ticketId!
      const assignmentId = engine.ticket(ticketId).assignments[0]!.id

      let descendantsCompleted = false
      const port: BackgroundResourcePort = {
        async killJobs() {
          throw new Error('job daemon socket closed')
        },
        async drainDescendants() {
          descendantsCompleted = true
          return [
            { resourceRef: 'subagent:done-1', state: 'gone', observedState: 'exited' },
            { resourceRef: 'subagent:stubborn-2', state: 'running', observedState: 'still alive after 10s' },
          ]
        },
      }

      const result = await stopBackground({
        ticketId,
        port,
        store,
        healthBoard,
        now: () => now,
        watchdogContext: {
          watchdog,
          assignmentId,
          leaseEpoch: 1,
        },
      })

      expect(descendantsCompleted).toBe(true)
      expect(result.converged).toBe(false)
      expect(result.errors).toEqual([
        { arm: 'killJobs', message: 'job daemon socket closed' },
      ])
      expect(result.residuals).toHaveLength(2)
      expect(result.residuals.map(r => r.kind)).toEqual(['unreachable', 'still-running'])
      expect(result.residuals.map(r => r.resourceRef)).toEqual([
        `ticket:${ticketId}/killJobs`,
        'subagent:stubborn-2',
      ])

      // Verify durable SQLite residual rows
      const persisted = listResiduals(store)
      expect(persisted).toHaveLength(2)
      expect(persisted.map(r => r.resourceRef).sort()).toEqual(
        [`ticket:${ticketId}/killJobs`, 'subagent:stubborn-2'].sort(),
      )

      // Verify HealthBoard degradation in English
      const check = healthBoard.get('worker-background')
      expect(check?.status).toBe('degraded')
      expect(check?.detail).toContain('did not converge')
      expect(check?.detail).toContain('job daemon socket closed')

      // Verify Watchdog orphaned_tree finding
      const findings = store.all<{ kind: string; severity: string }>(
        'SELECT kind, severity FROM finding WHERE assignment_id = ?',
        assignmentId,
      )
      expect(findings).toEqual([{ kind: 'orphaned_tree', severity: 'critical' }])
    } finally {
      cleanup()
    }
  })

  it('enforces the arm timeout so a hung arm records an unreachable residual without blocking the other arm', async () => {
    const { store, cleanup } = openTempStore()
    const now = Date.parse('2026-11-26T11:10:00.000Z')
    const healthBoard = new HealthBoard({ now: () => now })
    try {
      const port: BackgroundResourcePort = {
        async killJobs() {
          return [{ resourceRef: 'job:ok', state: 'gone', observedState: 'terminated' }]
        },
        drainDescendants() {
          return new Promise(() => {
            // intentionally never resolves
          })
        },
      }

      const result = await stopBackground({
        ticketId: 'ticket-timeout',
        port,
        store,
        healthBoard,
        timeoutMs: 30,
        now: () => now,
      })

      expect(result.converged).toBe(false)
      expect(result.errors).toHaveLength(1)
      expect(result.errors[0]?.arm).toBe('drainDescendants')
      expect(result.errors[0]?.message).toContain('timed out after 30ms')
      expect(result.residuals).toHaveLength(1)
      expect(result.residuals[0]?.kind).toBe('unreachable')
      expect(listResiduals(store)).toHaveLength(1)
      expect(healthBoard.get('worker-background')?.status).toBe('degraded')
    } finally {
      cleanup()
    }
  })
})
