import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import {
  DATABASE_FILE,
  DatabaseVersionError,
  DirectoryLockedError,
  KV,
  OLDEST_SCHEMA,
  SCHEMA_VERSION,
  SnapshotError,
  Store,
  lockDirectory,
  reconcileRollback,
  restoreSnapshot,
  snapshotDatabase,
  type ReconcileExport,
} from '../src/index.ts'

const scratch: string[] = []

function stateDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'tzs-store-'))
  scratch.push(directory)
  return directory
}

function openStore(directory = stateDirectory()): { store: Store; path: string } {
  const path = join(directory, DATABASE_FILE)
  return { store: new Store(path), path }
}

afterEach(() => {
  for (const directory of scratch.splice(0)) rmSync(directory, { recursive: true, force: true })
})

describe('schema', () => {
  it('creates every table with STRICT and stamps the current version', () => {
    const { store } = openStore()
    try {
      const tables = store.all<{ name: string; sql: string }>(
        "SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      const names = tables.map(table => table.name)
      expect(names).toEqual([
        'assignment',
        'delivery',
        'disposition',
        'domain_event',
        'effect',
        'finding',
        'intervention',
        'kv',
        'migration',
        'outbox',
        'residual',
        'thread',
        'ticket',
        'ticket_thread',
        'trigger',
        'trigger_thread',
      ])
      for (const table of tables) {
        // kv is the one table that predates the STRICT sweep: it is created before the version
        // check so an unreadable file still reports a version rather than a syntax error.
        if (table.name === 'kv') continue
        expect(table.sql).toMatch(/STRICT$/u)
      }
      expect(store.get(KV.schema)).toBe(SCHEMA_VERSION)
    } finally {
      store.close()
    }
  })

  it('records the migration and reports it back', () => {
    const { store } = openStore()
    try {
      const migrations = store.migrations()
      expect(migrations).toHaveLength(1)
      expect(migrations[0]?.version).toBe(SCHEMA_VERSION)
      expect(migrations[0]?.fingerprint).toMatch(/^[0-9a-f]{32}$/u)
    } finally {
      store.close()
    }
  })

  it('reopens an existing database without rewriting it', () => {
    const directory = stateDirectory()
    const first = openStore(directory)
    first.store.set('probe', { kept: true })
    first.store.close()

    const second = openStore(directory)
    try {
      expect(second.store.get('probe')).toEqual({ kept: true })
      expect(second.store.migrations()).toHaveLength(1)
    } finally {
      second.store.close()
    }
  })

  it('refuses a database written by a newer build and leaves the file readable', () => {
    const directory = stateDirectory()
    const first = openStore(directory)
    first.store.set(KV.schema, SCHEMA_VERSION + 1)
    first.store.close()

    expect(() => openStore(directory)).toThrow(DatabaseVersionError)
    expect(() => openStore(directory)).toThrow(/newer build/u)

    // A newer build would find its version untouched: the refused open must not have downgraded it.
    const probe = new DatabaseSync(join(directory, DATABASE_FILE), { readOnly: true })
    try {
      const row = probe.prepare("SELECT value FROM kv WHERE key = 'store.schema'").get()
      expect(Number(JSON.parse(String(row?.value)))).toBe(SCHEMA_VERSION + 1)
    } finally {
      probe.close()
    }
  })

  it('refuses a database older than the oldest migratable schema', () => {
    const directory = stateDirectory()
    const { store } = openStore(directory)
    store.set(KV.schema, OLDEST_SCHEMA - 1)
    store.close()

    expect(() => openStore(directory)).toThrow(/cannot migrate/u)
  })
})

describe('constraints', () => {
  it('rejects a second live row for the same delivery attempt', () => {
    const { store } = openStore()
    try {
      store.run(
        "INSERT INTO ticket (id, ended, revision, created_at, updated_at, value) VALUES ('t', 0, 1, 'now', 'now', '{}')",
      )
      store.run(
        "INSERT INTO assignment (id, ticket_id, attempt, state, lease_epoch, attention, created_at, started_at, value)"
          + " VALUES ('a', 't', 1, 'running', 1, 0, 'now', 'now', '{}')",
      )
      const insert = (id: string, seq: number, state: string): number =>
        store.run(
          'INSERT INTO delivery (id, ticket_id, assignment_id, attempt, seq, state, created_at, value)'
            + " VALUES (?, 't', 'a', 1, ?, ?, 'now', '{}')",
          id,
          seq,
          state,
        )
      insert('d1', 1, 'queued')
      // A distinct seq keeps the (ticket_id, seq) key out of the way, so the active-attempt index
      // is the constraint under test.
      expect(() => insert('d2', 2, 'queued')).toThrow(/UNIQUE/u)
      // A settled delivery releases the slot, which is what lets a retry own a fresh one.
      store.run("UPDATE delivery SET state = 'superseded' WHERE id = 'd1'")
      expect(insert('d2', 2, 'queued')).toBe(1)
    } finally {
      store.close()
    }
  })

  it('keeps ended tickets consistent with their outcome columns', () => {
    const { store } = openStore()
    try {
      expect(() =>
        store.run(
          "INSERT INTO ticket (id, ended, outcome, outcome_by, revision, created_at, updated_at, value)"
            + " VALUES ('bad', 1, 'completed', NULL, 1, 'now', 'now', '{}')",
        ),
      ).toThrow()
      expect(
        store.run(
          "INSERT INTO ticket (id, ended, outcome, outcome_by, revision, created_at, updated_at, value)"
            + " VALUES ('good', 1, 'completed', 'executor', 1, 'now', 'now', '{}')",
        ),
      ).toBe(1)
    } finally {
      store.close()
    }
  })

  it('allows a successor ticket to end while rejecting self-referential successor_of', () => {
    const { store } = openStore()
    try {
      store.run(
        "INSERT INTO ticket (id, ended, outcome, outcome_by, revision, created_at, updated_at, value)"
          + " VALUES ('t-parent', 1, 'completed', 'executor', 1, 'now', 'now', '{}')",
      )
      store.run(
        "INSERT INTO ticket (id, successor_of, ended, revision, created_at, updated_at, value)"
          + " VALUES ('t-child', 't-parent', 0, 1, 'now', 'now', '{}')",
      )
      expect(
        store.run(
          "UPDATE ticket SET ended = 1, outcome = 'completed', outcome_by = 'executor', revision = 2 WHERE id = 't-child'",
        ),
      ).toBe(1)
      const endedChild = store.one<{ ended: number; successor_of: string | null }>(
        "SELECT ended, successor_of FROM ticket WHERE id = 't-child'",
      )
      expect(endedChild).toEqual({ ended: 1, successor_of: 't-parent' })

      expect(() =>
        store.run(
          "INSERT INTO ticket (id, successor_of, ended, revision, created_at, updated_at, value)"
            + " VALUES ('t-self', 't-self', 0, 1, 'now', 'now', '{}')",
        ),
      ).toThrow(/CHECK constraint failed/u)

      expect(() =>
        store.run("UPDATE ticket SET successor_of = 't-child' WHERE id = 't-child'"),
      ).toThrow(/CHECK constraint failed/u)
    } finally {
      store.close()
    }
  })

  it('rejects a JSON payload that is not valid JSON', () => {
    const { store } = openStore()
    try {
      expect(() =>
        store.run("INSERT INTO thread (key, created_at, value) VALUES ('k', 'now', 'not json')"),
      ).toThrow()
    } finally {
      store.close()
    }
  })

  it('rejects an unknown enum value', () => {
    const { store } = openStore()
    try {
      expect(() =>
        store.run(
          "INSERT INTO effect (kind, key, seq, state, due, since, value) VALUES ('unknown', 'k', 1, 'pending', 0, 'now', '{}')",
        ),
      ).toThrow()
    } finally {
      store.close()
    }
  })

  it('enforces declared references on every connection it hands out', () => {
    const { store } = openStore()
    try {
      // References are a per-connection pragma, so a declared constraint proves nothing until a
      // write is refused by the connection the domain actually uses.
      expect(() =>
        store.run("INSERT INTO ticket_thread (thread, ticket_id) VALUES ('t', 'absent')"),
      ).toThrow(/FOREIGN KEY constraint failed/u)
      expect(() =>
        store.run(
          "INSERT INTO assignment (id, ticket_id, attempt, state, created_at, value)"
            + " VALUES ('a', 'absent', 1, 'pending', 'now', '{}')",
        ),
      ).toThrow(/FOREIGN KEY constraint failed/u)
    } finally {
      store.close()
    }
  })

  it('removes child rows when their parent ticket is deleted', () => {
    const { store } = openStore()
    try {
      store.run(
        "INSERT INTO ticket (id, ended, revision, created_at, updated_at, value)"
          + " VALUES ('t1', 0, 1, 'now', 'now', '{}')",
      )
      store.run("INSERT INTO ticket_thread (thread, ticket_id) VALUES ('th', 't1')")
      store.run(
        "INSERT INTO assignment (id, ticket_id, attempt, state, created_at, value)"
          + " VALUES ('a1', 't1', 1, 'pending', 'now', '{}')",
      )
      expect(store.run("DELETE FROM ticket WHERE id = 't1'")).toBe(1)
      // ON DELETE CASCADE is what keeps a deleted ticket from leaving orphans the Watchdog would
      // later report as an inconsistent tree.
      expect(store.one<{ n: number }>('SELECT COUNT(*) AS n FROM ticket_thread')?.n).toBe(0)
      expect(store.one<{ n: number }>('SELECT COUNT(*) AS n FROM assignment')?.n).toBe(0)
    } finally {
      store.close()
    }
  })
})

describe('transactions', () => {
  it('rolls back a nested savepoint without discarding the outer write', () => {
    const { store } = openStore()
    try {
      store.atomic(() => {
        store.set('outer', 1)
        expect(() =>
          store.atomic(() => {
            store.set('inner', 2)
            throw new Error('boom')
          }),
        ).toThrow('boom')
      })
      expect(store.get('outer')).toBe(1)
      expect(store.get('inner')).toBeUndefined()
    } finally {
      store.close()
    }
  })

  it('runs afterCommit callbacks only for committed work', () => {
    const { store } = openStore()
    const seen: string[] = []
    try {
      store.atomic(() => {
        store.afterCommit(() => seen.push('committed'))
        store.afterCommit(() => {
          throw new Error('callback failure')
        })
      })
      expect(() =>
        store.atomic(() => {
          store.afterCommit(() => seen.push('rolled back'))
          throw new Error('rollback')
        }),
      ).toThrow('rollback')
      expect(seen).toEqual(['committed'])
    } finally {
      store.close()
    }
  })

  it('reports a failing afterCommit callback without failing the write', () => {
    const reported: unknown[] = []
    const { store } = openStore()
    try {
      const quiet = new Store(join(stateDirectory(), DATABASE_FILE), error => reported.push(error))
      try {
        quiet.atomic(() => {
          quiet.set('kept', true)
          quiet.afterCommit(() => {
            throw new Error('reported, not thrown')
          })
        })
        expect(quiet.get('kept')).toBe(true)
        expect(reported).toHaveLength(1)
      } finally {
        quiet.close()
      }
    } finally {
      store.close()
    }
  })
})

describe('keys', () => {
  it('lists a prefix without letting LIKE wildcards in the prefix escape', () => {
    const { store } = openStore()
    try {
      store.set('a.b', 1)
      store.set('a_b', 2)
      store.set('ab', 3)
      expect(store.keys('a.')).toEqual(['a.b'])
      expect(store.keys('a_')).toEqual(['a_b'])
      expect(store.keys('a')).toEqual(['a.b', 'a_b', 'ab'])
    } finally {
      store.close()
    }
  })
})

describe('directory lock', () => {
  it('refuses a second holder instead of running two Hosts', async () => {
    const directory = stateDirectory()
    const held = await lockDirectory(directory, { waitMs: 0 })
    try {
      await expect(lockDirectory(directory, { waitMs: 0 })).rejects.toBeInstanceOf(DirectoryLockedError)
    } finally {
      await held.release()
    }
    const again = await lockDirectory(directory, { waitMs: 0 })
    await again.release()
    await again.release()
  })
})

describe('snapshots', () => {
  it('writes a consistent snapshot that restores over the live database', () => {
    const directory = stateDirectory()
    const { store } = openStore(directory)
    store.set('before', { kept: true })
    const snapshot = snapshotDatabase(directory)
    store.set('after', { later: true })
    store.close()

    const result = restoreSnapshot(snapshot.path, directory, SCHEMA_VERSION)
    expect(result).toEqual({
      restoredPath: join(directory, DATABASE_FILE),
      newerWriteCount: 0,
      mode: 'clean',
    })
    const restored = openStore(directory)
    try {
      expect(restored.store.get('before')).toEqual({ kept: true })
      expect(restored.store.get('after')).toBeUndefined()
    } finally {
      restored.store.close()
    }
  })

  it('cleanly restores domain tables when no new writes occurred since the snapshot', () => {
    const directory = stateDirectory()
    const { store } = openStore(directory)
    store.run(
      "INSERT INTO trigger (id, source, thread, external_id, actor_id, human, status, at, value)"
        + " VALUES ('tr-1', 'local', 'demo', 'ext-1', 'u1', 1, 'processed', '2026-11-26T00:00:00.000Z', '{}')",
    )
    store.run(
      "INSERT INTO ticket (id, origin_trigger, ended, revision, created_at, updated_at, value)"
        + " VALUES ('t-1', 'tr-1', 0, 1, '2026-11-26T00:00:00.000Z', '2026-11-26T00:00:00.000Z', '{}')",
    )
    const snapshot = snapshotDatabase(directory)
    store.close()

    const result = restoreSnapshot(snapshot.path, directory, SCHEMA_VERSION)
    expect(result).toEqual({
      restoredPath: join(directory, DATABASE_FILE),
      newerWriteCount: 0,
      mode: 'clean',
    })
    const restored = openStore(directory)
    try {
      expect(restored.store.one<{ id: string }>("SELECT id FROM ticket WHERE id = 't-1'")).toEqual({ id: 't-1' })
      expect(restored.store.one<{ id: string }>("SELECT id FROM trigger WHERE id = 'tr-1'")).toEqual({ id: 'tr-1' })
    } finally {
      restored.store.close()
    }
  })

  it('refuses restoreSnapshot when newer domain writes exist unless forced, preserving the live database', () => {
    const directory = stateDirectory()
    const { store } = openStore(directory)
    store.run(
      "INSERT INTO ticket (id, ended, revision, created_at, updated_at, value)"
        + " VALUES ('t-1', 0, 1, '2026-11-26T00:00:00.000Z', '2026-11-26T00:00:00.000Z', '{}')",
    )
    const snapshot = snapshotDatabase(directory)
    store.run(
      "INSERT INTO ticket (id, ended, revision, created_at, updated_at, value)"
        + " VALUES ('t-2', 0, 1, '2026-11-26T00:01:00.000Z', '2026-11-26T00:01:00.000Z', '{}')",
    )
    store.run(
      "INSERT INTO domain_event (event_id, aggregate_id, aggregate_seq, actor, command_id, causation_id, trace_id, to_state, revision, at, value)"
        + " VALUES ('ev-1', 't-2', 1, 'root_user', 'cmd-1', 'cmd-1', 'tr-1', 'working', 1, '2026-11-26T00:01:00.000Z', '{}')",
    )
    store.close()

    let thrown: unknown
    try {
      restoreSnapshot(snapshot.path, directory, SCHEMA_VERSION)
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(SnapshotError)
    expect((thrown as SnapshotError).code).toBe('restore-failed')
    expect((thrown as SnapshotError).message).toMatch(/reconcileRollback/u)

    // The live database must remain intact after the refused restore.
    const untouched = openStore(directory)
    try {
      expect(untouched.store.one<{ id: string }>("SELECT id FROM ticket WHERE id = 't-2'")).toEqual({ id: 't-2' })
      expect(untouched.store.one<{ event_id: string }>("SELECT event_id FROM domain_event WHERE event_id = 'ev-1'")).toEqual({ event_id: 'ev-1' })
    } finally {
      untouched.store.close()
    }

    // Explicit force override discards post-snapshot writes and reports mode = 'forced'.
    const forced = restoreSnapshot(snapshot.path, directory, SCHEMA_VERSION, { force: true })
    expect(forced).toEqual({
      restoredPath: join(directory, DATABASE_FILE),
      newerWriteCount: 2,
      mode: 'forced',
    })
    const reopened = openStore(directory)
    try {
      expect(reopened.store.one<{ id: string }>("SELECT id FROM ticket WHERE id = 't-1'")).toEqual({ id: 't-1' })
      expect(reopened.store.one<{ id: string }>("SELECT id FROM ticket WHERE id = 't-2'")).toBeUndefined()
    } finally {
      reopened.store.close()
    }
  })

  it('reconcileRollback snapshots the live DB and writes a deterministic export without overwriting live data', () => {
    const directory = stateDirectory()
    const baselineTime = Date.UTC(2026, 10, 26, 12, 0, 0)
    const reconcileTime = Date.UTC(2026, 10, 26, 12, 10, 0)
    const { store } = openStore(directory)
    store.run(
      "INSERT INTO trigger (id, source, thread, external_id, actor_id, human, status, at, value)"
        + " VALUES ('tr-base', 'local', 'demo', 'm0', 'u1', 1, 'processed', '2026-11-26T12:00:00.000Z', '{}')",
    )
    store.run(
      "INSERT INTO ticket (id, origin_trigger, ended, revision, created_at, updated_at, value)"
        + " VALUES ('t-1', 'tr-base', 0, 1, '2026-11-26T12:00:00.000Z', '2026-11-26T12:00:00.000Z', '{}')",
    )
    store.run(
      "INSERT INTO assignment (id, ticket_id, attempt, state, lease_epoch, attention, created_at, value)"
        + " VALUES ('a-1', 't-1', 1, 'pending', 0, 0, '2026-11-26T12:00:00.000Z', '{}')",
    )
    const snapshot = snapshotDatabase(directory, { now: () => baselineTime })

    // Post-snapshot writes across every tracked domain collection, including an in-place update to t-1.
    store.run(
      "UPDATE ticket SET revision = 2, updated_at = '2026-11-26T12:05:00.000Z' WHERE id = 't-1'",
    )
    store.run(
      "INSERT INTO trigger (id, source, thread, external_id, actor_id, human, status, at, value)"
        + " VALUES ('tr-new', 'github', 'org/repo#42', 'comment-9', 'u2', 1, 'received', '2026-11-26T12:05:00.000Z', '{}')",
    )
    store.run(
      "INSERT INTO ticket (id, origin_trigger, ended, revision, created_at, updated_at, value)"
        + " VALUES ('t-2', 'tr-new', 0, 1, '2026-11-26T12:05:00.000Z', '2026-11-26T12:05:00.000Z', '{}')",
    )
    store.run(
      "INSERT INTO assignment (id, ticket_id, attempt, state, lease_epoch, attention, created_at, started_at, value)"
        + " VALUES ('a-2', 't-2', 1, 'running', 1, 0, '2026-11-26T12:05:00.000Z', '2026-11-26T12:05:01.000Z', '{}')",
    )
    store.run(
      "INSERT INTO delivery (id, ticket_id, assignment_id, attempt, seq, state, created_at, value)"
        + " VALUES ('d-1', 't-2', 'a-2', 1, 1, 'queued', '2026-11-26T12:05:02.000Z', '{}')",
    )
    store.run(
      "INSERT INTO effect (kind, key, seq, state, attempts, due, since, value)"
        + " VALUES ('launch', 'launch/a-2', 1, 'pending', 0, 1000, '2026-11-26T12:05:02.000Z', '{}')",
    )
    store.run(
      "INSERT INTO outbox (id, channel, external_id, ticket_id, status, attempts, available_at, created_at, value)"
        + " VALUES ('ob-1', 'feishu', 'msg-1', 't-2', 'pending', 0, '2026-11-26T12:05:03.000Z', '2026-11-26T12:05:03.000Z', '{}')",
    )
    store.run(
      "INSERT INTO domain_event (event_id, aggregate_id, aggregate_seq, actor, command_id, causation_id, trace_id, to_state, revision, at, value)"
        + " VALUES ('ev-1', 't-2', 1, 'root_user', 'cmd-1', 'cmd-1', 'trace-1', 'working', 1, '2026-11-26T12:05:03.000Z', '{}')",
    )
    store.run(
      "INSERT INTO finding (id, fingerprint, kind, status, severity, assignment_id, lease_epoch, status_revision, occurrence_count, opened_at, updated_at, value)"
        + " VALUES ('f-1', 'fp-1', 'no_progress', 'open', 'warning', 'a-2', 1, 1, 1, '2026-11-26T12:06:00.000Z', '2026-11-26T12:06:00.000Z', '{}')",
    )
    store.run(
      "INSERT INTO intervention (request_id, finding_id, action, state, created_at, expires_at, value)"
        + " VALUES ('int-1', 'f-1', 'request_status', 'requested', '2026-11-26T12:07:00.000Z', '2026-11-26T12:12:00.000Z', '{}')",
    )
    store.set('idempotency:req-42', {
      requestHash: 'abc',
      at: '2026-11-26T12:05:00.000Z',
      expiresAt: '2026-11-27T12:05:00.000Z',
      response: { ticketId: 't-2' },
    })
    store.close()

    const result = reconcileRollback(snapshot.path, directory, SCHEMA_VERSION, {
      now: () => reconcileTime,
    })

    expect(existsSync(result.preRollbackSnapshot.path)).toBe(true)
    expect(result.exportPath).toBe(join(directory, 'reconcile-2026-11-26T12-10-00Z.json'))
    expect(existsSync(result.exportPath)).toBe(true)
    expect(result.counts).toEqual({
      trigger: 1,
      ticket: 2,
      assignment: 1,
      delivery: 1,
      effect: 1,
      outbox: 1,
      domain_event: 1,
      idempotency: 1,
      finding: 1,
      intervention: 1,
    })
    expect(result.totalNewRecords).toBe(11)

    const exported = JSON.parse(readFileSync(result.exportPath, 'utf8')) as ReconcileExport
    expect(exported.formatVersion).toBe(1)
    expect(exported.schemaVersion).toBe(SCHEMA_VERSION)
    expect(exported.generatedAt).toBe('2026-11-26T12:10:00.000Z')
    expect(exported.records.trigger.map(record => record.dedupeKey)).toEqual([
      JSON.stringify(['github', 'org/repo#42', 'comment-9']),
    ])
    expect(exported.records.ticket.map(record => ({ dedupeKey: record.dedupeKey, change: record.change }))).toEqual([
      { dedupeKey: 't-1', change: 'updated' },
      { dedupeKey: 't-2', change: 'added' },
    ])
    expect(exported.records.assignment.map(record => record.dedupeKey)).toEqual(['a-2'])
    expect(exported.records.delivery.map(record => record.dedupeKey)).toEqual(['d-1'])
    expect(exported.records.effect.map(record => record.dedupeKey)).toEqual([
      JSON.stringify(['launch', 'launch/a-2']),
    ])
    expect(exported.records.outbox.map(record => record.dedupeKey)).toEqual([
      JSON.stringify(['feishu', 'msg-1']),
    ])
    expect(exported.records.domain_event.map(record => record.dedupeKey)).toEqual(['ev-1'])
    expect(exported.records.idempotency.map(record => record.dedupeKey)).toEqual(['req-42'])
    expect(exported.records.finding.map(record => record.dedupeKey)).toEqual(['f-1'])
    expect(exported.records.intervention.map(record => record.dedupeKey)).toEqual(['int-1'])

    // Verify the live DB was NOT overwritten by the older snapshot.
    const live = openStore(directory)
    try {
      expect(live.store.one<{ revision: number }>("SELECT revision FROM ticket WHERE id = 't-1'")).toEqual({ revision: 2 })
      expect(live.store.one<{ id: string }>("SELECT id FROM ticket WHERE id = 't-2'")).toEqual({ id: 't-2' })
      expect(live.store.one<{ request_id: string }>("SELECT request_id FROM intervention WHERE request_id = 'int-1'")).toEqual({ request_id: 'int-1' })
    } finally {
      live.store.close()
    }

    // Verify determinism: a second export to an explicit output path reproduces identical records and counts.
    const secondExportPath = join(directory, 'reconcile-repeat.json')
    const second = reconcileRollback(snapshot.path, directory, SCHEMA_VERSION, {
      outputPath: secondExportPath,
      now: () => reconcileTime,
    })
    const exportedSecond = JSON.parse(readFileSync(second.exportPath, 'utf8')) as ReconcileExport
    expect(exportedSecond.counts).toEqual(exported.counts)
    expect(exportedSecond.records).toEqual(exported.records)
  })

  it('refuses reconcileRollback for a snapshot from another schema version', () => {
    const directory = stateDirectory()
    const { store } = openStore(directory)
    store.set('kept', true)
    const snapshot = snapshotDatabase(directory)
    store.close()

    expect(() => reconcileRollback(snapshot.path, directory, SCHEMA_VERSION + 1)).toThrow(/carries schema/u)
  })

  it('refuses to restore a snapshot from another schema version', () => {
    const directory = stateDirectory()
    const { store } = openStore(directory)
    store.set('kept', true)
    const snapshot = snapshotDatabase(directory)
    store.close()

    expect(() => restoreSnapshot(snapshot.path, directory, SCHEMA_VERSION + 1)).toThrow(/carries schema/u)
  })

  it('retains the requested number of snapshots', () => {
    const directory = stateDirectory()
    const { store } = openStore(directory)
    store.set('kept', true)
    let clock = Date.UTC(2026, 0, 1)
    for (let index = 0; index < 4; index += 1) {
      snapshotDatabase(directory, { keep: 2, now: () => clock })
      clock += 1_000
    }
    store.close()
    const written = readdirSync(join(directory, 'snapshots')).filter(name => name.endsWith('.sqlite'))
    expect(written).toHaveLength(2)
  })
})
