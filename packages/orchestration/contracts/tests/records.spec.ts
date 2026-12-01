import { describe, expect, it } from 'vitest'
import {
  AssignmentRecord,
  EffectRecord,
  RecordError,
  TicketRecord,
  parseRecord,
} from '@tzs/contracts'

const mandate = {
  strength: 'explicit',
  policyVersion: 'p1',
  basis: { via: 'addressed', addressed: 'mention' },
  actor: { source: 'local', id: 'u1' },
  scope: 'personal',
}

const ticket = {
  id: '4f9c1f2a-1c8e-4f5b-9f1a-2d3c4b5a6e70',
  title: '整理发布说明',
  decisionId: '0f8e7d6c-5b4a-4392-8172-6f5e4d3c2b1a',
  mandate,
  channels: [{ source: 'local', thread: 'thread-1', address: { id: 'c1' } }],
  origin: { triggerId: '6a5b4c3d-2e1f-4a9b-8c7d-6e5f4a3b2c10', triggerIds: [] },
  createdAt: '2026-11-26T08:30:00.000Z',
  updatedAt: '2026-11-26T08:30:00.000Z',
  revision: 1,
  assignments: [],
}

describe('a stored ticket', () => {
  it('parses the document the specification describes', () => {
    const parsed = parseRecord(TicketRecord, 'ticket', ticket)
    expect(parsed.title).toBe('整理发布说明')
    expect(parsed.mandate.strength).toBe('explicit')
  })

  it('normalizes an offset timestamp instead of storing two spellings of one instant', () => {
    const parsed = parseRecord(TicketRecord, 'ticket', { ...ticket, createdAt: '2026-11-26T16:30:00+08:00' })
    expect(parsed.createdAt).toBe('2026-11-26T08:30:00.000Z')
  })

  it('refuses a timestamp that names no zone', () => {
    // Otherwise a row written by a sloppy adapter becomes a domain object whose instant is
    // whatever the reading machine's timezone happened to be.
    expect(() => parseRecord(TicketRecord, 'ticket', { ...ticket, createdAt: '2026-11-26T08:30:00' }))
      .toThrow(RecordError)
  })

  it('refuses an identifier that is not a UUID', () => {
    // The path is reported relative to the row, since the table name is already in the
    // message; a `ticket.id` prefix would repeat it.
    expect(() => parseRecord(TicketRecord, 'ticket', { ...ticket, id: 't-42' })).toThrow(/\bid: Invalid UUID/u)
  })

  it('refuses an unknown field rather than letting it rot in storage', () => {
    expect(() => parseRecord(TicketRecord, 'ticket', { ...ticket, sneaky: 1 })).toThrow(/sneaky/u)
  })

  it('reports every failing path at once', () => {
    // One read should tell the operator everything wrong with the row, not the first thing.
    let message = ''
    try {
      parseRecord(TicketRecord, 'ticket', { ...ticket, id: 'bad', revision: 0 })
    } catch (error) {
      message = error instanceof Error ? error.message : ''
    }
    expect(message).toContain('- id: Invalid UUID')
    expect(message).toContain('- revision: Too small')
  })

  it('accepts an ended ticket whose outcome is recorded', () => {
    const parsed = parseRecord(TicketRecord, 'ticket', {
      ...ticket,
      ended: { at: '2026-11-26T09:00:00.000Z', by: 'human', outcome: 'stopped', reason: '不再需要' },
    })
    expect(parsed.ended?.outcome).toBe('stopped')
  })

  it('refuses an outcome outside the closed set', () => {
    expect(() =>
      parseRecord(TicketRecord, 'ticket', {
        ...ticket,
        ended: { at: '2026-11-26T09:00:00.000Z', by: 'human', outcome: 'abandoned' },
      }),
    ).toThrow(/ended\.outcome: ended\.outcome is not a valid §7\.1 enumeration value/u)
  })
})

describe('an assignment record', () => {
  const assignment = {
    id: '1b2c3d4e-5f60-4a7b-8c9d-0e1f2a3b4c5d',
    state: 'running',
    attempt: 1,
    leaseEpoch: 0,
    createdAt: '2026-11-26T08:30:00.000Z',
    startedAt: '2026-11-26T08:30:01.000Z',
    report: { state: 'progress', summary: '正在读代码', at: '2026-11-26T08:31:00.000Z' },
  }

  it('parses a running attempt', () => {
    expect(parseRecord(AssignmentRecord, 'assignment', assignment).report?.state).toBe('progress')
  })

  it('refuses an attempt number below one', () => {
    // `§7.1` numbers attempts from one; a zero would make "first attempt" ambiguous.
    expect(() => parseRecord(AssignmentRecord, 'assignment', { ...assignment, attempt: 0 })).toThrow(/attempt/u)
  })

  it('refuses a negative lease epoch', () => {
    expect(() => parseRecord(AssignmentRecord, 'assignment', { ...assignment, leaseEpoch: -1 })).toThrow(/leaseEpoch/u)
  })
})

describe('an effect record', () => {
  const effect = {
    kind: 'launch',
    key: 'launch/1b2c3d4e-5f60-4a7b-8c9d-0e1f2a3b4c5d',
    seq: 1,
    state: 'pending',
    attempts: 0,
    due: 0,
    since: '2026-11-26T08:30:00.000Z',
    error: '',
    payload: {},
  }

  it('parses a queued effect', () => {
    expect(parseRecord(EffectRecord, 'effect', effect).key).toBe('launch/1b2c3d4e-5f60-4a7b-8c9d-0e1f2a3b4c5d')
  })

  it('refuses a kind outside the queue vocabulary', () => {
    expect(() => parseRecord(EffectRecord, 'effect', { ...effect, kind: 'notify' })).toThrow(/kind/u)
  })

  it('keeps an empty error string as an empty string, not null', () => {
    // `§7.5`: "" is explicit empty text. An effect that has not failed has no error text,
    // which is different from an error whose message happens to be blank.
    expect(parseRecord(EffectRecord, 'effect', effect).error).toBe('')
  })
})
