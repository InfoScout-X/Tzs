// reuse-exempt: Exercises the native A10 composer seat with isolated Host responses.
// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import type { Context } from '@tzs/cordis'
import type { InputZone } from '../../../packages/client/ui-conversation/src/client/contract/slots.ts'
import { mountGoalPlanTodo } from '../src/plugins/goal-plan-todo-seat.tsx'

it('shows a drafting hint without exposing the approval gate', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.useFakeTimers()
  const rootNode = document.createElement('div')
  const root = createRoot(rootNode)
  const sessionId = 'dc-a10-drafting'
  const base = '/api/v1/sessions/' + sessionId
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    expect(init.method).toBe('GET')
    expect(new URL(url).pathname).toBe(base + '/goal-plan-todo')
    return Response.json({
      revision: 3,
      goal: { objective: 'Verify transport', status: 'active' },
      plan: {
        planId: 'plan-b', objective: 'Check response', status: 'drafting', revision: 3,
        steps: [{ stepId: 'step-b', text: 'Inspect payload' }],
      },
      todos: [],
      completion: { done: 0, total: 0, percent: 0 },
    })
  }))
  let Seat: React.ComponentType<InputZone> | undefined
  const slots = {
    inject(name: string, install: () => void) {
      expect(name).toBe('conversation.input.dock')
      install()
    },
    register(_spec: unknown, component: React.ComponentType<InputZone>) { Seat = component },
  }
  const props = { session: { sessionId, running: false, removed: false, subagent: null } } as InputZone
  try {
    mountGoalPlanTodo({ slots } as unknown as Context, { origin: 'http://127.0.0.1:46000', token: 'fixture-token' })
    await act(async () => { root.render(React.createElement(Seat!, props)) })
    expect(rootNode.querySelector('[data-testid="direct-goal-plan-todo-drafting"]')?.textContent)
      .toContain('/plan present')
    expect(rootNode.textContent).toContain('drafting')
    expect(rootNode.querySelector('button')).toBeNull()
  } finally {
    await act(async () => { root.unmount() })
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})

it('shows persisted goal, plan and todo state in the native composer and requires re-review after a stale approval', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.useFakeTimers()
  const rootNode = document.createElement('div')
  const root = createRoot(rootNode)
  const writes: unknown[] = []
  const sessionId = 'dc-a10-fixture'
  const base = '/api/v1/sessions/' + sessionId
  let revision = 2
  let status = 'awaiting_approval'
  const snapshot = () => ({
    revision,
    goal: { objective: 'Verify transport', status: 'active' },
    plan: { planId: 'plan-a', objective: 'Check response', status, revision, steps: [{ stepId: 'step-a', text: 'Inspect payload' }] },
    todos: [{ todoId: 'task-a', text: 'Verify UI', done: true }],
    completion: { done: 1, total: 1, percent: 100 },
  })
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer fixture-token')
    if (init.method === 'GET') {
      expect(new URL(url).pathname).toBe(base + '/goal-plan-todo')
      return Response.json(snapshot())
    }
    expect(new URL(url).pathname).toBe(base + '/plan/decide')
    writes.push(JSON.parse(String(init.body)))
    if (writes.length === 1) {
      revision = 3
      return Response.json({ error: { code: 'stale-revision' } }, { status: 409 })
    }
    revision = 4
    status = 'approved'
    return Response.json(snapshot())
  }))
  let Seat: React.ComponentType<InputZone> | undefined
  const slots = {
    inject(name: string, install: () => void) {
      expect(name).toBe('conversation.input.dock')
      install()
    },
    register(_spec: unknown, component: React.ComponentType<InputZone>) { Seat = component },
  }
  const clickApprove = async (): Promise<void> => {
    const approve = [...rootNode.querySelectorAll('button')].find(button => button.textContent?.trim() === 'Approve plan')
    expect(approve).toBeDefined()
    await act(async () => { approve!.click() })
  }
  const props = { session: { sessionId, running: false, removed: false, subagent: null } } as InputZone
  try {
    mountGoalPlanTodo({ slots } as unknown as Context, { origin: 'http://127.0.0.1:46000', token: 'fixture-token' })
    expect(Seat).toBeDefined()
    await act(async () => { root.render(React.createElement(Seat!, props)) })
    expect(rootNode.textContent).toContain('Verify transport')
    expect(rootNode.textContent).toContain('Inspect payload')
    expect(rootNode.querySelector('del')?.textContent).toBe('Verify UI')
    await clickApprove()
    expect(writes).toEqual([{ planId: 'plan-a', revision: 2, decision: 'approve' }])
    expect(rootNode.querySelector('[role="alert"]')?.textContent).toContain('The plan changed')
    expect([...rootNode.querySelectorAll('button')].every(button => button.disabled)).toBe(true)
    await act(async () => { await vi.advanceTimersByTimeAsync(1800) })
    expect(writes).toHaveLength(1)
    await clickApprove()
    expect(writes[1]).toEqual({ planId: 'plan-a', revision: 3, decision: 'approve' })
    expect(rootNode.textContent).toContain('approved')
    expect(rootNode.querySelector('button')).toBeNull()
  } finally {
    await act(async () => { root.unmount() })
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})
