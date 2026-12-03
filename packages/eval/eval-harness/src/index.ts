/**
 * Offline eval harness: record a Session v4 trace into a committable case, replay
 * it with no network, and gate the run against a baseline.
 *
 * ```ts
 * const cases = extractEvalCaseFromSession(jsonlText)
 * const report = await new EvalHarnessRunner({ cases }).runSuite()
 * const diff = compareBaseline(baseline, report)
 * ```
 * @module @tzs/eval-harness
 */

export const VERSION = '0.0.0'

export type { EvalCaseV1, EvalJsonValue, EvalRegressionDiff, EvalRunReport } from '@tzs/contracts'

export { canonicalArgsHash, canonicalize } from './canonical.ts'
export {
  extractEvalCaseFromSession,
  type ExtractEvalCaseOptions,
  type EvalRedactionTargets,
} from './extract.ts'
export {
  generalizeText,
  redactEvalValue,
  resolveRedactionTargets,
  USER_HOME_PLACEHOLDER,
  USER_NAME_PLACEHOLDER,
  WORKSPACE_PLACEHOLDER,
  type ResolvedRedactionTargets,
} from './redact.ts'
export {
  EvalHarnessRunner,
  parseEvalCase,
  sequenceSimilarity,
  type EvalCaseOutcome,
  type EvalHarnessOptions,
  type EvalScore,
  type EvalScoreContext,
  type EvalScorer,
  type EvalSuiteResult,
  type ToolExecutor,
} from './runner.ts'
export {
  compareBaseline,
  EvalRegressionError,
  toRegressionError,
  type RegressionThresholds,
} from './regression.ts'
export { CHARS_PER_TOKEN, estimateSequenceTokens, estimateTokens } from './tokens.ts'
