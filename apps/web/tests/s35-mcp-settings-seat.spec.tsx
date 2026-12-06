// reuse-exempt: production settings-seat wiring regression with a local slot double
import { createElement, type ReactElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import type { Context } from '@tzs/cordis'
import type { TzsHostClient } from '../src/api/host-client.ts'
import { mountMcpSettingsSeat } from '../src/plugins/mcp-settings-seat.tsx'
import { filterMcpPresets, loadMcpPresets, McpPresetCatalog } from '../src/views/McpServersPanel.tsx'

const presets = Array.from({ length: 142 }, (_, index) => ({
  id: `preset-${String(index + 1).padStart(3, '0')}`,
  displayName: `Preset ${String(index + 1)}`,
  description: `Bundled preset ${String(index + 1)}`,
  category: index % 2 === 0 ? 'search' : 'dev',
  tags: ['local'],
  availability: 'configured',
  hasMcpConfig: true,
}))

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
    expect(card.label?.()).toBe('Skills & MCP / MCP connections')
    const html = renderToStaticMarkup(createElement(card.view))
    expect(html).toContain('Configured MCP connections')
    expect(html).toContain('Catalog presets start unconfigured and disconnected.')
    expect(html).toContain('Bundled preset catalog (0)')
  } finally {
    vi.unstubAllGlobals()
    expect(globalThis.document).toBe(previousDocument)
  }
})

it('renders all 142 bundled presets as unconfigured/disconnected without any connect control', () => {
  const html = renderToStaticMarkup(createElement(McpPresetCatalog, {
    presets,
    configuredNames: new Set<string>(),
    locale: 'en',
    pageSize: 142,
  }))
  expect(html).toContain('Bundled preset catalog (142)')
  expect(html).toContain('The status column is runtime state.')
  expect(html.match(/data-mcp-preset="/g)).toHaveLength(142)
  expect(html.match(/data-mcp-preset-status="unconfigured"/g)).toHaveLength(142)
  expect(html).toContain('Page 1 / 1 · 142 entries')
  expect(html).not.toContain('/connect')
})

it('paginates the catalog read-only directory and filters it by preset metadata', () => {
  const firstPage = renderToStaticMarkup(createElement(McpPresetCatalog, {
    presets,
    configuredNames: new Set<string>(),
    locale: 'en',
  }))
  expect(firstPage.match(/data-mcp-preset="/g)).toHaveLength(12)
  expect(firstPage).toContain('Page 1 / 12 · 142 entries')

  expect(filterMcpPresets(presets, 'preset 142')).toHaveLength(1)
  expect(filterMcpPresets(presets, 'dev')).toHaveLength(71)
  expect(filterMcpPresets(presets, 'nothing-matches')).toHaveLength(0)
})

it('loads the catalog through GET only and never connects', async () => {
  const get = vi.fn(async () => ({ items: presets }))
  const post = vi.fn(async () => ({}))
  const client = { get, post } as unknown as TzsHostClient

  const loaded = await loadMcpPresets(client)

  expect(loaded).toHaveLength(142)
  expect(get).toHaveBeenCalledTimes(1)
  expect(get).toHaveBeenCalledWith('/api/v1/mcp')
  expect(post).not.toHaveBeenCalled()
})
