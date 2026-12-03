/**
 * AME schema v1 → v2 parity (S29.1 / M17-Q): a real v1 file, the exact before/after
 * matrix the acceptance record needs — effective rows, index inventory, and search
 * results on both sides of the migration.
 *
 * 复用形态: F5 | 来源: Tzs/feasibility-study/34-v03-personal-agent-evolution-spec.md:141（M17/Q 证据用例）
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { AME_SCHEMA_VERSION, AmeMemoryStore } from '@tzs/ame-memory'

const V1_DDL: readonly string[] = [
  `CREATE TABLE episode (
    id TEXT PRIMARY KEY, session_id TEXT NOT NULL,
    seq_start INTEGER NOT NULL CHECK (seq_start >= 0),
    seq_end INTEGER NOT NULL CHECK (seq_end >= seq_start),
    excerpt TEXT NOT NULL, scope TEXT NOT NULL,
    source_outcome TEXT NOT NULL CHECK (source_outcome IN
      ('completed', 'merged', 'closed', 'dropped', 'stopped', 'ready', 'blocked', 'failed', 'waiting', 'progress')),
    created_at TEXT NOT NULL
  ) STRICT`,
  `CREATE TABLE memory_entry (
    id TEXT PRIMARY KEY,
    type TEXT NOT NULL CHECK (type IN ('fact', 'entity_attribute', 'lesson', 'preference', 'procedure')),
    scope TEXT NOT NULL, entity TEXT, attribute TEXT, value_text TEXT, excerpt TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('active', 'conflicted', 'archived')),
    version INTEGER NOT NULL CHECK (version >= 1),
    evidence_refs TEXT NOT NULL CHECK (json_valid(evidence_refs) AND json_array_length(evidence_refs) >= 1),
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  ) STRICT`,
  `CREATE TABLE memory_operation (
    id TEXT PRIMARY KEY, memory_id TEXT NOT NULL REFERENCES memory_entry (id),
    version INTEGER NOT NULL CHECK (version >= 1),
    op_type TEXT NOT NULL CHECK (op_type IN ('create', 'update', 'conflict', 'resolve', 'archive', 'rollback')),
    actor TEXT NOT NULL, source_episode_id TEXT REFERENCES episode (id), reason TEXT NOT NULL,
    snapshot TEXT NOT NULL CHECK (json_valid(snapshot)), at TEXT NOT NULL, UNIQUE (memory_id, version)
  ) STRICT`,
  `CREATE VIRTUAL TABLE memory_fts USING fts5(memory_id UNINDEXED, scope UNINDEXED, content, tokenize='trigram')`,
  `CREATE TABLE memory_consolidation (
    idempotency_key TEXT PRIMARY KEY, episode_id TEXT REFERENCES episode (id),
    memory_id TEXT REFERENCES memory_entry (id), processed_at TEXT NOT NULL
  ) STRICT`,
  'CREATE INDEX episode_scope_created ON episode (scope, created_at DESC, id ASC)',
  'CREATE INDEX episode_session ON episode (session_id, seq_start, seq_end)',
  'CREATE INDEX memory_entry_scope_status ON memory_entry (scope, status, created_at DESC, id ASC)',
  'CREATE INDEX memory_entry_entity_attr ON memory_entry (scope, entity, attribute) WHERE entity IS NOT NULL AND attribute IS NOT NULL',
  'CREATE INDEX memory_operation_memory ON memory_operation (memory_id, version ASC)',
  'CREATE INDEX memory_consolidation_episode ON memory_consolidation (episode_id) WHERE episode_id IS NOT NULL',
]

const TEMP_DIRS: string[] = []

afterEach(() => {
  for (const dir of TEMP_DIRS.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 })
})

function tempDb(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tzs-s29-parity-'))
  TEMP_DIRS.push(dir)
  return join(dir, 'ame.sqlite')
}

/** A v1 file with realistic volume: 100 decay-eligible rows, one peer group, one archive. */
function seedV1(path: string): readonly string[] {
  const db = new DatabaseSync(path)
  const ids: string[] = []
  try {
    db.exec('PRAGMA journal_mode = WAL')
    for (const statement of V1_DDL) db.exec(statement)
    db.exec('PRAGMA user_version = 1')
    db.prepare(`INSERT INTO episode (id, session_id, seq_start, seq_end, excerpt, scope, source_outcome, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run('ep-1', 'sess-1', 1, 4, 'webhook retry discussion', 'project:tzs', 'completed', '2020-01-01T00:00:00.000Z')
    const insert = db.prepare(`INSERT INTO memory_entry
      (id, type, scope, entity, attribute, value_text, excerpt, status, version, evidence_refs, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    const operation = db.prepare(`INSERT INTO memory_operation
      (id, memory_id, version, op_type, actor, source_episode_id, reason, snapshot, at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    const fts = db.prepare('INSERT INTO memory_fts (memory_id, scope, content) VALUES (?, ?, ?)')
    const at = '2020-01-01T00:00:00.000Z'
    for (let index = 0; index < 100; index += 1) {
      const id = `v1-old-${String(index).padStart(3, '0')}`
      const excerpt = `webhook batch ${String(index)} records the retry policy decision.`
      insert.run(id, 'fact', 'project:tzs', 'webhook', 'retry-policy', 'webhook-value', excerpt,
        'active', 1, JSON.stringify([{ sessionId: 'sess-1', seqRange: [1, 4] }]), at, at)
      operation.run(`op-${id}`, id, 1, 'create', 'seeder', 'ep-1', 'Seed v1 entry', JSON.stringify({
        id, type: 'fact', scope: 'project:tzs', entity: 'webhook', attribute: 'retry-policy', valueText: 'webhook-value',
        excerpt, status: 'active', version: 1, evidenceRefs: [{ sessionId: 'sess-1', seqRange: [1, 4] }],
        createdAt: at, updatedAt: at,
      }), at)
      fts.run(id, 'project:tzs', excerpt)
      ids.push(id)
    }
    // A row outside the sweep scope and an already-archived row: both must be carried over untouched.
    insert.run('v1-foreign', 'fact', 'workspace:foreign', null, null, null, 'foreign workspace webhook note',
      'active', 1, JSON.stringify([{ sessionId: 'sess-2', seqRange: [1, 2] }]), at, at)
    operation.run('op-v1-foreign', 'v1-foreign', 1, 'create', 'seeder', null, 'Seed foreign', JSON.stringify({
      id: 'v1-foreign', type: 'fact', scope: 'workspace:foreign', entity: null, attribute: null, valueText: null,
      excerpt: 'foreign workspace webhook note', status: 'active', version: 1,
      evidenceRefs: [{ sessionId: 'sess-2', seqRange: [1, 2] }], createdAt: at, updatedAt: at,
    }), at)
    fts.run('v1-foreign', 'workspace:foreign', 'foreign workspace webhook note')
    insert.run('v1-archived', 'lesson', 'project:tzs', null, null, null, 'webhook batch archived lesson',
      'archived', 2, JSON.stringify([{ sessionId: 'sess-3', seqRange: [1, 3] }]), at, at)
    fts.run('v1-archived', 'project:tzs', 'webhook batch archived lesson')
  } finally {
    db.close()
  }
  return ids
}

interface Inventory {
  readonly userVersion: Record<string, unknown>
  readonly columns: readonly string[]
  readonly indexes: readonly string[]
  readonly entries: Record<string, unknown>
  readonly active: Record<string, unknown>
  readonly archived: Record<string, unknown>
  readonly operations: Record<string, unknown>
  readonly ftsRows: Record<string, unknown>
}

function inventory(path: string): Inventory {
  const db = new DatabaseSync(path)
  try {
    const one = (sql: string): Record<string, unknown> => db.prepare(sql).get() as Record<string, unknown>
    return {
      userVersion: one('PRAGMA user_version'),
      columns: (db.prepare('PRAGMA table_info(memory_entry)').all() as Array<{ name: string }>).map(row => row.name),
      indexes: (db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%' ORDER BY name")
        .all() as Array<{ name: string }>).map(row => row.name),
      entries: one('SELECT count(*) AS n FROM memory_entry'),
      active: one("SELECT count(*) AS n FROM memory_entry WHERE status = 'active'"),
      archived: one("SELECT count(*) AS n FROM memory_entry WHERE status = 'archived'"),
      operations: one('SELECT count(*) AS n FROM memory_operation'),
      ftsRows: one('SELECT count(*) AS n FROM memory_fts'),
    }
  } finally {
    db.close()
  }
}

/** The FTS trigram answer a v1 build would have produced, read without the store. */
function v1Search(path: string, q: string, scope: string): string[] {
  const db = new DatabaseSync(path)
  try {
    return (db.prepare(`SELECT memory_id FROM memory_fts WHERE memory_fts MATCH ? AND scope = ? ORDER BY memory_id`)
      .all(`"${q}"`, scope) as Array<{ memory_id: string }>).map(row => row.memory_id)
  } finally {
    db.close()
  }
}

describe('AME v1 → v2 migration parity (S29.1 / M17-Q)', () => {
  it('carries every v1 row, index, and search hit across the upgrade and records the matrix', () => {
    const path = tempDb()
    const v1Ids = seedV1(path)

    const before = inventory(path)
    expect(before.userVersion).toEqual({ user_version: 1 })
    expect(before.entries).toEqual({ n: 102 })
    expect(before.active).toEqual({ n: 101 })
    expect(before.archived).toEqual({ n: 1 })
    expect(before.columns).not.toContain('decay_score')
    // Retrieval is unchanged: the same trigram phrase returns the same ids on both sides.
    const PHRASE = 'retry policy decision'
    const v1Hits = v1Search(path, PHRASE, 'project:tzs')
    expect(v1Hits).toEqual([...v1Ids].sort())

    const store = new AmeMemoryStore(path)
    try {
      expect(store.schemaVersion()).toBe(AME_SCHEMA_VERSION)
      const after = inventory(path)
      expect(after.userVersion).toEqual({ user_version: 2 })
      expect(after.entries).toEqual(before.entries)
      expect(after.active).toEqual(before.active)
      expect(after.archived).toEqual(before.archived)
      expect(after.operations).toEqual(before.operations)
      expect(after.columns).toEqual([...before.columns, 'access_count', 'last_accessed_at', 'pinned', 'decay_score', 'consolidated_into'])
      // Every v1 index survives and exactly the two S29.1 indexes are added (inventory sorts by name).
      expect(after.indexes).toEqual(
        [...before.indexes, 'memory_entry_consolidated_into', 'memory_entry_decay'].sort(),
      )

      const v2Hits = (store.search({ q: PHRASE, scope: 'project:tzs', limit: 200 }).items.map(item => item.memoryId)).sort()
      expect(v2Hits).toEqual(v1Hits)
      // Scope stays a hard filter across the upgrade: the foreign v1 row keeps its own hit and never
      // joins the project answer, and the project phrase never leaks into the foreign scope.
      expect(store.search({ q: PHRASE, scope: 'workspace:foreign', limit: 200 }).items)
        .toEqual([])
      expect(store.search({ q: 'foreign workspace webhook', scope: 'workspace:foreign', limit: 200 })
        .items.map(item => item.memoryId)).toEqual(['v1-foreign'])

      // The new bookkeeping columns arrive at their documented defaults, with no data rewriting.
      const untouched = store.getMemory('v1-old-000')
      expect(untouched).toMatchObject({ accessCount: 0, lastAccessedAt: null, pinned: false, decayScore: 1, consolidatedInto: null, version: 1 })
      expect(store.getMemoryStats('project:tzs')).toMatchObject({ total: 101, active: 100, archived: 1, pinned: 0, consolidated: 0 })
      expect(store.getMemoryStats('workspace:foreign')).toMatchObject({ total: 1, active: 1 })
    } finally {
      store.close()
    }

    // Reopening a v2 file is a no-op, never a second migration.
    const reopened = new AmeMemoryStore(path)
    try {
      expect(reopened.schemaVersion()).toBe(2)
      expect(inventory(path).columns).toHaveLength(17)
    } finally {
      reopened.close()
    }
  })
})
