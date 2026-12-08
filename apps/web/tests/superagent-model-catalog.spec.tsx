// reuse-exempt: synthetic browser regression of the desktop model catalog contribution
// @vitest-environment jsdom
import { act, createElement, type ComponentType } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import type { Context } from '@tzs/cordis'
import type { ModelCatalog } from '../../../packages/api/session-controller/src/types.ts'
import { ModelDirectoryResolver } from '../../../packages/client/ui-model-selection/src/client/service.ts'
import { TzsHostClient } from '../src/api/host-client.ts'
import { mountSuperAgentSeat } from '../src/plugins/superagent-seat.tsx'

it('refreshes the real workbench model selector from the shared push-driven directory without changing defaults', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }))
  const scroll = vi.fn()
  const oldScroll = HTMLElement.prototype.scrollIntoView
  HTMLElement.prototype.scrollIntoView = scroll
  const resize = vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  const rootNode = document.createElement('div')
  document.body.append(rootNode)
  const root = createRoot(rootNode)
  const cleanups: (() => void)[] = []
  const slots = new Map<string, ComponentType>()
  const events = new Map<string, () => void>()
  let catalog: ModelCatalog = { default: { provider: '', model: '' }, groups: [], failures: [], routableProviders: [] }
  const rpcCatalog = vi.fn(async () => ({ ok: true, value: catalog }))
  const resolverCtx = {
    reflect: { provide: vi.fn() },
    on: vi.fn(),
    remote: {
      session: { modelCatalog: rpcCatalog },
      $on: (name: string, listener: () => void) => { events.set(name, listener) },
    },
  } as unknown as Context
  const resolver = new ModelDirectoryResolver(resolverCtx)
  const ctx = {
    inject: (_names: string[], run: (scope: Context) => void) => {
      run({ modelDirectories: resolver, effect: (start: () => () => void) => { cleanups.push(start()) } } as unknown as Context)
    },
    slots: {
      inject: (_name: string, register: () => void) => register(),
      register: ({ name }: { name: string }, component: ComponentType) => { slots.set(name, component) },
    },
    effect: (start: () => () => void) => { cleanups.push(start()) },
    layout: { panelInfo: { getSnapshot: () => ({ activePanelId: null }) } },
    logger: { warn: vi.fn() },
  } as unknown as Context
  const get = vi.spyOn(TzsHostClient.prototype, 'get').mockImplementation(async path => {
    switch (path) {
      case '/api/v1/settings/superagent-model':
        return { model: { provider: 'fixture-a', modelId: 'saved', reasoningEffort: 'low' } }
      case '/api/v1/preferences': return { preferences: { defaultMode: 'direct-chat' } }
      case '/api/v1/state': return { queueDepth: 0, effects: { pending: 0, running: 0, failed: 0 } }
      default: return { items: [], tickets: [], workspaces: [] }
    }
  })
  const put = vi.spyOn(TzsHostClient.prototype, 'put').mockImplementation(async (_path, model) => ({ model }))
  const button = (id: string) => rootNode.querySelector<HTMLButtonElement>('[data-testid="' + id + '"]')!
  const menu = () => document.querySelector('[data-model-menu]')!
  const row = (label: string) => Array.from(menu().querySelectorAll<HTMLButtonElement>('button')).find(item => item.textContent?.trim() === label)!
  try {
    mountSuperAgentSeat(ctx, { origin: 'http://127.0.0.1:1', token: 'isolated-test' })
    const workbench = slots.get('main')
    expect(workbench).toBeDefined()
    await act(async () => root.render(createElement(workbench!)))
    expect(button('superagent-default-model').textContent).toContain('fixture-a · saved (unavailable)')
    await act(async () => button('superagent-default-model').click())
    expect(menu().textContent).toContain('Enable or configure a model plugin')
    await act(async () => button('superagent-default-model').click())

    catalog = {
      default: { provider: 'fixture-b', model: 'third' }, failures: [],
      routableProviders: ['fixture-a', 'fixture-b'],
      groups: [
        { id: 'fixture-a', name: 'Fixture Provider A', models: [
          { id: 'saved', name: 'Saved Model', reasoning: { defaultEffort: 'low',
            efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }] } },
          { id: 'second', name: 'Second Model' },
        ] },
        { id: 'fixture-b', name: 'Fixture Provider B', models: [
          { id: 'third', name: 'Third Model' }, { id: 'fourth', name: 'Fourth Model' },
          { id: 'pne', name: 'Plugin Nova Engine' },
        ] },
      ],
    }
    await act(async () => events.get('llm/adapters-updated')?.())
    expect(rpcCatalog).toHaveBeenCalledTimes(2)
    expect(get).not.toHaveBeenCalledWith('/api/v1/llm/models')
    expect(button('superagent-default-model').textContent).toContain('Saved Model')
    expect(button('superagent-ticket-model').textContent).toContain('Low')
    await act(async () => button('superagent-ticket-model').click())
    expect(menu().textContent).toContain('Follow SuperAgent default')
    const modelDrill = Array.from(menu().querySelectorAll<HTMLButtonElement>('button')).find(item => item.textContent?.trim() === 'ModelSaved Model')
    expect(modelDrill).toBeDefined()
    await act(async () => modelDrill?.click())
    expect(menu().textContent).toContain('Fixture Provider A')
    expect(menu().textContent).toContain('Fixture Provider B')
    const search = menu().querySelector<HTMLInputElement>('[role=searchbox]')!
    expect(search).toBeTruthy()
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(search, 'pne')
      search.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(menu().textContent).not.toContain('Fourth Model')
    await act(async () => row('Plugin Nova Engine').click())
    expect(button('superagent-ticket-model').textContent).toContain('Plugin Nova Engine')
    expect(button('superagent-default-model').textContent).toContain('Saved Model')
    expect(put).not.toHaveBeenCalled()

    await act(async () => button('superagent-default-model').click())
    const effortDrill = Array.from(menu().querySelectorAll<HTMLButtonElement>('button')).find(item => item.textContent?.trim() === 'EffortLow')
    expect(effortDrill).toBeDefined()
    await act(async () => effortDrill?.click())
    await act(async () => row('High').click())
    await act(async () => button('superagent-save-default-model').click())
    expect(put).toHaveBeenCalledWith('/api/v1/settings/superagent-model',
      { provider: 'fixture-a', modelId: 'saved', reasoningEffort: 'high' })
    expect(button('superagent-ticket-model').textContent).toContain('Plugin Nova Engine')
  } finally {
    await act(async () => root.unmount())
    for (const stop of cleanups) stop()
    rootNode.remove()
    get.mockRestore(); put.mockRestore()
    HTMLElement.prototype.scrollIntoView = oldScroll
    resize.unstubAllGlobals()
  }
})
