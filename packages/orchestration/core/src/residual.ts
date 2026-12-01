/**
 * Residuals: what is still there after a stop (`§8.5`, `§11.5`).
 *
 * `§8.5` is explicit that `stopped: true` means the intent was accepted and fenced, *not* that
 * the work is verified gone. The reaping pass is what closes that gap, and it can end three
 * ways for each resource: it is done, it refused to die, or it is still going after the window.
 * The last two are residuals, and they exist so the stop path never has to lie: a ticket that
 * says "stopped" while a worker is still writing files is a bug reported as success.
 *
 * A residual is closed by evidence, not by timeout — the same reason `§11.5` says a rejected
 * kill gets recorded rather than retried forever.
 */
import { randomUUID } from 'node:crypto'
import type { ResidualRecordValue } from '@tzs/contracts'
import { THRESHOLDS } from './limits.ts'

/** A residual row, exactly as `ResidualRecord` stores it. */
export type Residual = ResidualRecordValue

/** What the reaper learned about one resource. */
export interface ReapOutcome {
  readonly resourceRef: string
  /**
   * - `gone`: verified absent.
   * - `refused`: the kill was rejected outright.
   * - `running`: the deadline passed and it was still alive.
   * - `unreachable`: the reaper could not tell (a dead socket is not a dead process).
   */
  readonly state: 'gone' | 'refused' | 'running' | 'unreachable'
  /** What the reaper saw, verbatim — evidence, not a paraphrase. */
  readonly observedState: string
}

/**
 * Turn a reaping pass into the residuals it leaves behind.
 *
 * `gone` produces nothing. The other three become residuals because each of them is a reason
 * the ticket's stop is not yet a fact, and the difference between them is what a person would
 * do next: `refused` needs a stronger signal, `running` needs waiting or a hard kill,
 * `unreachable` needs somebody to look.
 *
 * The outcomes are kept in the order they were given, with one residual per resource: two
 * residuals for the same job would let the panel count one problem twice.
 */
export function residualsFrom(outcomes: readonly ReapOutcome[], at: string): Residual[] {
  const seen = new Set<string>()
  const residuals: Residual[] = []
  for (const outcome of outcomes) {
    if (outcome.state === 'gone') continue
    if (seen.has(outcome.resourceRef)) continue
    seen.add(outcome.resourceRef)
    residuals.push({
      id: randomUUID(),
      kind: kindOf(outcome.state),
      resourceRef: outcome.resourceRef,
      observedState: outcome.observedState,
      recordedAt: at,
    })
  }
  return residuals
}

function kindOf(state: Exclude<ReapOutcome['state'], 'gone'>): Residual['kind'] {
  switch (state) {
    case 'refused':
      return 'kill-refused'
    case 'running':
      return 'still-running'
    case 'unreachable':
      return 'unreachable'
  }
}

/**
 * Whether a stop may be reported as converged.
 *
 * Only when the reaper accounted for every resource. This is the function that keeps the stop
 * path honest: `§8.5`'s response may say `stopped` as soon as the intent is recorded, but
 * anything that claims the work is *over* has to ask this first.
 */
export function converged(residuals: readonly Residual[]): boolean {
  return residuals.length === 0
}

/**
 * The `§9.4` stop window, re-exported so a reaper does not reach into the threshold table.
 *
 * It is a deadline, not a timeout on the kill call itself: a job that takes nine seconds to die
 * inside a ten second window is still a clean stop.
 */
export const STOP_WINDOW_MS = THRESHOLDS.stopTimeoutMs
