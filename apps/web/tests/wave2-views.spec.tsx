// reuse-exempt: 组件测试使用只读 DOM 和 Mock Host 验证 Wave 2 人工操作路径。
// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { HeroShell } from '../../../packages/client/ui-conversation/src/client/skeleton/EmptyHero.tsx'
import { TzsHostClient } from '../src/api/host-client.ts'
import { ChatFailureBanner } from '../src/views/ChatFailureBanner.tsx'
import { CheckpointControls } from '../src/views/CheckpointControls.tsx'
import { FailoverSettings } from '../src/views/FailoverSettings.tsx'
import { MemoryInspector } from '../src/views/MemoryInspector.tsx'
import { SessionMap } from '../src/views/SessionMap.tsx'
import { getPrimitiveLabels } from '../src/components/primitive-labels.ts'
import { HistorySessionReference, PagedHistory, ViewportMessage } from '../src/views/ViewportHistory.tsx'

const api = new TzsHostClient({ origin: 'https://host.test', token: '' }).wave2
let element: HTMLDivElement
let root: Root
const response = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status })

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

async function render(view: React.ReactNode) { await act(async () => root.render(view)) }
function button(text: string): HTMLButtonElement {
  const match = [...document.body.querySelectorAll('button')].find(node => node.textContent?.includes(text))
  if (match === undefined) throw new Error(`Missing button: ${text}`)
  return match
}
async function click(text: string) { await act(async () => button(text).click()) }

it('uses one product tagline and keeps the custom blank-session headline', async () => {
  await render(<HeroShell renderSlot={() => null} />)
  expect(element.querySelector('[lang="en"]')?.textContent).toBe('Think · Zone · Solve')
  expect(element.textContent).toBe('Think · Zone · Solve')
  await render(<HeroShell renderSlot={() => null} headline="任务会话" />)
  expect(element.textContent).toBe('任务会话')
})

it('persists failover from off to on and back, and hides the priority editor when off', async () => {
  vi.spyOn(api, 'failover').mockResolvedValue({ autoFailoverEnabled: false, failoverChain: [], health: [] })
  const save = vi.spyOn(api, 'saveFailover').mockImplementation(async value => value)
  await render(<FailoverSettings api={api} models={[]} zh={false} onCatalogChanged={() => undefined} />)
  const toggle = element.querySelector<HTMLButtonElement>('[role=switch]')!
  expect(toggle.getAttribute('aria-checked')).toBe('false')
  expect(element.querySelector('[aria-label="Failover priority"]')).toBeNull()
  await act(async () => toggle.click())
  expect(save).toHaveBeenLastCalledWith({ autoFailoverEnabled: true, failoverChain: [] })
  expect(toggle.getAttribute('aria-checked')).toBe('true')
  expect(element.querySelector('[aria-label="Failover priority"]')).not.toBeNull()
  await act(async () => toggle.click())
  expect(element.querySelector('[aria-label="Failover priority"]')).toBeNull()
})

it('switches only on explicit action and enables resend after the confirmed choice', async () => {
  const onSwitch = vi.fn(async () => undefined)
  const onRetry = vi.fn(async () => undefined)
  await render(<ChatFailureBanner text="Rate limited" zh={false}
    failure={{ code: 'RATE_LIMIT', manualCandidates: [{ providerId: 'ollama', modelId: 'local' }] }}
    onSwitch={onSwitch} onRetry={onRetry} />)
  expect(element.textContent).toContain('RATE_LIMIT')
  expect(onSwitch).not.toHaveBeenCalled()
  expect(element.textContent).not.toContain('Resend')
  await click('Switch to')
  expect(onSwitch).toHaveBeenCalledExactlyOnceWith({ providerId: 'ollama', modelId: 'local' })
  await click('Resend')
  expect(onRetry).toHaveBeenCalledTimes(1)
})

it('shows conflict files and requires explicit force confirmation before retrying', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(response({ error: {
      code: 'CHECKPOINT_DIRTY_CONFLICT', message: 'Workspace changed', traceId: 'trace-1',
      conflicts: [{ path: 'dirty.ts', reason: 'modified-externally' }],
    } }, 409))
    .mockResolvedValueOnce(response({ restoredFiles: ['dirty.ts'], deletedFiles: [], conflicts: [], undoCheckpointId: 'undo-1' }))
  vi.stubGlobal('fetch', fetch)
  const checkpoint = { checkpointId: 'c-1', sessionId: 's-1', turnSeq: 4, workspaceRoot: '/work', createdAt: '',
    entries: [{ path: 'checkpoint.ts', preHash: 'a', postHash: 'b', binary: false }] }
  await render(<CheckpointControls api={api} checkpoint={checkpoint} zh={false} />)
  await click('Undo workspace changes')
  await click('Confirm rollback')
  expect([...document.body.querySelectorAll('[role="dialog"] ul li')].map(item => item.textContent)).toEqual(['dirty.ts'])
  expect(button('Confirm force overwrite').disabled).toBe(true)
  await act(async () => document.querySelector<HTMLInputElement>('[role="dialog"] input[type=checkbox]')!.click())
  await click('Confirm force overwrite')
  expect(fetch.mock.calls.map(([, init]) => JSON.parse(String(init?.body)))).toEqual([{ turnSeq: 4 }, { turnSeq: 4, force: true }])
  expect(element.textContent).toContain('Rollback completed')
  expect(button('Redo')).toBeDefined()
})

it('loads a scope, pins a memory, consolidates, and unmerges the selected target', async () => {
  const entry = { id: 'memory-1', scope: 'project', excerpt: 'Remember the tests', pinned: false, decayScore: 0.22, status: 'active', version: 1 }
  const list = vi.spyOn(api, 'memoryEntries').mockResolvedValue({ items: [entry] })
  vi.spyOn(api, 'memoryStats').mockResolvedValue({ active: 1, archived: 0 })
  const pin = vi.spyOn(api, 'pinMemory').mockResolvedValue({})
  const merge = vi.spyOn(api, 'consolidateMemory').mockResolvedValue([
    { operationId: 'op', consolidatedEntryId: 'merged', archivedEntryIds: [entry.id] },
  ])
  const rollback = vi.spyOn(api, 'rollbackMemory').mockResolvedValue({})
  await render(<MemoryInspector api={api} zh={false} />)
  const input = element.querySelector<HTMLInputElement>('form input')!
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
    setter?.call(input, 'project')
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await click('Load memories')
  expect(list).toHaveBeenCalledWith('project', expect.any(AbortSignal))
  expect(element.textContent).toContain(entry.excerpt)
  await click('Pin')
  expect(pin).toHaveBeenCalledWith('project', entry.id, true)
  await click('Consolidate decayed memories')
  expect(merge).toHaveBeenCalledWith('project')
  await click('Undo consolidation')
  expect(rollback).toHaveBeenCalledWith('project', { memoryId: 'merged' })
})

it('renders the topology, highlights the compared branches and forwards the exact continuation', async () => {
  vi.spyOn(api, 'sessionIndex').mockResolvedValue({ kind: 'index', nextCursor: null, items: [
    { seq: 1, kind: 'root', preview: 'root' },
    { seq: 2, parentSeq: 1, kind: 'assistant', preview: 'left branch' },
    { seq: 3, parentSeq: 1, kind: 'assistant', preview: 'right branch' },
  ] })
  const continuation = vi.spyOn(api, 'continueSession').mockResolvedValue({ sessionId: 'next' })
  const onContinued = vi.fn()
  await render(<SessionMap api={api} sessionId="s-1" zh={false} onContinued={onContinued} />)
  expect(element.querySelectorAll('svg line')).toHaveLength(2)
  await click('#2')
  await click('Set comparison branch')
  await click('#3')
  expect(element.querySelectorAll('[data-branch=left]')).toHaveLength(1)
  expect(element.querySelectorAll('[data-branch=right]')).toHaveLength(1)
  expect(element.textContent).toContain('right branch')
  await click('Fork and continue')
  expect(continuation).toHaveBeenCalledWith('s-1', { seq: 3, parentSeq: 1, path: [1, 3] })
  expect(onContinued).toHaveBeenCalledWith('next')
})

it('keeps shared history alive until the last consumer releases it', () => {
  const resource = new HistorySessionReference()
  const first = resource.retain()
  const second = resource.retain()
  first.release()
  first.release()
  expect(second.signal.aborted).toBe(false)
  second.release()
  expect(first.signal.aborted).toBe(true)
  expect(resource.retain().signal.aborted).toBe(false)
})
it.each(['tzs-conv-stream', 'tzs-wave2-dialog-content'])(
  'locks offscreen rows and ignores jitter in the %s scroll container', async scroller => {
    let observerRoot: Element | Document | null | undefined
    let notify: ((entries: IntersectionObserverEntry[]) => void) | undefined
    vi.stubGlobal('IntersectionObserver', class {
      constructor(callback: (entries: IntersectionObserverEntry[]) => void, options?: IntersectionObserverInit) {
        notify = callback
        observerRoot = options?.root
      }
      observe() {}
      disconnect() {}
    })
    const load = vi.fn((_signal: AbortSignal) => new Promise<string>(() => undefined))
    await render(<div className={scroller}><ViewportMessage labels={getPrimitiveLabels('en').markdown} preview="peek" load={load} /></div>)
    const node = element.querySelector<HTMLDivElement>('.tzs-viewport-message')!
    const scroll = element.querySelector<HTMLDivElement>('.' + scroller)!
    expect(observerRoot).toBe(scroll)
    vi.spyOn(node, 'getBoundingClientRect').mockReturnValue({ height: 137.5 } as DOMRect)
    const intersect = async (isIntersecting: boolean) => {
      await act(async () => notify?.([{ isIntersecting } as IntersectionObserverEntry]))
    }
    await intersect(true)
    expect(load).toHaveBeenCalledTimes(1)
    scroll.scrollTop = 100
    await intersect(false)
    expect(load.mock.calls[0]?.[0].aborted).toBe(true)
    expect(node.style.height).toBe('137.5px')
    scroll.scrollTop = 101
    await intersect(true)
    expect(load).toHaveBeenCalledTimes(1)
    scroll.scrollTop = 142
    await act(async () => scroll.dispatchEvent(new Event('scroll')))
    expect(load).toHaveBeenCalledTimes(2)
  },
)

it('unmounts offscreen message bodies in a 1,000-row paged history', async () => {
  const observers = new Map<Element, IntersectionObserverCallback>()
  vi.stubGlobal('IntersectionObserver', class {
    #node?: Element
    constructor(private readonly callback: IntersectionObserverCallback) {}
    observe(node: Element) { this.#node = node; observers.set(node, this.callback) }
    disconnect() { if (this.#node !== undefined) observers.delete(this.#node) }
  })
  const index = vi.spyOn(api, 'sessionIndex').mockImplementation(async (_id, cursor) => {
    const start = cursor === undefined ? 0 : Number(cursor) + 1
    return {
      kind: 'index',
      items: Array.from({ length: 100 }, (_, offset) => ({
        seq: start + offset, kind: 'user/message', preview: 'Preview ' + (start + offset),
      })),
      nextCursor: start + 100 < 1000 ? String(start + 99) : null,
    }
  })
  const message = (seq: number) => ({ seq, kind: 'user/message', preview: '',
    parts: [{ kind: 'text' as const, text: 'Message body ' + seq }], truncated: false })
  const fragment = vi.spyOn(api, 'sessionFragment').mockImplementation(async (_id, seq) => message(seq))
  const batch = vi.spyOn(api, 'sessionFragments').mockImplementation(async (_id, seqs) => seqs.map(message))
  await render(<div className="tzs-conv-stream">
    <PagedHistory api={api} sessionId="s-1" labels={getPrimitiveLabels('en').markdown} zh={false} />
  </div>)
  for (let page = 1; page < 10; page++) await click('Load next page')
  const rows = [...element.querySelectorAll<HTMLDivElement>('.tzs-viewport-message')]
  expect(rows).toHaveLength(1000)
  expect(index).toHaveBeenCalledTimes(10)
  expect(fragment).not.toHaveBeenCalled()
  const scroller = element.querySelector<HTMLDivElement>('.tzs-conv-stream')!
  const visit = async (seq: number, isIntersecting: boolean) => {
    const row = rows[seq]!
    const observer = observers.get(row)
    expect(observer).toBeDefined()
    await act(async () => { observer?.([{ target: row, isIntersecting } as IntersectionObserverEntry], {} as IntersectionObserver) })
    return row
  }
  for (const seq of [0, 500, 999]) {
    scroller.scrollTop = seq * 100
    const row = await visit(seq, true)
    if (seq === 500) await visit(501, true)
    await act(async () => new Promise(resolve => setTimeout(resolve, 75)))
    expect(row.textContent).toContain('Message body ' + seq)
    vi.spyOn(row, 'getBoundingClientRect').mockReturnValue({ height: 100 } as DOMRect)
    scroller.scrollTop += 100
    await visit(seq, false)
    expect(row.textContent).toBe('')
    expect(row.style.height).toBe('100px')
  }
  expect(fragment.mock.calls.map(([, seq]) => seq)).toEqual([0, 999])
  expect(batch).toHaveBeenCalledExactlyOnceWith('s-1', [500, 501], expect.any(AbortSignal))
})
