import { describe, expect, it } from 'vitest'
import { THRESHOLDS } from '../src/limits.ts'
import { WorkerSlots, type SlotRequest } from '../src/slots.ts'

function request(overrides: Partial<SlotRequest> = {}): SlotRequest {
  return { assignmentId: 'a1', origin: 'origin-1', repo: 'repo-1', human: false, ...overrides }
}

describe('WorkerSlots', () => {
  it('admits a worker when nothing is running', () => {
    expect(new WorkerSlots().admit(request())).toStrictEqual({ admitted: true })
  })

  it('refuses the worker past the global cap and names it', () => {
    const slots = new WorkerSlots()
    for (let index = 0; index < THRESHOLDS.maxWorkersGlobal; index += 1) {
      // Distinct origins and repos: the point here is the global cap, and leaving them shared
      // would make the narrower cap trip first and answer a different question.
      slots.admit(
        request({
          assignmentId: `a${String(index)}`,
          origin: `origin-${String(index)}`,
          repo: `repo-${String(index)}`,
        }),
      )
    }

    // `§9.4`: three at once. The fourth is refused by the global cap, and the refusal has to
    // say which one bound — the panel and the Finding evidence both show it.
    expect(slots.admit(request({ assignmentId: 'fourth', repo: 'repo-new' }))).toStrictEqual({
      admitted: false,
      refusal: 'max-work-for-global',
    })
  })

  it('refuses a second worker on one origin before the global cap is reached', () => {
    const slots = new WorkerSlots()
    slots.admit(request({ assignmentId: 'a1', origin: 'one', repo: 'r1' }))
    slots.admit(request({ assignmentId: 'a2', origin: 'one', repo: 'r2' }))

    // Sites 2 per origin, 3 globally: the per-origin cap binds first and has to be the one
    // reported, or the operator is told to close a worker that is not the problem.
    expect(slots.admit(request({ assignmentId: 'a3', origin: 'one', repo: 'r3' }))).toStrictEqual({
      admitted: false,
      refusal: 'max-work-for-origin',
    })
  })

  it('refuses a third worker on one repository', () => {
    const slots = new WorkerSlots()
    slots.admit(request({ assignmentId: 'a1', origin: 'one', repo: 'shared' }))
    slots.admit(request({ assignmentId: 'a2', origin: 'two', repo: 'shared' }))

    expect(slots.admit(request({ assignmentId: 'a3', origin: 'three', repo: 'shared' }))).toStrictEqual({
      admitted: false,
      refusal: 'max-work-for-repo',
    })
  })

  it('does not count workers with no repo against a repo', () => {
    const slots = new WorkerSlots()
    // Built without the `repo` key rather than with `repo: undefined`: an absent property and
    // one holding `undefined` are different under `exactOptionalPropertyTypes`, and only the
    // first means "this work names no repository".
    const noRepo = (assignmentId: string, origin: string): SlotRequest => ({ assignmentId, origin, human: false })
    slots.admit(noRepo('a1', 'one'))
    slots.admit(noRepo('a2', 'two'))

    expect(slots.admit(request({ assignmentId: 'a3', origin: 'three', repo: 'r1' }))).toStrictEqual({
      admitted: true,
    })
  })

  it('gives the slot back so the next worker may start', () => {
    const slots = new WorkerSlots()
    for (let index = 0; index < THRESHOLDS.maxWorkersGlobal; index += 1) {
      slots.admit(request({ assignmentId: `a${String(index)}`, origin: `origin-${String(index)}` }))
    }
    expect(slots.admit(request({ assignmentId: 'later' })).admitted).toBe(false)

    expect(slots.release('a0')).toBe(true)
    expect(slots.admit(request({ assignmentId: 'later' })).admitted).toBe(true)
  })

  it('ignores a release for a worker it never admitted', () => {
    expect(new WorkerSlots().release('ghost')).toBe(false)
  })

  it('treats the same assignment twice as one slot', () => {
    const slots = new WorkerSlots()
    expect(slots.admit(request()).admitted).toBe(true)
    // An executor retrying its own start must not refuse itself: it already holds the slot.
    expect(slots.admit(request()).admitted).toBe(true)
    expect(slots.load().global).toBe(1)
  })

  it('lets a person take exactly one slot past the global cap', () => {
    const slots = new WorkerSlots()
    for (let index = 0; index < THRESHOLDS.maxWorkersGlobal; index += 1) {
      slots.admit(request({ assignmentId: `a${String(index)}`, origin: `origin-${String(index)}` }))
    }

    expect(slots.admit(request({ assignmentId: 'person', origin: 'mine', human: true })).admitted).toBe(true)
    // One slot, not a door: the second person's request is refused like anybody else's.
    expect(slots.admit(request({ assignmentId: 'person-2', origin: 'mine', human: true })).admitted).toBe(false)
  })

  it('refuses even a person once the assignment queue is full', () => {
    const slots = new WorkerSlots()
    slots.setQueueDepth(THRESHOLDS.maxQueuedAssignments)

    // Starting work when a thousand assignments are already waiting does not help the person;
    // it moves their request to the back of a longer line.
    expect(slots.admit(request({ human: true }))).toStrictEqual({
      admitted: false,
      refusal: 'queue-full',
    })
  })

  it('refuses a queue depth that cannot come from a count', () => {
    expect(() => { new WorkerSlots().setQueueDepth(-1) }).toThrow(/non-negative integer/u)
  })

  it('reports what it holds', () => {
    const slots = new WorkerSlots()
    slots.admit(request({ assignmentId: 'a1', origin: 'one', repo: 'r1' }))
    slots.admit(request({ assignmentId: 'a2', origin: 'one', repo: 'r2' }))

    expect(slots.running().map(held => held.assignmentId)).toStrictEqual(['a1', 'a2'])
    expect(slots.load()).toStrictEqual({ global: 2, perOrigin: 0, perRepo: 0, queued: 0, human: false })
    expect(slots.load(request({ origin: 'one', repo: 'r1' }))).toStrictEqual({
      global: 2,
      perOrigin: 2,
      perRepo: 1,
      queued: 0,
      human: false,
    })
  })

  it('releases only the lease epoch that took the slot', () => {
    const slots = new WorkerSlots()
    slots.admit(request({ assignmentId: 'a1', leaseEpoch: 7 }))

    // A late finally from an older attempt must not free the slot the new lease now owns.
    expect(slots.release('a1', 6)).toBe(false)
    expect(slots.load().global).toBe(1)
    expect(slots.snapshot().staleReleases).toBe(1)

    expect(slots.release('a1', 7)).toBe(true)
    expect(slots.release('a1', 7)).toBe(false)
    expect(slots.load().global).toBe(0)
    expect(slots.snapshot()).toMatchObject({ admissions: 1, releases: 1, staleReleases: 1 })
  })

  it('counts each refusal reason it actually returned', () => {
    const slots = new WorkerSlots()
    slots.admit(request({ assignmentId: 'a1', origin: 'one', repo: 'r1' }))
    slots.admit(request({ assignmentId: 'a2', origin: 'one', repo: 'r2' }))
    expect(slots.admit(request({ assignmentId: 'a3', origin: 'one', repo: 'r3' }))).toStrictEqual({
      admitted: false,
      refusal: 'max-work-for-origin',
    })
    expect(slots.snapshot().refusals['max-work-for-origin']).toBe(1)

    const global = new WorkerSlots()
    for (let index = 0; index < THRESHOLDS.maxWorkersGlobal; index += 1) {
      global.admit(request({ assignmentId: `g${String(index)}`, origin: `o${String(index)}`, repo: `r${String(index)}` }))
    }
    expect(global.admit(request({ assignmentId: 'fourth', origin: 'new', repo: 'new' }))).toStrictEqual({
      admitted: false,
      refusal: 'max-work-for-global',
    })
    expect(global.snapshot().refusals['max-work-for-global']).toBe(1)
  })

  it('takes one human slot past the cap, then reports the same caps as everyone else', () => {
    const slots = new WorkerSlots()
    for (let index = 0; index < THRESHOLDS.maxWorkersGlobal; index += 1) {
      slots.admit(request({ assignmentId: `a${String(index)}`, origin: `o${String(index)}`, repo: `r${String(index)}`, leaseEpoch: index }))
    }
    expect(slots.admit(request({ assignmentId: 'human', origin: 'human', repo: 'human', human: true, leaseEpoch: 9 }))).toStrictEqual({ admitted: true })
    expect(slots.snapshot()).toMatchObject({
      running: 4,
      limits: { global: 3, perOrigin: 2, perRepo: 2 },
    })
    expect(slots.admit(request({ assignmentId: 'human-2', origin: 'human-2', repo: 'human-2', human: true, leaseEpoch: 10 }))).toStrictEqual({
      admitted: false,
      refusal: 'max-work-for-global',
    })
  })
})
