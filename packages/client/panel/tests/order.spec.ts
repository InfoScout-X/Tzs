import { describe, expect, it } from 'vitest'
import type { TicketSummary } from '@tzs/contracts'
import { needPerson, oldestFirst, personCount, personQueue } from '../src/order.ts'

/** One row from `§8.2`, with everything the order cares about spelled out. */
function ticket(id: string, stage: TicketSummary['stage']): TicketSummary {
  return { ticketId: id, title: `ticket ${id}`, stage, waitsForPerson: stage.action === 'blocked' }
}

const WORKING = { stage: 'working' } as const
const QUEUED = { stage: 'working', action: 'queued' } as const
const REVIEW = { stage: 'person', action: 'review' } as const
const BLOCKED = { stage: 'person', action: 'blocked' } as const
const IDLE = { stage: 'idle' } as const
const ENDED = { stage: 'ended' } as const

describe('oldestFirst', () => {
  it('turns the wire order around without touching anything else', () => {
    const page = [ticket('c', WORKING), ticket('b', WORKING), ticket('a', WORKING)]
    expect(oldestFirst(page).map(row => row.ticketId)).toStrictEqual(['a', 'b', 'c'])
  })

  it('leaves the page it was given alone', () => {
    const page = [ticket('b', WORKING), ticket('a', WORKING)]
    oldestFirst(page)
    expect(page.map(row => row.ticketId)).toStrictEqual(['b', 'a'])
  })

  it('answers an empty page with an empty page', () => {
    expect(oldestFirst([])).toStrictEqual([])
  })
})

describe('needPerson', () => {
  it('counts every person stage, not only the ones the flag names', () => {
    // `§9.1.1` sets `waitsForPerson` for a blocked or failed report only. A ticket waiting at
    // `person/review` is equally stuck without a person, and the queue is a question about the
    // person's desk — so the stage is what is read here.
    expect(needPerson(ticket('a', REVIEW))).toBe(true)
    expect(needPerson(ticket('b', BLOCKED))).toBe(true)
  })

  it('leaves work a worker can do on its own out of the queue', () => {
    expect(needPerson(ticket('a', WORKING))).toBe(false)
    expect(needPerson(ticket('b', QUEUED))).toBe(false)
    expect(needPerson(ticket('c', IDLE))).toBe(false)
    expect(needPerson(ticket('d', ENDED))).toBe(false)
  })
})

describe('personQueue', () => {
  it('puts the person stages first and the oldest of them at the top', () => {
    // Newest first, the way `§8.2` sends it: `e` is the oldest, `a` the newest.
    const page = [
      ticket('a', WORKING),
      ticket('b', REVIEW),
      ticket('c', IDLE),
      ticket('d', BLOCKED),
      ticket('e', REVIEW),
    ]
    expect(personQueue(page).map(row => row.ticketId)).toStrictEqual(['e', 'd', 'b', 'c', 'a'])
  })

  it('keeps the rest in the same oldest-first order behind the queue', () => {
    const page = [ticket('c', WORKING), ticket('b', IDLE), ticket('a', QUEUED)]
    expect(personQueue(page).map(row => row.ticketId)).toStrictEqual(['a', 'b', 'c'])
  })

  it('answers an empty page with an empty page', () => {
    expect(personQueue([])).toStrictEqual([])
  })
})

describe('personCount', () => {
  it('counts only the rows the queue would move up', () => {
    const page = [ticket('a', REVIEW), ticket('b', WORKING), ticket('c', BLOCKED), ticket('d', ENDED)]
    expect(personCount(page)).toBe(2)
  })

  it('reports zero for a page nobody needs to touch', () => {
    expect(personCount([ticket('a', WORKING), ticket('b', IDLE)])).toBe(0)
  })
})
