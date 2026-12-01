/**
 * M6 Evaluation — deterministic golden-dataset evaluator comparing a baseline and a
 * candidate `ContextBuildConfig` across recall, precision, F1, budget utilization, and
 * drop-reason distribution (`09 §2`).
 * @module @tzs/context-forge/evaluation
 */

import type { TokenCalibrator } from './calibration.ts'
import { buildContext, type ContextBuildConfig } from './pipeline.ts'
import {
  ContextForgeError,
  DROP_REASONS,
  type ContextCandidate,
  type DropReason,
} from './types.ts'

/** One deterministic test case in a golden evaluation dataset. */
export interface GoldenCase {
  /** Stable identifier for the case. */
  readonly caseId: string
  /** Optional English description of what the case verifies. */
  readonly description?: string
  /** Optional session ID used during evaluation; defaults to `eval-<caseId>`. */
  readonly sessionId?: string
  /** Candidate pool presented to the context builder. */
  readonly candidates: readonly ContextCandidate[]
  /** Ground-truth candidate IDs expected to be selected. */
  readonly expectedSelectedIds: readonly string[]
  /** Optional pinned reference clock (epoch ms) for deterministic recency scoring. */
  readonly nowMs?: number
}

/** Per-case evaluation metrics for one strategy. */
export interface StrategyCaseMetrics {
  readonly caseId: string
  readonly selectedIds: readonly string[]
  readonly expectedSelectedIds: readonly string[]
  readonly truePositives: number
  readonly falsePositives: number
  readonly falseNegatives: number
  readonly recall: number
  readonly precision: number
  readonly f1: number
  readonly budgetUtilization: number
  readonly totalTokens: number
  readonly totalBudget: number
  readonly dropReasons: Readonly<Record<DropReason, number>>
}

/** Aggregate evaluation summary for one strategy across a golden dataset. */
export interface StrategySummary {
  readonly name: string
  readonly caseCount: number
  readonly meanRecall: number
  readonly meanPrecision: number
  readonly meanF1: number
  readonly meanBudgetUtilization: number
  readonly dropReasonTotals: Readonly<Record<DropReason, number>>
  readonly cases: readonly StrategyCaseMetrics[]
}

/** Candidate-minus-baseline metric deltas. */
export interface StrategyDiff {
  readonly recallDelta: number
  readonly precisionDelta: number
  readonly f1Delta: number
  readonly budgetUtilizationDelta: number
  readonly dropReasonDeltas: Readonly<Record<DropReason, number>>
}

/** Per-case comparison between baseline and candidate strategies. */
export interface CaseComparison {
  readonly caseId: string
  readonly baseline: StrategyCaseMetrics
  readonly candidate: StrategyCaseMetrics
  /** Candidate IDs selected by candidate strategy that baseline did not select. */
  readonly addedIds: readonly string[]
  /** Candidate IDs selected by baseline that candidate strategy dropped. */
  readonly removedIds: readonly string[]
  readonly recallDelta: number
  readonly precisionDelta: number
  readonly budgetUtilizationDelta: number
}

/** Full before/after comparison report produced by {@link compareStrategies}. */
export interface EvaluationReport {
  readonly baseline: StrategySummary
  readonly candidate: StrategySummary
  readonly diff: StrategyDiff
  readonly caseComparisons: readonly CaseComparison[]
}

/** Named strategy configuration paired for comparison. */
export interface NamedStrategy {
  readonly name: string
  readonly config: ContextBuildConfig
}

/** Input to {@link compareStrategies}. */
export interface CompareStrategiesInput {
  readonly baseline: NamedStrategy
  readonly candidate: NamedStrategy
  readonly dataset: readonly GoldenCase[]
  /** Optional shared M7 calibrator applied identically to both strategies. */
  readonly calibrator?: TokenCalibrator
}

/** Options for evaluating a single strategy with {@link evaluateStrategy}. */
export interface EvaluateStrategyOptions {
  /** Optional M7 calibrator used for all cases in the evaluation run. */
  readonly calibrator?: TokenCalibrator
}

const DETERMINISTIC_EVAL_AT = '2026-01-01T00:00:00.000Z'

function emptyDropCounts(): Record<DropReason, number> {
  return {
    'budget-exceeded': 0,
    duplicate: 0,
    'low-score': 0,
    invalid: 0,
  }
}

function validateDataset(dataset: readonly GoldenCase[]): void {
  const seen = new Set<string>()
  for (const item of dataset) {
    if (typeof item.caseId !== 'string' || item.caseId.trim().length === 0) {
      throw new ContextForgeError('Each golden case must have a non-empty caseId.', 'INVALID_CONFIG')
    }
    if (seen.has(item.caseId)) {
      throw new ContextForgeError(`Duplicate golden caseId "${item.caseId}" in dataset.`, 'INVALID_CONFIG')
    }
    seen.add(item.caseId)
  }
}

/**
 * Evaluate a single {@link ContextBuildConfig} deterministically against a golden dataset.
 * @param name - Human-readable strategy label.
 * @param config - Context build configuration under test.
 * @param dataset - Golden cases with ground-truth expected selections.
 * @param options - Optional shared M7 calibrator.
 * @returns Macro-averaged summary and per-case metrics.
 */
export function evaluateStrategy(
  name: string,
  config: ContextBuildConfig,
  dataset: readonly GoldenCase[],
  options: EvaluateStrategyOptions = {},
): StrategySummary {
  if (name.trim().length === 0) {
    throw new ContextForgeError('Strategy name must be a non-empty string.', 'INVALID_CONFIG')
  }
  validateDataset(dataset)

  const dropReasonTotals = emptyDropCounts()
  const cases: StrategyCaseMetrics[] = []

  let sumRecall = 0
  let sumPrecision = 0
  let sumF1 = 0
  let sumUtilization = 0

  for (const goldenCase of dataset) {
    const result = buildContext({
      buildId: `${name}:${goldenCase.caseId}`,
      sessionId: goldenCase.sessionId ?? `eval-${goldenCase.caseId}`,
      at: DETERMINISTIC_EVAL_AT,
      candidates: goldenCase.candidates,
      config,
      ...(options.calibrator !== undefined ? { calibrator: options.calibrator } : {}),
      ...(goldenCase.nowMs !== undefined ? { nowMs: goldenCase.nowMs } : {}),
    })

    const selectedIds = result.ledgerEntry.selectedIds
    const selectedSet = new Set(selectedIds)
    const expectedSet = new Set(goldenCase.expectedSelectedIds)

    let truePositives = 0
    for (const id of selectedSet) {
      if (expectedSet.has(id)) truePositives += 1
    }
    const falsePositives = selectedSet.size - truePositives
    const falseNegatives = expectedSet.size - truePositives

    let recall: number
    let precision: number
    if (expectedSet.size === 0 && selectedSet.size === 0) {
      recall = 1
      precision = 1
    } else if (expectedSet.size === 0) {
      recall = 1
      precision = 0
    } else if (selectedSet.size === 0) {
      recall = 0
      precision = 0
    } else {
      recall = truePositives / expectedSet.size
      precision = truePositives / selectedSet.size
    }

    const f1 = precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0
    const budgetUtilization = config.totalBudget > 0 ? result.totalTokens / config.totalBudget : 0

    const caseDrops = emptyDropCounts()
    for (const dropped of result.dropped) {
      caseDrops[dropped.reason] += 1
      dropReasonTotals[dropped.reason] += 1
    }

    sumRecall += recall
    sumPrecision += precision
    sumF1 += f1
    sumUtilization += budgetUtilization

    cases.push({
      caseId: goldenCase.caseId,
      selectedIds,
      expectedSelectedIds: [...goldenCase.expectedSelectedIds],
      truePositives,
      falsePositives,
      falseNegatives,
      recall,
      precision,
      f1,
      budgetUtilization,
      totalTokens: result.totalTokens,
      totalBudget: config.totalBudget,
      dropReasons: caseDrops,
    })
  }

  const caseCount = cases.length
  return {
    name,
    caseCount,
    meanRecall: caseCount > 0 ? sumRecall / caseCount : 0,
    meanPrecision: caseCount > 0 ? sumPrecision / caseCount : 0,
    meanF1: caseCount > 0 ? sumF1 / caseCount : 0,
    meanBudgetUtilization: caseCount > 0 ? sumUtilization / caseCount : 0,
    dropReasonTotals,
    cases,
  }
}

/**
 * Compare a baseline strategy against a candidate strategy over the same golden dataset,
 * returning aggregate metric deltas (`candidate - baseline`), drop-reason distribution deltas,
 * and per-case selection diffs.
 * @param input - Baseline strategy, candidate strategy, golden dataset, and optional calibrator.
 * @returns Deterministic {@link EvaluationReport}.
 */
export function compareStrategies(input: CompareStrategiesInput): EvaluationReport {
  const evalOptions: EvaluateStrategyOptions = input.calibrator !== undefined
    ? { calibrator: input.calibrator }
    : {}

  const baseline = evaluateStrategy(input.baseline.name, input.baseline.config, input.dataset, evalOptions)
  const candidate = evaluateStrategy(input.candidate.name, input.candidate.config, input.dataset, evalOptions)

  const dropReasonDeltas = emptyDropCounts()
  for (const reason of DROP_REASONS) {
    dropReasonDeltas[reason] = candidate.dropReasonTotals[reason] - baseline.dropReasonTotals[reason]
  }

  const caseComparisons: CaseComparison[] = baseline.cases.map((baseCase, index) => {
    const candCase = candidate.cases[index]!
    const baseSet = new Set(baseCase.selectedIds)
    const candSet = new Set(candCase.selectedIds)
    const addedIds = candCase.selectedIds.filter(id => !baseSet.has(id))
    const removedIds = baseCase.selectedIds.filter(id => !candSet.has(id))
    return {
      caseId: baseCase.caseId,
      baseline: baseCase,
      candidate: candCase,
      addedIds,
      removedIds,
      recallDelta: candCase.recall - baseCase.recall,
      precisionDelta: candCase.precision - baseCase.precision,
      budgetUtilizationDelta: candCase.budgetUtilization - baseCase.budgetUtilization,
    }
  })

  return {
    baseline,
    candidate,
    diff: {
      recallDelta: candidate.meanRecall - baseline.meanRecall,
      precisionDelta: candidate.meanPrecision - baseline.meanPrecision,
      f1Delta: candidate.meanF1 - baseline.meanF1,
      budgetUtilizationDelta: candidate.meanBudgetUtilization - baseline.meanBudgetUtilization,
      dropReasonDeltas,
    },
    caseComparisons,
  }
}
