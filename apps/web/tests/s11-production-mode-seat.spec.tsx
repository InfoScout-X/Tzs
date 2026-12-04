// reuse-exempt: production seat wiring regression with local layout and transport doubles
import { createElement, type ReactElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import type { Context } from '@tzs/cordis'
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
    expect(html).toContain('Submit ticket')
    expect(html).toContain('Task description')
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
