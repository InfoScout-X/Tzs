/**
 * Which events earn an interruption (`§9.6`).
 *
 * The table has two "yes" rows and several "no" rows, and the "no" rows are the ones worth
 * pinning: every extra notification is a person learning to ignore the channel.
 */
import { describe, expect, it } from 'vitest'
import type { Severity } from '@tzs/orchestration-store'
import { noticeReason, type TicketStage } from '@tzs/core'

const person: TicketStage[] = [
  { stage: 'person', action: 'review' },
  { stage: 'person', action: 'answer' },
  { stage: 'person', action: 'delivery' },
]

describe('noticeReason', () => {
  it.each(person)('asks a person about a %o stage', stage => {
    expect(noticeReason({ stage })).toBe('person')
  })

  it('stays silent about a ready report nobody has to read', () => {
    // Golden A ends here: the ticket reached review and the panel already shows it.
    expect(noticeReason({ stage: { stage: 'person', action: 'review' }, severity: 'info' })).toBe('person')
  })

  it.each<[string, TicketStage]>([
    ['working', { stage: 'working' }],
    ['queued', { stage: 'working', action: 'queued' }],
    ['idle', { stage: 'idle' }],
  ])('stays silent while the ticket is %s', (_label, stage) => {
    expect(noticeReason({ stage })).toBeUndefined()
  })

  it('stays silent about an ended ticket', () => {
    expect(noticeReason({ stage: { stage: 'ended' } })).toBeUndefined()
  })

  it('stays silent about the person stages that are only failures to report', () => {
    // `person/blocked` and `person/failed` also wait on a person, and they are in the table's
    // "yes" column with the rest of `person`. Asserting them here records that they are
    // deliberate, not an oversight of the stage filter.
    expect(noticeReason({ stage: { stage: 'person', action: 'blocked' } })).toBe('person')
    expect(noticeReason({ stage: { stage: 'person', action: 'failed' } })).toBe('person')
  })

  it.each<Severity>(['info', 'warning'])('stays silent about a %s finding on its own', severity => {
    expect(noticeReason({ stage: { stage: 'idle' }, severity })).toBeUndefined()
  })

  it('interrupts for a critical finding even when the ticket looks quiet', () => {
    // The whole point: a critical finding can land while the ticket sits in `idle`, where the
    // stage alone says nothing is happening.
    expect(noticeReason({ stage: { stage: 'idle' }, severity: 'critical' })).toBe('critical-finding')
  })

  it('names the finding rather than the stage when both would notify', () => {
    expect(noticeReason({ stage: { stage: 'person', action: 'review' }, severity: 'critical' })).toBe(
      'critical-finding',
    )
  })
})
