import { describe, expect, it } from 'vitest'
import { helperRoute, routerRoute, workerRoute, type Route } from '../src/routing.ts'

const route = (model: string): Route => ({ provider: 'test', model })

// Distinct models per source so a failure names which link in the chain answered.
const ticketOverride = route('ticket')
const originSelection = route('origin')
const configModel = route('config')
const liveOriginLead = route('live')
const installationDefault = route('default')
const routerPin = route('pin')
const sessionCurrent = route('session')
const helperSelection = route('helper')
const helperOverride = route('helper-override')

describe('workerRoute', () => {
  it('prefers the route pinned on the ticket', () => {
    expect(workerRoute({ ticketOverride, originSelection, configModel, liveOriginLead, installationDefault }))
      .toStrictEqual({ route: ticketOverride, source: 'ticket-override' })
  })

  it('falls back to the origin’s durable choice', () => {
    expect(workerRoute({ originSelection, configModel, liveOriginLead, installationDefault }))
      .toStrictEqual({ route: originSelection, source: 'origin-selection' })
  })

  it('falls back to the configured executor route', () => {
    expect(workerRoute({ configModel, liveOriginLead, installationDefault }))
      .toStrictEqual({ route: configModel, source: 'config-executor-model' })
  })

  it('consults the live lead session only after every durable choice', () => {
    // A restart ends the lead session. If it ranked above a durable choice, every ticket would be
    // silently rerouted by the act of restarting the Host.
    expect(workerRoute({ configModel, liveOriginLead })).toStrictEqual({ route: configModel, source: 'config-executor-model' })
    expect(workerRoute({ liveOriginLead, installationDefault })).toStrictEqual({ route: liveOriginLead, source: 'live-origin-lead' })
  })

  it('ends at the installation default', () => {
    expect(workerRoute({ installationDefault })).toStrictEqual({ route: installationDefault, source: 'installation-default' })
  })

  it('refuses to invent a route when nothing configured one', () => {
    expect(() => workerRoute({})).toThrow(/no route is configured for a worker/u)
  })
})

describe('routerRoute', () => {
  it('prefers the pin', () => {
    expect(routerRoute({ routerPin, sessionCurrent, installationDefault }))
      .toStrictEqual({ route: routerPin, source: 'router-pin' })
  })

  it('falls back to the session’s current route', () => {
    expect(routerRoute({ sessionCurrent, installationDefault })).toStrictEqual({ route: sessionCurrent, source: 'session-current' })
  })

  it('reads the installation default without writing it back', () => {
    // The inputs object is not mutated; the caller is the one that must not persist this choice.
    const inputs = { installationDefault } as const
    expect(routerRoute(inputs)).toStrictEqual({ route: installationDefault, source: 'installation-default' })
    expect(inputs).toStrictEqual({ installationDefault })
  })

  it('never consults the worker’s chain', () => {
    // An executor route must not leak into classification: the classifier runs before a ticket
    // exists, and pricing it with the worker's model would make the two indistinguishable.
    expect(() => routerRoute({ ticketOverride, originSelection, configModel, liveOriginLead }))
      .toThrow(/no route is configured for the router/u)
  })

  it('refuses to invent a route when nothing configured one', () => {
    expect(() => routerRoute({})).toThrow(/no route is configured for the router/u)
  })
})

describe('helperRoute', () => {
  it('prefers a durable choice for the helper', () => {
    expect(helperRoute({ helperOverride, helperSelection, configModel }))
      .toStrictEqual({ route: helperOverride, source: 'helper-override' })
  })

  it('falls back to the configured helper route', () => {
    expect(helperRoute({ helperSelection, configModel })).toStrictEqual({ route: helperSelection, source: 'helper-config' })
  })

  it('falls back to the executor route only when no helper route was configured', () => {
    expect(helperRoute({ configModel })).toStrictEqual({ route: configModel, source: 'config-executor-model' })
  })

  it('refuses to invent a route when nothing configured one', () => {
    expect(() => helperRoute({})).toThrow(/no route is configured for a helper/u)
  })
})
