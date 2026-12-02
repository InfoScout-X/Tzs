/**
 * 复用形态: F6 | 四问全否: Q1: `Feedback-Engineering/langfuse-js-main/packages/client/src/experiment/RunnerContext.ts` 的 `RegressionError` 只带自由文本 message, 没有冻结的 `EvalRegressionDiff`(四类 reason + E30 码)语义, 签名与错误边界不同。
 * Q2: 依赖方向合法——只从 `@tzs/contracts` 顶层取 `EvalRegressionDiff`/`V03_ERROR_CODES`, 从 `@tzs/error` 顶层取 `TzsError`。
 * Q3: 不是唯一实例——纯比较函数, 无状态。
 * Q4: 不跟随上游演化——阈值语义由 TZS-SPEC-34 的 S32.3 固定(默认 Token 膨胀 >20%), 上游改动不应漂移门禁。
 * sync-upstream: no
 *
 * Baseline-vs-current regression gate.
 *
 * Four things can regress a run: a case that used to pass now fails, a required
 * tool disappears (or the tool sequence drifts below the similarity floor), the
 * token count grows past the baseline or the case budget, or latency does. A case
 * the baseline ran and the current run no longer reports also counts as failed —
 * a shrinking suite must never read as an improvement.
 * @module @tzs/eval-harness/regression
 */

import type { EvalRegressionDiff, EvalRunReport } from '@tzs/contracts'
import { V03_ERROR_CODES } from '@tzs/contracts'
import { TzsError } from '@tzs/error'

/** Tunable thresholds for {@link compareBaseline}. */
export interface RegressionThresholds {
  /** Allowed relative token growth over baseline; `0.2` means +20%. */
  readonly tokenGrowthRatio?: number
  /** Allowed relative latency growth over baseline; `0.2` means +20%. */
  readonly latencyGrowthRatio?: number
  /** Tool-sequence similarity below which a case counts as `missing-tool`. */
  readonly minToolSequenceSimilarity?: number
}

const DEFAULT_TOKEN_GROWTH = 0.2
const DEFAULT_LATENCY_GROWTH = 0.2
const DEFAULT_MIN_SIMILARITY = 1

/** Raised by CLI callers so `eval diff` can exit non-zero. */
export class EvalRegressionError extends TzsError {
  readonly diff: Extract<EvalRegressionDiff, { status: 'fail' }>

  constructor(diff: Extract<EvalRegressionDiff, { status: 'fail' }>) {
    super(
      `eval regression: ${diff.regressions.map((entry) => `${entry.caseId}(${entry.reason})`).join(', ')}`,
      V03_ERROR_CODES.E30,
    )
    this.diff = diff
  }
}

/**
 * Compare a baseline report with a fresh run.
 *
 * Returns `{status: 'pass'}` when nothing regressed; otherwise a `fail` diff that
 * names every offending case and reason, ready to be turned into
 * {@link EvalRegressionError} by the caller.
 */
export function compareBaseline(
  baselineReport: EvalRunReport,
  currentReport: EvalRunReport,
  thresholds: RegressionThresholds = {},
): EvalRegressionDiff {
  const tokenGrowth = finiteOr(thresholds.tokenGrowthRatio, DEFAULT_TOKEN_GROWTH)
  const latencyGrowth = finiteOr(thresholds.latencyGrowthRatio, DEFAULT_LATENCY_GROWTH)
  const minSimilarity = finiteOr(thresholds.minToolSequenceSimilarity, DEFAULT_MIN_SIMILARITY)
  const baseline = new Map(baselineReport.cases.map((row) => [row.caseId, row]))
  const regressions: { caseId: string; reason: RegressionReason }[] = []

  const seen = new Set<string>()

  for (const current of currentReport.cases) {
    seen.add(current.caseId)
    const previous = baseline.get(current.caseId)
    if (previous === undefined) {
      // Brand-new case: nothing to regress against, only its own verdicts apply.
      if (current.status === 'fail') push(regressions, current.caseId, 'case-failed')
      if (current.toolSequenceSimilarity < minSimilarity) push(regressions, current.caseId, 'missing-tool')
      continue
    }
    // A case that already failed in the baseline is not a regression, only decay.
    if (current.status === 'fail' && previous.status === 'pass') {
      push(regressions, current.caseId, 'case-failed')
    }
    // Similarity that was acceptable before and is not now means the trace drifted.
    if (current.toolSequenceSimilarity < minSimilarity && previous.toolSequenceSimilarity >= minSimilarity) {
      push(regressions, current.caseId, 'missing-tool')
    }
    if (toolSequenceShrunk(previous.toolSequence, current.toolSequence)) {
      push(regressions, current.caseId, 'missing-tool')
    }
    checkBudgets(current, previous, tokenGrowth, latencyGrowth, regressions)
  }

  // A case the baseline ran and this run dropped is a failure, not a skip: a
  // shrinking suite would otherwise read as an improvement.
  for (const caseId of baseline.keys()) {
    if (!seen.has(caseId)) push(regressions, caseId, 'case-failed')
  }

  if (regressions.length === 0) return { status: 'pass' }
  return { status: 'fail', code: V03_ERROR_CODES.E30, regressions }
}

/** Build the throwable form of a failing diff. */
export function toRegressionError(diff: EvalRegressionDiff): EvalRegressionError | undefined {
  return diff.status === 'fail' ? new EvalRegressionError(diff) : undefined
}

type RegressionReason = Extract<EvalRegressionDiff, { status: 'fail' }>['regressions'][number]['reason']

function push(
  regressions: { caseId: string; reason: RegressionReason }[],
  caseId: string,
  reason: RegressionReason,
): void {
  if (regressions.some((entry) => entry.caseId === caseId && entry.reason === reason)) return
  regressions.push({ caseId, reason })
}

function checkBudgets(
  current: EvalRunReport['cases'][number],
  previous: EvalRunReport['cases'][number],
  tokenGrowth: number,
  latencyGrowth: number,
  regressions: { caseId: string; reason: RegressionReason }[],
): void {
  if (exceedsBudget(current.tokens, previous.tokens, tokenGrowth)) {
    push(regressions, current.caseId, 'token-budget')
  }
  if (exceedsBudget(current.latencyMs, previous.latencyMs, latencyGrowth)) {
    push(regressions, current.caseId, 'latency-budget')
  }
}

/**
 * True when `current` outgrew `previous` by more than `ratio`.
 *
 * A zero baseline is not a free pass: any positive growth from nothing is
 * unbounded, so it counts as exceeded. A non-finite metric fails closed — a
 * measurement bug must never read as "within budget".
 */
function exceedsBudget(current: number, previous: number, ratio: number): boolean {
  if (!Number.isFinite(current) || !Number.isFinite(previous) || !Number.isFinite(ratio)) return true
  const allowed = previous * (1 + ratio)
  // `previous * (1 + ratio)` lands an ulp off the exact threshold, so a run
  // sitting exactly on the boundary must not be rounded into a violation.
  return current - allowed > Math.abs(allowed) * 1e-9
}

function finiteOr(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) ? value : fallback
}

/** True when the current run lost a tool the baseline exercised. */
function toolSequenceShrunk(previous: readonly string[], current: readonly string[]): boolean {
  for (const tool of new Set(previous)) {
    const before = previous.filter((name) => name === tool).length
    const after = current.filter((name) => name === tool).length
    if (after < before) return true
  }
  return false
}
