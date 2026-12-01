/**
 * The effect queue (`§10.6`, `§9.3` step 2).
 *
 * Two things are worth stating because the cases below would otherwise look arbitrary.
 *
 * A claim is a transaction and the handler runs outside it. The tests therefore drive the two
 * halves separately (`claim` then `succeed` / `fail`) wherever the point is the row's state,
 * and only use `drain` where the point is the loop.
 *
 * A failed attempt is rescheduled by the same formula that `backoff.spec.ts` pins, so these
 * cases assert *that the delay was written down*, not that it has a particular length — the
 * length is the other file's job.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DATABASE_FILE, Store } from '@tzs/orchestration-store'
import { EffectQueue, type EffectTask } from '@tzs/core'

const scratch: string[] = []
const stores: Store[] = []

afterEach(() => {
  for (const store of stores.splice(0)) store.close()
  for (const directory of scratch.splice(0)) rmSync(directory, { recursive: true, force: true })
})

function openStore(): Store {
  const directory = mkdtempSync(join(tmpdir(), 'tzs-effects-'))
  scratch.push(directory)
  const store = new Store(join(directory, DATABASE_FILE))
  stores.push(store)
  return store
}

const START = Date.parse('2026-11-26T08:30:00.000Z')

interface Harness {
  readonly store: Store
  readonly queue: EffectQueue
  readonly ran: EffectTask[]
  readonly changes: string[]
  setNow(instant: number): void
}

function harness(handler?: (task: EffectTask) => void | Promise<void>): Harness {
  const store = openStore()
  const ran: EffectTask[] = []
  const changes: string[] = []
  let now = START
  const queue = new EffectQueue(
    store,
    { launch: handler ?? (task => { ran.push(task) }) },
    { now: () => now, onChange: (kind, key) => { changes.push(`${kind}/${key}`) } },
  )
  return {
    store,
    queue,
    ran,
    changes,
    setNow: instant => { now = instant },
  }
}

function enqueue(store: Store, kind: string, key: string, due = START, payload: Record<string, unknown> = {}): void {
  // The same way `writeEffectRow` hands out a position: highest so far plus one. A helper that
  // gave every row `seq = 1` would make the order indistinguishable from whatever the database
  // chose, and `claim` orders by `seq`.
  const tail = store.one<{ seq: number | null }>('SELECT max(seq) AS seq FROM effect')
  const seq = (tail?.seq ?? 0) + 1
  store.run(
    `INSERT INTO effect (kind, key, seq, state, attempts, due, since, error, value)
     VALUES (?, ?, ?, 'pending', 0, ?, ?, '', ?)`,
    kind,
    key,
    seq,
    due,
    new Date(START).toISOString(),
    JSON.stringify({
      kind,
      key,
      seq,
      state: 'pending',
      attempts: 0,
      due,
      since: new Date(START).toISOString(),
      error: '',
      payload,
    }),
  )
}

function row(store: Store, kind: string, key: string): { state: string; attempts: number; due: number; error: string } | undefined {
  return store.one<{ state: string; attempts: number; due: number; error: string }>(
    'SELECT state, attempts, due, error FROM effect WHERE kind = ? AND key = ?',
    kind,
    key,
  )
}

describe('claiming', () => {
  it('takes a due row and marks it running with the attempt spent', () => {
    const test = harness()
    enqueue(test.store, 'launch', 'launch/a')

    const [claimed] = test.queue.claim()
    expect(claimed?.task).toStrictEqual({ kind: 'launch', key: 'launch/a', attempt: 1, payload: {} })
    expect(claimed?.previousAttempts).toBe(0)
    expect(row(test.store, 'launch', 'launch/a')?.state).toBe('running')
    expect(row(test.store, 'launch', 'launch/a')?.attempts).toBe(1)
  })

  it('leaves a row that is not due yet alone', () => {
    const test = harness()
    enqueue(test.store, 'launch', 'launch/later', START + 60_000)

    expect(test.queue.claim()).toStrictEqual([])
    expect(row(test.store, 'launch', 'launch/later')?.state).toBe('pending')
  })

  it('takes rows in the order they arrived, then the next', () => {
    const test = harness()
    // Deliberately in the opposite order to their keys, so a claim that sorted by key would
    // fail here: `§9.3` says the jitter changes only the wait, never the order.
    enqueue(test.store, 'launch', 'launch/apple')
    enqueue(test.store, 'launch', 'launch/zebra')
    test.setNow(START + 100)

    expect(test.queue.claim().map(c => c.task.key)).toStrictEqual(['launch/apple'])
    expect(test.queue.claim().map(c => c.task.key)).toStrictEqual(['launch/zebra'])
  })

  it('keeps a retried row ahead of work that arrived after it', () => {
    const test = harness()
    enqueue(test.store, 'launch', 'launch/first')
    enqueue(test.store, 'launch', 'launch/second')
    const [first] = test.queue.claim()
    // Pushed out by its backoff, so a queue ordered by `due` would now serve `second` first.
    test.queue.fail({ ...first!.task }, 'worker did not start')

    test.setNow(START + 120_000)
    // `§9.3`: the jitter changes only the wait. Losing its place would let every retry crawl to
    // the back of a queue it has been in longest — and a row that keeps failing would starve.
    expect(test.queue.claim().map(c => c.task.key)).toStrictEqual(['launch/first'])
    expect(test.queue.claim().map(c => c.task.key)).toStrictEqual(['launch/second'])
  })

  it('does not hand the same row to two callers', () => {
    const test = harness()
    enqueue(test.store, 'launch', 'launch/a')

    expect(test.queue.claim()).toHaveLength(1)
    expect(test.queue.claim()).toStrictEqual([])
  })

  it('walks a retry through pending before running it again', () => {
    const test = harness()
    enqueue(test.store, 'launch', 'launch/a')
    const [first] = test.queue.claim()
    test.queue.fail({ ...first!.task }, 'worker did not start')
    test.setNow(START + 120_000)

    const [second] = test.queue.claim()
    // §10.6 draws failed → retry_wait → pending → running; the row passes through the queue
    // so the column never claims an edge the machine refuses.
    expect(second?.task.attempt).toBe(2)
    expect(second?.previousAttempts).toBe(1)
  })
})

describe('outcomes', () => {
  it('records a completed effect', () => {
    const test = harness()
    enqueue(test.store, 'launch', 'launch/a')
    const [claimed] = test.queue.claim()
    test.queue.succeed(claimed!.task)

    expect(row(test.store, 'launch', 'launch/a')?.state).toBe('done')
    expect(test.queue.stats()).toStrictEqual({ pending: 0, running: 0, failed: 0 })
  })

  it('writes the due instant of the retry instead of recomputing it later', () => {
    const test = harness()
    enqueue(test.store, 'launch', 'launch/a')
    const [claimed] = test.queue.claim()
    const due = test.queue.fail(claimed!.task, 'nope')

    expect(row(test.store, 'launch', 'launch/a')?.state).toBe('failed')
    expect(row(test.store, 'launch', 'launch/a')?.due).toBe(due)
    expect(due).toBeGreaterThan(START)
    // Worst case for the first attempt is the 15s base window; §9.3 caps the whole family at 60s.
    expect(due - START).toBeLessThanOrEqual(15_000)
  })

  it('pushes a later attempt further out than an earlier one', () => {
    const test = harness()
    enqueue(test.store, 'launch', 'launch/a')
    const [first] = test.queue.claim()
    const firstDue = test.queue.fail(first!.task, 'nope')
    test.setNow(firstDue)
    const [second] = test.queue.claim()
    const secondDue = test.queue.fail(second!.task, 'nope')

    expect(secondDue - firstDue).toBeGreaterThan(firstDue - START)
  })

  it('ignores an outcome for a row that was cancelled while it ran', () => {
    const test = harness()
    enqueue(test.store, 'launch', 'launch/a')
    const [claimed] = test.queue.claim()
    test.queue.cancel('launch', 'launch/a')
    test.queue.succeed(claimed!.task)

    // The decision to stop stands: a handler that finishes after the cancel does not
    // retroactively make the work wanted.
    expect(row(test.store, 'launch', 'launch/a')?.state).toBe('cancelled')
  })
})

describe('cancelling', () => {
  it('deletes a request that never started', () => {
    const test = harness()
    enqueue(test.store, 'notice', 'notice/a')

    expect(test.queue.cancel('notice', 'notice/a')).toBe('deleted')
    expect(row(test.store, 'notice', 'notice/a')).toBeUndefined()
  })

  it('cancels a running row through the machine', () => {
    const test = harness()
    enqueue(test.store, 'launch', 'launch/a')
    test.queue.claim()

    expect(test.queue.cancel('launch', 'launch/a')).toBe('cancelled')
    expect(row(test.store, 'launch', 'launch/a')?.state).toBe('cancelled')
  })

  it('says nothing when there is nothing to cancel', () => {
    const test = harness()
    expect(test.queue.cancel('launch', 'launch/ghost')).toBe('absent')
  })
})

describe('recovery', () => {
  it('puts a row left running by a dead process back on the queue', () => {
    const test = harness()
    enqueue(test.store, 'launch', 'launch/a')
    test.queue.claim()

    expect(test.queue.reclaimStale()).toBe(1)
    expect(row(test.store, 'launch', 'launch/a')?.state).toBe('failed')
    expect(row(test.store, 'launch', 'launch/a')?.error).toMatch(/interrupted/u)
    // Due now, not after a backoff window: the attempt was spent by a process that died, and
    // nothing was learned about whether the action is worth retrying.
    expect(row(test.store, 'launch', 'launch/a')?.due).toBe(START)
  })

  it('reclaims nothing when every row is at rest', () => {
    const test = harness()
    enqueue(test.store, 'launch', 'launch/a')
    expect(test.queue.reclaimStale()).toBe(0)
  })
})

describe('the drain loop', () => {
  it('runs every due row and records each outcome', async () => {
    const test = harness()
    enqueue(test.store, 'launch', 'launch/a')
    enqueue(test.store, 'launch', 'launch/b', START + 5)
    test.setNow(START + 5)

    expect(await test.queue.drain()).toBe(2)
    expect(test.ran.map(task => task.key)).toStrictEqual(['launch/a', 'launch/b'])
    expect(test.queue.stats()).toStrictEqual({ pending: 0, running: 0, failed: 0 })
  })

  it('stops when nothing is due', async () => {
    const test = harness()
    enqueue(test.store, 'launch', 'launch/later', START + 60_000)

    expect(await test.queue.drain()).toBe(0)
  })

  it('records a handler failure and leaves the row for its next attempt', async () => {
    const test = harness(() => {
      throw new Error('spawn failed')
    })
    enqueue(test.store, 'launch', 'launch/a')

    await test.queue.drain()
    expect(row(test.store, 'launch', 'launch/a')?.state).toBe('failed')
    expect(row(test.store, 'launch', 'launch/a')?.error).toBe('spawn failed')
  })

  it('records an unregistered kind as an error rather than retrying in silence', async () => {
    const store = openStore()
    const queue = new EffectQueue(store, {}, { now: () => START })
    enqueue(store, 'notice', 'notice/a')

    await queue.drain()
    expect(row(store, 'notice', 'notice/a')?.state).toBe('failed')
    expect(row(store, 'notice', 'notice/a')?.error).toMatch(/no handler is registered/u)
  })

  it('reports the queue depth the panel shows', () => {
    const test = harness()
    enqueue(test.store, 'launch', 'launch/a')
    enqueue(test.store, 'launch', 'launch/b', START + 60_000)

    // Only the due row is depth: the other one is not asking for anything yet.
    expect(test.queue.pending()).toBe(1)
    expect(test.queue.pending(['launch'])).toBe(1)
    expect(test.queue.pending(['notice'])).toBe(0)
  })
})

describe('re-queueing an effect that already exists', () => {
  it('merges the payload and leaves the attempt count where it was', () => {
    const test = harness()
    test.queue.enqueue('launch', 'launch/a', { ticketId: 't1' })
    const [claimed] = test.queue.claim()
    test.queue.fail(claimed!.task, 'nope')
    const before = row(test.store, 'launch', 'launch/a')

    // `§9.2`: a second request for the same `(kind, key)` merges its payload and nothing
    // else. Resetting the row would hand back an attempt the backoff had already charged
    // for, which is the early retry `§9.3` exists to prevent.
    test.queue.enqueue('launch', 'launch/a', { ticketId: 't1', note: 'again' })
    const after = row(test.store, 'launch', 'launch/a')
    expect(after?.attempts).toBe(before?.attempts)
    expect(after?.due).toBe(before?.due)
    expect(after?.state).toBe(before?.state)
    expect(test.queue.rows()[0]?.payload).toStrictEqual({ ticketId: 't1', note: 'again' })
  })

  it('keeps one row when the same effect is enqueued twice', () => {
    const test = harness()
    // Two rows for one key would be two launches for one assignment, which is the duplicate
    // the `(kind, key)` primary key exists to prevent.
    test.queue.enqueue('launch', 'launch/a', {})
    test.queue.enqueue('launch', 'launch/a', {})

    expect(test.store.one<{ n: number }>('SELECT count(*) AS n FROM effect')?.n).toBe(1)
  })

  it('does not revive an effect that already finished', () => {
    const test = harness()
    test.queue.enqueue('launch', 'launch/a', {})
    const [claimed] = test.queue.claim()
    test.queue.succeed(claimed!.task)

    test.queue.enqueue('launch', 'launch/a', { again: true })
    expect(row(test.store, 'launch', 'launch/a')?.state).toBe('done')
  })
})

describe('idle (§8.12)', () => {
  it('resolves idle(otherKind) immediately while another kind is in flight, and waits for matching kind', async () => {
    const store = openStore()
    let releaseLaunch!: () => void
    const launchRunning = new Promise<void>(resolve => {
      releaseLaunch = resolve
    })
    let launchStarted!: () => void
    const started = new Promise<void>(resolve => {
      launchStarted = resolve
    })
    const queue = new EffectQueue(
      store,
      {
        launch: async () => {
          launchStarted()
          await launchRunning
        },
        notice: () => {},
      },
      { now: () => START },
    )
    enqueue(store, 'launch', 'launch/slow')

    const draining = queue.drain(1)
    await started

    // No `notice` handler is executing, so `idle('notice')` resolves without waiting on `launch`.
    let noticeIdleResolved = false
    await queue.idle('notice').then(() => {
      noticeIdleResolved = true
    })
    expect(noticeIdleResolved).toBe(true)

    // `idle('launch')` and `idle()` both stay pending until the slow launch finishes.
    let launchIdleResolved = false
    let allIdleResolved = false
    const waitLaunch = queue.idle('launch').then(() => {
      launchIdleResolved = true
    })
    const waitAll = queue.idle().then(() => {
      allIdleResolved = true
    })
    await Promise.resolve()
    expect(launchIdleResolved).toBe(false)
    expect(allIdleResolved).toBe(false)

    releaseLaunch()
    await Promise.all([draining, waitLaunch, waitAll])
    expect(launchIdleResolved).toBe(true)
    expect(allIdleResolved).toBe(true)
  })
})
