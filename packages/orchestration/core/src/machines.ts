/**
 * The eight §10 state machines, as data.
 *
 * Every transition in this repository goes through one of these tables and then through the Engine
 * Decider (§3.7); no observer, effect, or watchdog writes a state column on its own. Keeping the
 * tables declarative means a missing edge is a one-line diff and the conformance test can walk the
 * full state × state matrix instead of sampling the moves someone remembered to write down.
 *
 * A refused move is a returned value, not an exception, because the caller usually needs to write an
 * audit row naming what it refused. {@link assertTransition} is the throwing form for the Decider.
 */
import { TzsError } from '@tzs/error'

/** Which machine a refusal came from; also the aggregate name in the audit row. */
export type MachineId =
  | 'trigger'
  | 'ticket'
  | 'assignment'
  | 'delivery'
  | 'effect'
  | 'outbox'
  | 'finding'
  | 'intervention'

/** One legal move, with the event name the audit row records. */
export interface Edge<S extends string> {
  readonly from: S
  readonly to: S
  readonly on: string
}

/** A complete machine: its states, the one it starts in, the ones it cannot leave, and its edges. */
export interface Machine<S extends string> {
  readonly id: MachineId
  readonly states: readonly S[]
  readonly initial: S
  readonly terminal: readonly S[]
  readonly edges: readonly Edge<S>[]
  /**
   * What a caller should do instead when a move *out of* this state is refused. Keyed by state
   * rather than by edge because the useful advice depends on where the row is, not on where it was
   * headed: "ended" always means "open a new one", never "try a different target".
   */
  readonly hints: Partial<Record<S, string>>
}

/** Why a move was refused. */
export type RefusalReason = 'unknown-state' | 'not-an-edge'

/** A refused move, carrying the advice that keeps the caller from retrying the same thing. */
export interface Refusal<S extends string> {
  readonly machine: MachineId
  readonly from: S
  readonly to: S
  readonly reason: RefusalReason
  readonly instead: string
}

/** The outcome of asking whether one move is legal. */
export type Step<S extends string> =
  | { readonly ok: true; readonly edge: Edge<S> }
  | { readonly ok: false; readonly refusal: Refusal<S> }

/** §10.2 Trigger. `processed` replays return the first result; `failed` needs a new Trigger. */
export const TRIGGER: Machine<'received' | 'resolving' | 'awaiting_clarification' | 'retry_wait' | 'processed' | 'failed'> = {
  id: 'trigger',
  states: ['received', 'resolving', 'awaiting_clarification', 'retry_wait', 'processed', 'failed'],
  initial: 'received',
  terminal: ['processed', 'failed'],
  edges: [
    { from: 'received', to: 'resolving', on: 'intake' },
    { from: 'resolving', to: 'processed', on: 'classified' },
    { from: 'resolving', to: 'awaiting_clarification', on: 'clarification-needed' },
    { from: 'awaiting_clarification', to: 'resolving', on: 'answered' },
    { from: 'resolving', to: 'retry_wait', on: 'classifier-retry' },
    { from: 'retry_wait', to: 'resolving', on: 'retry-due' },
    { from: 'resolving', to: 'failed', on: 'classifier-exhausted' },
  ],
  hints: {
    processed: 'a replay returns the recorded disposition instead of classifying again, so no new Trigger is needed',
    failed: 'classification is out of attempts; intake a new Trigger rather than reviving this one',
    retry_wait: 'the row left `resolving` for a persisted retry window; wait for `availableAt` and let the pass move it',
  },
}

/**
 * §10.3 Ticket, expressed as the two things a ticket actually persists: whether it ended and, if it
 * did, why. The four stage names are a derived projection of those plus the assignment history, so
 * they are not states here — `working → person/review` is a change of projection, not of the row.
 */
export const TICKET: Machine<'open' | 'ended'> = {
  id: 'ticket',
  states: ['open', 'ended'],
  initial: 'open',
  terminal: ['ended'],
  edges: [{ from: 'open', to: 'ended', on: 'ended' }],
  hints: {
    ended: 'an ended ticket never resumes; create a successor and link it with `successorOf`',
  },
}

/** §10.4 Assignment. A retry is a new row, never this one going back to `running`. */
export const ASSIGNMENT: Machine<'pending' | 'running' | 'ended'> = {
  id: 'assignment',
  states: ['pending', 'running', 'ended'],
  initial: 'pending',
  terminal: ['ended'],
  edges: [
    { from: 'pending', to: 'running', on: 'launched' },
    { from: 'pending', to: 'ended', on: 'cancelled' },
    { from: 'running', to: 'ended', on: 'turn-ended' },
  ],
  hints: {
    ended: 'a retry or resume creates a new Assignment on the same ticket; an ended attempt is history',
  },
}

/** §10.5 InputDelivery. `applied` is the barrier release; cross-attempt rewrites are new rows. */
export const DELIVERY: Machine<'queued' | 'delivered' | 'consumed' | 'applied' | 'failed' | 'cancelled' | 'superseded'> = {
  id: 'delivery',
  states: ['queued', 'delivered', 'consumed', 'applied', 'failed', 'cancelled', 'superseded'],
  initial: 'queued',
  terminal: ['applied', 'failed', 'cancelled', 'superseded'],
  edges: [
    { from: 'queued', to: 'delivered', on: 'delivered' },
    { from: 'delivered', to: 'consumed', on: 'claimed' },
    { from: 'consumed', to: 'applied', on: 'checkpoint' },
    { from: 'queued', to: 'failed', on: 'delivery-failed' },
    { from: 'delivered', to: 'failed', on: 'delivery-failed' },
    { from: 'consumed', to: 'failed', on: 'delivery-failed' },
    { from: 'queued', to: 'cancelled', on: 'ticket-stopped' },
    { from: 'queued', to: 'superseded', on: 'revised' },
  ],
  hints: {
    applied: 'an applied delivery is history; a resend on the next attempt is a new Delivery row',
    failed: 'a failed delivery is retried by inserting a new row for the next attempt',
    cancelled: 'the ticket stopped; a later turn gets a new Delivery',
    superseded: 'the input was replaced; the replacement is its own Delivery',
  },
}

/**
 * §10.6 Effect rows. `retry_wait` is derived from `due` rather than persisted (§7.1), so a failed
 * effect returning to the queue is `failed → pending` with a later `due`.
 */
export const EFFECT: Machine<'pending' | 'running' | 'done' | 'failed' | 'cancelled'> = {
  id: 'effect',
  states: ['pending', 'running', 'done', 'failed', 'cancelled'],
  initial: 'pending',
  terminal: ['done', 'cancelled'],
  edges: [
    { from: 'pending', to: 'running', on: 'claimed' },
    { from: 'running', to: 'done', on: 'succeeded' },
    { from: 'running', to: 'failed', on: 'failed' },
    { from: 'running', to: 'cancelled', on: 'cancelled' },
    { from: 'failed', to: 'pending', on: 'retry-due' },
  ],
  hints: {
    done: 'a completed effect is not re-run; enqueue a new key if the work must happen again',
    cancelled: 'a cancelled effect is final; a new `(kind, key)` is how the work is queued again',
    pending: 'a pending row is waiting on `due`; shutdown drains it rather than cancelling it',
    running: 'a running row is owned by one worker until it reports done or failed',
  },
}

/**
 * §10.7 Outbox. `dead` is reachable from the send path (the attempt budget runs out while sending),
 * from `outcome_unknown` after reconciliation, and from `retry_wait` when the row comes back with the
 * budget already spent. `unroutable` is known as soon as the Origin is missing, which can be before
 * or during the first send.
 */
export const OUTBOX: Machine<'pending' | 'sending' | 'sent' | 'retry_wait' | 'outcome_unknown' | 'dead' | 'unroutable'> = {
  id: 'outbox',
  states: ['pending', 'sending', 'sent', 'retry_wait', 'outcome_unknown', 'dead', 'unroutable'],
  initial: 'pending',
  terminal: ['sent', 'dead', 'unroutable'],
  edges: [
    { from: 'pending', to: 'sending', on: 'send-started' },
    { from: 'sending', to: 'sent', on: 'send-accepted' },
    { from: 'sending', to: 'retry_wait', on: 'send-failed' },
    { from: 'sending', to: 'outcome_unknown', on: 'send-unconfirmed' },
    { from: 'sending', to: 'dead', on: 'attempts-exhausted' },
    { from: 'retry_wait', to: 'pending', on: 'retry-due' },
    { from: 'retry_wait', to: 'dead', on: 'attempts-exhausted' },
    { from: 'outcome_unknown', to: 'sent', on: 'reconciled-sent' },
    { from: 'outcome_unknown', to: 'retry_wait', on: 'reconciled-unsent' },
    { from: 'outcome_unknown', to: 'dead', on: 'reconciled-dead' },
    { from: 'sending', to: 'unroutable', on: 'origin-missing' },
  ],
  hints: {
    sent: 'a sent row is final; a redelivery is a new row on a new key',
    dead: 'the attempt budget is spent; a person may requeue by inserting a new row, which must not repeat the business effect',
    unroutable: 'the Origin does not exist; the message needs a person to pick a destination',
    outcome_unknown: 'the send result is unknown; reconcile before either sending again or declaring it dead',
  },
}

/**
 * §10.8 WatchdogFinding.
 *
 * The diagram in §10.8 draws no edge out of `reopened`, which would make it a terminal state: a
 * finding that came back could never be acknowledged, mitigated, or suppressed again, so it could
 * never close. The four edges below restore the ladder for it. `mitigating → open` already exists in
 * the diagram, so re-entering at `acknowledged` rather than `open` is the same rung.
 */
export const FINDING: Machine<
  'open' | 'acknowledged' | 'mitigating' | 'resolved' | 'stale' | 'suppressed' | 'reopened'
> = {
  id: 'finding',
  states: ['open', 'acknowledged', 'mitigating', 'resolved', 'stale', 'suppressed', 'reopened'],
  initial: 'open',
  terminal: ['stale'],
  edges: [
    { from: 'open', to: 'acknowledged', on: 'acknowledged' },
    { from: 'acknowledged', to: 'mitigating', on: 'intervening' },
    { from: 'mitigating', to: 'resolved', on: 'progressed' },
    { from: 'mitigating', to: 'open', on: 'intervention-failed' },
    { from: 'open', to: 'stale', on: 'lease-changed' },
    { from: 'open', to: 'suppressed', on: 'suppressed' },
    { from: 'suppressed', to: 'reopened', on: 'condition-cleared' },
    { from: 'resolved', to: 'reopened', on: 'fingerprint-returned' },
    { from: 'reopened', to: 'acknowledged', on: 'acknowledged' },
    { from: 'reopened', to: 'mitigating', on: 'intervening' },
    { from: 'reopened', to: 'stale', on: 'lease-changed' },
    { from: 'reopened', to: 'suppressed', on: 'suppressed' },
  ],
  hints: {
    resolved: 'a finding that came back is reopened first; `resolved → mitigating` would skip the evidence',
    stale: 'the lease that produced this finding is gone; a new lease gets its own finding (§9.1.5)',
    suppressed: 'suppression is lifted by reopening, not by writing the next state directly',
  },
}

/** §10.9 InterventionRequest. `requestId` is used once; a repeat decide is a `conflict`. */
export const INTERVENTION: Machine<'requested' | 'executed' | 'rejected' | 'expired'> = {
  id: 'intervention',
  states: ['requested', 'executed', 'rejected', 'expired'],
  initial: 'requested',
  terminal: ['executed', 'rejected', 'expired'],
  edges: [
    { from: 'requested', to: 'executed', on: 'approved' },
    { from: 'requested', to: 'rejected', on: 'rejected' },
    { from: 'requested', to: 'expired', on: 'expired' },
  ],
  hints: {
    executed: 'the request id is spent; a further intervention needs a new request',
    rejected: 'a rejected request is spent; ask again only if the condition is still observed',
    expired: 'the request outlived `expiresAt`; a new finding status needs a new request',
  },
}

/** Every machine, by id. */
export const MACHINES = {
  trigger: TRIGGER,
  ticket: TICKET,
  assignment: ASSIGNMENT,
  delivery: DELIVERY,
  effect: EFFECT,
  outbox: OUTBOX,
  finding: FINDING,
  intervention: INTERVENTION,
} as const

/**
 * Ask whether one move is legal.
 * @param machine - The table to consult.
 * @param from - Current state, as the row stores it.
 * @param to - Requested state.
 * @returns The matching edge, or a refusal naming what to do instead.
 */
export function advance<S extends string>(machine: Machine<S>, from: S, to: S): Step<S> {
  if (!machine.states.includes(from)) {
    return {
      ok: false,
      refusal: {
        machine: machine.id,
        from,
        to,
        reason: 'unknown-state',
        instead: `the row holds a state this build does not know (${machine.id}: ${String(from)}); refuse it rather than guessing which transition was meant`,
      },
    }
  }
  const edge = machine.edges.find(candidate => candidate.from === from && candidate.to === to)
  if (edge !== undefined) return { ok: true, edge }
  if (!machine.states.includes(to)) {
    return {
      ok: false,
      refusal: {
        machine: machine.id,
        from,
        to,
        reason: 'unknown-state',
        instead: `this build does not know the state ${String(to)} for ${machine.id}; one of ${machine.states.join(', ')} was meant`,
      },
    }
  }
  return {
    ok: false,
    refusal: {
      machine: machine.id,
      from,
      to,
      reason: 'not-an-edge',
      instead: machine.hints[from]
        ?? `no edge leaves ${machine.id}:${from}; record the refusal in the audit log instead of forcing the column`,
    },
  }
}

/** Refusal of a move the table does not allow, carrying the advice from {@link advance}. */
export class IllegalTransitionError extends TzsError {
  /** Fixed code so the HTTP layer can map it without reading the message. */
  declare readonly code: 'illegal-transition'

  constructor(refusal: Refusal<string>) {
    super(`${refusal.machine}: ${refusal.from} → ${refusal.to} is not a legal transition; ${refusal.instead}`, 'illegal-transition')
  }
}

/**
 * Ask for one move and refuse loudly when it is not in the table.
 * @throws {IllegalTransitionError} When the move is not a declared edge.
 */
export function assertTransition<S extends string>(machine: Machine<S>, from: S, to: S): Edge<S> {
  const step = advance(machine, from, to)
  if (!step.ok) throw new IllegalTransitionError(step.refusal)
  return step.edge
}

/** Terminal states of a machine: the ones with no legal move out of them. */
export function isTerminal<S extends string>(machine: Machine<S>, state: S): boolean {
  return machine.terminal.includes(state)
}
