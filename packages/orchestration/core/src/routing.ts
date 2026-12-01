/**
 * `§9.1.3` model routing: which route a given request runs under.
 *
 * Every role resolves down a chain and stops at the first answer. The chains differ because the
 * roles do: a worker's route can be overridden on a single ticket, while the router's chain ends
 * at an installation default that is a reference, never a thing to write back.
 * @module @tzs/core/routing
 */

/** A provider/model pair, plus the reasoning effort when one was chosen. */
export interface Route {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string
}

/** One entry in a chain: a route and where it came from, so the panel can explain the choice. */
export interface RouteCandidate {
  readonly route: Route
  readonly source: string
}

/** The inputs the four chains read (`§9.1.3`). */
export interface RouteInputs {
  /** A route chosen on the ticket itself, which outranks everything for a worker. */
  readonly ticketOverride?: Route
  /** The origin's newest durable choice, from its settings. */
  readonly originSelection?: Route
  /** `ConfigSnapshot.executor.model`, the configured executor route. */
  readonly configModel?: Route
  /** The origin's lead session route, only consulted live and only when nothing durably chose. */
  readonly liveOriginLead?: Route
  /** The router's pin (`settings.eval.model`). */
  readonly routerPin?: Route
  /** The session's current route, read from the agent. */
  readonly sessionCurrent?: Route
  /** The installation default: a reference the chains end at, never a durable choice. */
  readonly installationDefault?: Route
  /** A route configured for the classifying/reviewing helper. */
  readonly helperSelection?: Route
  /** The ticket's or origin's durable choice for the helper, when one exists. */
  readonly helperOverride?: Route
}

/** A resolved route and the source that supplied it. */
export interface RouteDecision {
  readonly route: Route
  readonly source: string
}

/**
 * Pick the first candidate that exists, in order.
 *
 * ``undefined`` in the middle of a chain is the normal case: most tickets override nothing.
 * @param candidates - the chain, highest priority first.
 * @returns the first present candidate, or `undefined` when the chain is empty.
 */
function first(candidates: readonly (RouteCandidate | undefined)[]): RouteDecision | undefined {
  for (const candidate of candidates) {
    if (candidate !== undefined) return { route: candidate.route, source: candidate.source }
  }
  return undefined
}

/**
 * The chain a worker's request resolves down (`§9.1.3` row 1).
 *
 * Ticket override first, because a person who pinned a route for this piece of work meant it.
 * Then the origin's newest durable choice, which survives restarts. Then the configured executor
 * route. The live lead session comes last and only exists while that session does — which is
 * exactly why it cannot be the second entry: a restart would silently reroute every ticket.
 * @param inputs - the routes available.
 * @returns the route to use and where it came from.
 */
export function workerRoute(inputs: RouteInputs): RouteDecision {
  const candidates = [
    inputs.ticketOverride === undefined ? undefined : { route: inputs.ticketOverride, source: 'ticket-override' },
    inputs.originSelection === undefined ? undefined : { route: inputs.originSelection, source: 'origin-selection' },
    inputs.configModel === undefined ? undefined : { route: inputs.configModel, source: 'config-executor-model' },
    inputs.liveOriginLead === undefined ? undefined : { route: inputs.liveOriginLead, source: 'live-origin-lead' },
    inputs.installationDefault === undefined ? undefined : { route: inputs.installationDefault, source: 'installation-default' },
  ]
  const decision = first(candidates)
  if (decision === undefined) throw new Error('no route is configured for a worker; set executor.model or seed the origin')
  return decision
}

/**
 * The chain the evaluating router resolves down (`§9.1.3` row 2).
 *
 * The pin, then the session's current route, then the installation default. The default is read
 * but never written back: `§9.1.3` forbids it, because a request that happens to resolve while
 * nothing is pinned would otherwise mutate the installation for every later session.
 * @param inputs - the routes available.
 * @returns the route to use and where it came from.
 */
export function routerRoute(inputs: RouteInputs): RouteDecision {
  const candidates = [
    inputs.routerPin === undefined ? undefined : { route: inputs.routerPin, source: 'router-pin' },
    inputs.sessionCurrent === undefined ? undefined : { route: inputs.sessionCurrent, source: 'session-current' },
    inputs.installationDefault === undefined ? undefined : { route: inputs.installationDefault, source: 'installation-default' },
  ]
  const decision = first(candidates)
  if (decision === undefined) throw new Error('no route is configured for the router; pin eval.model or select one in the session')
  return decision
}

/**
 * The chain a classifying or reviewing helper resolves down (`§9.1.3` row 3).
 *
 * The ticket's or origin's durable choice first, then the explicitly configured helper route.
 * A helper never inherits the worker's route: `§9.1.3` marks any downgrade of an explicit helper
 * configuration as an audited event, which only makes sense if the configuration was consulted.
 * @param inputs - the routes available.
 * @returns the route to use and where it came from.
 */
export function helperRoute(inputs: RouteInputs): RouteDecision {
  const candidates = [
    inputs.helperOverride === undefined ? undefined : { route: inputs.helperOverride, source: 'helper-override' },
    inputs.helperSelection === undefined ? undefined : { route: inputs.helperSelection, source: 'helper-config' },
    inputs.configModel === undefined ? undefined : { route: inputs.configModel, source: 'config-executor-model' },
  ]
  const decision = first(candidates)
  if (decision === undefined) throw new Error('no route is configured for a helper; set a helper model or an executor model')
  return decision
}
