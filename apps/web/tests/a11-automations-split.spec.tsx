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
      type(prompt, '整理晨报')
    })
    await act(async () => button('新建任务').click())
    await settle()

    const create = posts.find(entry => entry.url === '/api/v1/schedules')
    expect(create?.body).toMatchObject({
      title: '每日晨报',
      prompt: '整理晨报',
      timing: { kind: 'cron', cron: { expression: '0 9 * * *' } },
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
