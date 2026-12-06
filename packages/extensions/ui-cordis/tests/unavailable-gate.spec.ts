/**
 * 复用形态: F1 | 来源: packages/client/ui-agent-preset/tests/availability.spec.ts 的替身 Context 形态
 *
 * The Cordis sidebar entry under a Host that declares the dynamic runner
 * unavailable: the badge is still drawn, disabled, and nothing reads the runner.
 */

import { describe, expect, it } from 'vitest'
import type { Context } from '@tzs/cordis'
import { apply, CORDIS_CAPABILITY_ENDPOINTS, declaresCapabilityUnavailable } from '../src/client/index.ts'
import { CordisUnavailableEntry } from '../src/client/CordisUnavailableEntry.tsx'

/** The report as the page holds it, with every Cordis endpoint in one state. */
const reportWith = (state: 'available' | 'unavailable') => ({
  ready: true,
  status: 'ready' as const,
  checkedAt: '2026-12-06T00:00:00.000Z',
  receivedAt: 1,
  endpoints: new Map(CORDIS_CAPABILITY_ENDPOINTS.map(endpoint => [endpoint, {
    id: endpoint.replace('/', '.'),
    endpoint,
    consumer: 'ui-cordis',
    requirement: 'optional' as const,
    state,
    requestPolicy: state === 'available' ? 'send' as const : 'do-not-send' as const,
  }])),
  missingRequired: [],
})

/**
 * A Context that records what the plugin registers and counts runner reads.
 * @param state - what the capability report declares for the runner.
 * @returns the fake context plus the recorded calls.
 */
function harness(state: 'available' | 'unavailable') {
  const registered: { id: string | undefined; component: unknown }[] = []
  const runnerReads: string[] = []
  const ctx = {
    locale: { bind: () => (key: string) => key, register: () => () => {} },
    remote: {
      $capabilitiesRefresh: async () => reportWith(state),
      $capabilities: undefined,
      $on: () => () => {},
      dynamicCordisRunner: {
        inventory: async () => { runnerReads.push('inventory'); return { ok: true as const, value: [] } },
      },
    },
    effect: (fn: () => unknown) => { const disposer = fn(); return () => { if (typeof disposer === 'function') disposer() } },
    slots: {
      inject: (_name: string, register: () => unknown) => register(),
      register: (options: { id?: string }, component: unknown) => {
        registered.push({ id: options.id, component })
        return () => {}
      },
    },
    inject: () => { throw new Error('the unavailable branch must not mount the runner surfaces') },
  } as unknown as Context
  return { ctx, registered, runnerReads }
}

describe('declaresCapabilityUnavailable', () => {
  it('is true when any Cordis endpoint is declared unavailable', () => {
    expect(declaresCapabilityUnavailable(reportWith('unavailable'), CORDIS_CAPABILITY_ENDPOINTS)).toBe(true)
    expect(declaresCapabilityUnavailable(reportWith('available'), CORDIS_CAPABILITY_ENDPOINTS)).toBe(false)
    expect(declaresCapabilityUnavailable(undefined, CORDIS_CAPABILITY_ENDPOINTS)).toBe(false)
  })
})

describe('Cordis sidebar entry', () => {
  it('registers the disabled badge and never mounts the runner surfaces', async () => {
    const { ctx, registered, runnerReads } = harness('unavailable')
    await apply(ctx)
    expect(registered).toEqual([{ id: 'cordis-panel', component: CordisUnavailableEntry }])
    expect(runnerReads).toEqual([])
  })
})
