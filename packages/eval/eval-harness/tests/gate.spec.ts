import type { EvalCaseV1, EvalJsonValue } from '@tzs/contracts'
import { V03_ERROR_CODES } from '@tzs/contracts'
import { describe, expect, it } from 'vitest'
import { extractEvalCaseFromSession } from '../src/extract.ts'
import { EvalHarnessRunner } from '../src/runner.ts'
import { compareBaseline } from '../src/regression.ts'
import { buildSessionJsonl } from './fixtures.ts'

const CASES = extractEvalCaseFromSession(buildSessionJsonl())

/** Fixed clock so per-case latency is the same on every run. */
function frozenClock(): () => number {
  let now = 1000
  return () => {
    now += 7
    return now
  }
}

async function run(cases: readonly EvalCaseV1[], clock = frozenClock()) {
  return new EvalHarnessRunner({ cases, clock }).runSuite()
}

/** Generous budgets so a mutation only moves the metric it targets. */
function relax(cases: readonly EvalCaseV1[], mutate: (evalCase: EvalCaseV1) => EvalCaseV1) {
  return cases.map((evalCase) => ({
    ...mutate(evalCase),
    maxTokens: 1_000_000,
    maxLatencyMs: 1_000_000,
  }))
}

function padLastStep(llmResponses: readonly EvalJsonValue[], filler: string): EvalJsonValue[] {
  const padded = [...llmResponses]
  const last = padded[padded.length - 1]
  if (typeof last === 'object' && last !== null && !Array.isArray(last)) {
    const record = last as { readonly [key: string]: EvalJsonValue }
    const text = typeof record['text'] === 'string' ? record['text'] : ''
    padded[padded.length - 1] = { ...record, text: `${text}${filler}` }
  }
  return padded
}

const BASELINE = await run(CASES)

describe('eval diff gate over real replays', () => {
  it('passes an unchanged replay against itself', async () => {
    expect(compareBaseline(BASELINE, BASELINE)).toEqual({ status: 'pass' })
    expect(compareBaseline(BASELINE, await run(CASES))).toEqual({ status: 'pass' })
  })

  it('fails with E30 when a reply assertion stops matching', async () => {
    const target = CASES[0]!
    const degraded = await run(
      relax(CASES, (evalCase) =>
        evalCase.id === target.id ? { ...evalCase, finalAssertions: [{ contains: '这句话没有被录下来' }] } : evalCase,
      ),
    )
    const diff = compareBaseline(BASELINE, degraded)
    expect(diff.status).toBe('fail')
    if (diff.status !== 'fail') return
    expect(diff.code).toBe(V03_ERROR_CODES.E30)
    expect(diff.regressions).toEqual([{ caseId: target.id, reason: 'case-failed' }])
  })

  it('fails with E30 when a required tool disappears from the trace', async () => {
    const target = CASES[1]!
    const dropped = BASELINE.cases.map((row) =>
      row.caseId === target.id ? { ...row, toolSequence: row.toolSequence.slice(0, 1), toolSequenceSimilarity: 0.4 } : row,
    )
    const diff = compareBaseline(BASELINE, { cases: dropped })
    expect(diff.status).toBe('fail')
    if (diff.status !== 'fail') return
    expect(diff.code).toBe(V03_ERROR_CODES.E30)
    expect(diff.regressions).toEqual([{ caseId: target.id, reason: 'missing-tool' }])
  })

  it('fails with E30 when tokens bloat more than 20% over baseline', async () => {
    const target = CASES[5]!
    const degraded = await run(
      relax(CASES, (evalCase) =>
        evalCase.id === target.id
          ? { ...evalCase, llmResponses: padLastStep(evalCase.llmResponses, ' padding'.repeat(400)) }
          : evalCase,
      ),
    )
    const current = degraded.cases.find((row) => row.caseId === target.id)
    const before = BASELINE.cases.find((row) => row.caseId === target.id)
    expect(current?.status).toBe('pass')
    expect(current?.tokens).toBeGreaterThan((before?.tokens ?? 0) * 1.2)
    const diff = compareBaseline(BASELINE, degraded)
    expect(diff.status).toBe('fail')
    if (diff.status !== 'fail') return
    expect(diff.code).toBe(V03_ERROR_CODES.E30)
    expect(diff.regressions).toEqual([{ caseId: target.id, reason: 'token-budget' }])
  })

  it('fails with E30 when a case runs past its step budget', async () => {
    const target = CASES[2]!
    const degraded = await run(
      relax(CASES, (evalCase) => (evalCase.id === target.id ? { ...evalCase, maxSteps: 1 } : evalCase)),
    )
    const diff = compareBaseline(BASELINE, degraded)
    expect(diff.status).toBe('fail')
    if (diff.status !== 'fail') return
    expect(diff.code).toBe(V03_ERROR_CODES.E30)
    // Truncating the trace also drops tools, so both reasons are honest here.
    expect(diff.regressions.filter((entry) => entry.caseId === target.id).map((entry) => entry.reason)).toContain('case-failed')
  })

  it('fails with E30 when latency degrades past the threshold', async () => {
    let ticks = 0
    const slow = await run(CASES, () => {
      ticks += 500
      return ticks
    })
    const diff = compareBaseline(BASELINE, slow)
    expect(diff.status).toBe('fail')
    if (diff.status !== 'fail') return
    expect(diff.code).toBe(V03_ERROR_CODES.E30)
    expect(new Set(diff.regressions.map((entry) => entry.reason))).toEqual(new Set(['latency-budget']))
  })
})
