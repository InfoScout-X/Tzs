// reuse-exempt: production settings-seat wiring regression with a local slot double
// @vitest-environment jsdom
import { act, createElement, type ReactElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { Context } from '@tzs/cordis'
import type { TzsHostClient } from '../src/api/host-client.ts'
import { mountMcpSettingsSeat } from '../src/plugins/mcp-settings-seat.tsx'
import { filterMcpPresets, loadMcpPresets, McpPresetCatalog, McpServersPanel } from '../src/views/McpServersPanel.tsx'

const presets = Array.from({ length: 142 }, (_, index) => ({
  id: `preset-${String(index + 1).padStart(3, '0')}`,
  displayName: `Preset ${String(index + 1)}`,
  description: `Bundled preset ${String(index + 1)}`,
  category: index % 2 === 0 ? 'search' : 'dev',
  tags: ['local'],
  availability: 'configured',
  hasMcpConfig: true,
}))

let element: HTMLDivElement
let root: Root
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  element = document.createElement('div')
  document.body.append(element)
  root = createRoot(element)
})
afterEach(async () => {
  await act(async () => root.unmount())
  element.remove()
  vi.unstubAllGlobals()
})

const render = async (view: ReactElement) => await act(async () => root.render(view))
const button = (label: string): HTMLButtonElement => {
  const result = [...element.querySelectorAll('button')].find(node => node.textContent?.trim() === label)
  if (result === undefined) throw new Error('Button not found: ' + label)
  return result
}
const click = async (label: string) => await act(async () => button(label).click())
const input = (label: string) => element.querySelector<HTMLInputElement>('input[aria-label="' + label + '"]')!
const fill = async (field: HTMLInputElement, value: string) => await act(async () => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(field, value)
  field.dispatchEvent(new Event('input', { bubbles: true }))
})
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
  const previousLang = document.documentElement.lang
  document.documentElement.lang = 'en'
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
    document.documentElement.lang = previousLang
  }
})

it('shows a compact read-only summary and mounts all 142 presets only when expanded', async () => {
  await render(createElement(McpPresetCatalog, { presets, configuredNames: new Set<string>(), locale: 'en', pageSize: 142 }))
  expect(element.textContent).toContain('Bundled preset catalog (142)')
  expect(element.textContent).toContain('read-only catalog')
  expect(button('Expand catalog').getAttribute('aria-expanded')).toBe('false')
  expect(input('Search bundled presets')).toBeNull()
  expect(element.querySelectorAll('[data-mcp-preset]')).toHaveLength(0)
  await click('Expand catalog')
  expect(button('Collapse catalog').getAttribute('aria-expanded')).toBe('true')
  expect(element.textContent).toContain('The status column is runtime state.')
  expect(element.querySelectorAll('[data-mcp-preset]')).toHaveLength(142)
  expect(element.querySelectorAll('[data-mcp-preset-status="unconfigured"]')).toHaveLength(142)
  expect(element.textContent).toContain('Page 1 / 1 · 142 entries')
  expect(element.querySelectorAll('button')).toHaveLength(3)
  await click('Collapse catalog')
  expect(input('Search bundled presets')).toBeNull()
  expect(element.querySelectorAll('[data-mcp-preset]')).toHaveLength(0)
})

it('paginates and searches the expanded catalog in Chinese', async () => {
  await render(createElement(McpPresetCatalog, { presets, configuredNames: new Set<string>(), locale: 'zh-Hans' }))
  expect(element.textContent).toContain('随包预设目录（142）')
  await click('展开目录')
  expect(element.querySelectorAll('[data-mcp-preset]')).toHaveLength(12)
  expect(element.textContent).toContain('第 1 / 12 页 · 共 142 条')
  await fill(input('搜索随包预设'), 'preset 142')
  expect(element.querySelectorAll('[data-mcp-preset]')).toHaveLength(1)
  expect(element.textContent).toContain('Preset 142')
  await click('收起目录')
  expect(input('搜索随包预设')).toBeNull()
  expect(filterMcpPresets(presets, 'dev')).toHaveLength(71)
  expect(filterMcpPresets(presets, 'nothing-matches')).toHaveLength(0)
})

it('opens add and edit on demand, saves without connecting, and protects hidden legacy credentials', async () => {
  const server = { name: 'example', transport: 'streamable-http', url: 'https://example.test/mcp',
    headerRefs: { Authorization: 'stored-ref' }, enabled: false, presetId: 'catalog-fixture', revision: 1 }
  const get = vi.fn(async (path: string) => ({ items: path === '/api/v1/mcp' ? presets : [server,
    { name: 'legacy', transport: 'stdio', command: 'fixtures-only', enabled: true, hasInlineSecrets: true }] }))
  const put = vi.fn(async () => ({}))
  const post = vi.fn(async () => ({}))
  const client = { get, put, post } as unknown as TzsHostClient
  await render(createElement(McpServersPanel, { client, locale: 'en' }))
  expect(input('Server name')).toBeNull()
  await click('+ Add server')
  expect(input('Server name').value).toBe('')
  expect(input('Server name').readOnly).toBe(false)
  await click('Cancel')
  expect(input('Server name')).toBeNull()
  const rows = [...element.querySelectorAll('.tzs-settings-card')]
  const edit = (name: string) => [...rows.find(row => row.querySelector('strong')?.textContent === name)!.querySelectorAll('button')]
    .find(node => node.textContent === 'Edit')!
  expect(edit('legacy').disabled).toBe(true)
  await act(async () => edit('example').click())
  expect(input('Server name').value).toBe('example')
  expect(input('Server name').readOnly).toBe(true)
  expect(input('Server URL').value).toBe('https://example.test/mcp')
  expect(element.querySelector<HTMLTextAreaElement>('textarea[aria-label="Header credential references"]')?.value)
    .toBe('Authorization=stored-ref')
  await fill(input('Server URL'), 'https://example.test/updated')
  await click('Save configuration')
  expect(put).toHaveBeenCalledExactlyOnceWith('/api/v1/mcp/servers/example/config', {
    transport: 'streamable-http', url: 'https://example.test/updated', headerRefs: { Authorization: 'stored-ref' },
    enabled: false, presetId: 'catalog-fixture',
  })
  expect(input('Server name')).toBeNull()
  expect(post).not.toHaveBeenCalled()
})
it('rechecks the saved revision before editing and never writes a stale configuration', async () => {
  const server = { name: 'example', transport: 'stdio', command: 'fixture', enabled: true, revision: 1 }
  let savedRevision = 1
  const get = vi.fn(async (path: string) => ({ items: path === '/api/v1/mcp' ? [] : [{ ...server, revision: savedRevision }] }))
  const put = vi.fn(async () => ({}))
  await render(createElement(McpServersPanel, { client: { get, put } as unknown as TzsHostClient, locale: 'zh-Hans' }))
  await click('编辑')
  savedRevision = 2
  await click('保存配置')
  expect(element.querySelector('[role=alert]')?.textContent).toContain('服务器配置已变化，请重新打开编辑。')
  expect(input('服务器名称').value).toBe('example')
  expect(put).not.toHaveBeenCalled()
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
