import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { parseRecord, TicketRecord, type AssignmentRecordValue, type TicketRecordValue } from '@tzs/contracts'
import { recover, recoveryOrder, type RecoveryAction } from '../src/recovery.ts'
import type { InputMarker } from '../src/stage.ts'

const at = (hour: number): string => `2026-11-26T${String(hour).padStart(2, '0')}:00:00.000Z`
const EARLIER = at(8)
const LATER = at(9)

type ReportState = NonNullable<AssignmentRecordValue['report']>['state']

interface TicketOverrides {
  readonly assignments?: readonly unknown[]
  readonly createdAt?: string
  readonly id?: string
}

const assignment = (overrides: Partial<AssignmentRecordValue> = {}): unknown => ({
  id: randomUUID(),
  state: 'ended',
  attempt: 1,
  leaseEpoch: 0,
  createdAt: EARLIER,
  ...overrides,
})

const reported = (state: ReportState, overrides: Partial<AssignmentRecordValue> = {}): unknown =>
  assignment({ report: { state, summary: '', at: EARLIER }, ...overrides })

const ticket = (overrides: TicketOverrides = {}): TicketRecordValue => {
  const base = {
    id: overrides.id ?? randomUUID(),
    title: 'Fix the flaky test',
    decisionId: randomUUID(),
    mandate: {
      strength: 'explicit' as const,
      policyVersion: 'v1',
      basis: { via: 'addressed' as const, addressed: 'mention' as const },
      actor: { source: 'local', id: 'u1' },
      scope: 'personal' as const,
    },
    channels: [{ source: 'local', thread: 'thread-1', address: { id: 'c1' } }],
    origin: { triggerId: randomUUID(), triggerIds: [randomUUID()] },
    createdAt: overrides.createdAt ?? EARLIER,
    updatedAt: EARLIER,
    revision: 1,
    assignments: overrides.assignments ?? [reported('waiting')],
  }
  return parseRecord(TicketRecord, 'ticket', base)
}

const input = (hour: number, overrides: Partial<InputMarker> = {}): InputMarker =>
  ({ at: at(hour), human: true, ...overrides })

/** Narrow to the restart branch, or fail with what the rule actually chose. */
function restartNote(action: RecoveryAction): string {
  if (action.action !== 'restart') throw new Error(`expected a restart, got a ${action.action}`)
  return action.note
}

describe('recover', () => {
  it.each<ReportState>(['waiting', 'ready', 'blocked', 'failed'])('keeps the session when the last report was %s', (state) => {
    expect(recover(ticket({ assignments: [reported(state)] }), [])).toStrictEqual({ action: 'resume', inputs: [] })
  })

  it('keeps the session of an attempt that reported before it ended', () => {
    // A report followed by the process ending is the normal shape of a host shutdown: the worker
    // wrote where it got to, then the host stopped it. Nothing about that argues for a restart.
    expect(recover(ticket({ assignments: [reported('ready', { state: 'ended', endedAt: LATER })] }), []))
      .toStrictEqual({ action: 'resume', inputs: [] })
  })

  it('restarts an attempt that died mid-turn', () => {
    // `running` with no report means the worker was in the middle of something when the host
    // stopped. Continuing against half-written state is what this rule exists to prevent.
    const note = restartNote(recover(ticket({ assignments: [assignment({ state: 'running', startedAt: EARLIER })] }), []))
    expect(note).toContain('host stopped')
    expect(note).toContain('do not assume')
  })

  it('names the state it could not resume from', () => {
    expect(restartNote(recover(ticket({ assignments: [reported('progress')] }), [])))
      .toContain('last state: progress')
  })

  it('restarts a ticket that never reported at all', () => {
    expect(restartNote(recover(ticket({ assignments: [] }), []))).toContain('without a report')
  })

  it('reads the latest report rather than the latest attempt', () => {
    // The newest attempt may be the one the host lost, while an earlier attempt left a durable
    // report. The question is where the ticket's state last landed, not which row is last.
    const ticketState = ticket({
      assignments: [
        reported('waiting'),
        assignment({ state: 'running', startedAt: LATER, attempt: 2 }),
      ],
    })
    expect(recover(ticketState, []).action).toBe('resume')
  })

  it('delivers only what arrived after the report', () => {
    // Earlier inputs the worker already saw; delivering them again would duplicate work the
    // ticket has already accounted for.
    const action = recover(ticket({ assignments: [reported('waiting')] }), [input(7), input(9), input(10)])
    expect(action).toStrictEqual({ action: 'resume', inputs: [input(9), input(10)] })
  })

  it('delivers nothing that arrived at the instant of the report', () => {
    // Half-open on the lower bound: an input stamped the same millisecond as the report is one
    // the worker's report already covers.
    const action = recover(ticket({ assignments: [reported('waiting')] }), [input(8)])
    expect(action).toStrictEqual({ action: 'resume', inputs: [] })
  })

  it('carries the follow-through flags on the inputs it returns', () => {
    const context = input(10, { context: true })
    const bot = input(11, { human: false })
    expect(recover(ticket({ assignments: [reported('waiting')] }), [context, bot]))
      .toStrictEqual({ action: 'resume', inputs: [context, bot] })
  })

  it('does not mutate the inputs it was given', () => {
    const inputs = [input(7), input(9)]
    recover(ticket({ assignments: [reported('waiting')] }), inputs)
    expect(inputs).toStrictEqual([input(7), input(9)])
  })

  it('restarts when an input after the last report already reached the worker (§9.1.4)', () => {
    const note = restartNote(
      recover(ticket({ assignments: [reported('waiting')] }), [input(9, { reachedWorker: true })]),
    )
    expect(note).toContain('reached the worker')
    expect(note).toContain('host stopped')
    expect(note).not.toMatch(/[\u4e00-\u9fff]/u)
  })

  it('still resumes when an input after the report has not reached the worker yet', () => {
    const queued = input(9, { reachedWorker: false })
    expect(recover(ticket({ assignments: [reported('waiting')] }), [queued])).toStrictEqual({
      action: 'resume',
      inputs: [queued],
    })
  })

  it('ignores reachedWorker on inputs at or before the latest report', () => {
    expect(
      recover(ticket({ assignments: [reported('waiting')] }), [
        input(7, { reachedWorker: true }),
        input(8, { reachedWorker: true }),
      ]),
    ).toStrictEqual({ action: 'resume', inputs: [] })
  })
})

describe('recoveryOrder', () => {
  const oldest = ticket({ createdAt: at(1), id: '00000000-0000-4000-8000-000000000001' })
  const middle = ticket({ createdAt: at(2), id: '00000000-0000-4000-8000-000000000002' })
  const newest = ticket({ createdAt: at(3), id: '00000000-0000-4000-8000-000000000003' })

  it('starts with the ticket that has waited longest', () => {
    // Newest-first would let a steady arrival of work keep pushing the oldest ticket out of
    // every pass; the ordering is what makes "no starvation" true rather than hoped for.
    expect(recoveryOrder([newest, oldest, middle]).map(t => t.id))
      .toStrictEqual([oldest.id, middle.id, newest.id])
  })

  it('breaks a tie by id so the order does not depend on the query', () => {
    const first = ticket({ createdAt: at(5), id: '00000000-0000-4000-8000-00000000000a' })
    const second = ticket({ createdAt: at(5), id: '00000000-0000-4000-8000-00000000000b' })
    expect(recoveryOrder([second, first]).map(t => t.id)).toStrictEqual([first.id, second.id])
    expect(recoveryOrder([first, second]).map(t => t.id)).toStrictEqual([first.id, second.id])
  })

  it('does not reorder the array it was given', () => {
    const tickets = [newest, oldest]
    recoveryOrder(tickets)
    expect(tickets).toStrictEqual([newest, oldest])
  })

  it('accepts an empty list', () => {
    expect(recoveryOrder([])).toStrictEqual([])
  })
})
