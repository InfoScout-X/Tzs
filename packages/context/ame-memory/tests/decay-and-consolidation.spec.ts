/**
 * Golden sample Q: 100-entry decay sweep, consolidation merge, idempotent replay, and reversal (S29.1/S29.2).
 *
 * 复用形态: F5 | 来源: Tzs/feasibility-study/34-v03-personal-agent-evolution-spec.md:520-560（黄金样例 Q 合并与撤回用例重写）
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { V03_ERROR_CODES, type MemoryDecayPolicy } from '@tzs/contracts'
import {
  AmeMemoryStore,
  MemoryConsolidationConflictError,
  defaultConsolidationSummary,
  isDecayEligible,
  type MemoryConsolidationResult,
  type MemoryEntry,
  type MemoryType,
} from '@tzs/ame-memory'

const NOW_START = Date.parse('2026-12-01T00:00:00.000Z')
const POLICY: MemoryDecayPolicy = { halfLifeMs: 30 * 86_400_000, threshold: 0.25 }
const OLD = '2026-01-01T00:00:00.000Z'
const OLDER = '2026-02-01T00:00:00.000Z'
const RECENT = '2026-11-29T00:00:00.000Z'
const RECENTEST = '2026-11-30T00:00:00.000Z'

interface SeedSpec {
  readonly prefix: string
  readonly scope: string
  readonly type: MemoryType
  readonly entity: string | null
  readonly attribute: string | null
  readonly count: number
  readonly createdAt: string
  readonly lastAccessedAt?: string
  readonly pinned?: boolean
  readonly archived?: boolean
}

const SEED_PLAN: readonly SeedSpec[] = [
  {
    prefix: 'alpha',
    scope: 'project:tzs',
    type: 'fact',
    entity: null,
    attribute: null,
    count: 20,
    createdAt: OLD,
  },
  {
    prefix: 'alphapin',
    scope: 'project:tzs',
    type: 'fact',
    entity: null,
    attribute: null,
    count: 10,
    createdAt: OLD,
    pinned: true,
  },
  {
    prefix: 'alpharecent',
    scope: 'project:tzs',
    type: 'fact',
    entity: null,
    attribute: null,
    count: 10,
    createdAt: OLD,
    lastAccessedAt: RECENT,
  },
  {
    prefix: 'beta',
    scope: 'project:tzs',
    type: 'lesson',
    entity: 'webhook',
    attribute: 'retry',
    count: 15,
    createdAt: OLDER,
  },
  {
    prefix: 'betarecent',
    scope: 'project:tzs',
    type: 'lesson',
    entity: 'webhook',
    attribute: 'retry',
    count: 5,
    createdAt: OLDER,
    lastAccessedAt: RECENTEST,
  },
  {
    prefix: 'gamma',
    scope: 'project:tzs',
    type: 'preference',
    entity: null,
    attribute: null,
    count: 5,
    createdAt: OLD,
  },
  {
    prefix: 'delta',
    scope: 'project:tzs',
    type: 'procedure',
    entity: null,
    attribute: null,
    count: 10,
    createdAt: OLD,
  },
  {
    prefix: 'omega',
    scope: 'project:other',
    type: 'fact',
    entity: null,
    attribute: null,
    count: 20,
    createdAt: OLD,
  },
  {
    prefix: 'zombie',
    scope: 'project:tzs',
    type: 'fact',
    entity: null,
    attribute: null,
    count: 5,
    createdAt: OLD,
    archived: true,
  },
]

interface Seeded {
  readonly store: AmeMemoryStore
  readonly ids: readonly string[]
  readonly pinnedIds: readonly string[]
  readonly recentIds: readonly string[]
  readonly archivedIds: readonly string[]
  readonly alphaIds: readonly string[]
}

function makeClock(startMs = NOW_START, stepMs = 1_000): () => number {
  let current = startMs
  return () => {
    const value = current
    current += stepMs
    return value
  }
}

function must<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('expected value to be defined')
  return value
}

describe('@tzs/ame-memory decay and reversible consolidation', () => {
  const tempDirs: string[] = []
  const openStores: AmeMemoryStore[] = []

  function createStore(path = ':memory:'): AmeMemoryStore {
    const store = new AmeMemoryStore(path, { now: makeClock() })
    openStores.push(store)
    return store
  }

  function tempDbPath(filename = 'decay.sqlite'): string {
    const dir = mkdtempSync(join(tmpdir(), 'tzs-ame-decay-'))
    tempDirs.push(dir)
    return join(dir, filename)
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

  function countRows(store: AmeMemoryStore): number {
    return Number(store.one<{ n: number }>('SELECT count(*) AS n FROM memory_entry')?.n ?? 0)
  }

  function seed(store: AmeMemoryStore): Seeded {
    const ids: string[] = []
    const pinnedIds: string[] = []
    const recentIds: string[] = []
    const archivedIds: string[] = []
    const alphaIds: string[] = []

    for (const spec of SEED_PLAN) {
      for (let index = 0; index < spec.count; index += 1) {
        const memoryId = `mem-${spec.prefix}-${String(index)}`
        store.applyOperation({
          opType: 'create',
          memoryId,
          actor: 'seeder',
          reason: `Seed ${spec.prefix} entry`,
          candidate: {
            type: spec.type,
            scope: spec.scope,
            entity: spec.entity,
            attribute: spec.attribute,
            // Same value per (entity, attribute): differing values would legitimately conflict
            // instead of aging out, and `betarecent` must join the same group as `beta`.
            valueText: spec.entity === null ? null : `${spec.entity}-value`,
            excerpt: `${spec.prefix}webhook batch ${String(index)} records the retry policy decision.`
              + (spec.prefix === 'alpha' && index === 0 ? ' 停机期间暂停 webhook 重试，恢复后再处理。' : ''),
            evidenceRefs: [
              { sessionId: 'sess-shared', seqRange: [1, 4] },
              { sessionId: `sess-${spec.prefix}`, seqRange: [index + 1, index + 2] },
            ],
          },
        })
        store.run(
          'UPDATE memory_entry SET created_at = ?, updated_at = ?, last_accessed_at = ?, pinned = ? WHERE id = ?',
          spec.createdAt,
          spec.createdAt,
          spec.lastAccessedAt ?? null,
          spec.pinned === true ? 1 : 0,
          memoryId,
        )
        ids.push(memoryId)
        if (spec.pinned === true) pinnedIds.push(memoryId)
        if (spec.lastAccessedAt !== undefined) recentIds.push(memoryId)
        if (spec.prefix === 'alpha') alphaIds.push(memoryId)
        if (spec.archived === true) {
          store.archive(memoryId, 'seeder', 'Archive fixture entry')
          archivedIds.push(memoryId)
        }
      }
    }
    return { store, ids, pinnedIds, recentIds, archivedIds, alphaIds }
  }

  it('protects pinned and recently accessed memories from the 100-entry decay sweep', () => {
    const seeded = seed(createStore())
    const store = seeded.store

    expect(countRows(store)).toBe(100)

    const recomputed = store.recomputeDecayScores({ policy: POLICY })
    expect(recomputed.scanned).toBe(95) // archived rows keep their frozen score
    expect(recomputed.updated).toBeGreaterThan(0)

    for (const memoryId of seeded.pinnedIds) {
      const entry = must(store.getMemory(memoryId))
      expect(entry.pinned).toBe(true)
      expect(entry.decayScore).toBe(1)
      expect(isDecayEligible(entry, POLICY, NOW_START)).toBe(false)
    }
    for (const memoryId of seeded.recentIds) {
      const entry = must(store.getMemory(memoryId))
      expect(isDecayEligible(entry, POLICY, NOW_START)).toBe(false)
    }
    expect(isDecayEligible(must(store.getMemory(must(seeded.alphaIds[0]))), POLICY, NOW_START)).toBe(true)

    // Force a stale score below the threshold: the protection window and the pin flag must still win.
    for (const memoryId of [seeded.pinnedIds[0], seeded.recentIds[0]]) {
      store.run('UPDATE memory_entry SET decay_score = 0.01 WHERE id = ?', must(memoryId))
    }

    const results = store.consolidateDecayedMemories({ policy: POLICY, actor: 'agent-s29' })
    const archived = new Set(results.flatMap(result => result.archivedEntryIds))

    for (const memoryId of [...seeded.pinnedIds, ...seeded.recentIds, ...seeded.archivedIds]) {
      expect(archived.has(memoryId)).toBe(false)
      expect(must(store.getMemory(memoryId)).consolidatedInto).toBeNull()
    }
    expect(countRows(store)).toBe(105)
  })

  it('merges every decayed group into one refined entry and only grows the row count', () => {
    const seeded = seed(createStore())
    const store = seeded.store
    const distinct = '停机期间暂停 webhook 重试，恢复后再处理。'
    store.recomputeDecayScores({ policy: POLICY })

    expect(store.search({ q: 'alphawebhook' }).items).toHaveLength(20)

    const results = store.consolidateDecayedMemories({
      policy: POLICY,
      actor: 'agent-s29',
      reason: 'Fold decayed memories',
      idempotencyKey: 'sweep-2026-12-01',
    })

    // Five groups: alpha 20, beta 15, gamma 5, delta 10, omega 20.
    expect(results).toHaveLength(5)
    expect([...results].map(result => result.archivedEntryIds.length).sort((a, b) => a - b)).toEqual([
      5, 10, 15, 20, 20,
    ])
    expect(countRows(store)).toBe(105)

    for (const result of results) {
      const merged = must(store.getMemory(result.consolidatedEntryId))
      expect(merged.status).toBe('active')
      expect(merged.version).toBe(1)
      expect(merged.pinned).toBe(false)
      expect(merged.decayScore).toBe(1)
      expect(merged.consolidatedInto).toBeNull()
      expect(merged.accessCount).toBe(0)
      expect(store.listOperations(result.consolidatedEntryId)[0]?.opType).toBe('create')

      for (const archivedId of result.archivedEntryIds) {
        const original = must(store.getMemory(archivedId))
        expect(original.status).toBe('archived')
        expect(original.consolidatedInto).toBe(result.consolidatedEntryId)
        expect(original.version).toBe(2)
        expect(must(store.listOperations(archivedId).at(-1)).opType).toBe('archive')
      }
    }

    // Evidence references are merged and deduplicated across the group.
    const alphaResult = must(results.find(result => result.archivedEntryIds.length === 20 && result.archivedEntryIds.includes(must(seeded.alphaIds[0]))))
    const alphaMerged = must(store.getMemory(alphaResult.consolidatedEntryId))
    expect(alphaMerged.evidenceRefs).toHaveLength(21)
    expect(alphaMerged.evidenceRefs[0]).toEqual({ sessionId: 'sess-shared', seqRange: [1, 4] })
    expect(alphaMerged.excerpt.match(/alphawebhook batch/g)).toHaveLength(1)
    expect(alphaMerged.excerpt).toContain(distinct)

    // FTS5 returns the refined entry only: the originals are archived, not duplicated.
    const hits = store.search({ q: 'alphawebhook' })
    expect(hits.items.map(item => item.memoryId)).toEqual([alphaResult.consolidatedEntryId])
    const includingArchived = store.search({ q: 'alphawebhook', scope: alphaMerged.scope, includeArchived: true })
    expect(includingArchived.items.filter(item => item.status === 'archived').map(item => item.memoryId))
      .toEqual(expect.arrayContaining([...alphaResult.archivedEntryIds]))
    const betaMerged = must(store.getMemory(must(results.find(result => result.archivedEntryIds.includes('mem-beta-0'))).consolidatedEntryId))
    expect(store.search({ q: 'betawebhook' }).items.map(item => item.memoryId)).toEqual([betaMerged.id])
    expect(betaMerged.evidenceRefs).toContainEqual({ sessionId: 'sess-beta', seqRange: [1, 2] })

    // Nothing decayed is left to fold on a second sweep.
    expect(store.consolidateDecayedMemories({ policy: POLICY, actor: 'agent-s29' })).toEqual([])
    expect(countRows(store)).toBe(105)
  })

  it('retains distinct numeric facts and preserves a whole sentence with a trailing exception', () => {
    const { store, alphaIds } = seed(createStore())
    const original = must(store.getMemory(must(alphaIds[0])))
    const makeExcerpt = (excerpt: string): MemoryEntry => ({ ...original, excerpt })
    const first = '监控间隔应 ≤ 5 秒。'
    const second = '监控间隔应 ≥ 5 秒。'
    const long = 'After ' + 'the maintenance procedure '.repeat(25) + 'never retry this operation on a failed checksum.'

    expect(defaultConsolidationSummary([makeExcerpt(first), makeExcerpt(second)]).excerpt)
      .toBe(`${first} ${second}`)
    expect(defaultConsolidationSummary([makeExcerpt(long)]).excerpt).toBe(long)
  })

  it('keeps all originals when the summarizer fails after an earlier group', () => {
    const { store } = seed(createStore())
    store.recomputeDecayScores({ policy: POLICY })
    let calls = 0
    expect(() => store.consolidateDecayedMemories({
      policy: POLICY,
      actor: 'agent-s29',
      summarize: entries => {
        if (++calls === 2) throw new Error('summary interrupted')
        return defaultConsolidationSummary(entries)
      },
    })).toThrow('summary interrupted')
    expect(countRows(store)).toBe(100)
    expect(store.listMemories({ status: 'archived' })).toHaveLength(5)
    expect(store.listMemories({ consolidatedInto: null })).toHaveLength(100)
  })

  it('replays an idempotency key without creating duplicate entries', () => {
    const seeded = seed(createStore())
    const store = seeded.store
    store.recomputeDecayScores({ policy: POLICY })

    const first = store.consolidateDecayedMemories({
      policy: POLICY,
      actor: 'agent-s29',
      idempotencyKey: 'nightly-decay',
    })
    const rowsAfterFirst = countRows(store)
    const operationsAfterFirst = Number(
      store.one<{ n: number }>('SELECT count(*) AS n FROM memory_operation')?.n ?? 0,
    )

    const replay = store.consolidateDecayedMemories({
      policy: POLICY,
      actor: 'agent-s29',
      idempotencyKey: 'nightly-decay',
    })

    expect(replay).toEqual(first)
    expect(countRows(store)).toBe(rowsAfterFirst)
    expect(Number(store.one<{ n: number }>('SELECT count(*) AS n FROM memory_operation')?.n ?? 0)).toBe(
      operationsAfterFirst,
    )
  })

  it('restores every original when a consolidation is reversed', () => {
    const seeded = seed(createStore())
    const store = seeded.store
    store.recomputeDecayScores({ policy: POLICY })

    const results = store.consolidateDecayedMemories({ policy: POLICY, actor: 'agent-s29' })
    const alphaResult = must(
      results.find(result => result.archivedEntryIds.includes(must(seeded.alphaIds[0]))),
    )
    const before = countRows(store)

    const reversal = store.unconsolidate(
      alphaResult.consolidatedEntryId,
      'agent-s29',
      'Restore decayed memories after review',
    )

    expect(reversal.archivedEntryId).toBe(alphaResult.consolidatedEntryId)
    expect([...reversal.restoredEntryIds].sort()).toEqual([...alphaResult.archivedEntryIds].sort())
    expect(countRows(store)).toBe(before) // reversal archives the merge, it never deletes

    for (const restoredId of reversal.restoredEntryIds) {
      const entry = must(store.getMemory(restoredId))
      expect(entry.status).toBe('active')
      expect(entry.consolidatedInto).toBeNull()
      expect(entry.version).toBe(3)
      expect(must(store.listOperations(restoredId).at(-1)).opType).toBe('rollback')
    }

    const merged = must(store.getMemory(alphaResult.consolidatedEntryId))
    expect(merged.status).toBe('archived')
    expect(must(store.listOperations(alphaResult.consolidatedEntryId).at(-1)).opType).toBe('archive')

    // FTS5 sees the originals again and no longer promotes the archived merge.
    expect(store.search({ q: 'alphawebhook' }).items).toHaveLength(20)
    expect(store.listMemories({ scope: 'project:tzs', status: 'active', consolidatedInto: null })).toHaveLength(
      48,
    )

    // The restored originals are eligible again: a fresh sweep folds them anew, but replaying
    // the old idempotency key never resurrects the reversed merge.
    const secondSweep = store.consolidateDecayedMemories({ policy: POLICY, actor: 'agent-s29' })
    expect(secondSweep).toHaveLength(1)
    expect([...must(secondSweep[0]).archivedEntryIds].sort()).toEqual([...alphaResult.archivedEntryIds].sort())
    expect(must(secondSweep[0]).consolidatedEntryId).not.toBe(alphaResult.consolidatedEntryId)
  })

  it('raises E27 and rolls back when a merge target changes concurrently', () => {
    const seeded = seed(createStore())
    const store = seeded.store
    store.recomputeDecayScores({ policy: POLICY })
    const before = countRows(store)

    let injected = false
    const summarize = (entries: readonly MemoryEntry[]): { excerpt: string } => {
      if (!injected) {
        injected = true
        const victim = must(entries[0])
        store.run('UPDATE memory_entry SET version = version + 10 WHERE id = ?', victim.id)
      }
      return { excerpt: entries.map(entry => entry.excerpt).join(' | ') }
    }

    let failure: unknown
    try {
      store.consolidateDecayedMemories({ policy: POLICY, actor: 'agent-s29', summarize })
    } catch (error) {
      failure = error
    }

    expect(failure).toBeInstanceOf(MemoryConsolidationConflictError)
    expect((failure as MemoryConsolidationConflictError).code).toBe(V03_ERROR_CODES.E27)

    // The whole transaction rolled back: no new entry, no archive, no audit rows.
    expect(countRows(store)).toBe(before)
    expect(store.listMemories({ consolidatedInto: null })).toHaveLength(100)
    expect(store.listMemories({ status: 'archived' })).toHaveLength(5)
    expect(store.listMemories().filter(entry => entry.consolidatedInto !== null)).toEqual([])
  })

  it('raises E27 and rolls back when a reversal target changed concurrently', () => {
    const seeded = seed(createStore())
    const store = seeded.store
    store.recomputeDecayScores({ policy: POLICY })

    const results: readonly MemoryConsolidationResult[] = store.consolidateDecayedMemories({
      policy: POLICY,
      actor: 'agent-s29',
    })
    const target = must(results.find(result => result.archivedEntryIds.includes(must(seeded.alphaIds[0]))))
    const before = countRows(store)

    // Simulate a concurrent writer: restoring one original bumps the version of the next one,
    // so the reversal's version guard no longer matches.
    store.run(
      `CREATE TRIGGER concurrent_reversal AFTER UPDATE ON memory_entry
       WHEN new.id = 'mem-alpha-0'
       BEGIN UPDATE memory_entry SET version = version + 10 WHERE id = 'mem-alpha-1'; END`,
    )

    let failure: unknown
    try {
      store.unconsolidate(target.consolidatedEntryId, 'agent-s29', 'Attempt reversal')
    } catch (error) {
      failure = error
    }

    expect(failure).toBeInstanceOf(MemoryConsolidationConflictError)
    expect((failure as MemoryConsolidationConflictError).code).toBe(V03_ERROR_CODES.E27)
    expect(countRows(store)).toBe(before)
    expect(must(store.getMemory(target.consolidatedEntryId)).status).toBe('active')
    expect(must(store.getMemory(target.consolidatedEntryId)).version).toBe(1)
    for (const archivedId of target.archivedEntryIds) {
      const entry = must(store.getMemory(archivedId))
      expect(entry.status).toBe('archived')
      expect(entry.version).toBe(2)
    }
  })

  it('keeps repeated pin and unpin calls idempotent', () => {
    const seeded = seed(createStore())
    const store = seeded.store
    const targetId = must(seeded.alphaIds[0])

    const first = store.pinMemory(targetId, true, 'agent-s29', 'Pin the alpha rule')
    expect(first.entry.pinned).toBe(true)
    expect(first.entry.decayScore).toBe(1)
    expect(first.entry.version).toBe(2)

    // Second pin is a no-op: reusing the recorded operation keeps UNIQUE (memory_id, version) safe.
    const second = store.pinMemory(targetId, true, 'agent-s29', 'Pin the alpha rule again')
    expect(second.entry.version).toBe(2)
    expect(second.operation.version).toBe(2)
    expect(store.listOperations(targetId)).toHaveLength(2)

    // Unpinning an already-unpinned entry is likewise idempotent.
    const otherId = must(seeded.alphaIds[1])
    const unpin = store.pinMemory(otherId, false, 'agent-s29', 'Ensure the entry is unpinned')
    expect(unpin.entry.pinned).toBe(false)
    expect(unpin.operation.version).toBe(1)
    expect(store.listOperations(otherId)).toHaveLength(1)
  })

  it('restarts the decay clock on unpin so the score never drops through the threshold', () => {
    const seeded = seed(createStore())
    const store = seeded.store
    const targetId = must(seeded.alphaIds[0])

    store.pinMemory(targetId, true, 'agent-s29', 'Pin before the sweep')
    store.run('UPDATE memory_entry SET decay_score = 0.02 WHERE id = ?', targetId)
    const unpinned = store.pinMemory(targetId, false, 'agent-s29', 'Unpin after review')

    expect(unpinned.entry.lastAccessedAt).not.toBeNull()
    store.recomputeDecayScores({ policy: POLICY })
    const entry = must(store.getMemory(targetId))
    expect(entry.decayScore).toBeGreaterThanOrEqual(POLICY.threshold)
    expect(isDecayEligible(entry, POLICY, NOW_START)).toBe(false)
  })

  it('folds two scopes merged in the same millisecond without a false E27', () => {
    // A frozen clock keeps every merged id on the same millisecond, which is exactly what used to
    // collide when merged ids were built from `now()` plus a group index.
    const store = new AmeMemoryStore(':memory:', { now: () => NOW_START })
    openStores.push(store)
    for (const [scope, prefix] of [
      ['project:tzs', 'frame'],
      ['project:other', 'frame'],
    ] as const) {
      for (let index = 0; index < 3; index += 1) {
        const memoryId = `mem-${prefix}-${scope}-${String(index)}`
        store.applyOperation({
          opType: 'create',
          memoryId,
          actor: 'seeder',
          reason: 'Seed one decayed entry',
          candidate: {
            type: 'fact',
            scope,
            entity: null,
            attribute: null,
            valueText: null,
            excerpt: `frame batch ${String(index)} records a stale decision.`,
            evidenceRefs: [{ sessionId: `sess-${scope}`, seqRange: [index + 1, index + 2] }],
          },
        })
        store.run('UPDATE memory_entry SET created_at = ?, updated_at = ? WHERE id = ?', OLD, OLD, memoryId)
      }
    }
    store.recomputeDecayScores({ policy: POLICY })

    const results = store.consolidateDecayedMemories({ policy: POLICY, actor: 'agent-s29' })

    expect(results).toHaveLength(2)
    expect(new Set(results.map(result => result.consolidatedEntryId)).size).toBe(2)
    expect(countRows(store)).toBe(8)
  })

  it('records access heat for memories selected into runtime context', () => {
    const seeded = seed(createStore())
    const store = seeded.store

    const selected = store.selectForContext({ q: 'alphawebhook', maxTokens: 10_000, enabled: true })
    expect(selected.length).toBe(20)

    for (const snippet of selected) {
      const entry = must(store.getMemory(snippet.memoryId))
      expect(entry.accessCount).toBe(1)
      expect(entry.lastAccessedAt).not.toBeNull()
      expect(store.listOperations(snippet.memoryId)).toHaveLength(1) // heat is not a version
    }

    // A read-only preview leaves the heat untouched.
    store.selectForContext({ q: 'alphawebhook', maxTokens: 10_000, enabled: true, trackAccess: false })
    expect(must(store.getMemory(must(selected[0]).memoryId)).accessCount).toBe(1)
  })

  it('survives a close and reopen with consolidation state intact', () => {
    const dbPath = tempDbPath()
    const seeded = seed(createStore(dbPath))
    seeded.store.recomputeDecayScores({ policy: POLICY })
    const results = seeded.store.consolidateDecayedMemories({ policy: POLICY, actor: 'agent-s29' })
    seeded.store.close()
    openStores.pop()

    const reopened = createStore(dbPath)
    expect(reopened.schemaVersion()).toBe(2)
    expect(countRows(reopened)).toBe(105)
    const stats = reopened.getMemoryStats()
    expect(stats.consolidated).toBe(70)
    expect(stats.consolidatedParents).toBe(5)
    expect(reopened.getMemoryTimeline(must(results[0]).consolidatedEntryId)).toHaveLength(1)
    expect(reopened.listMemories({ pinned: true })).toHaveLength(10)
    // Archived originals keep their low scores, so the decay filter counts active rows only.
    expect(reopened.listMemories({ maxDecayScore: POLICY.threshold - 0.001, status: 'active' })).toHaveLength(0)
    expect(reopened.listMemories({ minDecayScore: 1, status: 'active' })).toHaveLength(15) // 10 pinned + 5 merges
  })
})
