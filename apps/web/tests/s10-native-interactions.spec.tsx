// reuse-exempt: Drives the registered native composer seat with a local mocked Host.
// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import type { Context } from '@tzs/cordis'
import { expect, it, vi } from 'vitest'
import type { InputZone } from '../../../packages/client/ui-conversation/src/client/contract/slots.ts'
import { mountDirectInteractions } from '../src/plugins/direct-interactions.tsx'

it('the native Direct Chat seat requires human approval and reports only the selected answer', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.useFakeTimers()
  const container = document.createElement('div')
  const root = createRoot(container)
  const id = 'dc-native-test'
  const approval = { approvalId: 'apr-test', sessionId: id, toolName: 'run_command', summary: 'Read-only fixture',
    riskLevel: 'high', arguments: { command: 'echo fixture' }, createdAt: '', expiresAt: '' }
  const question = { questionId: 'q-test', sessionId: id, prompt: 'Continue the fixture?', multiSelect: false,
    allowFreeText: false, options: [{ id: 'yes', label: 'Yes, continue' }], createdAt: '' }
  const base = '/api/v1/sessions/' + id
  let stage = 0
  const sent: Array<{ path: string; body: unknown }> = []
  const received: string[] = []
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer fixture-token')
    if (init.method === 'GET') {
      received.push(path)
      // Deliberately mix a foreign request into the response; it must not render.
      return Response.json({ sessionId: id, pendingApprovals: [
        { ...approval, approvalId: 'apr-foreign', sessionId: 'dc-other', summary: 'Foreign fixture' },
        ...(stage === 0 ? [approval] : stage === 2 ? [{ ...approval, approvalId: 'apr-deny' }] : []),
      ], pendingQuestions: stage === 1 ? [question] : [] })
    }
    sent.push({ path, body: JSON.parse(String(init.body)) })
    stage += 1
    return Response.json({ ok: true })
  }))
  let Seat: React.ComponentType<InputZone> | undefined
  const slots = {
    inject(name: string, install: () => void) {
      expect(name).toBe('conversation.input.dock')
      install()
    },
    register(_spec: unknown, component: React.ComponentType<InputZone>) { Seat = component },
  }
  const click = async (title: string): Promise<void> => {
    const button = [...container.querySelectorAll('button')].find(item => item.textContent?.trim() === title)
    expect(button).toBeDefined()
    await act(async () => { button!.click() })
  }
  const props = { session: { sessionId: id, running: true, removed: false, subagent: null } } as InputZone
  try {
    mountDirectInteractions({ slots } as unknown as Context, { origin: 'http://127.0.0.1:46000', token: 'fixture-token' })
    expect(Seat).toBeDefined()
    await act(async () => { root.render(React.createElement(Seat!, props)) })
    expect(received).toEqual([base + '/interactions'])
    expect(container.textContent).toContain('Approve Once')
    expect(container.textContent).toContain('Deny')
    expect(container.textContent).not.toContain('Foreign fixture')
    expect(sent).toEqual([])
    await click('Approve Once')
    expect(sent).toEqual([{ path: base + '/approvals/apr-test', body: { outcome: 'approve-once' } }])
    await act(async () => { await vi.advanceTimersByTimeAsync(350) })
    expect(container.textContent).toContain(question.prompt)
    expect(container.querySelector('input')).toBeNull()
    expect([...container.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Submit Answer')?.disabled).toBe(true)
    await click('Yes, continue')
    await click('Submit Answer')
    expect(sent[1]).toEqual({ path: base + '/questions/q-test', body: { selectedOptionIds: ['yes'], text: '' } })
    await act(async () => { await vi.advanceTimersByTimeAsync(350) })
    await click('Deny')
    expect(sent[2]).toEqual({ path: base + '/approvals/apr-deny', body: { outcome: 'deny' } })
    await act(async () => { root.render(React.createElement(Seat!, {
      ...props, session: { ...props.session, sessionId: 'worker-test' as typeof props.session.sessionId },
    })) })
    expect(container.textContent).toBe('')
    expect(received.every(path => path === base + '/interactions')).toBe(true)
    expect(sent).toHaveLength(3)
  } finally {
    await act(async () => { root.unmount() })
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})
