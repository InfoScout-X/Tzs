/**
 * AME memory schema v1 → v2 lossless migration, access heat, and pin/decay defaults (S29.1).
 *
 * 复用形态: F5 | 来源: Tzs/feasibility-study/34-v03-personal-agent-evolution-spec.md:520-560（黄金样例 Q 迁移用例重写）
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import {
  AME_SCHEMA_VERSION,
  AmeMemoryStore,
  MemoryDatabaseVersionError,
  type MemoryOperation,
} from '@tzs/ame-memory'

const V1_DDL: readonly string[] = [
  `CREATE TABLE episode (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    seq_start INTEGER NOT NULL CHECK (seq_start >= 0),
    seq_end INTEGER NOT NULL CHECK (seq_end >= seq_start),
    excerpt TEXT NOT NULL,
    scope TEXT NOT NULL,
    source_outcome TEXT NOT NULL CHECK (source_outcome IN
      ('completed', 'merged', 'closed', 'dropped', 'stopped', 'ready', 'blocked', 'failed', 'waiting', 'progress')),
    created_at TEXT NOT NULL
  ) STRICT`,
  `CREATE TABLE memory_entry (
    id TEXT PRIMARY KEY,
    type TEXT NOT NULL CHECK (type IN ('fact', 'entity_attribute', 'lesson', 'preference', 'procedure')),
    scope TEXT NOT NULL,
    entity TEXT,
    attribute TEXT,
    value_text TEXT,
    excerpt TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('active', 'conflicted', 'archived')),
    version INTEGER NOT NULL CHECK (version >= 1),
    evidence_refs TEXT NOT NULL CHECK (json_valid(evidence_refs) AND json_array_length(evidence_refs) >= 1),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  ) STRICT`,
  `CREATE TABLE memory_operation (
    id TEXT PRIMARY KEY,
    memory_id TEXT NOT NULL REFERENCES memory_entry (id),
    version INTEGER NOT NULL CHECK (version >= 1),
    op_type TEXT NOT NULL CHECK (op_type IN ('create', 'update', 'conflict', 'resolve', 'archive', 'rollback')),
    actor TEXT NOT NULL,
    source_episode_id TEXT REFERENCES episode (id),
    reason TEXT NOT NULL,
    snapshot TEXT NOT NULL CHECK (json_valid(snapshot)),
    at TEXT NOT NULL,
    UNIQUE (memory_id, version)
  ) STRICT`,
  `CREATE VIRTUAL TABLE memory_fts USING fts5(
    memory_id UNINDEXED,
    scope UNINDEXED,
    content,
    tokenize='trigram'
  )`,
  `CREATE TABLE memory_consolidation (
    idempotency_key TEXT PRIMARY KEY,
    episode_id TEXT REFERENCES episode (id),
    memory_id TEXT REFERENCES memory_entry (id),
    processed_at TEXT NOT NULL
  ) STRICT`,
  'CREATE INDEX episode_scope_created ON episode (scope, created_at DESC, id ASC)',
  'CREATE INDEX episode_session ON episode (session_id, seq_start, seq_end)',
  'CREATE INDEX memory_entry_scope_status ON memory_entry (scope, status, created_at DESC, id ASC)',
  'CREATE INDEX memory_entry_entity_attr ON memory_entry (scope, entity, attribute) WHERE entity IS NOT NULL AND attribute IS NOT NULL',
  'CREATE INDEX memory_operation_memory ON memory_operation (memory_id, version ASC)',
  'CREATE INDEX memory_consolidation_episode ON memory_consolidation (episode_id) WHERE episode_id IS NOT NULL',
]

/** A snapshot exactly as a v1 build serialized it: twelve keys, no decay bookkeeping. */
function v1Snapshot(entry: {
  id: string
  type: string
  excerpt: string
  version: number
  entity: string | null
  attribute: string | null
  valueText: string | null
  status: string
  createdAt: string
  updatedAt: string
}): string {
  return JSON.stringify({
    id: entry.id,
    type: entry.type,
    scope: 'project:tzs',
    entity: entry.entity,
    attribute: entry.attribute,
    valueText: entry.valueText,
    excerpt: entry.excerpt,
    status: entry.status,
    version: entry.version,
    evidenceRefs: [{ sessionId: 'sess-1', seqRange: [1, 4] }],
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
  })
}

/** Build a real on-disk v1 database: v1 schema, `user_version = 1`, and live rows in every table. */
function seedV1Database(path: string): void {
  const db = new DatabaseSync(path)
  try {
    db.exec('PRAGMA journal_mode = WAL')
    for (const statement of V1_DDL) db.exec(statement)
    db.exec('PRAGMA user_version = 1')

    db.prepare(
      `INSERT INTO episode (id, session_id, seq_start, seq_end, excerpt, scope, source_outcome, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'ep-1',
      'sess-1',
      1,
      4,
      'Webhook delivery observed end to end.',
      'project:tzs',
      'completed',
      '2026-08-01T00:00:00.000Z',
    )

    const insertEntry = db.prepare(
      `INSERT INTO memory_entry
         (id, type, scope, entity, attribute, value_text, excerpt, status, version, evidence_refs, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    insertEntry.run(
      'mem-1',
      'fact',
      'project:tzs',
      null,
      null,
      null,
      'Webhook delivery uses exponential backoff retry policy.',
      'active',
      1,
      '[{"sessionId":"sess-1","seqRange":[1,4]}]',
      '2026-08-01T00:00:00.000Z',
      '2026-08-01T00:00:00.000Z',
    )
    insertEntry.run(
      'mem-2',
      'entity_attribute',
      'project:tzs',
      'webhook',
      'retry',
      'exponential-backoff',
      'Webhook retry strategy is exponential backoff.',
      'active',
      2,
      '[{"sessionId":"sess-1","seqRange":[1,4]},{"sessionId":"sess-2","seqRange":[7,9]}]',
      '2026-08-01T00:00:00.000Z',
      '2026-08-02T00:00:00.000Z',
    )

    const insertOperation = db.prepare(
      `INSERT INTO memory_operation
         (id, memory_id, version, op_type, actor, source_episode_id, reason, snapshot, at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    insertOperation.run(
      'op-1',
      'mem-1',
      1,
      'create',
      'seeder',
      'ep-1',
      'Initial capture',
      v1Snapshot({
        id: 'mem-1',
        type: 'fact',
        excerpt: 'Webhook delivery uses exponential backoff retry policy.',
        version: 1,
        entity: null,
        attribute: null,
        valueText: null,
        status: 'active',
        createdAt: '2026-08-01T00:00:00.000Z',
        updatedAt: '2026-08-01T00:00:00.000Z',
      }),
      '2026-08-01T00:00:00.000Z',
    )
    insertOperation.run(
      'op-2',
      'mem-2',
      1,
      'create',
      'seeder',
      'ep-1',
      'Initial capture',
      v1Snapshot({
        id: 'mem-2',
        type: 'entity_attribute',
        excerpt: 'Webhook retry strategy is exponential backoff.',
        version: 1,
        entity: 'webhook',
        attribute: 'retry',
        valueText: 'exponential-backoff',
        status: 'active',
        createdAt: '2026-08-01T00:00:00.000Z',
        updatedAt: '2026-08-01T00:00:00.000Z',
      }),
      '2026-08-01T00:00:00.000Z',
    )
    insertOperation.run(
      'op-3',
      'mem-2',
      2,
      'update',
      'seeder',
      null,
      'Sharpen retry wording',
      v1Snapshot({
        id: 'mem-2',
        type: 'entity_attribute',
        excerpt: 'Webhook retry strategy is exponential backoff.',
        version: 2,
        entity: 'webhook',
        attribute: 'retry',
        valueText: 'exponential-backoff',
        status: 'active',
        createdAt: '2026-08-01T00:00:00.000Z',
        updatedAt: '2026-08-02T00:00:00.000Z',
      }),
      '2026-08-02T00:00:00.000Z',
    )

    const insertFts = db.prepare('INSERT INTO memory_fts (memory_id, scope, content) VALUES (?, ?, ?)')
    insertFts.run('mem-1', 'project:tzs', 'Webhook delivery uses exponential backoff retry policy.')
    insertFts.run(
      'mem-2',
      'project:tzs',
      'Webhook retry strategy is exponential backoff.\nwebhook\nretry\nexponential-backoff',
    )
  } finally {
    db.close()
  }
}

function must<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('expected value to be defined')
  return value
}

describe('@tzs/ame-memory schema v2 migration', () => {
  const tempDirs: string[] = []
  const openStores: AmeMemoryStore[] = []

  function tempDbPath(filename = 'ame-v1.sqlite'): string {
    const dir = mkdtempSync(join(tmpdir(), 'tzs-ame-v2-'))
    tempDirs.push(dir)
    return join(dir, filename)
  }

  function openStore(path: string): AmeMemoryStore {
    const store = new AmeMemoryStore(path)
    openStores.push(store)
    return store
  }

  afterEach(() => {
    while (openStores.length > 0) {
      const store = openStores.pop()
      try {
        store?.close()
      } catch {
        // Already closed by the test body.
      }
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
    }
  })

  it('upgrades a real v1 database to user_version=2 without losing a single row', () => {
    const dbPath = tempDbPath()
    seedV1Database(dbPath)

    const store = openStore(dbPath)

    expect(AME_SCHEMA_VERSION).toBe(2)
    expect(store.schemaVersion()).toBe(2)

    const episode = must(store.getEpisode('ep-1'))
    expect(episode).toEqual({
      id: 'ep-1',
      sessionId: 'sess-1',
      seqRange: [1, 4],
      excerpt: 'Webhook delivery observed end to end.',
      scope: 'project:tzs',
      sourceOutcome: 'completed',
      createdAt: '2026-08-01T00:00:00.000Z',
    })

    const first = must(store.getMemory('mem-1'))
    expect(first.excerpt).toBe('Webhook delivery uses exponential backoff retry policy.')
    expect(first.type).toBe('fact')
    expect(first.status).toBe('active')
    expect(first.version).toBe(1)
    expect(first.evidenceRefs).toEqual([{ sessionId: 'sess-1', seqRange: [1, 4] }])
    expect(first.createdAt).toBe('2026-08-01T00:00:00.000Z')
    // v2 columns land with their declared defaults, not NULLs.
    expect(first.accessCount).toBe(0)
    expect(first.lastAccessedAt).toBeNull()
    expect(first.pinned).toBe(false)
    expect(first.decayScore).toBe(1)
    expect(first.consolidatedInto).toBeNull()

    const second = must(store.getMemory('mem-2'))
    expect(second.version).toBe(2)
    expect(second.entity).toBe('webhook')
    expect(second.attribute).toBe('retry')
    expect(second.valueText).toBe('exponential-backoff')
    expect(second.evidenceRefs).toHaveLength(2)

    expect(store.listOperations('mem-2')).toHaveLength(2)
    expect(store.stats()).toEqual({ episodes: 1, operations: 3, active: 2, conflicted: 0, archived: 0 })

    // FTS5 was already populated by the v1 build and must keep answering.
    const hits = store.search({ q: 'webhook' })
    expect(hits.items.map(item => item.memoryId).sort()).toEqual(['mem-1', 'mem-2'])
  })

  it('keeps v1 operation snapshots readable and diffs them against the migrated entry', () => {
    const dbPath = tempDbPath()
    seedV1Database(dbPath)

    const store = openStore(dbPath)
    const timeline = store.getMemoryTimeline('mem-2')

    expect(timeline).toHaveLength(2)
    const [created, updated] = timeline
    const firstPoint = must(created)
    expect(firstPoint.changes).toEqual([])
    // A v1 snapshot has no decay keys; the reader fills documented defaults instead of throwing.
    expect(firstPoint.snapshot.decayScore).toBe(1)
    expect(firstPoint.snapshot.pinned).toBe(false)
    expect(firstPoint.snapshot.accessCount).toBe(0)
    expect(firstPoint.snapshot.consolidatedInto).toBeNull()

    const secondPoint = must(updated)
    expect(secondPoint.changes.map(change => change.field).sort()).toEqual(['updatedAt', 'version'])

    // Migrated rows must still accept ordinary versioned mutations.
    const applied = store.applyOperation({
      opType: 'update',
      memoryId: 'mem-2',
      actor: 'migrator',
      reason: 'Touch entry after migration',
      expectedVersion: 2,
      excerpt: 'Webhook retry strategy is exponential backoff with jitter.',
    })
    expect(applied.entry.version).toBe(3)
    expect(applied.entry.decayScore).toBe(1)
    expect(applied.entry.evidenceRefs).toHaveLength(2)
  })

  it('re-runs the upgrade idempotently and never duplicates the v2 columns', () => {
    const dbPath = tempDbPath()
    seedV1Database(dbPath)

    const first = openStore(dbPath)
    const before = first.listMemories()
    first.close()

    const second = openStore(dbPath)
    expect(second.schemaVersion()).toBe(2)
    expect(second.listMemories()).toHaveLength(before.length)

    const columns = second.all<{ name: string }>('PRAGMA table_info(memory_entry)').map(column => column.name)
    expect(columns).toHaveLength(17)
    expect(columns.filter(name => name === 'access_count')).toHaveLength(1)
    expect(columns.filter(name => name === 'consolidated_into')).toHaveLength(1)

    const indexes = second
      .all<{ name: string }>('PRAGMA index_list(memory_entry)')
      .map(index => index.name)
      .sort()
    expect(indexes).toContain('memory_entry_decay')
    expect(indexes).toContain('memory_entry_consolidated_into')

    const raw = new DatabaseSync(dbPath)
    try {
      const row = raw.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined
      expect(row?.user_version).toBe(2)
    } finally {
      raw.close()
    }
  })

  it('refuses a user_version=3 database instead of downgrading it', () => {
    const dbPath = tempDbPath('future.sqlite')
    seedV1Database(dbPath)
    const raw = new DatabaseSync(dbPath)
    raw.exec('PRAGMA user_version = 3')
    raw.close()

    expect(() => new AmeMemoryStore(dbPath)).toThrow(MemoryDatabaseVersionError)
    try {
      new AmeMemoryStore(dbPath)
    } catch (error) {
      expect(error).toBeInstanceOf(MemoryDatabaseVersionError)
      expect((error as MemoryDatabaseVersionError).code).toBe('db-newer')
    }

    // The untouched file must still report 3: a refused open never writes.
    const verify = new DatabaseSync(dbPath)
    try {
      const row = verify.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined
      expect(row?.user_version).toBe(3)
    } finally {
      verify.close()
    }
  })

  it('records access heat and pin state on migrated rows', () => {
    const dbPath = tempDbPath()
    seedV1Database(dbPath)

    const store = openStore(dbPath)
    const at = '2026-12-01T00:00:00.000Z'

    expect(store.recordMemoryAccess(['mem-1', 'mem-1', 'mem-2'], at)).toBe(3)
    expect(must(store.getMemory('mem-1')).accessCount).toBe(2)
    expect(must(store.getMemory('mem-1')).lastAccessedAt).toBe(at)

    const pinned = store.pinMemory('mem-1', true, 'tester', 'Pin canonical webhook policy')
    expect(pinned.entry.pinned).toBe(true)
    expect(pinned.entry.decayScore).toBe(1)
    expect(pinned.entry.version).toBe(2)

    const audit: readonly MemoryOperation[] = store.listOperations('mem-1')
    expect(audit).toHaveLength(2)
    expect(must(audit[1]).opType).toBe('update')
    expect(must(audit[1]).reason).toBe('Pin canonical webhook policy')

    const stats = store.getMemoryStats('project:tzs')
    expect(stats.pinned).toBe(1)
    expect(stats.total).toBe(2)
  })
})
