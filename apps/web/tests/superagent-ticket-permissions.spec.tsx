// reuse-exempt: browser regression of the actual desktop ticket seat
// @vitest-environment jsdom
import { act, createElement, type ComponentType } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import type { Context } from '@tzs/cordis'
import { TzsHostClient } from '../src/api/host-client.ts'
import { mountSuperAgentSeat } from '../src/plugins/superagent-seat.tsx'

vi.mock('../src/views/ConversationView.tsx', () => ({ ConversationView: () => null }))

it('submits only supported, ticket-local permissions and resets to Workspace Write for the next ticket', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  const originalScroll = HTMLElement.prototype.scrollIntoView
  HTMLElement.prototype.scrollIntoView = vi.fn()
  const lang = document.documentElement.lang
  document.documentElement.lang = 'en'
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  const cleanups: (() => void)[] = []
  let Workbench: ComponentType | undefined
  const context = {
    inject: vi.fn(),
    slots: {
      inject: (_name: string, register: () => void) => { register() },
      register: ({ name }: { name: string }, component: ComponentType) => {
        if (name === 'main') Workbench = component
      },
    },
    effect: (start: () => () => void) => { cleanups.push(start()) },
    layout: { panelInfo: { getSnapshot: () => ({ activePanelId: null }) } },
    logger: { warn: vi.fn() },
  } as unknown as Context
  const get = vi.spyOn(TzsHostClient.prototype, 'get').mockImplementation(async path => {
    switch (path) {
      case '/api/v1/settings/superagent-model': return { model: null }
      case '/api/v1/preferences': return { preferences: { defaultPermissionPreset: 'full-access' } }
      case '/api/v1/state': return { queueDepth: 0, effects: { pending: 0, running: 0, failed: 0 } }
      case '/api/v1/workspaces': return { items: [{ path: '/test-workspace', name: 'Test workspace' }] }
      default: return { items: [] }
    }
  })
  const post = vi.spyOn(TzsHostClient.prototype, 'post').mockResolvedValue({ ticketId: 'ticket-permissions' })
  const put = vi.spyOn(TzsHostClient.prototype, 'put')
  const permission = () => container.querySelector<HTMLButtonElement>('[data-testid="superagent-ticket-permission"]')!
  const row = (text: string) => Array.from(document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'))
    .find(button => button.textContent?.trim().startsWith(text))!
  const submit = () => container.querySelector<HTMLButtonElement>('button[type="submit"]')!
  try {
    mountSuperAgentSeat(context, { origin: 'http://127.0.0.1:1', token: 'isolated-test' })
    await act(async () => root.render(createElement(Workbench!)))
    expect(permission().getAttribute('aria-label')).toBe('Ticket access mode: Workspace Write')
    await act(async () => permission().click())
    expect(row('Auto review').disabled).toBe(true)
    expect(row('Full access').textContent).toContain('not available')
    await act(async () => row('Read Only').click())
    expect(permission().textContent).toContain('Read Only')
    await act(async () => permission().click())
    await act(async () => row('Full access').click())
    const dialog = document.querySelector('[role="dialog"]')!
    expect(dialog.textContent).toContain('Full access is unavailable')
    expect(dialog.textContent).not.toContain('Enable Full access')
    const cancel = [...dialog.querySelectorAll('button')].find(button => button.textContent === 'Cancel')!
    await act(async () => cancel.click())
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect(permission().textContent).toContain('Read Only')
    expect(post).not.toHaveBeenCalled()

    const textarea = container.querySelector<HTMLTextAreaElement>('textarea[required]')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(textarea, 'inspect workspace')
      textarea.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(submit().disabled).toBe(false)
    await act(async () => submit().click())
    expect(post).toHaveBeenCalledExactlyOnceWith('/api/v1/tasks',
      { text: 'inspect workspace', workspaceDir: '/test-workspace', permissionPreset: 'read-only' })
    expect(put).not.toHaveBeenCalled()

    const newTicket = container.querySelector<HTMLButtonElement>('.tzs-superagent-new')!
    await act(async () => newTicket.click())
    expect(permission().getAttribute('aria-label')).toBe('Ticket access mode: Workspace Write')
    document.documentElement.lang = 'zh-Hans'
    await act(async () => root.render(createElement(Workbench!)))
    expect(permission().getAttribute('aria-label')).toBe('本工单权限：可在工作区内修改')
  } finally {
    await act(async () => root.unmount())
    for (const cleanup of cleanups) cleanup()
    container.remove()
    document.documentElement.lang = lang
    HTMLElement.prototype.scrollIntoView = originalScroll
    get.mockRestore(); post.mockRestore(); put.mockRestore()
    vi.unstubAllGlobals()
  }
})
