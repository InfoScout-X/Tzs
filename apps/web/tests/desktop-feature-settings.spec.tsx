// reuse-exempt: Tests Tzs-only desktop settings sections and their UI boundaries.
// @vitest-environment jsdom
import { act, createElement, type ComponentType } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import type { Context } from '@tzs/cordis'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { CuaSettings } from '../src/views/CuaSettings.tsx'
import { FeishuAutoloopSettings } from '../src/views/FeishuAutoloopSettings.tsx'
import { TzsHostClient } from '../src/api/host-client.ts'
import { mountDesktopSettingsSeats } from '../src/plugins/desktop-settings-seats.tsx'
import { mountWave2Seats } from '../src/plugins/wave2-seats.tsx'

const connection = { origin: 'http://127.0.0.1:46000', token: 'local-admin-fixture' }
beforeEach(() => { vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true) })
afterEach(() => { vi.unstubAllGlobals() })

it('registers both sections in the production kernel settings ledger and localizes labels', () => {
  let active = 'en'
  const labels = new Map<string, () => string>()
  mountDesktopSettingsSeats({
    effect: () => {},
    locale: { getSnapshot: () => ({ active }) },
    slots: {
      inject(name: string, callback: () => void) {
        expect(name).toBe('settings.section')
        callback()
      },
      register(spec: { id: string; label: () => string }, view: ComponentType) {
        expect(view).toBeTypeOf('function')
        labels.set(spec.id, spec.label)
      },
    },
  } as unknown as Context, connection)
  expect(labels.get('tzs-feishu-autoloop')?.()).toBe('Feishu & Autoloop')
  expect(labels.get('tzs-cua')?.()).toBe('Desktop control (CUA)')
  active = 'zh-Hans'
  expect(labels.get('tzs-feishu-autoloop')?.()).toBe('飞书与自动循环')
  expect(labels.get('tzs-cua')?.()).toBe('桌面控制（CUA）')
})

it('loads default-off Feishu config and probes without leaking backend errors', async () => {
  const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer local-admin-fixture')
    if (new URL(url).pathname === '/api/v1/autoloop/config') {
      return Response.json({ config: { enabled: false, workspaceDir: '', feishu: { enabled: false, userId: '', answerers: [] }, rules: [] }, feishu: 'off', probe: null, readOnly: false })
    }
    expect(new URL(url).pathname).toBe('/api/v1/autoloop/feishu/probe')
    expect(init.method).toBe('POST')
    expect(JSON.parse(String(init.body))).toEqual({})
    return Response.json({ error: { message: 'private CLI output must not render' } }, { status: 503 })
  })
  vi.stubGlobal('fetch', fetchMock)
  const node = document.createElement('div')
  const root = createRoot(node)
  try {
    await act(async () => { root.render(createElement(FeishuAutoloopSettings, { client: new TzsHostClient(connection), zh: true })) })
    expect(node.textContent).toContain('尚无规则')
    expect([...node.querySelectorAll<HTMLInputElement>('input[type=checkbox]')].every(box => !box.checked)).toBe(true)
    const probe = [...node.querySelectorAll('button')].find(button => button.textContent?.includes('检测连接'))
    expect(probe).toBeDefined()
    await act(async () => { probe?.click() })
    expect(node.querySelector('[role=alert]')?.textContent).toContain('操作未完成')
    expect(node.textContent).not.toContain('private CLI output')
    expect(fetchMock.mock.calls.some(([url]) => url.endsWith('/probe'))).toBe(true)
  } finally { await act(async () => { root.unmount() }) }
})

it('renders CUA as off; delegates arm and emergency stop only to the Shell bridge', async () => {
  const state = { supported: true, enabled: false, hotkeyRegistered: false, status: 'off', lastKillAt: null,
    rules: [{ windowTitle: 'QA window', processName: 'qa.exe' }] }
  const setEnabled = vi.fn(async () => ({ ...state, status: 'hotkey-conflict' }))
  const kill = vi.fn(async () => ({ ...state, lastKillAt: '2026-12-07T00:00:00Z' }))
  const getState = vi.fn(async () => (setEnabled.mock.calls.length === 0 ? state : { ...state, status: 'hotkey-conflict' }))
  vi.stubGlobal('dshDesktop', { cua: { getState, setEnabled, kill, saveAllowlist: vi.fn() } })
  const fetchMock = vi.fn()
  vi.stubGlobal('fetch', fetchMock)
  const node = document.createElement('div')
  const root = createRoot(node)
  try {
    await act(async () => { root.render(createElement(CuaSettings, { zh: false })) })
    const arm = node.querySelector<HTMLInputElement>('input[type=checkbox]')
    expect(arm?.checked).toBe(false)
    await act(async () => { arm?.click() })
    expect(setEnabled).toHaveBeenCalledWith(true)
    expect(arm?.checked).toBe(false)
    expect(node.textContent).toContain('Escape unavailable')
    const stop = [...node.querySelectorAll('button')].find(button => button.textContent?.includes('Stop immediately'))
    await act(async () => { stop?.click() })
    expect(kill).toHaveBeenCalledOnce()
    expect(fetchMock).not.toHaveBeenCalled()
  } finally { await act(async () => { root.unmount() }) }
})

it('moves the kernel memory inspector into settings, with no footer launcher', () => {
  const registered = new Map<string, { name: string; label?: () => string; view: ComponentType }>()
  mountWave2Seats({
    effect: () => {},
    slots: {
      inject: (_name: string, register: () => void) => register(),
      register(spec: { id: string; name: string; label?: () => string }, view: ComponentType) {
        registered.set(spec.id, { ...spec, view })
      },
    },
  } as unknown as Context, connection)
  expect([...registered.values()].some(seat => seat.name === 'sidebar.footer.action')).toBe(false)
  const memory = registered.get('tzs.wave2.memory')!
  const previousLang = document.documentElement.lang
  try {
    expect(memory.name).toBe('settings.section')
    document.documentElement.lang = 'en'
    expect(memory.label?.()).toBe('Memory')
    expect(renderToStaticMarkup(createElement(memory.view))).toContain('aria-label="Memory inspector"')
    document.documentElement.lang = 'zh-Hans'
    expect(memory.label?.()).toBe('记忆')
    expect(renderToStaticMarkup(createElement(memory.view))).toContain('aria-label="记忆检查器"')
  } finally { document.documentElement.lang = previousLang }
})
