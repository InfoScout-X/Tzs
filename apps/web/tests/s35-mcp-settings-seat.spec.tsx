// reuse-exempt: production settings-seat wiring regression with a local slot double
import { createElement, type ReactElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import type { Context } from '@tzs/cordis'
import { mountMcpSettingsSeat } from '../src/plugins/mcp-settings-seat.tsx'

it('registers the MCP connector card on the shipped Plugins page', () => {
  const seats = new Map<string, { readonly label?: () => string; readonly view: () => ReactElement }>()
  const ctx = {
    slots: {
      inject: (_name: string, register: () => void) => register(),
      register: (
        options: { readonly id?: string; readonly label?: () => string },
        view: () => ReactElement,
      ) => { seats.set(options.id ?? '', { label: options.label, view }) },
    },
  } as unknown as Context
  const previousDocument = globalThis.document
  vi.stubGlobal('document', { documentElement: { lang: 'en' } })
  try {
    mountMcpSettingsSeat(ctx, { origin: 'http://127.0.0.1:1', token: 'isolated-test' })
    const card = seats.get('mcp-servers')
    if (card === undefined) throw new Error('missing MCP settings card')
    expect(card.label?.()).toBe('MCP connections')
    const html = renderToStaticMarkup(createElement(card.view))
    expect(html).toContain('Configured MCP connections')
    expect(html).toContain('Catalog presets start unconfigured and disconnected.')
  } finally {
    vi.unstubAllGlobals()
    expect(globalThis.document).toBe(previousDocument)
  }
})
