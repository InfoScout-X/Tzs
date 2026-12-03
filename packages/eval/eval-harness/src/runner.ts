/**
 * 复用形态: F6 | 四问全否: Q1: `Feedback-Engineering/langfuse-js-main/packages/client/src/experiment/ExperimentManager.ts` 的 `run({data, task, evaluators, runEvaluators, maxConcurrency})` 跑的是真实 SDK 实验, 而这里必须零外网、按 `(toolName, argsHash)` 查表回放并输出冻结的 `EvalRunReport`, 签名与错误语义不同。
 * Q2: 依赖方向合法——只取 `@tzs/contracts` 顶层类型与 `@tzs/error` 的错误基类, 不反向引用 agent/session 层。
 * Q3: 不是唯一实例——每次 `runSuite` 建自己的临时工作区与查表, 无全局单例。
 * Q4: 不跟随上游演化——上游 `maxConcurrency`/`LangfuseClient` 注入与本仓离线回放契约无关。
 * sync-upstream: no
 *
 * Offline replay of recorded eval cases.
 *
 * No provider, no network, no ambient filesystem: a case carries its own mock LLM
 * steps and its own `(tool, argsHash) -> output` table, so a run is a pure function
 * of the case. Each run happens inside a throwaway directory that is removed on the
 * way out, including when a case throws.
 * @module @tzs/eval-harness/runner
 */

import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { EvalCaseV1, EvalJsonValue, EvalRunReport } from '@tzs/contracts'
import { asRecord, readArray, readString } from './json.ts'
import { canonicalArgsHash } from './canonical.ts'
import { estimateSequenceTokens } from './tokens.ts'

/** What a scorer sees about one finished case. */
export interface EvalScoreContext {
  readonly case: EvalCaseV1
  readonly toolSequence: readonly string[]
  readonly toolSequenceSimilarity: number
  readonly tokens: number
  readonly latencyMs: number
  /** Text the mock model produced in its last step. */
  readonly finalText: string
}

/** One scorer verdict. */
export interface EvalScore {
  readonly name: string
  readonly value: number
  readonly passed: boolean
  readonly detail?: string
}

/** Pluggable scoring hook, run after the built-in checks. */
export interface EvalScorer {
  readonly name: string
  score(context: EvalScoreContext): EvalScore | Promise<EvalScore>
}

/** Per-case outcome, richer than the serialisable report row. */
export interface EvalCaseOutcome {
  readonly caseId: string
  readonly status: 'pass' | 'fail'
  readonly toolSequence: readonly string[]
  readonly toolSequenceSimilarity: number
  readonly tokens: number
  readonly latencyMs: number
  /** Why the case failed; empty on pass. */
  readonly failures: readonly string[]
  readonly scorerResults: readonly EvalScore[]
  readonly finalText: string
}

/** Runner configuration. All fields optional; cases may also come from a directory. */
export interface EvalHarnessOptions {
  /** Directory of `*.eval.json` cases. Ignored when `cases` is given. */
  readonly casesDir?: string
  /** In-memory cases, used instead of `casesDir` when present. */
  readonly cases?: readonly EvalCaseV1[]
  readonly scorers?: readonly EvalScorer[]
  /** Millisecond clock; defaults to `Date.now`. Tests pass a fake to keep timings stable. */
  readonly clock?: () => number
  /** Parent directory for the throwaway workspace; defaults to the OS temp directory. */
  readonly workspaceRoot?: string
  /**
   * Mock tool executor. Defaults to the case's own `(toolName, argsHash)` fixture
   * table; override it to simulate a tool that now behaves differently, which is
   * how a real sequence-drift regression is exercised.
   *
   * Return `undefined` to record the call as a missing fixture.
   */
  readonly executeTool?: ToolExecutor
}

/** Hook that stands in for the real tool layer during replay. */
export type ToolExecutor = (
  call: { readonly name: string; readonly argsHash: string },
  context: { readonly case: EvalCaseV1; readonly step: number },
) => EvalJsonValue | undefined

/** Report plus per-case detail. */
export interface EvalSuiteResult {
  readonly report: EvalRunReport
  readonly outcomes: readonly EvalCaseOutcome[]
  /** Directory the run used; already deleted unless `keepWorkspace` was set. */
  readonly workspace: string
}

const CASE_FILE_SUFFIX = '.eval.json'

/**
 * Replays eval cases fully offline and reports per-case metrics.
 *
 * ```ts
 * const runner = new EvalHarnessRunner({ cases })
 * const report = await runner.runSuite()
 * ```
 */
export class EvalHarnessRunner {
  readonly #options: EvalHarnessOptions

  constructor(options: EvalHarnessOptions = {}) {
    this.#options = options
  }

  /** Run every case and return only the serialisable report. */
  async runSuite(casesDir?: string): Promise<EvalRunReport> {
    const result = await this.runSuiteDetailed(casesDir)
    return result.report
  }

  /** Run every case, keeping failures and scorer detail for the caller. */
  async runSuiteDetailed(casesDir?: string): Promise<EvalSuiteResult> {
    const cases = casesDir === undefined ? await this.loadCases() : await this.loadCasesFrom(casesDir)
    const root = this.#options.workspaceRoot ?? tmpdir()
    await mkdir(root, { recursive: true })
    const workspace = await mkdtemp(join(root, 'tzs-eval-'))
    try {
      const outcomes: EvalCaseOutcome[] = []
      for (const evalCase of cases) {
        outcomes.push(await this.runCase(evalCase, workspace))
      }
      return {
        report: { cases: outcomes.map(toReportRow) },
        outcomes,
        workspace,
      }
    } finally {
      await rm(workspace, { recursive: true, force: true })
    }
  }

  /** Load `*.eval.json` files from `casesDir`, or return the in-memory cases. */
  async loadCases(casesDir?: string): Promise<readonly EvalCaseV1[]> {
    if (casesDir === undefined && this.#options.cases !== undefined) return this.#options.cases
    const dir = casesDir ?? this.#options.casesDir
    if (dir === undefined) return []
    return this.loadCasesFrom(dir)
  }

  private async loadCasesFrom(dir: string): Promise<readonly EvalCaseV1[]> {
    const names = (await readdir(dir)).filter((name) => name.endsWith(CASE_FILE_SUFFIX)).sort()
    const loaded: EvalCaseV1[] = []
    for (const name of names) {
      const text = await readFile(join(dir, name), 'utf8')
      loaded.push(parseEvalCase(JSON.parse(text) as unknown, name))
    }
    return loaded
  }

  private async runCase(evalCase: EvalCaseV1, workspace: string): Promise<EvalCaseOutcome> {
    const clock = this.#options.clock ?? Date.now
    const caseDir = join(workspace, sanitizeSegment(evalCase.id))
    await mkdir(caseDir, { recursive: true })

    const execute = this.#options.executeTool ?? fixtureExecutor(evalCase)
    // Similarity is measured against what the recording required, not against the
    // mock steps themselves — self-comparison is always a perfect 1.0.
    const targetSequence = [...evalCase.expectedTools]
    const toolSequence: string[] = []
    const failures: string[] = []
    let finalText = ''
    let stepsUsed = 0
    let budgetExceeded = false
    const started = clock()

    for (const step of evalCase.llmResponses) {
      if (stepsUsed >= evalCase.maxSteps) {
        budgetExceeded = true
        break
      }
      stepsUsed += 1
      const decoded = decodeStep(step)
      // A trailing tool-only step carries `text: ''`; letting that overwrite the
      // answer would erase `finalText` and fail every assertion on the way out.
      if (decoded.text !== undefined && decoded.text.length > 0) finalText = decoded.text
      if (decoded.toolCalls.length === 0) continue
      for (const call of decoded.toolCalls) {
        toolSequence.push(call.name)
        const output = execute(call, { case: evalCase, step: stepsUsed })
        await writeFile(
          join(caseDir, `step-${stepsUsed}-${sanitizeSegment(call.name)}.json`),
          JSON.stringify({ tool: call.name, argsHash: call.argsHash, output: output ?? null }),
          'utf8',
        )
        if (output === undefined) failures.push(`missing-fixture:${call.name}`)
      }
    }
    if (budgetExceeded) failures.push('max-steps-exceeded')

    const latencyMs = Math.max(0, clock() - started)
    // Same formula the extractor used to write `maxTokens`: prompt plus every step.
    const tokens = estimateSequenceTokens([
      evalCase.prompt,
      ...evalCase.llmResponses.map((step) => decodeStep(step).text ?? ''),
    ])

    for (const tool of evalCase.expectedTools) {
      if (!toolSequence.includes(tool)) failures.push(`missing-tool:${tool}`)
    }
    for (const assertion of evalCase.finalAssertions) {
      if (!matchesAssertion(finalText, assertion)) failures.push('assertion-failed')
    }
    if (evalCase.maxTokens !== undefined && tokens > evalCase.maxTokens) failures.push('token-budget')
    if (evalCase.maxLatencyMs !== undefined && latencyMs > evalCase.maxLatencyMs) {
      failures.push('latency-budget')
    }

    const similarity = sequenceSimilarity(toolSequence, targetSequence)
    const scorerResults: EvalScore[] = []
    for (const scorer of this.#options.scorers ?? []) {
      const verdict = await scorer.score({
        case: evalCase,
        toolSequence,
        toolSequenceSimilarity: similarity,
        tokens,
        latencyMs,
        finalText,
      })
      scorerResults.push(verdict)
      if (!verdict.passed) failures.push(`scorer:${verdict.name}`)
    }

    return {
      caseId: evalCase.id,
      status: failures.length === 0 ? 'pass' : 'fail',
      toolSequence,
      toolSequenceSimilarity: similarity,
      tokens,
      latencyMs,
      failures,
      scorerResults,
      finalText,
    }
  }
}

function toReportRow(outcome: EvalCaseOutcome): EvalRunReport['cases'][number] {
  return {
    caseId: outcome.caseId,
    status: outcome.status,
    toolSequence: outcome.toolSequence,
    toolSequenceSimilarity: outcome.toolSequenceSimilarity,
    tokens: outcome.tokens,
    latencyMs: outcome.latencyMs,
  }
}

/** Reject segments that would climb out of the workspace. */
function sanitizeSegment(text: string): string {
  const cleaned = text.replace(/[^A-Za-z0-9._-]+/gu, '_').slice(0, 64)
  // `.` and `..` survive the character filter and would escape the temp directory.
  if (cleaned.length === 0 || /^\.+$/u.test(cleaned)) return 'case'
  return cleaned
}

function toolKey(name: string, argsHash: string): string {
  return `${name}\u0000${argsHash}`
}

/** Default mock tool: look the call up in the case's own recorded fixtures. */
function fixtureExecutor(evalCase: EvalCaseV1): ToolExecutor {
  const table = buildToolTable(evalCase)
  return (call) => table.get(toolKey(call.name, call.argsHash))
}

function buildToolTable(evalCase: EvalCaseV1): Map<string, EvalJsonValue> {
  const table = new Map<string, EvalJsonValue>()
  for (const fixture of evalCase.toolFixtures) {
    const key = toolKey(fixture.toolName, fixture.argsHash)
    if (!table.has(key)) table.set(key, fixture.output)
  }
  return table
}

interface DecodedStep {
  readonly text?: string
  readonly toolCalls: readonly { readonly name: string; readonly argsHash: string }[]
}

/**
 * Read one mock model step. Accepts the plain string form (final answer) and the
 * recorded object form `{text, toolCalls: [{name, argsHash}]}`; arguments may also
 * arrive raw and get hashed here.
 */
function decodeStep(step: EvalJsonValue): DecodedStep {
  if (typeof step === 'string') return { text: step, toolCalls: [] }
  const record = asRecord(step)
  if (record === undefined) return { toolCalls: [] }
  const text = readString(record['text'])
  const toolCalls: { name: string; argsHash: string }[] = []
  for (const raw of readArray(record['toolCalls'])) {
    const call = asRecord(raw)
    if (call === undefined) continue
    const name = readString(call['name'])
    if (name === undefined) continue
    const hash = readString(call['argsHash']) ?? canonicalArgsHash(call['arguments'])
    toolCalls.push({ name, argsHash: hash })
  }
  return text === undefined ? { toolCalls } : { text, toolCalls }
}

/**
 * Assertion check. An assertion with neither `contains` nor `regex` cannot be
 * satisfied by any output, so it fails rather than silently passing.
 */
function matchesAssertion(
  text: string,
  assertion: { readonly contains?: string; readonly regex?: string },
): boolean {
  if (typeof assertion.contains === 'string') return text.includes(assertion.contains)
  if (typeof assertion.regex === 'string') {
    try {
      return new RegExp(assertion.regex, 'u').test(text)
    } catch {
      return false
    }
  }
  return false
}

/** Normalised longest-common-subsequence ratio over tool names. */
export function sequenceSimilarity(actual: readonly string[], expected: readonly string[]): number {
  if (actual.length === 0 && expected.length === 0) return 1
  if (actual.length === 0 || expected.length === 0) return 0
  const table: number[][] = Array.from({ length: actual.length + 1 }, () =>
    Array.from({ length: expected.length + 1 }, () => 0),
  )
  for (let i = 1; i <= actual.length; i += 1) {
    for (let j = 1; j <= expected.length; j += 1) {
      const row = table[i]
      const previous = table[i - 1]
      if (row === undefined || previous === undefined) continue
      row[j] =
        actual[i - 1] === expected[j - 1]
          ? (previous[j - 1] ?? 0) + 1
          : Math.max(previous[j] ?? 0, row[j - 1] ?? 0)
    }
  }
  const lcs = table[actual.length]?.[expected.length] ?? 0
  return lcs / Math.max(actual.length, expected.length)
}

/** Validate the frozen case shape read from disk. */
export function parseEvalCase(value: unknown, source = 'eval case'): EvalCaseV1 {
  const record = asRecord(value)
  if (record === undefined) throw new Error(`${source}: expected an object`)
  if (record['version'] !== 1) throw new Error(`${source}: unsupported version`)
  const id = readString(record['id'])
  const prompt = readString(record['prompt'])
  const maxSteps = record['maxSteps']
  if (id === undefined || prompt === undefined) throw new Error(`${source}: missing id or prompt`)
  if (typeof maxSteps !== 'number' || !Number.isFinite(maxSteps) || maxSteps < 1) {
    throw new Error(`${source}: invalid maxSteps`)
  }
  for (const field of ['toolFixtures', 'llmResponses', 'expectedTools', 'finalAssertions'] as const) {
    if (!Array.isArray(record[field])) throw new Error(`${source}: ${field} must be an array`)
  }
  return value as EvalCaseV1
}
