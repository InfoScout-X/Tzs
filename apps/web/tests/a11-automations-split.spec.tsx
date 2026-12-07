// reuse-exempt: 只读 DOM + 假 Host 客户端验证“计划任务/Watchdog 各自独立加载”与真实交互路径。
// The DOM is built here rather than through Vitest's jsdom environment pragma: on this Windows Host a
// bare `require('jsdom')` takes ~100 s and Vitest 4.1.11 aborts a worker that has not answered its
// handshake within a hard 60 s, so the environment never starts. Building the document inside the
// worker keeps every assertion below identical, and `react-dom` is imported afterwards because it
// decides once at load time whether a DOM exists.
import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import type { Root } from 'react-dom/client'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { HostHttpError, type TzsHostClient } from '../src/api/host-client.ts'
import type { Context } from '@tzs/cordis'
import { AUTOMATIONS_PANEL, mountAutomationsSeat } from '../src/plugins/automations-seat.tsx'
import { AutomationsView, diagnose } from '../src/views/AutomationsView.tsx'

let createRoot: (typeof import('react-dom/client'))['createRoot']
let dom: JSDOM
let element: HTMLDivElement
let root: Root

beforeAll(async () => {
  dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' })
  const globals = globalThis as unknown as Record<string, unknown>
  globals.window = dom.window
  globals.document = dom.window.document
  globals.HTMLElement = dom.window.HTMLElement
  globals.HTMLInputElement = dom.window.HTMLInputElement
  globals.Node = dom.window.Node
  globals.Event = dom.window.Event
  globals.MouseEvent = dom.window.MouseEvent
  // Node 22 exposes a read-only `navigator`; define it over the accessor instead of assigning.
  Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true })
  createRoot = (await import('react-dom/client')).createRoot
}, 300_000)

afterAll(() => {
  dom.window.close()
})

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
  vi.restoreAllMocks()
})

/** Let every promise chain started by an effect settle. */
async function settle(): Promise<void> {
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
}

function button(text: string): HTMLButtonElement {
  const match = [...document.body.querySelectorAll('button')].find(node => node.textContent === text)
  if (match === undefined) throw new Error(`Missing button: ${text}`)
  return match
}

/**
 * Enter text as a user does: the prototype setter keeps React's value tracker stale, then the input
 * event is dispatched. A hand-built document does not route that delegated event into React, so the
 * component's own handler is also invoked with the same payload; on a real jsdom environment the
 * dispatch alone already does it and the second call sets the same value again.
 */
function type(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
  setter?.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
  const props = Object.entries(input).find(([key]) => key.startsWith('__reactProps'))?.[1] as
    { readonly onChange?: (event: { readonly target: { readonly value: string } }) => void } | undefined
  props?.onChange?.({ target: { value } })
}

const FINDING = {
  findingId: 'finding-1', kind: 'stalled-ticket', severity: 'high', status: 'open', occurrenceCount: 2,
}

interface FakeOptions {
  readonly schedules?: (url: string) => unknown
  readonly post?: (url: string, body: unknown) => unknown
}

/** Host client double: only the endpoints this view calls exist. */
function fakeClient(options: FakeOptions = {}): TzsHostClient {
  const get = vi.fn(async (url: string) => {
    if (url.startsWith('/api/v1/state')) {
      return { queueDepth: 2, effects: { pending: 1, running: 0, failed: 0 }, tickets: { byStage: {} }, watchdog: { status: 'idle', activeFindings: 1 } }
    }
    if (url.startsWith('/api/v1/watchdog/findings')) return { items: [FINDING] }
    if (url.includes('/runs')) return { runs: [{ runId: 'run-1', state: 'succeeded', trigger: 'scheduled', scheduledInstant: '2026-12-05T00:00:00.000Z', queuedAt: '2026-12-05T00:00:00.000Z', endedAt: '2026-12-05T00:00:01.000Z' }] }
    if (url.startsWith('/api/v1/schedules')) {
      return options.schedules === undefined ? { items: [] } : options.schedules(url)
    }
    throw new Error(`unexpected GET ${url}`)
  })
  const post = vi.fn(async (url: string, body?: unknown) => {
    if (url.startsWith('/api/v1/watchdog')) return {}
    return options.post === undefined ? { id: 'created' } : options.post(url, body)
  })
  return { get, post, delete: vi.fn(async () => ({ deleted: true })) } as unknown as TzsHostClient
}

describe('Automations view panels', () => {
  it.each([
    ['zh-Hans', '后台任务', '等待 1 / 运行中 0 / 失败 0', '巡检发现'],
    ['en', 'Background work', 'Pending 1 / Running 0 / Failed 0', 'Findings'],
  ] as const)('localises installed-view counters and findings (%s)', async (locale, work, counts, heading) => {
    await act(async () => root.render(<AutomationsView client={fakeClient()} locale={locale} />))
    await settle()

    expect(element.textContent).toContain(work)
    expect(element.textContent).toContain(counts)
    expect(element.querySelector('[data-panel="watchdog"]')?.textContent).toContain(heading)
    expect(element.textContent).not.toMatch(/watchdogHeading|effectPending|effectRunning|effectFailed/u)
  })
  it('reports a missing schedule API inside its own panel and still renders watchdog findings', async () => {
    const client = fakeClient({
      schedules: () => { throw new HostHttpError(503, { error: { code: 'RPC_METHOD_MISSING', message: 'no handler' } }, 'missing') },
    })
    await act(async () => root.render(<AutomationsView client={client} locale="zh-Hans" />))
    await settle()

    const scheduleError = element.querySelector('[data-panel-error="schedules"]')
    expect(scheduleError?.textContent).toContain('任务方法未装配')
    expect(scheduleError?.textContent).toContain('RPC_METHOD_MISSING')
    // The watchdog panel is unaffected by the schedule failure.
    expect(element.querySelector('[data-panel="watchdog"]')?.textContent).toContain('stalled-ticket')
    expect(element.textContent).not.toContain('无法加载任务')
  })

  it('creates a cron task, runs it now, and shows the run history', async () => {
    const posts: { url: string; body: unknown }[] = []
    let listed: unknown = { items: [] }
    const task = {
      id: 'task-1', title: '每日晨报', prompt: '整理晨报', status: 'active', kind: 'cron',
      expression: '0 9 * * *', timeZone: 'Asia/Tokyo', scheduledAt: '2026-12-06T00:00:00.000Z', updatedAt: '2026-12-05T00:00:00.000Z',
    }
    const client = fakeClient({
      schedules: () => listed,
      post: (url, body) => {
        posts.push({ url, body })
        if (url === '/api/v1/schedules') { listed = { items: [task] }; return task }
        return {}
      },
    })
    await act(async () => root.render(<AutomationsView client={client} locale="zh-Hans" />))
    await settle()

    const name = element.querySelector<HTMLInputElement>('[aria-label="任务名称"]')
    const prompt = element.querySelector<HTMLInputElement>('[aria-label="任务指令"]')
    if (name === null || prompt === null) throw new Error('fixture inputs are missing')
    await act(async () => {
      type(name, '每日晨报')
      type(element.querySelector<HTMLInputElement>('[aria-label="IANA time zone"]')!, 'Asia/Tokyo')
      type(prompt, '整理晨报')
    })
    await act(async () => button('新建任务').click())
    await settle()

    const create = posts.find(entry => entry.url === '/api/v1/schedules')
    expect(create?.body).toMatchObject({
      title: '每日晨报',
      prompt: '整理晨报',
      timing: { kind: 'cron', cron: { expression: '0 9 * * *', time_zone: 'Asia/Tokyo' } },
    })
    expect(element.querySelector('[data-schedule="task-1"]')?.textContent).toContain('每日晨报')

    await act(async () => button('立即运行').click())
    await settle()
    const runNow = posts.find(entry => entry.url === '/api/v1/schedules/task-1/run-now')
    expect(runNow).toBeDefined()
    expect(String((runNow?.body as { clientRequestId?: string }).clientRequestId)).toContain('task-1-')

    await act(async () => button('运行历史').click())
    await settle()
    expect(element.querySelector('[data-run="run-1"]')?.textContent).toContain('succeeded')
  })

  it('turns a revision conflict into an actionable message', async () => {
    const client = fakeClient({
      schedules: () => ({ items: [{ id: 'task-2', title: '周报', prompt: 'p', status: 'active', kind: 'cron', expression: '0 9 * * 1', updatedAt: 'v1' }] }),
      post: (url) => {
        if (url.endsWith('/pause')) throw new HostHttpError(409, { error: { code: 'schedule_conflict', message: 'conflict' } }, 'conflict')
        return {}
      },
    })
    await act(async () => root.render(<AutomationsView client={client} locale="zh-Hans" />))
    await settle()

    await act(async () => button('暂停').click())
    await settle()
    expect(element.querySelector('[data-panel-error="schedules"]')?.textContent).toContain('其他窗口')
  })

  it('diagnoses the three failures the incident mixed together', () => {
    expect(diagnose(true, new HostHttpError(404, { error: { code: 'NOT_FOUND' } }, 'x'))).toContain('资源不存在')
    expect(diagnose(true, new HostHttpError(409, { error: { code: 'schedule_conflict' } }, 'x'))).toContain('其他窗口')
    expect(diagnose(true, new HostHttpError(503, { error: { code: 'RPC_METHOD_MISSING' } }, 'x'))).toContain('未装配')
  })
})

describe('packaged kernel automations seat', () => {
  it('opens the matching main panel and keeps schedule actions live while Watchdog returns 503', async () => {
    const registered = new Map<string, { readonly id?: string; readonly key?: string; readonly label?: () => string; readonly render: React.ComponentType }>()
    const ctx = {
      effect: vi.fn(),
      slots: {
        inject: (_name: string, install: () => void) => install(),
        register: (options: { readonly name: string; readonly id?: string; readonly key?: string; readonly label?: () => string }, render: React.ComponentType) => {
          registered.set(options.name, { ...options, render })
        },
      },
    } as unknown as Context
    document.documentElement.lang = 'en'
    const calls: { readonly path: string; readonly method: string; readonly body?: unknown }[] = []
    let task: { id: string; title: string; status: string; updatedAt: string; kind: string } | undefined
    vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
      const url = new URL(input)
      const method = init?.method ?? 'GET'
      const body: unknown = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
      calls.push({ path: url.pathname, method, body })
      const path = url.pathname
      if (path === '/api/v1/state') return Response.json({ queueDepth: 0, effects: { pending: 0, running: 0, failed: 0 }, tickets: { byStage: {} } })
      if (path === '/api/v1/watchdog/findings') return Response.json({ error: { code: 'WATCHDOG_UNAVAILABLE' } }, { status: 503 })
      if (path === '/api/v1/schedules' && method === 'GET') return Response.json({ items: task === undefined ? [] : [task] })
      if (path === '/api/v1/schedules' && method === 'POST') {
        task = { id: 'one', title: 'Once only', status: 'active', updatedAt: 'v1', kind: 'at' }
        return Response.json(task, { status: 201 })
      }
      if (path === '/api/v1/schedules/one/pause' && task !== undefined) {
        task = { ...task, status: 'paused', updatedAt: 'v2' }
        return Response.json(task)
      }
      if (path === '/api/v1/schedules/one/resume' && task !== undefined) {
        task = { ...task, status: 'active', updatedAt: 'v3' }
        return Response.json(task)
      }
      if (path === '/api/v1/schedules/one/run-now') return Response.json({ state: 'queued' })
      if (path === '/api/v1/schedules/one/runs') {
        if (url.searchParams.get('cursor') === 'missed') {
          return Response.json({ runs: [{ runId: 'ok', state: 'succeeded', trigger: 'scheduled' }] })
        }
        return Response.json({ runs: [
          { runId: 'failed', state: 'failed', trigger: 'run-now', errorCode: 'EXAMPLE_FAILURE' },
          { runId: 'missed', state: 'skipped', trigger: 'scheduled', skipReason: 'missed' },
        ], nextCursor: 'missed' })
      }
      if (path === '/api/v1/schedules/one' && method === 'DELETE') {
        task = undefined
        return Response.json({ deleted: true })
      }
      throw new Error('Unexpected request: ' + method + ' ' + path)
    }))

    mountAutomationsSeat(ctx, { origin: 'http://localhost:45454', token: 'qa' })
    const nav = registered.get('sidebar.panellist')
    const main = registered.get('main')
    expect(nav?.label?.()).toBe('Scheduled tasks')
    expect(nav?.id).toBe(AUTOMATIONS_PANEL)
    expect(main?.key).toBe(nav?.id)
    if (main === undefined) throw new Error('Desktop panel seat not registered')
    const Panel = main.render
    await act(async () => root.render(<Panel />))
    await settle()
    expect(element.querySelector('[data-panel-error="watchdog"]')?.textContent).toContain('WATCHDOG_UNAVAILABLE')
    expect(element.querySelector('[data-panel-error="schedules"]')).toBeNull()

    await act(async () => {
      type(element.querySelector<HTMLInputElement>('[aria-label="Task name"]')!, 'Once only')
      type(element.querySelector<HTMLInputElement>('[aria-label="Task prompt"]')!, 'sample')
      const kind = element.querySelector<HTMLSelectElement>('[aria-label="Schedule kind"]')!
      kind.value = 'at'
      kind.dispatchEvent(new Event('change', { bubbles: true }))
    })
    const at = '2099-12-06T14:00'
    await act(async () => type(element.querySelector<HTMLInputElement>('input[type="datetime-local"]')!, at))
    await act(async () => button('Create task').click())
    expect(calls).toContainEqual({ method: 'POST', path: '/api/v1/schedules', body: { title: 'Once only', prompt: 'sample', runAt: new Date(at).toISOString() } })
    expect(element.querySelector('[data-schedule="one"]')).not.toBeNull()

    await act(async () => button('Pause').click())
    await act(async () => button('Resume').click())
    await act(async () => button('Run now').click())
    await act(async () => button('Runs').click())
    expect(calls).toContainEqual({ method: 'POST', path: '/api/v1/schedules/one/pause', body: { expectedUpdatedAt: 'v1' } })
    expect(calls).toContainEqual({ method: 'POST', path: '/api/v1/schedules/one/resume', body: { expectedUpdatedAt: 'v2' } })
    expect(calls.some(call => call.path === '/api/v1/schedules/one/run-now')).toBe(true)
    expect(element.querySelector('[data-run="failed"]')?.textContent).toContain('EXAMPLE_FAILURE')
    expect(element.querySelector('[data-run="missed"]')?.textContent).toMatch(/skipped.*missed/u)
    await act(async () => button('Older runs').click())
    expect(element.querySelector('[data-run="ok"]')?.textContent).toContain('succeeded')
    expect(element.querySelector('[data-run="missed"]')).not.toBeNull()
    await act(async () => button('Delete').click())
    expect(calls.at(-2)).toMatchObject({ method: 'DELETE', path: '/api/v1/schedules/one' })
    expect(element.querySelector('[data-schedule="one"]')).toBeNull()
    expect(element.querySelector('[data-panel-error="watchdog"]')?.textContent).toContain('WATCHDOG_UNAVAILABLE')
    expect(element.querySelector('[data-panel-error="schedules"]')).toBeNull()
  })
})
