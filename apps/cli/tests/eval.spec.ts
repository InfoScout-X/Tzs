/**
 * `tzs eval`: export a redacted case set from a Session v4 log, replay it offline,
 * and compare two reports — including the regression exit code.
 * @module @tzs/cli/tests/eval
 */

import { readdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { V03_ERROR_CODES } from '@tzs/contracts'
import { jsonOf, runMain, scratchDirs } from './helpers/run.ts'

let scratch: ReturnType<typeof scratchDirs>
let sessionLog: string
let casesDir: string

/** A turn with a real prompt, one tool call, its result and a closing answer. */
const EVENTS = [
  { type: 'session', id: 'session-eval', cwd: 'C:/elsewhere/workspace' },
  { type: 'turn/start', data: { turn: 1 } },
  {
    type: 'user/message',
    data: {
      turn: 1,
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'Read README.md and summarise it' }],
    },
  },
  {
    type: 'assistant/message',
    data: {
      turn: 1,
      message: {
        content: [
          { type: 'text', text: 'Reading the README first.' },
          { type: 'tool-call', name: 'read_file', arguments: { path: 'README.md' } },
        ],
      },
      usage: { totalTokens: 120 },
    },
  },
  { type: 'tool/call', data: { turn: 1, name: 'read_file', callId: 'call-1', arguments: { path: 'README.md' } } },
  {
    type: 'tool/result',
    data: {
      turn: 1,
      message: {
        toolCallId: 'call-1',
        content: [{ type: 'text', text: '# Tzs\nThe project README body.' }],
      },
    },
  },
  {
    type: 'assistant/message',
    data: {
      turn: 1,
      message: { content: [{ type: 'text', text: 'The README explains what the project does.' }] },
    },
  },
]

beforeEach(async () => {
  scratch = scratchDirs()
  sessionLog = join(await scratch.create('eval-session'), 'session.jsonl')
  casesDir = join(await scratch.create('eval-cases'), 'cases')
  await writeFile(sessionLog, `${EVENTS.map((event) => JSON.stringify(event)).join('\n')}\n`, 'utf8')
})

afterEach(async () => {
  await scratch.cleanup()
})

/** baseline/current report pair sharing one case. */
function report(tokens: number, options: { readonly caseId?: string; readonly status?: 'pass' | 'fail' } = {}): unknown {
  return {
    cases: [
      {
        caseId: options.caseId ?? 'case-1',
        status: options.status ?? 'pass',
        toolSequence: ['read_file'],
        toolSequenceSimilarity: 1,
        tokens,
        latencyMs: 10,
      },
    ],
  }
}

describe('tzs eval export', () => {
  it('writes one redacted case per replayable turn', async () => {
    const result = await runMain(['eval', 'export', sessionLog, '--out', casesDir, '--json'])

    expect(result.code).toBe(0)
    const payload = jsonOf(result)
    expect(payload['ok']).toBe(true)
    expect(payload['cases']).toBe(1)
    const written = await readdir(casesDir)
    expect(written).toEqual(['session-eval-turn-1.eval.json'])
    const text = await readFile(join(casesDir, written[0] ?? ''), 'utf8')
    expect(text).toContain('"version": 1')
    expect(text).toContain('read_file')
    // The recorded cwd is outside the home directory, so it must be generalised away.
    expect(text).not.toContain('C:/elsewhere/workspace')
  })

  it('honours --id-prefix', async () => {
    const result = await runMain(['eval', 'export', sessionLog, '--out', casesDir, '--id-prefix', 'nightly', '--json'])

    expect(result.code).toBe(0)
    expect(await readdir(casesDir)).toEqual(['nightly-turn-1.eval.json'])
  })

  it('writes nothing when the log has no replayable turn', async () => {
    const empty = join(dirname(casesDir), 'empty.jsonl')
    await writeFile(empty, `${JSON.stringify({ type: 'session', id: 'empty' })}\n`, 'utf8')

    const result = await runMain(['eval', 'export', empty, '--out', casesDir, '--json'])

    expect(result.code).toBe(0)
    expect(jsonOf(result)['cases']).toBe(0)
  })

  it('rejects a missing --out and a missing session path', async () => {
    const noOut = await runMain(['eval', 'export', sessionLog])
    expect(noOut.code).toBe(2)
    expect(noOut.stderr).toContain('--out <dir> is required')

    const noSession = await runMain(['eval', 'export', '--out', casesDir])
    expect(noSession.code).toBe(2)
    expect(noSession.stderr).toContain('a session .jsonl path is required')
  })
})

describe('tzs eval run', () => {
  it('replays an exported case set offline and passes', async () => {
    await runMain(['eval', 'export', sessionLog, '--out', casesDir])

    const result = await runMain(['eval', 'run', casesDir, '--json'])

    expect(result.code).toBe(0)
    const payload = jsonOf(result)
    expect(payload['ok']).toBe(true)
    const cases = payload['cases'] as { caseId: string; status: string; toolSequenceSimilarity: number }[]
    expect(cases).toHaveLength(1)
    expect(cases[0]?.status).toBe('pass')
    expect(cases[0]?.toolSequenceSimilarity).toBe(1)
  })

  it('writes the report to --out', async () => {
    await runMain(['eval', 'export', sessionLog, '--out', casesDir])
    const reportPath = join(casesDir, 'report.json')

    const result = await runMain(['eval', 'run', casesDir, '--out', reportPath])

    expect(result.code).toBe(0)
    const written = JSON.parse(await readFile(reportPath, 'utf8')) as { cases: unknown[] }
    expect(written.cases).toHaveLength(1)
    expect(result.stdout).toContain('cases,')
  })

  it('rejects a missing cases directory argument', async () => {
    const result = await runMain(['eval', 'run'])

    expect(result.code).toBe(2)
    expect(result.stderr).toContain('a cases directory is required')
  })
})

describe('tzs eval diff', () => {
  let baseline: string
  let current: string

  beforeEach(async () => {
    const dir = await scratch.create('eval-reports')
    baseline = join(dir, 'baseline.json')
    current = join(dir, 'current.json')
  })

  it('passes when the reports match', async () => {
    await writeFile(baseline, JSON.stringify(report(100)))
    await writeFile(current, JSON.stringify(report(100)))

    const result = await runMain(['eval', 'diff', baseline, current, '--json'])

    expect(result.code).toBe(0)
    expect(jsonOf(result)['status']).toBe('pass')
  })

  it('fails as E30 when a case costs more tokens than the growth budget', async () => {
    await writeFile(baseline, JSON.stringify(report(100)))
    await writeFile(current, JSON.stringify(report(1_000)))

    const result = await runMain(['eval', 'diff', baseline, current, '--json'])

    expect(result.code).toBe(1)
    const payload = jsonOf(result)
    expect(payload['code']).toBe(V03_ERROR_CODES.E30)
    expect(payload['regressions']).toEqual([{ caseId: 'case-1', reason: 'token-budget' }])
  })

  it('honours --token-growth and --latency-growth', async () => {
    await writeFile(baseline, JSON.stringify(report(100)))
    await writeFile(current, JSON.stringify(report(150)))

    expect((await runMain(['eval', 'diff', baseline, current, '--json'])).code).toBe(1)
    const relaxed = await runMain(['eval', 'diff', baseline, current, '--token-growth', '1', '--json'])
    expect(relaxed.code).toBe(0)
  })

  it('prints the degradation detail on stderr', async () => {
    await writeFile(baseline, JSON.stringify(report(100)))
    await writeFile(current, JSON.stringify(report(100, { caseId: 'case-1', status: 'fail' })))

    const result = await runMain(['eval', 'diff', baseline, current])

    expect(result.code).toBe(1)
    expect(result.stderr).toContain('case-1')
    expect(result.stderr).toContain('case-failed')
  })

  it('treats a case the current report dropped as a regression', async () => {
    await writeFile(baseline, JSON.stringify(report(100)))
    await writeFile(current, JSON.stringify({ cases: [] }))

    const result = await runMain(['eval', 'diff', baseline, current, '--json'])

    expect(result.code).toBe(1)
    expect(jsonOf(result)['regressions']).toEqual([{ caseId: 'case-1', reason: 'case-failed' }])
  })

  it('rejects a file that is not an eval report', async () => {
    await writeFile(baseline, '{"nope":true}')
    await writeFile(current, JSON.stringify(report(100)))

    const result = await runMain(['eval', 'diff', baseline, current])

    expect(result.code).toBe(2)
    expect(result.stderr).toContain('expected a "cases" array')
  })

  it('rejects an unknown subcommand and a missing pair of reports', async () => {
    const unknown = await runMain(['eval', 'frobnicate'])
    expect(unknown.code).toBe(2)
    expect(unknown.stderr).toContain('unknown subcommand')

    const missing = await runMain(['eval', 'diff', baseline])
    expect(missing.code).toBe(2)
    expect(missing.stderr).toContain('a baseline and a current report are required')
  })
})
