/**
 * The Decider: the one place a command is checked before it can change anything (`§3` item 7).
 *
 * Every write in `engine.ts` already refuses states it cannot move. What was missing is the
 * part of `§3` that is *not* about state: identity, revision, permission, budget. Those are
 * four different questions with four different answers, and answering them ad hoc inside each
 * command is how one command ends up checking revision while another forgets.
 *
 * So this module is deliberately small and deliberately dumb: it takes facts a caller already
 * has and returns the first objection, or nothing. It never reads the store, never writes, and
 * never decides *what* to do — a checker that also acted would be a second writer, which is
 * exactly what `§3` forbids.
 */
import { ApiError } from '@tzs/contracts'
import { checkBudget, type RunCost } from './cost.ts'

/** Who is asking, and in what capacity (`§8.1`'s four bodies). */
export type Principal = 'root_user' | 'admin' | 'watchdog' | 'worker'

/**
 * Whom each principal may act for.
 *
 * Indexed by the principal, not by the subject: asking "may a worker act for a person" is the
 * question a command actually poses. Root and admin cover every body; the watchdog and a
 * worker speak only for themselves, which is the runtime half of `§8.12`'s narrow interfaces —
 * a worker that could file a person's verdict would need no interface split at all.
 */
const MAY_ACT_FOR: Readonly<Record<Principal, readonly Principal[]>> = {
  root_user: ['root_user', 'admin', 'watchdog', 'worker'],
  admin: ['root_user', 'admin', 'watchdog', 'worker'],
  watchdog: ['watchdog'],
  worker: ['worker'],
}

/** Facts a command carries that the Decider is expected to check. */
export interface CommandFacts {
  /** Who sent this command. */
  readonly principal: Principal
  /** Who the command says it acts for. A worker may only act for itself. */
  readonly actsFor: Principal
  /** The revision the caller believes it is acting on, when it has one. */
  readonly expectedRevision?: number
  /** The revision the row actually holds. */
  readonly revision: number
  /** Whether the aggregate can still be written at all (an ended ticket cannot). */
  readonly closed: boolean
  /** What this command would cost, when it is a paid action. */
  readonly cost?: RunCost
  /** The ledger so far, when the caller tracks one. */
  readonly spentUsd?: number
  /** The ceiling, when one is configured. */
  readonly limitUsd?: number
  /** Whether the ticket has made real progress (`§9.5`: progress beats a soft budget). */
  readonly hasProgress?: boolean
  /** Whether the budget only warns (`§9.5`). */
  readonly softBudget?: boolean
}

/**
 * The first thing wrong with a command, or nothing.
 *
 * Order is part of the contract: identity before revision, because a caller who has no right
 * to act should not learn whether their revision was current. Then closed, then revision,
 * then budget — the cheap checks first, and the one that depends on money last, since cost is
 * the only fact here that can be absent without the command being malformed.
 */
export function objection(facts: CommandFacts): ApiError | undefined {
  if (!MAY_ACT_FOR[facts.principal].includes(facts.actsFor)) {
    return new ApiError(
      'unauthorized',
      `${facts.principal} may not act for ${facts.actsFor}`,
    )
  }
  if (facts.closed) return new ApiError('ticket-ended', 'This ticket has ended')
  if (facts.expectedRevision !== undefined && facts.expectedRevision !== facts.revision) {
    return new ApiError('stale-revision', 'State has changed; please refresh')
  }
  if (facts.cost !== undefined && facts.limitUsd !== undefined && facts.limitUsd !== null) {
    const refusal = checkBudget(
      { usd: facts.cost.usd, unpriced: facts.cost.unpriced },
      {
        spentUsd: facts.spentUsd ?? 0,
        limitUsd: facts.limitUsd,
        hasProgress: facts.hasProgress ?? false,
        soft: facts.softBudget ?? false,
      },
    )
    if (refusal === 'cost-unknown') return new ApiError('budget-exceeded', 'Cost is unknown and cannot be checked against the budget')
    if (refusal === 'cost-overflow') return new ApiError('budget-exceeded', 'Cost exceeds the safely representable numeric range')
    if (refusal === 'budget-exceeded') return new ApiError('budget-exceeded', 'Budget limit exceeded')
  }
  return undefined
}

/**
 * The same check, as an assertion, for call sites where a refusal is not a value.
 *
 * Kept next to {@link objection} rather than derived from it at every caller: `throw objection(...)`
 * type-checks but throws `undefined` in the accepted case, which is a crash the type system
 * will happily let through.
 */
export function assertCommand(facts: CommandFacts): void {
  const refusal = objection(facts)
  if (refusal !== undefined) throw refusal
}
