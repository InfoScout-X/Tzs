/**
 * 复用形态: F6 | 四问全否：Q1 仓内无同构实现（delivery-history 只记已确认投递，不含运行终态、跳过原因与错误） / Q2 只依赖本包类型，方向合法 / Q3 纯函数与常量，无需唯一实例 / Q4 无仓外上游可跟随
 *
 * Durable run ledger: identity, retention, restart closure, and pagination.
 *
 * A run accounts for one logical attempt at one occurrence. Its identity is the idempotency
 * key (`schedule-run:<scheduleId>:<scheduledInstant>` for a timed occurrence, the caller's
 * request for run-now), so a retry or a second window cannot create a second run for the same
 * instant — it reuses the row and bumps `attempts`.
 * @module @tzs/schedule/runs
 */
import type { ScheduleId, ScheduleRunRecord, ScheduleRunsRequest, ScheduleRunsResult } from './types.ts'

/** Runs retained per task; the oldest are dropped, never rewritten. */
export const DEFAULT_RUN_HISTORY_RECORDS = 200

/** Page size of a run query that states none. */
export const DEFAULT_RUNS_PAGE = 50

/** Largest run page. */
export const MAX_RUNS_PAGE = 100

/** Longest stored failure message; the diagnostic tail beyond this is dropped. */
export const MAX_RUN_ERROR_MESSAGE = 200

/**
 * Idempotency key of one timed occurrence.
 * @param scheduleId - Owning task.
 * @param scheduledInstant - Canonical UTC occurrence the run accounts for.
 * @returns The stable key shared by every attempt at that occurrence.
 */
export function scheduledRunKey(scheduleId: ScheduleId, scheduledInstant: string): string {
  return `schedule-run:${scheduleId}:${scheduledInstant}`
}

/**
 * Idempotency key of one manual request; a caller that omits a request id gets a unique run.
 * @param scheduleId - Owning task.
 * @param clientRequestId - Caller-generated request identity.
 * @returns The stable key shared by repeated calls with that request id.
 */
export function runNowRequestKey(scheduleId: ScheduleId, clientRequestId: string): string {
  return `run-now:${scheduleId}:${clientRequestId}`
}

/**
 * Bound a failure message for durable storage.
 * @param message - Raw failure text.
 * @returns The tail-preserving excerpt stored with the run.
 */
export function boundedRunError(message: string): string {
  const trimmed = message.trim()
  return trimmed.length <= MAX_RUN_ERROR_MESSAGE ? trimmed : `…${trimmed.slice(trimmed.length - MAX_RUN_ERROR_MESSAGE + 1)}`
}

/**
 * Find the run already accounting for a key.
 * @param runs - Runs of one task, in any order.
 * @param requestKey - Idempotency key.
 * @returns The existing run, or undefined when the key is new.
 */
export function findRun(runs: Iterable<ScheduleRunRecord>, requestKey: string): ScheduleRunRecord | undefined {
  for (const run of runs) if (run.requestKey === requestKey) return run
  return undefined
}

/**
 * Apply the per-task retention cap to a run list.
 * @param runs - Every retained run of one task.
 * @param cap - Runs to keep; the newest by admission time survive.
 * @returns The kept runs, and whether anything was dropped.
 */
export function retainedRuns(
  runs: readonly ScheduleRunRecord[],
  cap: number = DEFAULT_RUN_HISTORY_RECORDS,
): { readonly kept: ScheduleRunRecord[]; readonly pruned: boolean } {
  if (runs.length <= cap) return { kept: [...runs], pruned: false }
  const kept = [...runs]
    .sort((left, right) => left.queuedAt.localeCompare(right.queuedAt) || left.runId.localeCompare(right.runId))
    .slice(runs.length - cap)
  return { kept, pruned: true }
}

/**
 * Close runs a Host restart interrupted.
 *
 * A restored `queued`/`running` row proves the previous process stopped mid-delivery; the
 * occurrence it owned is treated as missed rather than replayed.
 * @param runs - Runs of one task.
 * @param at - Canonical UTC restart time.
 * @returns Runs needing a state write; terminal runs are omitted.
 */
export function interruptedRuns(runs: readonly ScheduleRunRecord[], at: string): ScheduleRunRecord[] {
  return runs
    .filter(run => run.state === 'queued' || run.state === 'running')
    .map(run => ({
      ...run,
      state: 'failed' as const,
      endedAt: at,
      errorCode: 'HOST_RESTART',
      errorMessage: 'The Host stopped before this run reached a terminal state.',
    }))
}

/**
 * Read one newest-first page of run attempts.
 * @param runs - Every retained run of the selected task.
 * @param request - Validated task identity, page size, and exclusive cursor.
 * @param cap - Retention cap mirrored into the page metadata.
 * @returns The page, or a cursor that names no retained run.
 */
export function runsPage(
  runs: readonly ScheduleRunRecord[],
  request: ScheduleRunsRequest,
  cap: number = DEFAULT_RUN_HISTORY_RECORDS,
): ScheduleRunsResult {
  const limit = request.limit ?? DEFAULT_RUNS_PAGE
  const ordered = [...runs].sort((left, right) =>
    right.queuedAt.localeCompare(left.queuedAt) || right.runId.localeCompare(left.runId))
  const start = request.cursor === undefined
    ? 0
    : ordered.findIndex(run => run.runId === request.cursor) + 1
  if (start === 0 && request.cursor !== undefined) return { id: request.id, code: 'run_cursor_not_found' }
  const page = ordered.slice(start, start + limit)
  const oldest = page.at(-1)
  return {
    id: request.id,
    runs: page,
    earlierRunsPruned: runs.length >= cap,
    retentionRecords: cap,
    ...(oldest !== undefined && start + limit < ordered.length ? { nextCursor: oldest.runId } : {}),
  }
}

/**
 * Validate one run query's page size.
 * @param limit - Requested page size; omission uses the default.
 * @returns The effective page size.
 * @throws RangeError when the value is not an integer from 1 through {@link MAX_RUNS_PAGE}.
 */
export function runsPageLimit(limit: number | undefined): number {
  const value = limit ?? DEFAULT_RUNS_PAGE
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_RUNS_PAGE) {
    throw new RangeError(`Run history limit must be an integer from 1 through ${MAX_RUNS_PAGE}.`)
  }
  return value
}
