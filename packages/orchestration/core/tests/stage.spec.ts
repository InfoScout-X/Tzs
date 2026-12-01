import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { TicketRecord, parseRecord, type AssignmentRecordValue, type TicketRecordValue } from '@tzs/contracts'
import { canRetry, ticketStage } from '../src/stage.ts'

/**
 * Fixtures are built through the record schema rather than cast, so a ticket this suite hands
 * to the rule is one the store would accept. A cast here would let the rule be tested against
 * shapes no reader can ever hold.
 */
const at = (hour: number): string => `2026-11-26T${String(hour).padStart(2, '0')}:00:00.000Z`
const EARLIER = at(8)
const LATER = at(9)

// The schema's input type is `unknown` because every field is validated by a transform, so the
// fixture type is the parsed one: what a reader of the store actually gets back.
type AssignmentInput = AssignmentRecordValue

const assignment = (overrides: Partial<AssignmentInput> = {}): AssignmentInput => ({
  id: randomUUID(),
  state: 'running',
  attempt: 1,
  leaseEpoch: 0,
  createdAt: EARLIER,
  ...overrides,
})

const reported = (state: NonNullable<AssignmentRecordValue['report']>['state'], overrides: Partial<AssignmentInput> = {}): AssignmentInput =>
  assignment({ report: { state, summary: '', at: EARLIER }, ...overrides })

/** A ticket whose only interesting parts are the ones the stage rule reads. */
interface TicketOverrides {
  readonly assignments?: readonly AssignmentInput[]
  readonly ended?: { at: string; by: 'executor' | 'human'; outcome: 'completed' | 'merged' | 'closed' | 'dropped' | 'stopped'; reason?: string }
  readonly delivery?: { error: string; at: string }
  readonly attention?: { id: string; question: string; triggerId?: string }
}

const ticket = (overrides: TicketOverrides = {}): TicketRecordValue => parseRecord(TicketRecord, 'ticket', {
  id: randomUUID(),
  title: 'x',
  decisionId: randomUUID(),
  mandate: {
    strength: 'explicit',
    policyVersion: 'v1',
    basis: { via: 'addressed', addressed: 'mention' },
    actor: { source: 'local', id: 'u1' },
    scope: 'personal',
  },
  channels: [],
  origin: { triggerId: randomUUID(), triggerIds: [randomUUID()] },
  createdAt: EARLIER,
  updatedAt: EARLIER,
  revision: 1,
  // A ticket nobody has attempted yet would hide the rows that read the latest attempt, so the
  // default is a running one and the queued cases say `assignments: []` themselves.
  assignments: [assignment()],
  ...overrides,
})

const attention = { id: randomUUID(), question: 'Continue?' }
const ended = { at: LATER, by: 'executor' as const, outcome: 'closed' as const }
const offline = { error: 'offline', at: LATER }

/** A person's message that reached the ticket after its report. */
const answer = (hour: number) => ({ at: at(hour), human: true })
/** The same message on a thread the executor only follows for context: it does not lift the wait. */
const contextOnly = (hour: number) => ({ at: at(hour), human: true, context: true })

// The rows of the §9.1.1 table, in order. A ticket matching several rows takes the first, so
// each case below that matches more than one is the evidence that the order is what the table
// says rather than what the branches happen to compute.
describe('ticketStage', () => {
  // Every row carries its input list even when it is empty: a ragged table would make the
  // fourth column optional and hide a row that silently lost its inputs.
  it.each([
    ['delivery', ticket({ delivery: offline }), { stage: 'person', action: 'delivery' }, []],
    ['delivery outranks answer and review', ticket({ delivery: offline, attention, assignments: [reported('ready')] }), { stage: 'person', action: 'delivery' }, []],
    ['answer', ticket({ attention }), { stage: 'person', action: 'answer' }, []],
    ['answer outranks review', ticket({ attention, assignments: [reported('ready')] }), { stage: 'person', action: 'answer' }, []],
    ['answer outranks a failure', ticket({ attention, assignments: [reported('failed')] }), { stage: 'person', action: 'answer' }, []],
    ['a ready report', ticket({ assignments: [reported('ready')] }), { stage: 'person', action: 'review' }, []],
    ['a ready report from an ended attempt is still review', ticket({ assignments: [reported('ready', { state: 'ended' })] }), { stage: 'person', action: 'review' }, []],
    ['a blocked report', ticket({ assignments: [reported('blocked')] }), { stage: 'person', action: 'blocked' }, []],
    ['a failed report', ticket({ assignments: [reported('failed')] }), { stage: 'person', action: 'failed' }, []],
    ['a blocked report a person answered since', ticket({ assignments: [reported('blocked')] }), { stage: 'working' }, [answer(9)]],
    ['no attempt yet', ticket({ assignments: [] }), { stage: 'working', action: 'queued' }, []],
    ['a pending attempt', ticket({ assignments: [reported('failed', { state: 'ended' }), assignment({ state: 'pending' })] }), { stage: 'working', action: 'queued' }, []],
    ['a waiting report', ticket({ assignments: [reported('waiting')] }), { stage: 'idle' }, []],
    ['an ended attempt', ticket({ assignments: [assignment({ state: 'ended' })] }), { stage: 'idle' }, []],
    ['a running attempt', ticket(), { stage: 'working' }, []],
    ['a progress report', ticket({ assignments: [reported('progress')] }), { stage: 'working' }, []],
    ['an ended ticket', ticket({ ended, attention, assignments: [reported('failed')] }), { stage: 'ended' }, []],
  ] as const)('%s', (_name, value, stage, inputs) => {
    expect(ticketStage(value, inputs)).toStrictEqual(stage)
  })

  it('keeps a blocked ticket waiting while the only voice since is a followed thread', () => {
    // A context subscription exists so the executor can read a related conversation, not so a
    // bystander in it can take over the decision to retry.
    const value = ticket({ assignments: [reported('blocked')] })
    expect(ticketStage(value, [contextOnly(9)])).toStrictEqual({ stage: 'person', action: 'blocked' })
  })

  it('keeps a blocked ticket waiting when the message predates the report', () => {
    const value = ticket({ assignments: [reported('blocked')] })
    expect(ticketStage(value, [answer(7)])).toStrictEqual({ stage: 'person', action: 'blocked' })
  })

  it('does not let a bot message lift the wait', () => {
    const value = ticket({ assignments: [reported('failed')] })
    expect(ticketStage(value, [{ at: at(9), human: false }])).toStrictEqual({ stage: 'person', action: 'failed' })
  })
})

describe('canRetry', () => {
  it.each([
    ['a failed open ticket', true, ticket({ assignments: [reported('failed')] }), []],
    ['a blocked open ticket', true, ticket({ assignments: [reported('blocked')] }), []],
    ['a failed ticket that also awaits an answer', true, ticket({ attention, assignments: [reported('failed')] }), []],
    ['a blocked ticket whose input is undelivered', true, ticket({ delivery: offline, assignments: [reported('blocked')] }), []],
    ['a failed ticket that ended', false, ticket({ ended, assignments: [reported('failed')] }), []],
    ['a ticket retried already, whose new attempt is pending', false, ticket({ assignments: [reported('failed', { state: 'ended' }), assignment({ state: 'pending' })] }), []],
    ['a ready ticket', false, ticket({ assignments: [reported('ready')] }), []],
    ['a running ticket', false, ticket(), []],
    ['a ticket without an attempt', false, ticket({ assignments: [] }), []],
    // The worker has the person's message, as the stage says, so a retry would only interrupt it.
    ['a failed ticket a person answered since', false, ticket({ assignments: [reported('blocked')] }), [answer(9)]],
    // Unless delivering that message failed: a new attempt starts the worker and takes the message.
    ['a failed ticket whose delivery of an answer failed', true, ticket({ delivery: offline, assignments: [reported('blocked')] }), [answer(9)]],
    ['a working ticket whose input could not be delivered', true, ticket({ delivery: offline }), []],
    ['an ended ticket whose input could not be delivered', false, ticket({ ended, delivery: offline }), []],
  ])('%s', (_name, expected, value, inputs) => {
    expect(canRetry(value, inputs)).toBe(expected)
  })

  it('offers a retry in each person stage a new attempt remedies', () => {
    const value = ticket({ delivery: offline, assignments: [reported('blocked')] })
    expect(ticketStage(value, [answer(9)])).toStrictEqual({ stage: 'person', action: 'delivery' })
    expect(canRetry(value, [answer(9)])).toBe(true)
  })
})
