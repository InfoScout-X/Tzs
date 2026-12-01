/**
 * The §10 tables, checked against themselves.
 *
 * The point of a full state × state matrix is that it asserts the *absences* too: `ended → running`
 * on an assignment, `resolved → mitigating` on a finding, `applied → queued` on a delivery are all
 * moves the specification spends a line forbidding, and a table that quietly grew those edges would
 * still pass a test that only walked the legal ones. Each machine is therefore built from an
 * explicit list of every move it must refuse.
 */
import { describe, expect, it } from 'vitest'
import {
  ASSIGNMENT,
  DELIVERY,
  EFFECT,
  FINDING,
  INTERVENTION,
  MACHINES,
  OUTBOX,
  TICKET,
  TRIGGER,
  IllegalTransitionError,
  advance,
  assertTransition,
  isTerminal,
  type Machine,
} from '@tzs/core'

/** Every ordered pair of distinct states, including both directions of each legal edge. */
function everyPair<S extends string>(machine: Machine<S>): [S, S][] {
  const pairs: [S, S][] = []
  for (const from of machine.states) {
    for (const to of machine.states) {
      if (from !== to) pairs.push([from, to])
    }
  }
  return pairs
}

/** Names a machine the way a failure message should: `assignment: ended → running`. */
function label<S extends string>(machine: Machine<S>, from: S, to: S): string {
  return `${machine.id}: ${from} → ${to}`
}

/** Asserts the whole matrix: exactly the declared edges are legal, everything else refuses. */
function expectExactGraph<S extends string>(machine: Machine<S>, forbidden: readonly [S, S][]): void {
  const legal = new Set(machine.edges.map(edge => `${edge.from}→${edge.to}`))
  for (const [from, to] of everyPair(machine)) {
    const step = advance(machine, from, to)
    const key = `${from}→${to}`
    if (legal.has(key)) expect(step.ok, `${label(machine, from, to)} should be legal`).toBe(true)
    else expect(step.ok, `${label(machine, from, to)} should be refused`).toBe(false)
  }
  for (const [from, to] of forbidden) {
    const step = advance(machine, from, to)
    expect(step.ok, `${label(machine, from, to)} is named in §10 as illegal`).toBe(false)
    if (!step.ok) expect(step.refusal.reason).toBe('not-an-edge')
  }
  expect(new Set(machine.edges.map(edge => edge.from))).not.toContain(undefined)
  for (const edge of machine.edges) {
    expect(machine.states, `${machine.id} edge from ${edge.from}`).toContain(edge.from)
    expect(machine.states, `${machine.id} edge to ${edge.to}`).toContain(edge.to)
    expect(machine.terminal, `${machine.id} has no edge out of ${edge.from}`).not.toContain(edge.from)
    expect(edge.on, `${machine.id} ${edge.from} → ${edge.to} needs an event name`).not.toBe('')
  }
}

describe('trigger', () => {
  it('walks intake, classification, clarification, and the retry window', () => {
    expectExactGraph(TRIGGER, [
      // §10.2: a replay returns the recorded disposition; a failed classification needs a new Trigger.
      ['processed', 'resolving'],
      ['processed', 'failed'],
      ['failed', 'resolving'],
      ['awaiting_clarification', 'processed'],
      ['awaiting_clarification', 'failed'],
      ['retry_wait', 'processed'],
      ['received', 'processed'],
    ])
  })

  it('tells a caller that a replay is not a reclassification', () => {
    const step = advance(TRIGGER, 'processed', 'resolving')
    if (step.ok) throw new Error('expected a refusal')
    expect(step.refusal.instead).toContain('replay')
  })
})

describe('ticket', () => {
  it('only lets a ticket end', () => {
    expectExactGraph(TICKET, [
      // §10.3: `ended → working` would be a resurrection, so it is refused in favour of a successor.
      ['ended', 'open'],
    ])
  })

  it('names the successor as the way to resume work', () => {
    const step = advance(TICKET, 'ended', 'open')
    if (step.ok) throw new Error('expected a refusal')
    expect(step.refusal.instead).toContain('successor')
  })

  it('treats the stage names as a projection rather than a state', () => {
    // `working`, `person`, `idle` are all derived from the assignment history and attention flag.
    // A ticket that could be moved between them would be a second source of truth.
    for (const stage of ['working', 'person', 'idle']) {
      expect(TICKET.states as readonly string[]).not.toContain(stage)
    }
  })
})

describe('assignment', () => {
  it('ends an attempt rather than restarting it', () => {
    expectExactGraph(ASSIGNMENT, [
      // §10.4: a retry is a new row; an ended attempt never runs again.
      ['ended', 'running'],
      ['ended', 'pending'],
      ['running', 'pending'],
    ])
  })

  it('lets a pending attempt end without running, which is what a cancelled launch looks like', () => {
    expect(advance(ASSIGNMENT, 'pending', 'ended').ok).toBe(true)
  })
})

describe('delivery', () => {
  it('applies once and never falls back', () => {
    expectExactGraph(DELIVERY, [
      // §10.5: applied history is immutable, and an older attempt is never rewritten.
      ['applied', 'queued'],
      ['applied', 'consumed'],
      ['applied', 'delivered'],
      ['consumed', 'queued'],
      ['consumed', 'delivered'],
      ['delivered', 'queued'],
      ['cancelled', 'queued'],
      ['superseded', 'queued'],
      ['failed', 'queued'],
    ])
  })

  it('only lets a queued delivery be cancelled or superseded', () => {
    for (const from of ['delivered', 'consumed', 'applied'] as const) {
      expect(advance(DELIVERY, from, 'cancelled').ok, `${from} → cancelled`).toBe(false)
      expect(advance(DELIVERY, from, 'superseded').ok, `${from} → superseded`).toBe(false)
    }
    expect(advance(DELIVERY, 'queued', 'cancelled').ok).toBe(true)
    expect(advance(DELIVERY, 'queued', 'superseded').ok).toBe(true)
  })
})

describe('effect', () => {
  it('requeues a failed effect instead of resurrecting a finished one', () => {
    expectExactGraph(EFFECT, [
      // §10.6: done and cancelled are final; a retry is failed → pending with a later due.
      ['done', 'pending'],
      ['done', 'running'],
      ['cancelled', 'pending'],
      ['cancelled', 'running'],
      ['pending', 'done'],
      ['failed', 'running'],
      ['failed', 'done'],
    ])
  })

  it('keeps the technical retry inside the same row', () => {
    // `failed → pending` is the same effectId coming back, which is why the table has the edge at all.
    const edge = assertTransition(EFFECT, 'failed', 'pending')
    expect(edge.on).toBe('retry-due')
  })
})

describe('outbox', () => {
  it('sends once, or says it does not know', () => {
    expectExactGraph(OUTBOX, [
      ['sent', 'sending'],
      ['sent', 'pending'],
      ['sent', 'retry_wait'],
      ['dead', 'sending'],
      ['dead', 'pending'],
      ['unroutable', 'sending'],
      ['pending', 'sent'],
      ['outcome_unknown', 'pending'],
      ['outcome_unknown', 'sending'],
    ])
  })

  it('reaches dead from the attempt budget as well as from reconciliation', () => {
    const sources = OUTBOX.edges.filter(edge => edge.to === 'dead').map(edge => edge.from)
    expect(sources.sort()).toStrictEqual(['outcome_unknown', 'retry_wait', 'sending'])
  })

  it('does not let an unknown outcome be resolved by guessing', () => {
    // Only reconciliation moves the row; a plain retry would risk the duplicate §10.7 warns about.
    expect(advance(OUTBOX, 'outcome_unknown', 'sent').ok).toBe(true)
    const step = advance(OUTBOX, 'outcome_unknown', 'sent')
    if (step.ok) expect(step.edge.on).toBe('reconciled-sent')
  })
})

describe('finding', () => {
  it('lets a reopened finding climb the ladder again', () => {
    // The §10.8 diagram draws no edge out of `reopened`. Read literally that state would be
    // terminal, so a finding that came back could never be acknowledged, mitigated, or resolved —
    // it could never close. The four edges below are the diagram's own ladder, re-entered.
    const out = FINDING.edges.filter(edge => edge.from === 'reopened').map(edge => edge.to)
    expect(out.sort()).toStrictEqual(['acknowledged', 'mitigating', 'stale', 'suppressed'])
  })

  it('refuses to jump from resolved straight to mitigating', () => {
    expectExactGraph(FINDING, [
      // §10.8: `resolved → mitigating` skips the evidence a reopen records.
      ['resolved', 'mitigating'],
      ['resolved', 'acknowledged'],
      ['resolved', 'suppressed'],
      ['stale', 'open'],
      ['stale', 'acknowledged'],
      ['suppressed', 'resolved'],
      ['acknowledged', 'resolved'],
      ['open', 'mitigating'],
    ])
  })

  it('keeps the failed-intervention edge that makes the destructive budget meaningful', () => {
    const edge = assertTransition(FINDING, 'mitigating', 'open')
    expect(edge.on).toBe('intervention-failed')
  })
})

describe('intervention', () => {
  it('spends a request exactly once', () => {
    expectExactGraph(INTERVENTION, [
      ['executed', 'rejected'],
      ['executed', 'expired'],
      ['rejected', 'executed'],
      ['expired', 'executed'],
      ['requested', 'requested'],
    ])
  })
})

describe('the table as a whole', () => {
  it('starts every machine in a state it knows', () => {
    for (const machine of Object.values(MACHINES) as Machine<string>[]) {
      expect(machine.states, machine.id).toContain(machine.initial)
    }
  })

  it('declares every terminal state as one with no edge out', () => {
    for (const machine of Object.values(MACHINES) as Machine<string>[]) {
      const leaving = new Set(machine.edges.map(edge => edge.from))
      for (const state of machine.terminal) {
        expect(leaving.has(state), `${machine.id}: ${state} is terminal but has an edge out`).toBe(false)
      }
      for (const state of machine.states) {
        if (leaving.has(state)) continue
        expect(machine.terminal, `${machine.id}: ${state} has no edge out but is not declared terminal`).toContain(state)
      }
    }
  })

  it('reaches every declared state from the initial one', () => {
    for (const machine of Object.values(MACHINES) as Machine<string>[]) {
      const reached = new Set<string>([machine.initial])
      let grew = true
      while (grew) {
        grew = false
        for (const edge of machine.edges) {
          if (reached.has(edge.from) && !reached.has(edge.to)) {
            reached.add(edge.to)
            grew = true
          }
        }
      }
      for (const state of machine.states) {
        expect(reached.has(state), `${machine.id}: ${state} is unreachable from ${machine.initial}`).toBe(true)
      }
    }
  })

  it('refuses a state this build has never heard of instead of inventing a move', () => {
    const step = advance(TRIGGER, 'archived' as 'received', 'resolving')
    if (step.ok) throw new Error('expected a refusal')
    expect(step.refusal.reason).toBe('unknown-state')
    expect(step.refusal.instead).toContain('refuse it')
  })

  it('refuses a target state this build has never heard of', () => {
    const step = advance(ASSIGNMENT, 'running', 'paused' as 'ended')
    if (step.ok) throw new Error('expected a refusal')
    expect(step.refusal.reason).toBe('unknown-state')
    expect(step.refusal.instead).toContain('paused')
  })

  it('throws a typed error whose message carries the advice', () => {
    expect(() => assertTransition(FINDING, 'resolved', 'mitigating')).toThrow(IllegalTransitionError)
    expect(() => assertTransition(FINDING, 'resolved', 'mitigating')).toThrow(/resolved → mitigating is not a legal transition/u)
    expect(() => assertTransition(FINDING, 'resolved', 'mitigating')).toThrow(/opened first/u)
  })

  it('answers whether a state is terminal from the declared list', () => {
    expect(isTerminal(TICKET, 'ended')).toBe(true)
    expect(isTerminal(TICKET, 'open')).toBe(false)
    expect(isTerminal(OUTBOX, 'outcome_unknown')).toBe(false)
  })
})
