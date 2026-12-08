// reuse-exempt: production seat wiring regression with local layout and transport doubles
import { createElement, type ReactElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import type { Context } from '@tzs/cordis'
import { LayoutController, type PanelActions } from '../../../packages/client/ui-layout/src/client/service.ts'
import { PermissionSelect, type PermissionSelectProps } from '../../../packages/client/ui-permission-presets/src/client/PermissionSelect.tsx'
import { permissionRisk } from '../../../packages/client/ui-permission-presets/src/client/presentation.ts'
import { TzsHostClient } from '../src/api/host-client.ts'
import { mountSuperAgentSeat } from '../src/plugins/superagent-seat.tsx'

it('mounts the actual kernel seat, preserves Session selection and uses Host preferences for mode', async () => {
  const seats = new Map<string, () => ReactElement<{ onClick?: () => void }>>()
  const selectPanel = vi.fn()
  const get = vi.spyOn(TzsHostClient.prototype, 'get').mockResolvedValue({
    preferences: { lastActiveMode: 'superagent', defaultMode: 'direct-chat' },
  })
  const put = vi.spyOn(TzsHostClient.prototype, 'put').mockResolvedValue({})
  const stop: (() => void)[] = []
  const ctx = {
    inject: vi.fn(),
    slots: {
      inject: (_name: string, register: () => void) => register(),
      register: ({ name }: { readonly name: string }, seat: () => ReactElement<{ onClick?: () => void }>) => { seats.set(name, seat) },
    },
    effect: (start: () => () => void) => { stop.push(start()) },
    layout: { selectPanel, panelInfo: { getSnapshot: () => ({ activePanelId: null }) } },
    logger: { warn: vi.fn() },
  } as unknown as Context
  const previousWindow = globalThis.window
  const previousDocument = globalThis.document
  vi.stubGlobal('window', {})
  vi.stubGlobal('document', { documentElement: { lang: 'en' } })
  try {
    mountSuperAgentSeat(ctx, { origin: 'http://127.0.0.1:1', token: 'isolated-test' })
    await Promise.resolve()
    expect(get).toHaveBeenCalledWith('/api/v1/preferences')
    expect(selectPanel).toHaveBeenCalledWith('tzs.superagent')
    const toggle = seats.get('sidebar.footer.action')
    if (toggle === undefined) throw new Error('missing mode entry')
    expect(renderToStaticMarkup(createElement(toggle))).toContain('SuperAgent')
    toggle().props.onClick?.()
    await Promise.resolve()
    expect(put).toHaveBeenCalledWith('/api/v1/preferences', { lastActiveMode: 'superagent' })
    const workbench = seats.get('main')
    if (workbench === undefined) throw new Error('missing workbench panel')
    const html = renderToStaticMarkup(createElement(workbench))
    expect(html).toContain('Direct Chat')
    expect(seats.has('settings.models.footer')).toBe(true)
    expect(get).not.toHaveBeenCalledWith('/api/v1/llm/models')
    expect(html).toContain('Submit ticket')
    expect(html).toContain('Task description')
    expect(html).toContain('aria-label="Select ticket model"')
    expect(html.indexOf('</textarea></label><div class="tzs-superagent-composer-controls">')).toBeGreaterThan(0)
    expect(html.indexOf('data-testid="superagent-ticket-model"')).toBeLessThan(html.indexOf('type="submit"'))
  } finally {
    for (const cleanup of stop) cleanup()
    get.mockRestore()
    put.mockRestore()
    vi.unstubAllGlobals()
    // Read-only checks: leave the test process in the original global state.
    expect(globalThis.window).toBe(previousWindow)
    expect(globalThis.document).toBe(previousDocument)
  }
})


it('leaves a Direct Chat row visible when the earlier startup preference arrives late', async () => {
  const pending = Promise.withResolvers<{ preferences: { lastActiveMode: string } }>()
  const get = vi.spyOn(TzsHostClient.prototype, 'get').mockImplementation(() => pending.promise)
  const selected = vi.fn()
  const layout = new LayoutController({ selectPanel: selected } as unknown as PanelActions,
    () => true, { getSnapshot: () => ({ activePanelId: null }), subscribe: () => () => {} })
  const cleanups: (() => void)[] = []
  const ctx = {
    inject: vi.fn(),
    slots: { inject: (_name: string, register: () => void) => register(), register: vi.fn() },
    effect: (start: () => () => void) => cleanups.push(start()),
    layout,
    logger: { warn: vi.fn() },
  } as unknown as Context
  vi.stubGlobal('window', {})
  try {
    mountSuperAgentSeat(ctx, { origin: 'http://127.0.0.1:1', token: 'isolated-test' })
    // Workspace navigation reveals the selected row with this layout action.
    layout.selectPanel(null)
    pending.resolve({ preferences: { lastActiveMode: 'superagent' } })
    await pending.promise
    expect(selected.mock.calls).toEqual([[null]])
  } finally {
    for (const cleanup of cleanups) cleanup()
    get.mockRestore()
    vi.unstubAllGlobals()
  }
})

it('keeps the current-session permission control visible while its catalog is unavailable', () => {
  const props = {
    locked: false,
    useProjection: () => ({ currentValue: 'workspace-write' }),
    usePermissionCatalog: (select: (state: { value: null }) => unknown) => select({ value: null }),
    t: (key: string, values?: { name: string }) => values === undefined ? key : key + ': ' + values.name,
    loadCatalog: vi.fn(),
    select: vi.fn(),
  } as unknown as PermissionSelectProps
  const html = renderToStaticMarkup(createElement(PermissionSelect, props))
  expect(html).toContain('catalog.retry: preset.workspaceWrite')
  expect(html).not.toContain('preset.fullAccess')
})

it('renders the Direct Chat projection without the generic catalog and confirms each risky built-in', () => {
  const props = {
    locked: false,
    useProjection: () => ({ currentValue: 'full-access', options: [{ value: 'full-access', name: 'full-access' }] }),
    usePermissionCatalog: (select: (state: { value: null }) => unknown) => select({ value: null }),
    t: (key: string, values?: { name: string }) => values === undefined ? key : key + ': ' + values.name,
    loadCatalog: vi.fn(),
    select: vi.fn(),
  } as unknown as PermissionSelectProps
  vi.stubGlobal('document', { activeElement: null })
  try {
    const html = renderToStaticMarkup(createElement(PermissionSelect, props))
    expect(html).toContain('mode: preset.fullAccess')
    expect(html).not.toContain('catalog.retry')
  } finally {
    vi.unstubAllGlobals()
  }
  expect(permissionRisk('full-access', true)).toBe('full')
  expect(permissionRisk('danger-full-access', false)).toBe('full')
  expect(permissionRisk('auto-review', true)).toBe('direct-auto')
  expect(permissionRisk('auto', false)).toBe('auto')
  expect(permissionRisk('full-access', false)).toBeUndefined()
  expect(permissionRisk('workspace-write', true)).toBeUndefined()
})
