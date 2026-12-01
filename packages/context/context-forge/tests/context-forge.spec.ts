import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ContextForgeError,
  EMPTY_BUILD_NOTE,
  SNAPSHOT_SCHEMA_VERSION,
  SelectionLedger,
  TokenCalibrator,
  assertValidSnapshot,
  buildContext,
  compareStrategies,
  createDefaultCategoryRules,
  deduplicateRanked,
  detectContentProfile,
  estimateRawTokens,
  evaluateStrategy,
  planBudget,
  rankCandidates,
  validateSnapshot,
  type ContextBuildConfig,
  type ContextCandidate,
  type GoldenCase,
} from '../src/index.ts'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tzs-context-forge-'))
  tempDirs.push(dir)
  return dir
}

const CJK_REGEX = /[\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF]/u

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

describe('M1 SelectionLedger', () => {
  it('persists entries in a STRICT SQLite table and replays by buildId and sessionId across reopen', () => {
    const dir = makeTempDir()
    const dbPath = join(dir, 'ledger.sqlite')

    const ledger = new SelectionLedger({ dbPath })
    try {
      const entryA = {
        buildId: 'build-1',
        sessionId: 'sess-alpha',
        at: '2026-11-26T08:00:00.000Z',
        totalBudget: 1_000,
        calibrationFactor: 1.25,
        candidates: [
          {
            id: 'c1',
            source: 'memory' as const,
            category: 'memory' as const,
            rawTokens: 200,
            calibratedTokens: 250,
            score: 0.9,
            breakdown: null,
          },
          {
            id: 'c2',
            source: 'document' as const,
            category: 'document' as const,
            rawTokens: 800,
            calibratedTokens: 1_000,
            score: 0.5,
            breakdown: null,
          },
        ],
        selectedIds: ['c1'],
        dropped: [
          {
            id: 'c2',
            category: 'document' as const,
            reason: 'budget-exceeded' as const,
            detail: 'Category "document" budget exceeded.',
            score: 0.5,
            calibratedTokens: 1_000,
          },
        ],
        grants: planBudget({ totalBudget: 1_000 }).grants,
        note: null,
      }

      const entryB = {
        ...entryA,
        buildId: 'build-2',
        at: '2026-11-26T08:05:00.000Z',
        candidates: [],
        selectedIds: [],
        dropped: [],
        note: EMPTY_BUILD_NOTE,
      }

      ledger.record(entryA)
      ledger.record(entryB)
      expect(ledger.count()).toBe(2)
      expect(ledger.count('sess-alpha')).toBe(2)
      expect(ledger.count('sess-other')).toBe(0)
    } finally {
      ledger.close()
    }

    // Reopen from disk and verify full fidelity + STRICT enforcement.
    const reopened = new SelectionLedger({ dbPath })
    try {
      const byId = reopened.getByBuildId('build-1')
      expect(byId?.buildId).toBe('build-1')
      expect(byId?.selectedIds).toStrictEqual(['c1'])
      expect(byId?.dropped).toHaveLength(1)
      expect(byId?.dropped[0]?.reason).toBe('budget-exceeded')
      expect(byId?.calibrationFactor).toBe(1.25)

      const queried = reopened.queryBySession('sess-alpha')
      // Newest first per §7.4 (`at DESC, build_id ASC`)
      expect(queried.map(e => e.buildId)).toStrictEqual(['build-2', 'build-1'])

      const replayed = reopened.replay('build-1')
      expect(replayed).toBeDefined()
      expect(replayed?.candidateCount).toBe(2)
      expect(replayed?.selectedCount).toBe(1)
      expect(replayed?.droppedCount).toBe(1)
      expect(replayed?.selectedTokens).toBe(250)
      expect(replayed?.budgetUtilization).toBeCloseTo(0.25, 6)
      expect(replayed?.dropReasonCounts).toStrictEqual({
        'budget-exceeded': 1,
        duplicate: 0,
        'low-score': 0,
        invalid: 0,
      })
      expect(replayed?.isEmpty).toBe(false)

      // Session replay returns chronological order (`at ASC, build_id ASC`).
      const timeline = reopened.replaySession('sess-alpha')
      expect(timeline.map(item => item.entry.buildId)).toStrictEqual(['build-1', 'build-2'])
      expect(timeline[1]?.isEmpty).toBe(true)
      expect(timeline[1]?.entry.note).toBe(EMPTY_BUILD_NOTE)
    } finally {
      reopened.close()
    }

    // Verify STRICT table type enforcement directly in SQLite.
    const rawDb = new DatabaseSync(dbPath)
    try {
      expect(() =>
        rawDb
          .prepare(
            'INSERT INTO context_selection_ledger '
              + '(build_id, session_id, at, total_budget, calibration_factor, candidates_json, selected_ids_json, dropped_json, grants_json, note) '
              + "VALUES ('bad-strict', 's1', '2026-11-26T00:00:00.000Z', 'not-an-integer', 1.0, '[]', '[]', '[]', '[]', NULL)",
          )
          .run(),
      ).toThrow(/cannot store TEXT value in INTEGER column/iu)
    } finally {
      rawDb.close()
    }
  })

  it('rejects duplicate buildId and invalid limit with English ContextForgeError', () => {
    const ledger = new SelectionLedger()
    try {
      const entry = {
        buildId: 'dup-id',
        sessionId: 'sess-1',
        at: '2026-11-26T08:00:00.000Z',
        totalBudget: 500,
        calibrationFactor: 1,
        candidates: [],
        selectedIds: [],
        dropped: [],
        grants: planBudget({ totalBudget: 500 }).grants,
        note: EMPTY_BUILD_NOTE,
      }
      ledger.record(entry)
      expect(() => ledger.record(entry)).toThrow(ContextForgeError)
      expect(() => ledger.queryBySession('sess-1', { limit: 201 })).toThrow(ContextForgeError)
    } finally {
      ledger.close()
    }
  })
})

describe('M2 Budget Planner', () => {
  it('allocates across all five categories with memory as a first-class category', () => {
    const rules = createDefaultCategoryRules(1_000)
    expect(rules.map(r => r.category)).toStrictEqual([
      'system',
      'history',
      'memory',
      'document',
      'tool_result',
    ])

    const plan = planBudget({ totalBudget: 1_000 })
    expect(plan.overflow).toBe(false)
    expect(plan.totalAllocated).toBe(1_000)
    expect(plan.byCategory.system.allocated).toBeGreaterThanOrEqual(plan.byCategory.system.min)
    expect(plan.byCategory.history.allocated).toBeGreaterThanOrEqual(plan.byCategory.history.min)
    expect(plan.byCategory.memory.allocated).toBeGreaterThanOrEqual(plan.byCategory.memory.min)
  })

  it('guarantees every floor and trims ceilings when sum(min) <= totalBudget < sum(max)', () => {
    const plan = planBudget({
      totalBudget: 600,
      categories: [
        { category: 'system', min: 150, max: 300 },
        { category: 'history', min: 200, max: 500 },
        { category: 'memory', min: 150, max: 300 },
        { category: 'document', min: 50, max: 200 },
        { category: 'tool_result', min: 50, max: 200 },
      ],
    })

    // Exact floor sum = 600: every category gets its exact floor, all maxes are cut, no overflow.
    expect(plan.overflow).toBe(false)
    expect(plan.totalAllocated).toBe(600)
    for (const grant of plan.grants) {
      expect(grant.allocated).toBe(grant.min)
      expect(grant.minShortfall).toBe(0)
      expect(grant.maxCut).toBe(true)
    }
  })

  it('cuts all maxes and enforces total hard cap when sum(min) > totalBudget', () => {
    const plan = planBudget({
      totalBudget: 350,
      categories: [
        { category: 'system', min: 200, max: 400 },
        { category: 'history', min: 200, max: 500 },
        { category: 'memory', min: 100, max: 300 },
        { category: 'document', min: 50, max: 200 },
        { category: 'tool_result', min: 50, max: 200 },
      ],
    })

    expect(plan.overflow).toBe(true)
    expect(plan.totalAllocated).toBe(350)
    expect(plan.byCategory.system.allocated).toBe(200)
    expect(plan.byCategory.system.minShortfall).toBe(0)
    expect(plan.byCategory.history.allocated).toBe(150)
    expect(plan.byCategory.history.minShortfall).toBe(50)
    expect(plan.byCategory.memory.allocated).toBe(0)
    expect(plan.byCategory.memory.minShortfall).toBe(100)
    expect(plan.byCategory.document.allocated).toBe(0)
    expect(plan.byCategory.tool_result.allocated).toBe(0)
    // No category ever exceeds its floor when sum(min) > totalBudget.
    for (const grant of plan.grants) {
      expect(grant.allocated).toBeLessThanOrEqual(grant.min)
      expect(grant.maxCut).toBe(true)
    }
  })

  it('rejects duplicate categories and invalid bounds with English errors', () => {
    expect(() =>
      planBudget({
        totalBudget: 500,
        categories: [
          { category: 'memory', min: 50, max: 100 },
          { category: 'memory', min: 10, max: 20 },
        ],
      }),
    ).toThrow(/Duplicate budget category "memory"/u)

    expect(() =>
      planBudget({
        totalBudget: 500,
        categories: [{ category: 'system', min: 200, max: 100 }],
      }),
    ).toThrow(/max \(100\) must be greater than or equal to min \(200\)/u)
  })
})

describe('M3 Multi-Source Ranker', () => {
  it('normalizes heterogeneous candidates into [0, 1], explains factor breakdown, and breaks ties by id', () => {
    const nowMs = Date.parse('2026-11-26T12:00:00.000Z')
    const candidates: readonly ContextCandidate[] = [
      {
        id: 'zeta',
        source: 'message',
        content: 'Recent user message',
        timestamp: '2026-11-26T12:00:00.000Z',
        relevance: 0.8,
        priority: 0.5,
      },
      {
        id: 'alpha',
        source: 'message',
        content: 'Identical score tie candidate',
        timestamp: '2026-11-26T12:00:00.000Z',
        relevance: 0.8,
        priority: 0.5,
      },
      {
        id: 'mem-1',
        source: 'memory',
        content: 'Relevant long-term memory fact',
        timestamp: '2026-11-26T11:00:00.000Z', // 1 half-life old -> recency = 0.5
        relevance: 1.0,
        priority: 0.9,
      },
      {
        id: 'tool-1',
        source: 'tool_result',
        content: 'Old tool output',
        timestamp: '2026-11-26T08:00:00.000Z', // 4 half-lives old -> recency = 0.0625
        relevance: 0.2,
        priority: 0.1,
      },
    ]

    const rankedForward = rankCandidates(candidates, { nowMs })
    const rankedReversed = rankCandidates([...candidates].reverse(), { nowMs })

    // Shuffle-invariant deterministic ordering; exact ties broken by id ascending (`alpha` before `zeta`).
    expect(rankedForward.map(r => r.candidate.id)).toStrictEqual(['mem-1', 'alpha', 'zeta', 'tool-1'])
    expect(rankedReversed.map(r => r.candidate.id)).toStrictEqual(['mem-1', 'alpha', 'zeta', 'tool-1'])

    for (const item of rankedForward) {
      expect(item.score).toBeGreaterThanOrEqual(0)
      expect(item.score).toBeLessThanOrEqual(1)
      const { factors, weights, contributions } = item.breakdown
      expect(factors.recency).toBeGreaterThanOrEqual(0)
      expect(factors.recency).toBeLessThanOrEqual(1)
      expect(factors.relevance).toBeGreaterThanOrEqual(0)
      expect(factors.relevance).toBeLessThanOrEqual(1)
      expect(factors.priority).toBeGreaterThanOrEqual(0)
      expect(factors.priority).toBeLessThanOrEqual(1)
      expect(factors.sourceWeight).toBeGreaterThanOrEqual(0)
      expect(factors.sourceWeight).toBeLessThanOrEqual(1)
      const weightSum = weights.recency + weights.relevance + weights.priority + weights.sourceWeight
      expect(weightSum).toBeCloseTo(1, 10)
      const contributionSum =
        contributions.recency
        + contributions.relevance
        + contributions.priority
        + contributions.sourceWeight
      expect(contributionSum).toBeCloseTo(item.score, 10)
    }

    // Verify exact half-life decay on mem-1 (1 hour old = 0.5).
    expect(rankedForward[0]?.breakdown.factors.recency).toBeCloseTo(0.5, 6)
  })

  it('normalizes raw retrieval scores exceeding 1 into [0, 1] and deduplicates keeping top winner', () => {
    const candidates: readonly ContextCandidate[] = [
      { id: 'doc-low', source: 'document', content: '  Shared retry policy  ', relevance: 5, priority: 0.2 },
      { id: 'mem-high', source: 'memory', content: 'Shared retry policy', relevance: 20, priority: 0.9 },
      { id: 'doc-keyed', source: 'document', content: 'Different text', dedupeKey: 'fact-42', relevance: 10 },
      { id: 'msg-keyed', source: 'message', content: 'Another text', dedupeKey: 'fact-42', relevance: 2 },
    ]

    const ranked = rankCandidates(candidates)
    expect(ranked[0]?.candidate.id).toBe('mem-high')
    expect(ranked[0]?.breakdown.factors.relevance).toBe(1)
    expect(ranked.find(r => r.candidate.id === 'doc-low')?.breakdown.factors.relevance).toBeCloseTo(0.25, 6)

    const { unique, duplicates } = deduplicateRanked(ranked)
    expect(unique.map(u => u.candidate.id)).toStrictEqual(['mem-high', 'doc-keyed'])
    expect(duplicates).toHaveLength(2)
    expect(duplicates.find(d => d.ranked.candidate.id === 'doc-low')?.duplicateOf).toBe('mem-high')
    expect(duplicates.find(d => d.ranked.candidate.id === 'msg-keyed')?.duplicateOf).toBe('doc-keyed')
  })
})

describe('M5 Snapshot Validator', () => {
  it('accepts a complete compaction snapshot with string or structured evidenceRefs', () => {
    const valid = {
      schemaVersion: SNAPSHOT_SCHEMA_VERSION,
      summary: 'Completed webhook retry diagnosis and patched exponential backoff.',
      keyFacts: [
        'Base delay is 15 seconds capped at 60 seconds.',
        'Jitter uses SHA-256 of kind and key.',
      ],
      openQuestions: [],
      evidenceRefs: [
        'episode-1',
        { sessionId: 'sess-1', seqStart: 4, seqEnd: 12 },
      ],
      tokenCount: 184,
    }

    const result = validateSnapshot(valid)
    expect(result.valid).toBe(true)
    if (result.valid) {
      expect(result.snapshot.schemaVersion).toBe(1)
      expect(result.snapshot.tokenCount).toBe(184)
      expect(result.snapshot.evidenceRefs).toHaveLength(2)
    }
    expect(assertValidSnapshot(valid).summary).toBe(valid.summary)
  })

  it('refuses incomplete, malformed, or unknown-field snapshots with English errors', () => {
    const incomplete = validateSnapshot({
      schemaVersion: 2,
      summary: '   ',
      keyFacts: [],
      evidenceRefs: [],
      tokenCount: 0,
      unexpectedField: 'leak',
    })

    expect(incomplete.valid).toBe(false)
    if (!incomplete.valid) {
      expect(incomplete.errors.length).toBeGreaterThanOrEqual(5)
      for (const message of incomplete.errors) {
        expect(CJK_REGEX.test(message)).toBe(false)
      }
      expect(incomplete.errors.some(e => e.includes('schemaVersion'))).toBe(true)
      expect(incomplete.errors.some(e => e.includes('summary'))).toBe(true)
      expect(incomplete.errors.some(e => e.includes('keyFacts'))).toBe(true)
      expect(incomplete.errors.some(e => e.includes('openQuestions'))).toBe(true)
      expect(incomplete.errors.some(e => e.includes('evidenceRefs'))).toBe(true)
      expect(incomplete.errors.some(e => e.includes('tokenCount'))).toBe(true)
    }

    const invertedRange = validateSnapshot({
      schemaVersion: 1,
      summary: 'Summary',
      keyFacts: ['Fact one'],
      openQuestions: ['Pending approval?'],
      evidenceRefs: [{ sessionId: 's1', seqStart: 10, seqEnd: 5 }],
      tokenCount: 42,
    })
    expect(invertedRange.valid).toBe(false)

    expect(() => assertValidSnapshot({ summary: 'Missing everything else' })).toThrow(ContextForgeError)
  })
})

describe('M7 Token Calibration', () => {
  it('detects ascii, cjk, and json profiles and computes chars/4 heuristic estimates', () => {
    expect(estimateRawTokens('')).toBe(0)
    expect(estimateRawTokens('abcd')).toBe(1)
    expect(estimateRawTokens('abcde')).toBe(2)

    expect(detectContentProfile('Plain English technical specification text.')).toBe('ascii')
    expect(detectContentProfile('请帮我排查上下文预算分配与中文分词偏差问题')).toBe('cjk')
    expect(detectContentProfile('{"type":"object","properties":{"budget":{"type":"integer"}}}')).toBe('json')
  })

  it('adjusts CJK and JSON token estimates via empirical actual/estimated factors and persists in SQLite', () => {
    const dir = makeTempDir()
    const dbPath = join(dir, 'calibration.sqlite')

    const calibrator = new TokenCalibrator({ dbPath })
    try {
      // CJK: 40 Han chars -> chars/4 = 10 estimated, actual = 30 tokens -> factor = 3.0
      const cjkSample = '中文上下文测试文本块'.repeat(4)
      expect(cjkSample.length).toBe(40)
      expect(estimateRawTokens(cjkSample)).toBe(10)
      const cjkStats = calibrator.recordObservation(cjkSample, 30)
      expect(cjkStats.profile).toBe('cjk')
      expect(cjkStats.factor).toBeCloseTo(3.0, 6)

      // JSON: 80 chars -> chars/4 = 20 estimated, actual = 32 tokens -> factor = 1.6
      const jsonSample = JSON.stringify({
        schema: 'tool_result',
        status: 'ok',
        items: ['alpha', 'beta', 'gamma'],
      })
      const jsonEst = estimateRawTokens(jsonSample)
      calibrator.recordObservation(jsonSample, Math.round(jsonEst * 1.5))
      expect(calibrator.getFactor('json')).toBeCloseTo(Math.round(jsonEst * 1.5) / jsonEst, 6)

      // ASCII remains uncalibrated at 1.0
      expect(calibrator.getFactor('ascii')).toBe(1)

      // Calibrated CJK estimate feeds into @tzs/core calibrate()
      const calibratedCjk = calibrator.estimateAndCalibrate(cjkSample)
      expect(calibratedCjk.profile).toBe('cjk')
      expect(calibratedCjk.rawTokens).toBe(10)
      expect(calibratedCjk.calibratedTokens).toBe(30)
    } finally {
      calibrator.close()
    }

    // Reopen from disk to verify persistence.
    const reopened = new TokenCalibrator({ dbPath })
    try {
      expect(reopened.getFactor('cjk')).toBeCloseTo(3.0, 6)
      expect(reopened.calibrateEstimate(25, 'cjk')).toBe(75)
      expect(reopened.getSamples('cjk')).toHaveLength(1)
      reopened.reset('cjk')
      expect(reopened.getFactor('cjk')).toBe(1)
    } finally {
      reopened.close()
    }
  })

  it('rejects zero or negative calibration observations with English errors', () => {
    const calibrator = new TokenCalibrator()
    expect(() => calibrator.record({ profile: 'cjk', estimatedTokens: 0, actualTokens: 10 })).toThrow(
      ContextForgeError,
    )
    expect(() => calibrator.record({ profile: 'json', estimatedTokens: 10, actualTokens: 0 })).toThrow(
      ContextForgeError,
    )
  })
})

describe('End-to-End buildContext Pipeline (§9.3 step 1 & §11.1)', () => {
  it('executes M7 -> M2 -> M3 -> truncate -> M1 in strict order and accounts for every drop reason', () => {
    const ledger = new SelectionLedger()
    const calibrator = new TokenCalibrator()
    // CJK underestimates by 3x
    calibrator.record({ profile: 'cjk', estimatedTokens: 10, actualTokens: 30 })

    const nowMs = Date.parse('2026-11-26T12:00:00.000Z')
    const candidates: readonly ContextCandidate[] = [
      {
        id: 'sys-1',
        source: 'message',
        category: 'system',
        content: 'System mandate instructions.',
        tokenCount: 50,
        contentProfile: 'ascii',
        recency: 1,
        relevance: 1,
        priority: 1,
      },
      {
        id: 'mem-cjk-big',
        source: 'memory',
        // Raw 40 tokens would fit in memory grant (100), but after M7 3x CJK calibration it
        // becomes 120 tokens and MUST be dropped as budget-exceeded!
        content: '关键中文历史故障复盘记录与重试限制说明',
        tokenCount: 40,
        contentProfile: 'cjk',
        recency: 0.9,
        relevance: 0.95,
        priority: 0.9,
      },
      {
        id: 'mem-ascii-ok',
        source: 'memory',
        content: 'Concise memory fact about retry backoff.',
        tokenCount: 60,
        contentProfile: 'ascii',
        recency: 0.9,
        relevance: 0.9,
        priority: 0.8,
      },
      {
        id: 'mem-dup',
        source: 'memory',
        content: 'Concise memory fact about retry backoff.',
        tokenCount: 60,
        contentProfile: 'ascii',
        recency: 0.5,
        relevance: 0.5,
        priority: 0.5,
      },
      {
        id: 'doc-low-score',
        source: 'document',
        content: 'Unrelated low-signal documentation snippet.',
        tokenCount: 20,
        contentProfile: 'ascii',
        recency: 0.05,
        relevance: 0.05,
        priority: 0.05,
      },
      {
        id: 'invalid-empty',
        source: 'tool_result',
        content: '   ',
        tokenCount: 10,
      },
    ]

    const snapshotBefore = JSON.stringify(candidates)

    const result = buildContext({
      buildId: 'e2e-build-1',
      sessionId: 'sess-e2e',
      at: '2026-11-26T12:00:00.000Z',
      nowMs,
      candidates,
      calibrator,
      ledger,
      config: {
        totalBudget: 250,
        minScore: 0.3,
        categories: [
          { category: 'system', min: 50, max: 50 },
          { category: 'history', min: 50, max: 50 },
          { category: 'memory', min: 100, max: 100 },
          { category: 'document', min: 25, max: 25 },
          { category: 'tool_result', min: 25, max: 25 },
        ],
      },
    })

    // Input candidates were never mutated.
    expect(JSON.stringify(candidates)).toBe(snapshotBefore)

    // Selected candidates respect per-category & total hard budgets.
    expect(result.selected.map(s => s.candidate.id)).toStrictEqual(['sys-1', 'mem-ascii-ok'])
    expect(result.totalTokens).toBe(110)
    expect(result.totalTokens).toBeLessThanOrEqual(250)

    // Every drop reason is exercised with strictly English details.
    const droppedById = new Map(result.dropped.map(d => [d.id, d]))
    expect(droppedById.get('mem-cjk-big')?.reason).toBe('budget-exceeded')
    expect(droppedById.get('mem-cjk-big')?.calibratedTokens).toBe(120)
    expect(droppedById.get('mem-dup')?.reason).toBe('duplicate')
    expect(droppedById.get('doc-low-score')?.reason).toBe('low-score')
    expect(droppedById.get('invalid-empty')?.reason).toBe('invalid')

    for (const drop of result.dropped) {
      expect(CJK_REGEX.test(drop.detail)).toBe(false)
      expect(drop.detail.length).toBeGreaterThan(0)
    }

    // Full candidate accounting in M1 ledger.
    expect(result.selected.length + result.dropped.length).toBe(candidates.length)
    const persisted = ledger.replay('e2e-build-1')
    expect(persisted).toBeDefined()
    expect(persisted?.candidateCount).toBe(candidates.length)
    expect(persisted?.selectedCount).toBe(2)
    expect(persisted?.droppedCount).toBe(4)
    expect(persisted?.dropReasonCounts).toStrictEqual({
      'budget-exceeded': 1,
      duplicate: 1,
      'low-score': 1,
      invalid: 1,
    })

    ledger.close()
  })

  it('handles an empty candidate list cleanly without error and records no-candidates in M1 ledger (§11.1)', () => {
    const ledger = new SelectionLedger()
    try {
      const result = buildContext({
        buildId: 'empty-build-1',
        sessionId: 'sess-empty',
        at: '2026-11-26T12:00:00.000Z',
        candidates: [],
        ledger,
        config: { totalBudget: 1_000 },
      })

      expect(result.selected).toStrictEqual([])
      expect(result.dropped).toStrictEqual([])
      expect(result.totalTokens).toBe(0)
      expect(result.ledgerEntry.note).toBe(EMPTY_BUILD_NOTE)
      expect(result.ledgerEntry.candidates).toStrictEqual([])

      const replayed = ledger.replay('empty-build-1')
      expect(replayed?.isEmpty).toBe(true)
      expect(replayed?.entry.note).toBe('no-candidates')
      expect(replayed?.selectedCount).toBe(0)
      expect(replayed?.droppedCount).toBe(0)
    } finally {
      ledger.close()
    }
  })
})

describe('M6 Evaluation', () => {
  const dataset: readonly GoldenCase[] = [
    {
      caseId: 'case-memory-priority',
      description: 'Prefer high-relevance memory over stale noisy history under tight budget',
      nowMs: Date.parse('2026-11-26T12:00:00.000Z'),
      candidates: [
        {
          id: 'sys-core',
          source: 'message',
          category: 'system',
          content: 'Core instructions.',
          tokenCount: 50,
          recency: 1,
          relevance: 1,
          priority: 1,
        },
        {
          id: 'mem-critical',
          source: 'memory',
          content: 'Critical memory: database requires STRICT tables.',
          tokenCount: 100,
          recency: 0.6,
          relevance: 0.98,
          priority: 0.95,
        },
        {
          id: 'hist-chatter',
          source: 'message',
          content: 'Recent small talk message.',
          tokenCount: 100,
          recency: 1.0,
          relevance: 0.1,
          priority: 0.1,
        },
      ],
      expectedSelectedIds: ['sys-core', 'mem-critical'],
    },
    {
      caseId: 'case-empty',
      description: 'Empty candidates match empty expected selection with perfect recall and precision',
      candidates: [],
      expectedSelectedIds: [],
    },
  ]

  const baselineConfig: ContextBuildConfig = {
    totalBudget: 150,
    categories: [
      { category: 'system', min: 50, max: 50 },
      { category: 'history', min: 100, max: 100 },
      { category: 'memory', min: 0, max: 0 },
      { category: 'document', min: 0, max: 0 },
      { category: 'tool_result', min: 0, max: 0 },
    ],
  }

  const candidateConfig: ContextBuildConfig = {
    totalBudget: 150,
    categories: [
      { category: 'system', min: 50, max: 50 },
      { category: 'history', min: 0, max: 0 },
      { category: 'memory', min: 100, max: 100 },
      { category: 'document', min: 0, max: 0 },
      { category: 'tool_result', min: 0, max: 0 },
    ],
  }

  it('produces a deterministic strategy diff report across recall, precision, utilization, and drop reasons', () => {
    const report1 = compareStrategies({
      baseline: { name: 'history-only', config: baselineConfig },
      candidate: { name: 'memory-first', config: candidateConfig },
      dataset,
    })
    const report2 = compareStrategies({
      baseline: { name: 'history-only', config: baselineConfig },
      candidate: { name: 'memory-first', config: candidateConfig },
      dataset,
    })

    expect(report1).toStrictEqual(report2)

    // Case 1: baseline selects [sys-core, hist-chatter] (TP=1/2 -> recall=0.5, precision=0.5).
    // Candidate selects [sys-core, mem-critical] (TP=2/2 -> recall=1.0, precision=1.0).
    // Case 2: both score recall=1.0, precision=1.0.
    expect(report1.baseline.meanRecall).toBeCloseTo(0.75, 6)
    expect(report1.baseline.meanPrecision).toBeCloseTo(0.75, 6)
    expect(report1.candidate.meanRecall).toBeCloseTo(1.0, 6)
    expect(report1.candidate.meanPrecision).toBeCloseTo(1.0, 6)

    expect(report1.diff.recallDelta).toBeCloseTo(0.25, 6)
    expect(report1.diff.precisionDelta).toBeCloseTo(0.25, 6)
    expect(report1.diff.f1Delta).toBeCloseTo(0.25, 6)
    expect(report1.diff.budgetUtilizationDelta).toBeCloseTo(0, 6)
    expect(report1.diff.dropReasonDeltas['budget-exceeded']).toBe(0)

    const firstDiff = report1.caseComparisons[0]
    expect(firstDiff?.caseId).toBe('case-memory-priority')
    expect(firstDiff?.addedIds).toStrictEqual(['mem-critical'])
    expect(firstDiff?.removedIds).toStrictEqual(['hist-chatter'])
  })

  it('handles an empty golden dataset cleanly without NaN', () => {
    const summary = evaluateStrategy('empty-run', baselineConfig, [])
    expect(summary.caseCount).toBe(0)
    expect(summary.meanRecall).toBe(0)
    expect(summary.meanPrecision).toBe(0)
    expect(summary.meanF1).toBe(0)
    expect(summary.meanBudgetUtilization).toBe(0)
  })
})
