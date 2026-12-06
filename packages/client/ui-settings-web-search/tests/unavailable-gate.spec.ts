/**
 * 复用形态: F1 | 来源: packages/client/ui-agent-preset/tests/availability.spec.ts 的替身 Context 形态
 *
 * The web search entry under a Host that declares `web/listProviders`
 * unavailable: one disabled card, no controller, and no provider read.
 */

import { describe, expect, it } from 'vitest'
import type { Context } from '@tzs/cordis'
import { apply, CAPABILITY_ENDPOINT, declaresCapabilityUnavailable } from '../src/client/index.ts'
import { WebSearchUnavailable } from '../src/client/WebSearchUnavailable.tsx'
import { en, zh } from '../src/client/locales.ts'

/** One declared endpoint row. */
const optionalRow = (state: 'available' | 'unavailable') => ({
  id: 'web.listProviders',
  endpoint: CAPABILITY_ENDPOINT,
  consumer: 'ui-settings-web-search',
  requirement: 'optional' as const,
  state,
  requestPolicy: state === 'available' ? 'send' as const : 'do-not-send' as const,
})

/** The report as the page holds it. */
const reportWith = (state: 'available' | 'unavailable') => ({
  ready: true,
  status: 'ready' as const,
  checkedAt: '2026-12-06T00:00:00.000Z',
  receivedAt: 1,
  endpoints: new Map([[CAPABILITY_ENDPOINT, optionalRow(state)]]),
  missingRequired: [],
})

/**
 * A Context that records what the plugin registers and counts provider reads.
 * @param state - what the capability report declares for the provider list.
 * @returns the fake context plus the recorded calls.
 */
function harness(state: 'available' | 'unavailable') {
  const registered: { id: string | undefined; component: unknown }[] = []
  const providerReads: string[] = []
  const ctx = {
    locale: { bind: () => (key: string) => key, register: () => () => {} },
    remote: {
      $capabilitiesRefresh: async () => reportWith(state),
      $capabilities: undefined,
      web: { listProviders: async () => { providerReads.push('listProviders'); return { ok: true as const, value: [] } } },
      $on: () => () => {},
    },
    effect: (fn: () => unknown) => { const disposer = fn(); return () => { if (typeof disposer === 'function') disposer() } },
    slots: {
      inject: (_name: string, register: () => unknown) => register(),
      register: (options: { id?: string }, component: unknown) => {
        registered.push({ id: options.id, component })
        return () => {}
      },
    },
    inject: () => { throw new Error('the unavailable branch must not build the controller') },
    configForms: { get: () => { throw new Error('the unavailable branch must not read a settings scope') } },
  } as unknown as Context
  return { ctx, registered, providerReads }
}

describe('declaresCapabilityUnavailable', () => {
  it('is true only for an explicit declaration', () => {
    expect(declaresCapabilityUnavailable(reportWith('unavailable'), CAPABILITY_ENDPOINT)).toBe(true)
    expect(declaresCapabilityUnavailable(reportWith('available'), CAPABILITY_ENDPOINT)).toBe(false)
    expect(declaresCapabilityUnavailable(undefined, CAPABILITY_ENDPOINT)).toBe(false)
    expect(declaresCapabilityUnavailable(reportWith('available'), 'web/other')).toBe(false)
  })
})

describe('web search entry', () => {
  it('keeps unavailable copy in the selected language', () => {
    expect(zh.providersUnavailable).toMatch(/[\u4e00-\u9fff]/u)
    expect(en.providersUnavailable).toBe('Web search providers are unavailable on this Host')
  })

  it('registers the disabled card, builds no controller and reads no provider', async () => {
    const { ctx, registered, providerReads } = harness('unavailable')
    await apply(ctx)
    expect(registered).toEqual([{ id: 'web-search', component: WebSearchUnavailable }])
    expect(providerReads).toEqual([])
  })
})
