import type { EvalRunReport } from '@tzs/contracts'
import { V03_ERROR_CODES } from '@tzs/contracts'
import { describe, expect, it } from 'vitest'
import { compareBaseline, EvalRegressionError, toRegressionError } from '../src/regression.ts'

function report(...cases: readonly Omit<EvalRunReport['cases'][number], 'caseId'>[]): EvalRunReport {
  return { cases: cases.map((row, index) => ({ ...row, caseId: `case-${index + 1}` })) }
}

function passing(toolSequence: readonly string[], tokens = 100, latencyMs = 50): EvalRunReport['cases'][number] {
  return { caseId: '', status: 'pass', toolSequence, toolSequenceSimilarity: 1, tokens, latencyMs }
}

const BASELINE: EvalRunReport = report(
  passing(['pwsh', 'read']),
  passing(['read', 'edit']),
  passing(['pwsh', 'pwsh', 'read']),
)

describe('compareBaseline', () => {
  it('passes when nothing regressed', () => {
    expect(compareBaseline(BASELINE, BASELINE)).toEqual({ status: 'pass' })
  })

  it('flags a case that used to pass and now fails', () => {
    const current = report(passing(['pwsh', 'read']), { ...passing(['read', 'edit']), status: 'fail' }, passing(['pwsh', 'pwsh', 'read']))
    const diff = compareBaseline(BASELINE, current)
    expect(diff.status).toBe('fail')
    if (diff.status !== 'fail') return
    expect(diff.code).toBe(V03_ERROR_CODES.E30)
    expect(diff.regressions).toEqual([{ caseId: 'case-2', reason: 'case-failed' }])
  })

  it('flags a case that loses a required tool', () => {
    const current = report(
      passing(['pwsh', 'read']),
      { ...passing(['read']), toolSequenceSimilarity: 0.5 },
      passing(['pwsh', 'pwsh', 'read']),
    )
    const diff = compareBaseline(BASELINE, current)
    expect(diff.status).toBe('fail')
    if (diff.status !== 'fail') return
    expect(diff.regressions.map((entry) => entry.reason)).toContain('missing-tool')
    expect(diff.regressions.map((entry) => entry.caseId)).toContain('case-2')
  })

  it('flags token growth of +30% over the baseline', () => {
    const current = report(passing(['pwsh', 'read'], 130), passing(['read', 'edit']), passing(['pwsh', 'pwsh', 'read']))
    const diff = compareBaseline(BASELINE, current)
    expect(diff.status).toBe('fail')
    if (diff.status !== 'fail') return
    expect(diff.regressions).toEqual([{ caseId: 'case-1', reason: 'token-budget' }])
  })

  it('tolerates token growth under the default 20% threshold', () => {
    const current = report(passing(['pwsh', 'read'], 118), passing(['read', 'edit']), passing(['pwsh', 'pwsh', 'read']))
    expect(compareBaseline(BASELINE, current)).toEqual({ status: 'pass' })
  })

  it('flags latency growth and honours a custom threshold', () => {
    const current = report(passing(['pwsh', 'read'], 100, 500), passing(['read', 'edit']), passing(['pwsh', 'pwsh', 'read']))
    expect(compareBaseline(BASELINE, current).status).toBe('fail')
    expect(compareBaseline(BASELINE, current, { latencyGrowthRatio: 20 })).toEqual({ status: 'pass' })
  })

  it('reports all four reasons at once when everything degrades', () => {
    const degraded = report(
      { ...passing(['pwsh'], 200, 400), status: 'fail' },
      { ...passing(['read'], 130, 50), toolSequenceSimilarity: 0.5 },
      passing(['pwsh', 'pwsh', 'read']),
    )
    const diff = compareBaseline(BASELINE, degraded)
    expect(diff.status).toBe('fail')
    if (diff.status !== 'fail') return
    const reasons = new Set(diff.regressions.map((entry) => entry.reason))
    expect(reasons).toContain('case-failed')
    expect(reasons).toContain('missing-tool')
  })

  it('does not call an already-failing case a regression', () => {
    const failing = report({ ...passing(['pwsh', 'read']), status: 'fail' as const }, passing(['read', 'edit']), passing(['pwsh', 'pwsh', 'read']))
    expect(compareBaseline(failing, failing)).toEqual({ status: 'pass' })
  })

  it('flags a brand-new case that fails on its first run', () => {
    const diff = compareBaseline(BASELINE, report(passing(['pwsh', 'read']), passing(['read', 'edit']), passing(['pwsh', 'pwsh', 'read']), { ...passing(['git']), status: 'fail' }))
    expect(diff.status).toBe('fail')
    if (diff.status !== 'fail') return
    expect(diff.regressions).toEqual([{ caseId: 'case-4', reason: 'case-failed' }])
  })

  it('turns a failing diff into a typed error carrying E30', () => {
    const diff = compareBaseline(BASELINE, report({ ...passing(['pwsh', 'read']), status: 'fail' }, passing(['read', 'edit']), passing(['pwsh', 'pwsh', 'read'])))
    const error = toRegressionError(diff)
    expect(error).toBeInstanceOf(EvalRegressionError)
    expect(error?.code).toBe('EVAL_REGRESSION_FAILED')
    expect(error?.code).toBe(V03_ERROR_CODES.E30)
    expect(error?.message).toContain('case-1')
  })

  it('returns no error for a passing diff', () => {
    expect(toRegressionError({ status: 'pass' })).toBeUndefined()
  })

  it('treats a case the current run dropped as failed', () => {
    const current = report(passing(['pwsh', 'read']), passing(['read', 'edit']))
    const diff = compareBaseline(BASELINE, current)
    expect(diff.status).toBe('fail')
    if (diff.status !== 'fail') return
    expect(diff.regressions).toEqual([{ caseId: 'case-3', reason: 'case-failed' }])
  })

  it('never passes an empty current report against a non-empty baseline', () => {
    const diff = compareBaseline(BASELINE, { cases: [] })
    expect(diff.status).toBe('fail')
    if (diff.status !== 'fail') return
    expect(diff.code).toBe(V03_ERROR_CODES.E30)
    expect(diff.regressions.map((entry) => entry.caseId).sort()).toEqual(['case-1', 'case-2', 'case-3'])
  })

  it('flags unbounded growth from a zero baseline instead of skipping the check', () => {
    const zeroed = report(passing(['pwsh', 'read'], 0, 0), passing(['read', 'edit'], 0, 0))
    const grew = report(passing(['pwsh', 'read'], 40, 90), passing(['read', 'edit'], 0, 0))
    const diff = compareBaseline(zeroed, grew)
    expect(diff.status).toBe('fail')
    if (diff.status !== 'fail') return
    const reasons = diff.regressions.map((entry) => entry.reason)
    expect(reasons).toContain('token-budget')
    expect(reasons).toContain('latency-budget')
  })

  it('fails closed when a metric is not a finite number', () => {
    const current = report(passing(['pwsh', 'read'], Number.NaN, 50), passing(['read', 'edit']), passing(['pwsh', 'pwsh', 'read']))
    const diff = compareBaseline(BASELINE, current)
    expect(diff.status).toBe('fail')
    if (diff.status !== 'fail') return
    expect(diff.regressions).toEqual([{ caseId: 'case-1', reason: 'token-budget' }])
  })

  it('does not flag a run sitting exactly on the threshold', () => {
    // 125 * 1.2 is 150 within one ulp; the boundary itself must stay a pass.
    const baseline = report(passing(['pwsh'], 125, 125))
    const onThreshold = report(passing(['pwsh'], 150, 150))
    expect(compareBaseline(baseline, onThreshold)).toEqual({ status: 'pass' })
  })

  it('flags a run one token past the threshold', () => {
    const baseline = report(passing(['pwsh'], 125, 125))
    const over = report(passing(['pwsh'], 151, 151))
    const diff = compareBaseline(baseline, over)
    expect(diff.status).toBe('fail')
    if (diff.status !== 'fail') return
    expect(new Set(diff.regressions.map((entry) => entry.reason))).toEqual(
      new Set(['token-budget', 'latency-budget']),
    )
  })
})
