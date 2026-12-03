import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { ApiError, type MemoryHit, type Page } from '@tzs/contracts'
import { EffectQueue } from '@tzs/core'
import { Store as OrchestrationStore } from '@tzs/orchestration-store'
import {
  AME_SCHEMA_VERSION,
  AmeMemoryStore,
  MemoryCandidateSchema,
  MemoryDatabaseVersionError,
  createConsolidateEffectHandler,
  createMemorySearchHandler,
  createMemoryTools,
  parseMemoryCandidate,
  type MemoryCandidate,
  type MemorySearchHandlerInput,
} from '@tzs/ame-memory'

function makeClock(startMs = Date.parse('2026-11-26T08:00:00.000Z'), stepMs = 1_000): () => number {
  let current = startMs
  return () => {
    const value = current
    current += stepMs
    return value
  }
}

function makeCandidate(overrides: Partial<MemoryCandidate> = {}): MemoryCandidate {
  return {
    type: 'fact',
    scope: 'project:tzs',
    excerpt: 'Webhook delivery uses exponential backoff retry policy.',
    evidenceRefs: [{ sessionId: 'sess-1', seqRange: [1, 4] }],
    ...overrides,
  }
}

describe('@tzs/ame-memory', () => {
  const tempDirs: string[] = []
  const openStores: AmeMemoryStore[] = []
  const openOrchStores: OrchestrationStore[] = []

  function tempDbPath(filename = 'ame.sqlite'): string {
    const dir = mkdtempSync(join(tmpdir(), 'tzs-ame-memory-'))
    tempDirs.push(dir)
    return join(dir, filename)
  }

  function createStore(path = ':memory:', clock = makeClock()): AmeMemoryStore {
    const store = new AmeMemoryStore(path, { now: clock })
    openStores.push(store)
    return store
  }

  afterEach(() => {
    while (openStores.length > 0) {
      const store = openStores.pop()
      try {
        store?.close()
      } catch {
        // Ignore already-closed handles in test teardown.
      }
    }
    while (openOrchStores.length > 0) {
      const store = openOrchStores.pop()
      try {
        store?.close()
      } catch {
        // Ignore already-closed handles in test teardown.
      }
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
    }
  })

  describe('SQLite schema, pragmas, and user_version migration', () => {
    it('configures WAL, synchronous=FULL, foreign_keys=ON, and PRAGMA user_version=2 on disk', () => {
      const dbPath = tempDbPath()
      const store = createStore(dbPath)

      const journalMode = store.one<{ journal_mode: string }>('PRAGMA journal_mode')?.journal_mode
      const synchronous = store.one<{ synchronous: number }>('PRAGMA synchronous')?.synchronous
      const foreignKeys = store.one<{ foreign_keys: number }>('PRAGMA foreign_keys')?.foreign_keys

      expect(journalMode?.toLowerCase()).toBe('wal')
      expect(synchronous).toBe(2) // FULL = 2
      expect(foreignKeys).toBe(1)
      expect(store.schemaVersion()).toBe(AME_SCHEMA_VERSION)
      expect(store.schemaVersion()).toBe(2)

      const created = store.applyOperation({
        opType: 'create',
        candidate: makeCandidate(),
        actor: 'tester',
        reason: 'Initial persistence verification',
      })
      store.close()

      // Reopen the same file and verify data and schema version survive intact.
      const reopened = createStore(dbPath)
      expect(reopened.schemaVersion()).toBe(2)
      expect(reopened.getMemory(created.entry.id)?.excerpt).toBe(created.entry.excerpt)
    })

    it('refuses to open a database whose PRAGMA user_version is newer than supported', () => {
      const dbPath = tempDbPath('future.sqlite')
      const rawDb = new DatabaseSync(dbPath)
      rawDb.exec('PRAGMA user_version = 99')
      rawDb.close()

      expect(() => new AmeMemoryStore(dbPath)).toThrow(MemoryDatabaseVersionError)
      try {
        new AmeMemoryStore(dbPath)
      } catch (error) {
        expect(error).toBeInstanceOf(MemoryDatabaseVersionError)
        expect((error as MemoryDatabaseVersionError).code).toBe('db-newer')
      }
    })
  })

  describe('S1 Episode capture & S2 Candidate schema', () => {
    it('captures reference-only episodes including failed and stopped outcomes', () => {
      const store = createStore()

      const failedEpisode = store.captureEpisode({
        sessionId: 'worker-t1',
        seqRange: [10, 18],
        excerpt: 'Webhook worker timed out after 30s due to missing retry jitter.',
        scope: 'project:tzs',
        sourceOutcome: 'failed',
      })
      const stoppedEpisode = store.captureEpisode({
        sessionId: 'worker-t2',
        seqRange: [1, 5],
        excerpt: 'Operator stopped migration dry-run before writing output.',
        scope: 'project:tzs',
        sourceOutcome: 'stopped',
      })

      expect(failedEpisode.sourceOutcome).toBe('failed')
      expect(failedEpisode.seqRange).toEqual([10, 18])
      expect(stoppedEpisode.sourceOutcome).toBe('stopped')
      expect(store.getEpisode(failedEpisode.id)).toEqual(failedEpisode)
      expect(store.listEpisodes({ scope: 'project:tzs' })).toHaveLength(2)
    })

    it('rejects full session body fields and reversed seqRange on captureEpisode', () => {
      const store = createStore()

      expect(() =>
        store.captureEpisode({
          sessionId: 'worker-t1',
          seqRange: [1, 3],
          excerpt: 'Short excerpt',
          scope: 'project:tzs',
          sourceOutcome: 'completed',
          // Extra field simulating an attempted full-session body write.
          ...({ fullBody: 'entire session transcript' } as Record<string, unknown>),
        } as Parameters<AmeMemoryStore['captureEpisode']>[0]),
      ).toThrow(ApiError)

      expect(() =>
        store.captureEpisode({
          sessionId: 'worker-t1',
          seqRange: [9, 2],
          excerpt: 'Reversed sequence range',
          scope: 'project:tzs',
          sourceOutcome: 'failed',
        }),
      ).toThrow(ApiError)
    })

    it('validates S2 MemoryCandidate with mandatory non-empty evidenceRefs and CF M4 fields', () => {
      expect(() =>
        parseMemoryCandidate({
          type: 'fact',
          scope: 'project:tzs',
          excerpt: 'Missing evidence refs',
          evidenceRefs: [],
        }),
      ).toThrow(ApiError)

      expect(() =>
        parseMemoryCandidate({
          type: 'entity_attribute',
          scope: 'project:tzs',
          excerpt: 'Missing entity attribute value',
          evidenceRefs: [{ sessionId: 's1', seqRange: [0, 2] }],
        }),
      ).toThrow(ApiError)

      const valid = MemoryCandidateSchema.parse({
        type: 'entity_attribute',
        scope: 'project:tzs',
        entity: 'webhook_client',
        attribute: 'max_retries',
        valueText: '3',
        excerpt: 'webhook_client max_retries is configured to 3',
        evidenceRefs: [{ sessionId: 's1', seqRange: [0, 2] }],
      })
      expect(valid.entity).toBe('webhook_client')
      expect(valid.attribute).toBe('max_retries')
      expect(valid.valueText).toBe('3')
    })
  })

  describe('S3 Controlled versioned operations & rollback', () => {
    it('records versioned operations, refuses stale expectedVersion with conflict, and rolls back cleanly', () => {
      const store = createStore()
      const ep = store.captureEpisode({
        sessionId: 'sess-ops',
        seqRange: [1, 3],
        excerpt: 'Initial retry limit was 3 attempts.',
        scope: 'project:tzs',
        sourceOutcome: 'completed',
      })

      const v1 = store.applyOperation({
        opType: 'create',
        candidate: makeCandidate({
          excerpt: 'Initial retry limit is 3 attempts.',
          sourceEpisodeId: ep.id,
        }),
        actor: 'consolidator',
        reason: 'Extract initial retry limit from episode',
      })
      expect(v1.entry.version).toBe(1)
      expect(v1.operation.opType).toBe('create')
      expect(v1.operation.sourceEpisodeId).toBe(ep.id)

      const v2 = store.applyOperation({
        opType: 'update',
        memoryId: v1.entry.id,
        expectedVersion: 1,
        excerpt: 'Updated retry limit is 5 attempts with full jitter.',
        actor: 'operator',
        reason: 'Update retry limit after production tuning',
      })
      expect(v2.entry.version).toBe(2)
      expect(v2.entry.excerpt).toBe('Updated retry limit is 5 attempts with full jitter.')

      // Stale expectedVersion=1 must be refused with ApiError('conflict') and never overwrite.
      try {
        store.applyOperation({
          opType: 'update',
          memoryId: v1.entry.id,
          expectedVersion: 1,
          excerpt: 'Stale writer trying to overwrite',
          actor: 'stale-actor',
          reason: 'Should fail on version conflict',
        })
        expect.unreachable('Expected conflict error for stale expectedVersion')
      } catch (error) {
        expect(error).toBeInstanceOf(ApiError)
        expect((error as ApiError).code).toBe('conflict')
      }
      expect(store.getMemory(v1.entry.id)?.excerpt).toBe(
        'Updated retry limit is 5 attempts with full jitter.',
      )

      // Rollback to version 1 creates version 3 and updates FTS5 in the same transaction.
      const v3 = store.rollback(v1.entry.id, 1, 'operator', 'Revert incorrect tuning')
      expect(v3.entry.version).toBe(3)
      expect(v3.entry.excerpt).toBe('Initial retry limit is 3 attempts.')
      expect(v3.operation.opType).toBe('rollback')

      const history = store.listOperations(v1.entry.id)
      expect(history.map(op => [op.version, op.opType])).toEqual([
        [1, 'create'],
        [2, 'update'],
        [3, 'rollback'],
      ])

      // Verify FTS index matches rolled-back content (and no longer matches v2-only text).
      expect(store.search({ q: 'Initial retry' }).items.map(i => i.memoryId)).toContain(v1.entry.id)
      expect(store.search({ q: 'full jitter' }).items).toHaveLength(0)
    })
  })

  describe('S4 Conflict governance & archive-only semantics', () => {
    it('marks contradictory entity+attribute values as conflicted without silent overwrite', () => {
      const store = createStore()

      const first = store.applyOperation({
        opType: 'create',
        candidate: {
          type: 'entity_attribute',
          scope: 'project:tzs',
          entity: 'retry_policy',
          attribute: 'max_delay_ms',
          valueText: '60000',
          excerpt: 'retry_policy.max_delay_ms is 60000 ms',
          evidenceRefs: [{ sessionId: 's1', seqRange: [1, 2] }],
        },
        actor: 'agent',
        reason: 'Record initial backoff ceiling',
      })
      expect(first.entry.status).toBe('active')
      expect(first.conflictedPeerIds).toEqual([])

      const second = store.applyOperation({
        opType: 'create',
        candidate: {
          type: 'entity_attribute',
          scope: 'project:tzs',
          entity: 'retry_policy',
          attribute: 'max_delay_ms',
          valueText: '120000',
          excerpt: 'retry_policy.max_delay_ms is 120000 ms',
          evidenceRefs: [{ sessionId: 's2', seqRange: [5, 8] }],
        },
        actor: 'agent',
        reason: 'Observed conflicting backoff ceiling in another session',
      })

      expect(second.entry.status).toBe('conflicted')
      expect(second.conflictedPeerIds).toEqual([first.entry.id])

      // First entry was marked conflicted (v2) without overwriting its original valueText!
      const refreshedFirst = store.getMemory(first.entry.id)
      expect(refreshedFirst?.status).toBe('conflicted')
      expect(refreshedFirst?.version).toBe(2)
      expect(refreshedFirst?.valueText).toBe('60000')

      // Resolve first entry back to active.
      const resolved = store.applyOperation({
        opType: 'resolve',
        memoryId: first.entry.id,
        expectedVersion: 2,
        actor: 'human',
        reason: 'Confirmed 60000 ms matches specification section 9.3',
      })
      expect(resolved.entry.status).toBe('active')
      expect(resolved.entry.version).toBe(3)
    })

    it('supports explicit conflict op, soft-archive excluding from search while retaining in DB, and exposes no physical delete', () => {
      const store = createStore()

      const created = store.applyOperation({
        opType: 'create',
        candidate: makeCandidate({ excerpt: 'Legacy webhook endpoint uses polling.' }),
        actor: 'agent',
        reason: 'Capture legacy behavior',
      })

      const conflicted = store.applyOperation({
        opType: 'conflict',
        memoryId: created.entry.id,
        expectedVersion: 1,
        actor: 'reviewer',
        reason: 'New evidence disputes polling behavior',
      })
      expect(conflicted.entry.status).toBe('conflicted')

      const archived = store.archive(created.entry.id, 'human', 'Superseded by event-driven webhook')
      expect(archived.entry.status).toBe('archived')
      expect(archived.entry.version).toBe(3)

      // Excluded from both FTS5 trigram and LIKE search paths.
      expect(store.search({ q: 'polling' }).items).toHaveLength(0)
      expect(store.search({ q: 'po' }).items).toHaveLength(0)

      // Retained permanently in SQLite with full audit log.
      expect(store.getMemory(created.entry.id)?.status).toBe('archived')
      expect(store.listOperations(created.entry.id)).toHaveLength(3)

      // Confirm no physical delete method exists on AmeMemoryStore.
      const proto = Object.getOwnPropertyNames(AmeMemoryStore.prototype)
      for (const forbidden of ['delete', 'deleteMemory', 'remove', 'removeMemory', 'purge', 'destroy']) {
        expect(proto).not.toContain(forbidden)
      }
    })
  })

  describe('S5 Search: Golden Sample E, SQL hard scope filtering, pagination, and API handler', () => {
    it('satisfies Golden Sample E: 2-char Chinese uses LIKE, 4-char Chinese uses FTS5 trigram, empty throws empty-query', () => {
      const store = createStore()

      const entry = store.applyOperation({
        opType: 'create',
        candidate: makeCandidate({
          scope: 'project:tzs',
          excerpt: 'Webhook 失败后采用带抖动的重试机制进行退避恢复。',
        }),
        actor: 'agent',
        reason: 'Record retry mechanism lesson',
      })

      // 2 Chinese characters -> LIKE path.
      const shortResult = store.searchWithDiagnostics({ q: '重试', scope: 'project:tzs' })
      expect(shortResult.engine).toBe('like')
      expect(shortResult.response.items).toHaveLength(1)
      expect(shortResult.response.items[0]?.memoryId).toBe(entry.entry.id)
      expect(shortResult.response.items[0]?.version).toBe(1)
      expect(shortResult.response.items[0]?.evidenceRefs).toEqual([
        { sessionId: 'sess-1', seqRange: [1, 4] },
      ])

      // 4 Chinese characters -> FTS5 trigram path.
      const longResult = store.searchWithDiagnostics({ q: '重试机制', scope: 'project:tzs' })
      expect(longResult.engine).toBe('fts5-trigram')
      expect(longResult.response.items).toHaveLength(1)
      expect(longResult.response.items[0]?.memoryId).toBe(entry.entry.id)

      // Empty and whitespace-only queries throw ApiError('empty-query') with English message.
      for (const empty of ['', '   ', '\t\n', undefined]) {
        try {
          store.search({ q: empty })
          expect.unreachable('Expected empty-query error')
        } catch (error) {
          expect(error).toBeInstanceOf(ApiError)
          const apiErr = error as ApiError
          expect(apiErr.code).toBe('empty-query')
          expect(apiErr.status).toBe(400)
          expect(apiErr.message).toMatch(/^[ -~]+$/u)
        }
      }
    })

    it('enforces SQL-level hard scope filtering so cross-scope memories never leak on either engine', () => {
      const store = createStore()

      const scopeA = store.applyOperation({
        opType: 'create',
        candidate: makeCandidate({
          scope: 'workspace:alpha',
          excerpt: 'Alpha 重试机制配置与告警阈值。',
        }),
        actor: 'agent',
        reason: 'Record alpha scope note',
      })
      store.applyOperation({
        opType: 'create',
        candidate: makeCandidate({
          scope: 'workspace:beta',
          excerpt: 'Beta 重试机制机密凭据路径与内部规则。',
        }),
        actor: 'agent',
        reason: 'Record beta scope note',
      })

      const likeHit = store.searchWithDiagnostics({ q: '重试', scope: 'workspace:alpha' })
      expect(likeHit.engine).toBe('like')
      expect(likeHit.response.items.map(i => i.memoryId)).toEqual([scopeA.entry.id])

      const ftsHit = store.searchWithDiagnostics({ q: '重试机制', scope: 'workspace:alpha' })
      expect(ftsHit.engine).toBe('fts5-trigram')
      expect(ftsHit.response.items.map(i => i.memoryId)).toEqual([scopeA.entry.id])
    })

    it('safely escapes LIKE wildcards and FTS5 syntax characters and supports cursor pagination', () => {
      const store = createStore()

      const createdIds: string[] = []
      for (let i = 1; i <= 5; i += 1) {
        const res = store.applyOperation({
          opType: 'create',
          candidate: makeCandidate({
            scope: 'project:tzs',
            excerpt: `Backoff rule #${String(i)} handles 100% retry_timeout "quoted" errors.`,
          }),
          actor: 'agent',
          reason: `Create rule ${String(i)}`,
        })
        createdIds.push(res.entry.id)
      }

      // Escaping `%` in 2-char LIKE query does not match unrelated strings.
      const literalPercent = store.searchWithDiagnostics({ q: '0%', scope: 'project:tzs' })
      expect(literalPercent.engine).toBe('like')
      expect(literalPercent.response.items).toHaveLength(5)

      // Special FTS5 characters (`"quoted"`) do not throw syntax errors.
      const quotedFts = store.searchWithDiagnostics({ q: '"quoted"', scope: 'project:tzs' })
      expect(quotedFts.engine).toBe('fts5-trigram')
      expect(quotedFts.response.items).toHaveLength(5)

      // Cursor pagination without OFFSET traverses all 5 items in created_at DESC order.
      const page1 = store.search({ q: 'Backoff', scope: 'project:tzs', limit: 2 })
      expect(page1.items).toHaveLength(2)
      expect(page1.nextCursor).not.toBeNull()

      const page2 = store.search({
        q: 'Backoff',
        scope: 'project:tzs',
        limit: 2,
        cursor: page1.nextCursor ?? undefined,
      })
      expect(page2.items).toHaveLength(2)
      expect(page2.nextCursor).not.toBeNull()

      const page3 = store.search({
        q: 'Backoff',
        scope: 'project:tzs',
        limit: 2,
        cursor: page2.nextCursor ?? undefined,
      })
      expect(page3.items).toHaveLength(1)
      expect(page3.nextCursor).toBeNull()

      const collected = [...page1.items, ...page2.items, ...page3.items].map(item => item.memoryId)
      expect(collected).toEqual([...createdIds].reverse())

      // limit > 200 throws invalid-params.
      expect(() => store.search({ q: 'Backoff', limit: 201 })).toThrow(ApiError)
    })

    it('provides createMemorySearchHandler compatible with @tzs/api MemorySearchHandler', () => {
      const store = createStore()
      store.applyOperation({
        opType: 'create',
        candidate: makeCandidate({ excerpt: 'Handler verification for webhook retry policy.' }),
        actor: 'agent',
        reason: 'Seed handler test',
      })

      const handler: (query: MemorySearchHandlerInput) => Page<MemoryHit> = createMemorySearchHandler(store)
      const result = handler({ q: 'webhook', trigram: true, scope: 'project:tzs', limit: 10 })
      expect(result.items).toHaveLength(1)
      expect(result.nextCursor).toBeNull()
    })
  })

  describe('S6 selectForContext', () => {
    it('respects opt-out, deduplicates excerpts, flags conflicted entries, and enforces maxTokens budget', () => {
      const store = createStore()

      store.applyOperation({
        opType: 'create',
        candidate: makeCandidate({
          scope: 'project:tzs',
          excerpt: 'Use exponential backoff for webhook delivery retries.',
        }),
        actor: 'agent',
        reason: 'Entry 1',
      })
      // Duplicate excerpt in a second memory entry should be deduplicated.
      store.applyOperation({
        opType: 'create',
        candidate: makeCandidate({
          scope: 'project:tzs',
          excerpt: 'Use exponential backoff for webhook delivery retries.',
        }),
        actor: 'agent',
        reason: 'Duplicate excerpt entry',
      })
      const third = store.applyOperation({
        opType: 'create',
        candidate: makeCandidate({
          scope: 'project:tzs',
          excerpt: 'Webhook delivery timeout ceiling is 30 seconds.',
        }),
        actor: 'agent',
        reason: 'Entry 3',
      })
      store.applyOperation({
        opType: 'conflict',
        memoryId: third.entry.id,
        expectedVersion: 1,
        actor: 'reviewer',
        reason: 'Timeout ceiling is disputed',
      })

      // Opt-out returns [].
      expect(
        store.selectForContext({
          q: 'webhook',
          scope: 'project:tzs',
          maxTokens: 1_000,
          enabled: false,
        }),
      ).toEqual([])

      // Large budget returns both unique snippets (deduplicated from 3 entries -> 2 snippets).
      const allSelected = store.selectForContext({
        q: 'webhook',
        scope: 'project:tzs',
        maxTokens: 500,
        enabled: true,
        tokenEstimator: () => 25,
      })
      expect(allSelected).toHaveLength(2)
      expect(allSelected.some(snippet => snippet.status === 'conflicted' && snippet.text.includes('CONFLICTED'))).toBe(
        true,
      )

      // Tight budget fits only 1 snippet (25 tokens <= 30, 50 tokens > 30).
      const budgeted = store.selectForContext({
        q: 'webhook',
        scope: 'project:tzs',
        maxTokens: 30,
        enabled: true,
        tokenEstimator: () => 25,
      })
      expect(budgeted).toHaveLength(1)
      expect(budgeted.reduce((sum, s) => sum + s.estimatedTokens, 0)).toBeLessThanOrEqual(30)
    })
  })

  describe('S7 EffectQueue memory-consolidate handler', () => {
    it('consolidates pending episodes and candidate payloads idempotently through @tzs/core EffectQueue', async () => {
      const memoryStore = createStore(tempDbPath('memory.sqlite'))
      const orchStore = new OrchestrationStore(tempDbPath('orch.sqlite'))
      openOrchStores.push(orchStore)

      const failedEp = memoryStore.captureEpisode({
        sessionId: 'worker-fail-1',
        seqRange: [4, 12],
        excerpt: 'Shell command failed because working directory lock was stale.',
        scope: 'project:tzs',
        sourceOutcome: 'failed',
      })

      const queue = new EffectQueue(orchStore, {
        'memory-consolidate': createConsolidateEffectHandler(memoryStore),
      })

      // Enqueue consolidation for pending episodes and drain.
      queue.enqueue('memory-consolidate', 'consolidate/batch-1', {
        scope: 'project:tzs',
        reason: 'Nightly episode consolidation',
      })
      const processed1 = await queue.drain()
      expect(processed1).toBe(1)

      const memoriesAfterFirst = memoryStore.listMemories({ scope: 'project:tzs' })
      expect(memoriesAfterFirst).toHaveLength(1)
      expect(memoriesAfterFirst[0]?.type).toBe('lesson')
      expect(memoriesAfterFirst[0]?.evidenceRefs).toEqual([
        { sessionId: failedEp.sessionId, seqRange: failedEp.seqRange },
      ])

      // Re-running consolidation for the same episode/scope must be idempotent (no duplicates).
      queue.enqueue('memory-consolidate', 'consolidate/batch-2', {
        episodeId: failedEp.id,
        reason: 'Duplicate consolidation attempt',
      })
      await queue.drain()
      expect(memoryStore.listMemories({ scope: 'project:tzs' })).toHaveLength(1)

      // Explicit candidate payload consolidation is also idempotent if the handler runs twice.
      const handler = createConsolidateEffectHandler(memoryStore)
      const explicitTask = {
        kind: 'memory-consolidate' as const,
        key: 'consolidate/explicit-1',
        attempt: 1,
        payload: {
          actor: 'extractor',
          candidates: [
            makeCandidate({
              scope: 'project:tzs',
              excerpt: 'Prefer strict schema validation on all ingestion paths.',
            }),
          ],
        },
      }
      await handler(explicitTask)
      await handler({ ...explicitTask, attempt: 2 })

      expect(memoryStore.listMemories({ scope: 'project:tzs' })).toHaveLength(2)
    })
  })

  describe('S9 stats() and 4 model tools', () => {
    it('reports accurate stats for /state and exposes memory_search, memory_inspect, memory_propose, memory_archive', () => {
      const store = createStore()
      const tools = createMemoryTools(store)

      expect(tools.list.map(t => t.name)).toEqual([
        'memory_search',
        'memory_inspect',
        'memory_propose',
        'memory_archive',
      ])

      store.captureEpisode({
        sessionId: 'sess-tools',
        seqRange: [1, 2],
        excerpt: 'Captured tool test episode.',
        scope: 'project:tzs',
        sourceOutcome: 'completed',
      })

      const proposed1 = tools.memory_propose.execute({
        candidate: {
          type: 'entity_attribute',
          scope: 'project:tzs',
          entity: 'panel_theme',
          attribute: 'default_mode',
          valueText: 'dark',
          excerpt: 'Default panel theme mode is dark.',
          evidenceRefs: [{ sessionId: 'sess-tools', seqRange: [1, 2] }],
        },
        reason: 'Propose user theme preference',
      })

      const proposed2 = tools.memory_propose.execute({
        candidate: {
          type: 'entity_attribute',
          scope: 'project:tzs',
          entity: 'panel_theme',
          attribute: 'default_mode',
          valueText: 'light',
          excerpt: 'Default panel theme mode is light.',
          evidenceRefs: [{ sessionId: 'sess-tools', seqRange: [3, 4] }],
        },
        reason: 'Propose conflicting user theme preference',
      })

      const proposed3 = tools.memory_propose.execute({
        candidate: makeCandidate({ excerpt: 'Temporary migration note to archive.' }),
        reason: 'Propose temporary note',
      })

      tools.memory_archive.execute({
        memoryId: proposed3.entry.id,
        expectedVersion: 1,
        reason: 'Archive completed temporary note',
      })

      const searchRes = tools.memory_search.execute({ q: 'panel theme', scope: 'project:tzs' })
      expect(searchRes.items).toHaveLength(2)

      const inspectRes = tools.memory_inspect.execute({ memoryId: proposed1.entry.id })
      expect(inspectRes.entry.status).toBe('conflicted')
      expect(inspectRes.operations.map(op => op.opType)).toEqual(['create', 'conflict'])

      const stats = store.stats()
      expect(stats).toEqual({
        episodes: 1,
        operations: 5, // p1 create, p2 create, p1 conflict, p3 create, p3 archive
        active: 0,
        conflicted: 2, // p1 + p2
        archived: 1, // p3
      })
      expect(proposed2.entry.status).toBe('conflicted')
    })
  })
})
