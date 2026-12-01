/**
 * The durable side-effect queue (`§10.6`, `§9.3` step 2).
 *
 * An effect row is a *request*: "when you can, do this again". That framing decides three
 * things here.
 *
 * The claim and the outcome are two separate transactions. The handler talks to the outside
 * world — spawning a worker, sending a message — and holding a SQLite write transaction across
 * that would keep the single-writer lock for the whole duration of someone else's network
 * call. So a claim commits `running`, the handler runs outside any transaction, and the result
 * is recorded afterwards in its own transaction.
 *
 * A crash between those two leaves a row in `running` with nobody running it. On the next
 * boot the host calls {@link EffectQueue.reclaimStale}, which puts those rows back on the
 * queue: the effect may therefore run twice, and every handler has to be written knowing that.
 *
 * Cancelling a row that never started deletes it. The machine in `machines.ts` has no edge out
 * of `pending` into `cancelled`, and it is right not to: a row that never ran is not a fact
 * about the world, it is a request that is no longer wanted. Deleting it says exactly that,
 * while inventing a transition would put a `cancelled` row in the log for work that never
 * happened.
 */
import type { EffectKind, EffectState, Store } from '@tzs/orchestration-store'
import { EffectRecord, valueColumn, type EffectRecordValue } from '@tzs/contracts'
import { effectAvailableAt } from './backoff.ts'
import { EFFECT, assertTransition } from './machines.ts'

/** What a handler is given: the payload it was enqueued with, and which attempt this is. */
export interface EffectTask {
  readonly kind: EffectKind
  readonly key: string
  /** 1 for the first run, incremented on every claim. */
  readonly attempt: number
  readonly payload: Readonly<Record<string, unknown>>
}

/**
 * A handler runs the external action. Throwing means "this attempt failed and should be
 * retried with backoff"; it must not throw for a refusal that will never succeed, because
 * that retries forever — record a residual instead.
 */
export type EffectHandler = (task: EffectTask) => Promise<void> | void

export type EffectHandlers = Partial<Record<EffectKind, EffectHandler>>

export interface EffectQueueOptions {
  readonly now?: () => number
  /**
   * Called after every recorded outcome with the row's state. The host uses it to wake its
   * timer, so a retry that becomes due while the process sleeps is not missed by a whole
   * interval.
   */
  readonly onChange?: (kind: EffectKind, key: string) => void
}

export interface EffectStats {
  readonly pending: number
  readonly running: number
  readonly failed: number
}

export interface ClaimedEffect {
  readonly task: EffectTask
  /** Attempts *before* this claim, which is what the log wants to show. */
  readonly previousAttempts: number
}

interface EffectRow {
  kind: EffectKind
  key: string
  state: EffectState
  attempts: number
  due: number
  value: string
}

/**
 * Write an effect row, merging the payload if the key is already there (`§9.2`).
 *
 * Re-queueing an existing `(kind, key)` merges the payload and nothing else: the row keeps its
 * state, its attempt count, its due instant and its place in line. Overwriting them would hand
 * back an attempt the backoff had already charged for — the early retry `§9.3` exists to
 * prevent — and the JSON column would then disagree with the state column beside it.
 *
 * Both the Engine (which enqueues a launch inside its own transaction) and the queue itself
 * go through here, so there is one answer to "what does enqueuing twice mean".
 */
export function writeEffectRow(
  store: Store,
  kind: EffectKind,
  key: string,
  payload: Readonly<Record<string, unknown>>,
  now: number,
): void {
  const existing = store.one<EffectRow>(
    'SELECT kind, key, state, attempts, due, value FROM effect WHERE kind = ? AND key = ?',
    kind,
    key,
  )
  const since = new Date(now).toISOString()
  if (existing === undefined) {
    // A queue position is handed out once and never handed out again: `§9.3` says the jitter
    // changes only the wait, so a row that goes through a retry must not lose its place among
    // the rows that were already waiting when it arrived.
    const tail = store.one<{ seq: number | null }>('SELECT max(seq) AS seq FROM effect')
    const seq = (tail?.seq ?? 0) + 1
    store.run(
      `INSERT INTO effect (kind, key, seq, state, attempts, due, since, error, value)
       VALUES (?, ?, ?, 'pending', 0, ?, ?, '', ?)`,
      kind,
      key,
      seq,
      now,
      since,
      valueColumn(EffectRecord, 'effect', {
        kind,
        key,
        seq,
        state: 'pending',
        attempts: 0,
        due: now,
        since,
        error: '',
        payload,
      }),
    )
    return
  }
  const record = JSON.parse(existing.value) as EffectRecordValue
  store.run(
    'UPDATE effect SET value = ? WHERE kind = ? AND key = ?',
    valueColumn(EffectRecord, 'effect', { ...record, payload }),
    kind,
    key,
  )
}

export class EffectQueue {
  private inFlight: Promise<void> = Promise.resolve()
  private readonly activeByKind = new Map<EffectKind, Set<Promise<void>>>()

  constructor(
    private readonly store: Store,
    private readonly handlers: EffectHandlers,
    private readonly options: EffectQueueOptions = {},
  ) {}

  /** Enqueue a request, merging the payload when the key is already queued (`§8.12`, `§9.2`). */
  enqueue(kind: EffectKind, key: string, payload: Record<string, unknown> = {}): void {
    this.store.atomic(() => {
      writeEffectRow(this.store, kind, key, payload, this.now())
    })
    this.onChange(kind, key)
  }

  /** Rows that are due to run right now, per kind if given. */
  pending(kinds?: readonly EffectKind[]): number {
    const filter = kinds === undefined || kinds.length === 0 ? '' : ` AND kind IN (${kinds.map(() => '?').join(', ')})`
    const row = this.store.one<{ n: number }>(
      `SELECT count(*) AS n FROM effect WHERE state IN ('pending', 'failed') AND due <= ?${filter}`,
      this.now(),
      ...(kinds ?? []),
    )
    return row?.n ?? 0
  }

  /** Counts for `/state` (`§8.11`). `failed` means "waiting for its next attempt", not "gave up". */
  stats(): EffectStats {
    const row = this.store.one<{ pending: number; running: number; failed: number }>(
      `SELECT
         sum(state = 'pending') AS pending,
         sum(state = 'running') AS running,
         sum(state = 'failed') AS failed
       FROM effect`,
    )
    return { pending: row?.pending ?? 0, running: row?.running ?? 0, failed: row?.failed ?? 0 }
  }

  /** Every row, for the audit tests and the panel. */
  rows(): EffectRecordValue[] {
    return this.store
      .all<{ value: string }>('SELECT value FROM effect ORDER BY kind, key')
      .map(row => JSON.parse(row.value) as EffectRecordValue)
  }

  /**
   * Take up to `limit` rows that are due and mark them running.
   *
   * The claim is one transaction so two hosts cannot take the same row: the state change is
   * the lock. Attempts is incremented here rather than on failure, because the number the
   * backoff formula wants is "how many times have we now tried", and a process that dies mid
   * attempt has still spent an attempt.
   */
  claim(limit = 1): ClaimedEffect[] {
    const now = this.now()
    return this.store.atomic(() => {
      // Ordered by `seq`, not by `due`: `§9.3` says the jitter changes only the wait, never the
      // order. Sorting by `due` would let a retried row jump behind work that arrived after it,
      // and a row that keeps failing would crawl to the back of a queue it has been in longest.
      const rows = this.store.all<EffectRow>(
        `SELECT kind, key, state, attempts, due, value FROM effect
         WHERE state IN ('pending', 'failed') AND due <= ?
         ORDER BY seq ASC
         LIMIT ?`,
        now,
        limit,
      )
      const claimed: ClaimedEffect[] = []
      for (const row of rows) {
        if (row.state === 'failed') {
          // `§10.6` spells the retry as two edges, and both are written: a row that is due is
          // back on the queue before it runs. Recording only `failed → running` would need an
          // edge the machine does not have, and the log would then disagree with the column.
          assertTransition(EFFECT, 'failed', 'pending')
          this.store.run(`UPDATE effect SET state = 'pending' WHERE kind = ? AND key = ?`, row.kind, row.key)
        }
        assertTransition(EFFECT, 'pending', 'running')
        const record = JSON.parse(row.value) as EffectRecordValue
        const attempts = row.attempts + 1
        this.store.run(
          `UPDATE effect SET state = 'running', attempts = ? WHERE kind = ? AND key = ?`,
          attempts,
          row.kind,
          row.key,
        )
        this.store.run(
          `UPDATE effect SET value = ? WHERE kind = ? AND key = ?`,
          JSON.stringify({ ...record, state: 'running', attempts }),
          row.kind,
          row.key,
        )
        claimed.push({
          task: { kind: row.kind, key: row.key, attempt: attempts, payload: record.payload },
          previousAttempts: row.attempts,
        })
      }
      return claimed
    })
  }

  /** Record a completed effect. */
  succeed(task: EffectTask): void {
    this.finish(task, 'done', '')
  }

  /**
   * Record a failed attempt and schedule the next one.
   *
   * `§9.3` computes the delay from `(kind, key)` and the attempt number, and the value is
   * written down: a restart that re-derived it from the clock would run the retry early.
   * Returns the instant the row becomes due again.
   */
  fail(task: EffectTask, error: string): number {
    const now = this.now()
    const due = effectAvailableAt(task.kind, task.key, task.attempt, now)
    this.finish(task, 'failed', error, due)
    return due
  }

  /**
   * Drop a request.
   *
   * `running` may only be cancelled through the machine's edge; a row that has not started is
   * deleted, because there is no transition to record (`§10.6` draws `cancelled` off the
   * running state only). Either way the effect will not run again.
   */
  cancel(kind: EffectKind, key: string): 'cancelled' | 'deleted' | 'absent' {
    return this.store.atomic(() => {
      const row = this.store.one<{ state: EffectState; value: string }>(
        'SELECT state, value FROM effect WHERE kind = ? AND key = ?',
        kind,
        key,
      )
      if (row === undefined) return 'absent'
      if (row.state === 'done' || row.state === 'cancelled') return 'absent'
      if (row.state !== 'running') {
        this.store.run('DELETE FROM effect WHERE kind = ? AND key = ?', kind, key)
        return 'deleted'
      }
      assertTransition(EFFECT, 'running', 'cancelled')
      this.store.run(`UPDATE effect SET state = 'cancelled' WHERE kind = ? AND key = ?`, kind, key)
      this.store.run(
        'UPDATE effect SET value = ? WHERE kind = ? AND key = ?',
        JSON.stringify({ ...(JSON.parse(row.value) as EffectRecordValue), state: 'cancelled' }),
        kind,
        key,
      )
      this.onChange(kind, key)
      return 'cancelled'
    })
  }

  /**
   * Put rows left `running` by a dead process back on the queue.
   *
   * Returns how many were reclaimed. The host calls this once at boot, before it starts
   * claiming: an effect that was interrupted mid-flight may or may not have taken effect
   * outside the database, which is exactly why every handler has to tolerate running twice.
   */
  reclaimStale(): number {
    return this.store.atomic(() => {
      const rows = this.store.all<{ kind: EffectKind; key: string; value: string }>(
        `SELECT kind, key, value FROM effect WHERE state = 'running'`,
      )
      for (const row of rows) {
        // No edge from `running` back to `pending`: the process that held the claim is gone,
        // so the row is not being worked on any more. Record the interruption in the error
        // column rather than pretending the row never ran.
        const record = JSON.parse(row.value) as EffectRecordValue
        this.store.run(
          `UPDATE effect SET state = 'failed', due = ?, error = ? WHERE kind = ? AND key = ?`,
          this.now(),
          'interrupted: the process holding this claim stopped',
          row.kind,
          row.key,
        )
        this.store.run(
          'UPDATE effect SET value = ? WHERE kind = ? AND key = ?',
          JSON.stringify({ ...record, state: 'failed', error: 'interrupted: the process holding this claim stopped' }),
          row.kind,
          row.key,
        )
        this.onChange(row.kind, row.key)
      }
      return rows.length
    })
  }

  /**
   * Run every due row, serially, until nothing is due.
   *
   * Serial on purpose: effects touch the same workers and threads, and running two launches at
   * once is how the per-origin slot count gets exceeded. Concurrency belongs to the slot
   * limiter (`§9.4`), not to this loop.
   */
  async drain(limit = 50): Promise<number> {
    let processed = 0
    for (let taken = 0; taken < limit; taken += 1) {
      const [claimed] = this.claim(1)
      if (claimed === undefined) break
      processed += 1
      await this.run(claimed)
    }
    return processed
  }

  /**
   * Resolve once nothing is executing — either for a single effect kind or across the whole
   * queue (`§8.12`). Queue depth is reported by {@link stats}.
   * @param kind - when given, wait only for in-flight handlers of this kind.
   */
  async idle(kind?: EffectKind): Promise<void> {
    if (kind === undefined) {
      while (this.activeByKind.size > 0) {
        const pending = [...this.activeByKind.values()].flatMap(set => [...set])
        await Promise.all(pending)
      }
      await this.inFlight
      return
    }
    while (true) {
      const active = this.activeByKind.get(kind)
      if (active === undefined || active.size === 0) return
      await Promise.all([...active])
    }
  }

  private run(claimed: ClaimedEffect): Promise<void> {
    const kind = claimed.task.kind
    const handler = this.handlers[kind]
    const execution = this.inFlight.then(async () => {
      if (handler === undefined) {
        // A kind with no handler is a wiring mistake, not a transient failure. Say so in the
        // row: it stays visible in `/state` and in the panel instead of spinning silently.
        this.fail(claimed.task, `no handler is registered for the effect kind ${kind}`)
        return
      }
      try {
        await handler(claimed.task)
        this.succeed(claimed.task)
      } catch (error) {
        this.fail(claimed.task, error instanceof Error ? error.message : String(error))
      }
    })
    this.inFlight = execution
    let active = this.activeByKind.get(kind)
    if (active === undefined) {
      active = new Set()
      this.activeByKind.set(kind, active)
    }
    active.add(execution)
    void execution.finally(() => {
      active.delete(execution)
      if (active.size === 0) this.activeByKind.delete(kind)
    })
    return execution
  }

  private finish(task: EffectTask, state: EffectState, error: string, due?: number): void {
    this.store.atomic(() => {
      const row = this.store.one<{ state: EffectState; value: string }>(
        'SELECT state, value FROM effect WHERE kind = ? AND key = ?',
        task.kind,
        task.key,
      )
      // A row cancelled while its handler was out did not succeed and did not fail: the
      // decision not to run it any more stands.
      if (row === undefined || row.state !== 'running') return
      assertTransition(EFFECT, 'running', state)
      const record = JSON.parse(row.value) as EffectRecordValue
      const next = { ...record, state, attempts: task.attempt, error }
      if (due === undefined) {
        this.store.run(`UPDATE effect SET state = ?, attempts = ?, error = ? WHERE kind = ? AND key = ?`, state, task.attempt, error, task.kind, task.key)
      } else {
        this.store.run(
          `UPDATE effect SET state = ?, attempts = ?, due = ?, error = ? WHERE kind = ? AND key = ?`,
          state,
          task.attempt,
          due,
          error,
          task.kind,
          task.key,
        )
      }
      this.store.run('UPDATE effect SET value = ? WHERE kind = ? AND key = ?', JSON.stringify(next), task.kind, task.key)
      this.onChange(task.kind, task.key)
    })
  }

  private onChange(kind: EffectKind, key: string): void {
    const notify = this.options.onChange
    if (notify === undefined) return
    this.store.afterCommit(() => {
      notify(kind, key)
    })
  }

  private now(): number {
    return this.options.now?.() ?? Date.now()
  }
}
