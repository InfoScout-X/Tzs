import { existsSync } from 'node:fs'
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { EvalCaseV1 } from '@tzs/contracts'
import { describe, expect, it } from 'vitest'
import { extractEvalCaseFromSession } from '../src/extract.ts'
import { EvalHarnessRunner, parseEvalCase, sequenceSimilarity } from '../src/runner.ts'
import type { EvalScorer, ToolExecutor } from '../src/runner.ts'
import { estimateSequenceTokens } from '../src/tokens.ts'
import { buildSessionJsonl } from './fixtures.ts'

const CASES = extractEvalCaseFromSession(buildSessionJsonl())

/** Fixed clock so a replay is byte-identical between runs. */
function frozenClock(): () => number {
  let now = 1000
  return () => {
    now += 7
    return now
  }
}

describe('sequenceSimilarity', () => {
  it('is 1 for identical sequences and 0 for disjoint ones', () => {
    expect(sequenceSimilarity(['a', 'b'], ['a', 'b'])).toBe(1)
    expect(sequenceSimilarity([], [])).toBe(1)
    expect(sequenceSimilarity(['a'], ['b'])).toBe(0)
  })

  it('normalises the longest common subsequence', () => {
    expect(sequenceSimilarity(['read', 'pwsh'], ['read', 'edit', 'pwsh'])).toBeCloseTo(2 / 3)
  })
})

describe('EvalHarnessRunner', () => {
  it('replays every extracted case offline with full tool-sequence fidelity', async () => {
    const runner = new EvalHarnessRunner({ cases: CASES, clock: frozenClock() })
    const { report, outcomes } = await runner.runSuiteDetailed()
    expect(report.cases.length).toBe(CASES.length)
    for (const outcome of outcomes) {
      expect(outcome.status).toBe('pass')
      expect(outcome.toolSequenceSimilarity).toBe(1)
      expect(outcome.failures).toEqual([])
      expect(outcome.toolSequence.length).toBeGreaterThan(0)
    }
  })

  it('produces identical reports across two consecutive runs', async () => {
    const first = await new EvalHarnessRunner({ cases: CASES, clock: frozenClock() }).runSuite()
    const second = await new EvalHarnessRunner({ cases: CASES, clock: frozenClock() }).runSuite()
    expect(JSON.stringify(second)).toBe(JSON.stringify(first))
  })

  it('fails a case whose expected tool never runs', async () => {
    const broken: EvalCaseV1 = {
      ...CASES[0]!,
      id: 'broken-missing-tool',
      expectedTools: ['pwsh', 'never-called'],
    }
    const { outcomes } = await new EvalHarnessRunner({ cases: [broken] }).runSuiteDetailed()
    expect(outcomes[0]?.status).toBe('fail')
    expect(outcomes[0]?.failures).toContain('missing-tool:never-called')
  })

  it('fails a case whose final answer misses the asserted text', async () => {
    const broken: EvalCaseV1 = { ...CASES[0]!, id: 'broken-assertion', finalAssertions: [{ contains: '不可能出现的句子' }] }
    const { outcomes } = await new EvalHarnessRunner({ cases: [broken] }).runSuiteDetailed()
    expect(outcomes[0]?.status).toBe('fail')
    expect(outcomes[0]?.failures).toContain('assertion-failed')
  })

  it('fails a case that runs past its step budget', async () => {
    const broken: EvalCaseV1 = { ...CASES[1]!, id: 'broken-steps', maxSteps: 1 }
    const { outcomes } = await new EvalHarnessRunner({ cases: [broken] }).runSuiteDetailed()
    expect(outcomes[0]?.status).toBe('fail')
    expect(outcomes[0]?.failures).toContain('max-steps-exceeded')
  })

  it('fails a case that overspends its token or latency budget', async () => {
    const broken: EvalCaseV1 = { ...CASES[0]!, id: 'broken-budget', maxTokens: 1, maxLatencyMs: 0 }
    const { outcomes } = await new EvalHarnessRunner({
      cases: [broken],
      clock: frozenClock(),
    }).runSuiteDetailed()
    const failures = outcomes[0]?.failures ?? []
    expect(failures).toContain('token-budget')
    expect(failures).toContain('latency-budget')
  })

  it('records a missing fixture instead of inventing an output', async () => {
    const broken: EvalCaseV1 = { ...CASES[0]!, id: 'broken-fixture', toolFixtures: [] }
    const { outcomes } = await new EvalHarnessRunner({ cases: [broken] }).runSuiteDetailed()
    expect(outcomes[0]?.failures.some((failure) => failure.startsWith('missing-fixture:'))).toBe(true)
  })

  it('runs pluggable scorers and folds their verdict into the case status', async () => {
    const strict: EvalScorer = {
      name: 'must-mention-home',
      score: (context) => ({
        name: 'must-mention-home',
        value: 1,
        passed: context.finalText.includes('<USER_HOME>'),
        detail: 'expects a generalised home path',
      }),
    }
    const { outcomes } = await new EvalHarnessRunner({ cases: CASES, scorers: [strict] }).runSuiteDetailed()
    expect(outcomes[0]?.scorerResults[0]?.name).toBe('must-mention-home')
    expect(outcomes[0]?.failures).toContain('scorer:must-mention-home')
  })

  it('loads cases from a directory of .eval.json files', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'tzs-eval-cases-'))
    try {
      for (const evalCase of CASES) {
        await writeFile(join(dir, `${evalCase.id}.eval.json`), JSON.stringify(evalCase), 'utf8')
      }
      const { report } = await new EvalHarnessRunner({ casesDir: dir, clock: frozenClock() }).runSuiteDetailed()
      expect(report.cases.length).toBe(CASES.length)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('removes its temporary workspace after the run', async () => {
    const root = await mkdtemp(join(tmpdir(), 'tzs-eval-root-'))
    try {
      const { workspace } = await new EvalHarnessRunner({
        cases: CASES,
        workspaceRoot: root,
        clock: frozenClock(),
      }).runSuiteDetailed()
      expect(workspace.startsWith(root)).toBe(true)
      expect(existsSync(workspace)).toBe(false)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('cleans the workspace even when a case throws', async () => {
    const root = await mkdtemp(join(tmpdir(), 'tzs-eval-throw-'))
    try {
      const exploding: EvalScorer = {
        name: 'explode',
        score: () => {
          throw new Error('scorer blew up')
        },
      }
      await expect(
        new EvalHarnessRunner({ cases: CASES, workspaceRoot: root, scorers: [exploding] }).runSuiteDetailed(),
      ).rejects.toThrow('scorer blew up')
      const remaining = await readdir(root)
      expect(remaining).toEqual([])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('measures similarity against expectedTools, not against its own steps', async () => {
    const drifted: EvalCaseV1 = {
      ...CASES[0]!,
      id: 'drifted',
      // The recording asked for three tools; the mock model now only reaches two.
      expectedTools: [...CASES[0]!.expectedTools, 'edit'],
    }
    const { outcomes } = await new EvalHarnessRunner({ cases: [drifted] }).runSuiteDetailed()
    const outcome = outcomes[0]!
    expect(outcome.toolSequenceSimilarity).toBeLessThan(1)
    expect(outcome.failures).toContain('missing-tool:edit')
  })

  it('lets a mock tool executor drift the sequence so a regression is observable', async () => {
    const silent: ToolExecutor = () => ({ text: 'noop', isError: false })
    const { outcomes } = await new EvalHarnessRunner({ cases: [CASES[0]!], executeTool: silent }).runSuiteDetailed()
    // The executor answered every call, so nothing is missing; the sequence is intact.
    expect(outcomes[0]?.failures).toEqual([])
    expect(outcomes[0]?.toolSequenceSimilarity).toBe(1)

    const dropping: ToolExecutor = (call) =>
      call.name === 'edit' ? undefined : { text: 'ok', isError: false }
    const dropped = await new EvalHarnessRunner({ cases: [CASES[0]!], executeTool: dropping }).runSuiteDetailed()
    expect(dropped.outcomes[0]?.failures.some((failure) => failure.startsWith('missing-fixture:'))).toBe(
      CASES[0]!.expectedTools.includes('edit'),
    )
  })

  it('keeps the last answer when a trailing tool-only step has empty text', async () => {
    const trailing: EvalCaseV1 = {
      ...CASES[0]!,
      id: 'trailing-tool-step',
      llmResponses: [
        { text: 'the answer is 42', toolCalls: [{ name: 'pwsh', argsHash: CASES[0]!.toolFixtures[0]!.argsHash }] },
        { text: '', toolCalls: [{ name: 'read', argsHash: CASES[0]!.toolFixtures[0]!.argsHash }] },
      ],
      expectedTools: ['pwsh'],
      finalAssertions: [{ contains: 'the answer is 42' }],
      maxSteps: 4,
      maxTokens: 1_000,
    }
    const { outcomes } = await new EvalHarnessRunner({ cases: [trailing] }).runSuiteDetailed()
    expect(outcomes[0]?.finalText).toBe('the answer is 42')
    expect(outcomes[0]?.failures).not.toContain('assertion-failed')
    expect(outcomes[0]?.tokens).toBeGreaterThan(0)
  })

  it('keeps a case id like ".." inside the workspace', async () => {
    const root = await mkdtemp(join(tmpdir(), 'tzs-eval-escape-'))
    try {
      const evil: EvalCaseV1 = { ...CASES[0]!, id: '..' }
      const { report } = await new EvalHarnessRunner({
        cases: [evil],
        workspaceRoot: root,
        clock: frozenClock(),
      }).runSuiteDetailed()
      expect(report.cases[0]?.caseId).toBe('..')
      // The run still happened; the marker file landed under a sanitised segment.
      const outer = await readdir(root)
      expect(outer).toEqual([])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('rejects malformed cases before replaying them', () => {
    const good = { ...CASES[0]! } as unknown as Record<string, unknown>
    expect(() => parseEvalCase({ ...good, maxSteps: 0 })).toThrow(/maxSteps/u)
    expect(() => parseEvalCase({ ...good, maxSteps: Number.NaN })).toThrow(/maxSteps/u)
    expect(() => parseEvalCase({ ...good, maxSteps: Number.POSITIVE_INFINITY })).toThrow(/maxSteps/u)
    expect(() => parseEvalCase({ ...good, toolFixtures: undefined })).toThrow(/toolFixtures/u)
    expect(() => parseEvalCase({ ...good, llmResponses: {} })).toThrow(/llmResponses/u)
    expect(() => parseEvalCase({ ...good, expectedTools: null })).toThrow(/expectedTools/u)
    expect(() => parseEvalCase({ ...good, finalAssertions: 'nope' })).toThrow(/finalAssertions/u)
  })

  it('fails an assertion that carries neither contains nor regex', async () => {
    const broken: EvalCaseV1 = {
      ...CASES[0]!,
      id: 'empty-assertion',
      finalAssertions: [{} as { contains: string }],
    }
    const { outcomes } = await new EvalHarnessRunner({ cases: [broken] }).runSuiteDetailed()
    expect(outcomes[0]?.status).toBe('fail')
    expect(outcomes[0]?.failures).toContain('assertion-failed')
  })

  it('counts tokens over the prompt and every step, matching the extractor', async () => {
    const { outcomes } = await new EvalHarnessRunner({ cases: [CASES[0]!], clock: frozenClock() }).runSuiteDetailed()
    const evalCase = CASES[0]!
    const stepTexts = evalCase.llmResponses.map((step) =>
      typeof step === 'string' ? step : ((step as { text?: string }).text ?? ''),
    )
    expect(outcomes[0]?.tokens).toBe(estimateSequenceTokens([evalCase.prompt, ...stepTexts]))
    // Bigger than the final answer alone: the whole payload is charged.
    expect(outcomes[0]?.tokens).toBeGreaterThan(Math.ceil((outcomes[0]?.finalText.length ?? 0) / 4))
  })

  it('accepts a casesDir argument on runSuite', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'tzs-eval-arg-'))
    try {
      await writeFile(join(dir, 'one.eval.json'), JSON.stringify(CASES[0]), 'utf8')
      const report = await new EvalHarnessRunner({ clock: frozenClock() }).runSuite(dir)
      expect(report.cases.map((row) => row.caseId)).toEqual([CASES[0]!.id])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
