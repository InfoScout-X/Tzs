import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import {
  DATABASE_FILE,
  DatabaseVersionError,
  DirectoryLockedError,
  KV,
  SCHEMA_VERSION,
  SnapshotError,
  lockHeldBySomeone,
  needsMigration,
  openStateDirectory,
  reconcileRollback,
  restoreSnapshot,
  snapshotDatabase,
  type ReconcileExport,
} from '../src/index.ts'

const scratch: string[] = []

function stateDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'tzs-state-'))
  scratch.push(directory)
  return directory
}

afterEach(() => {
  for (const directory of scratch.splice(0)) rmSync(directory, { recursive: true, force: true })
})

/** Rewrites the recorded schema version, which is how a file from another build is simulated. */
function stampVersion(directory: string, version: number): void {
  const db = new DatabaseSync(join(directory, DATABASE_FILE))
  try {
    db.prepare('UPDATE kv SET value = ? WHERE key = ?').run(JSON.stringify(version), KV.schema)
  } finally {
    db.close()
  }
}

describe('migration predicate', () => {
  it('treats a new file and the current version as no migration', () => {
    expect(needsMigration(undefined)).toBe(false)
    expect(needsMigration(SCHEMA_VERSION)).toBe(false)
  })

  it('treats a version this build refuses as no migration', () => {
    // Refused, not migrated: the open throws, so claiming a migration path would be a lie.
    expect(needsMigration(SCHEMA_VERSION + 1)).toBe(false)
  })
})

describe('state directory', () => {
  it('reports no previous version for a directory it creates', async () => {
    const directory = stateDirectory()
    const opened = await openStateDirectory({ directory, waitMs: 0 })
    try {
      expect(opened.previousVersion).toBeUndefined()
      expect(opened.store.get(KV.schema)).toBe(SCHEMA_VERSION)
    } finally {
      await opened.close()
    }
  })

  it('reports the version it replaced when reopening its own database', async () => {
    const directory = stateDirectory()
    const first = await openStateDirectory({ directory, waitMs: 0 })
    await first.close()

    const second = await openStateDirectory({ directory, waitMs: 0 })
    try {
      expect(second.previousVersion).toBe(SCHEMA_VERSION)
    } finally {
      await second.close()
    }
  })

  it('holds the directory so a second Host cannot open it', async () => {
    const directory = stateDirectory()
    const held = await openStateDirectory({ directory, waitMs: 0 })
    try {
      await expect(openStateDirectory({ directory, waitMs: 0 })).rejects.toBeInstanceOf(DirectoryLockedError)
    } finally {
      await held.close()
    }
    const again = await openStateDirectory({ directory, waitMs: 0 })
    await again.close()
  })

  it('releases the directory when the open is refused', async () => {
    const directory = stateDirectory()
    const created = await openStateDirectory({ directory, waitMs: 0 })
    await created.close()
    stampVersion(directory, SCHEMA_VERSION + 1)

    await expect(openStateDirectory({ directory, waitMs: 0 })).rejects.toBeInstanceOf(DatabaseVersionError)
    // A refused open must not leave the directory locked against the build that can read it.
    expect(await lockHeldBySomeone(directory)).toBe(false)
  })

  it('keeps committed rows across a close and reopen', async () => {
    const directory = stateDirectory()
    const first = await openStateDirectory({ directory, waitMs: 0 })
    first.store.set('kept', { value: 1 })
    await first.close()

    const second = await openStateDirectory({ directory, waitMs: 0 })
    try {
      expect(second.store.get('kept')).toEqual({ value: 1 })
    } finally {
      await second.close()
    }
  })

  it('closes twice without stranding the lock', async () => {
    const directory = stateDirectory()
    const opened = await openStateDirectory({ directory, waitMs: 0 })
    await opened.close()
    await opened.close()
    expect(await lockHeldBySomeone(directory)).toBe(false)
  })

  it('leaves snapshot undefined when no schema migration is required', async () => {
    const directory = stateDirectory()
    const first = await openStateDirectory({ directory, waitMs: 0 })
    try {
      expect(first.snapshot).toBeUndefined()
    } finally {
      await first.close()
    }

    const second = await openStateDirectory({ directory, waitMs: 0 })
    try {
      expect(second.previousVersion).toBe(SCHEMA_VERSION)
      expect(second.snapshot).toBeUndefined()
    } finally {
      await second.close()
    }
  })

  it('supports clean rollback and reconcile rollback drills across state directory lifecycles', async () => {
    const directory = stateDirectory()
    const first = await openStateDirectory({ directory, waitMs: 0 })
    first.store.run(
      "INSERT INTO ticket (id, ended, revision, created_at, updated_at, value)"
        + " VALUES ('t-initial', 0, 1, '2026-11-26T00:00:00.000Z', '2026-11-26T00:00:00.000Z', '{}')",
    )
    await first.close()

    const baseline = snapshotDatabase(directory, { now: () => Date.UTC(2026, 10, 26, 1, 0, 0) })

    // Clean rollback with no post-snapshot domain writes succeeds.
    const clean = restoreSnapshot(baseline.path, directory, SCHEMA_VERSION)
    expect(clean.mode).toBe('clean')
    expect(clean.newerWriteCount).toBe(0)

    // Reopen, commit a new ticket, close, then attempt rollback.
    const second = await openStateDirectory({ directory, waitMs: 0 })
    second.store.run(
      "INSERT INTO ticket (id, ended, revision, created_at, updated_at, value)"
        + " VALUES ('t-after', 0, 1, '2026-11-26T01:05:00.000Z', '2026-11-26T01:05:00.000Z', '{}')",
    )
    await second.close()

    expect(() => restoreSnapshot(baseline.path, directory, SCHEMA_VERSION)).toThrow(SnapshotError)

    const reconciled = reconcileRollback(baseline.path, directory, SCHEMA_VERSION, {
      now: () => Date.UTC(2026, 10, 26, 1, 10, 0),
    })
    expect(existsSync(reconciled.preRollbackSnapshot.path)).toBe(true)
    expect(reconciled.totalNewRecords).toBe(1)
    expect(reconciled.counts.ticket).toBe(1)

    const payload = JSON.parse(readFileSync(reconciled.exportPath, 'utf8')) as ReconcileExport
    expect(payload.records.ticket.map(record => record.dedupeKey)).toEqual(['t-after'])

    // Reopen and confirm the live DB still holds post-snapshot data intact.
    const third = await openStateDirectory({ directory, waitMs: 0 })
    try {
      expect(third.store.one<{ id: string }>("SELECT id FROM ticket WHERE id = 't-after'")).toEqual({ id: 't-after' })
    } finally {
      await third.close()
    }
  })
})
