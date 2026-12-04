// reuse-exempt: S29 组件测试，验证检索走 Host 而不是只过滤首屏。
// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { TzsHostClient } from '../src/api/host-client.ts'
import type { MemoryEntries } from '../src/api/wave2.ts'
import { MemoryInspector } from '../src/views/MemoryInspector.tsx'

const api = new TzsHostClient({ origin: 'https://host.test', token: '' }).wave2
let element: HTMLDivElement
let root: Root

const row = (index: number, scope = 'workspace:fixture') => ({
  id: `mem-${String(index).padStart(3, '0')}`,
  scope,
  excerpt: `webhook batch ${String(index)} records the retry policy decision.`,
  pinned: false,
  decayScore: 0,
  status: 'active',
  version: 1,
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

const type = async (input: HTMLInputElement, value: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

const load = async (scope: string) => {
  await type(element.querySelector<HTMLInputElement>('form input')!, scope)
  await act(async () => (element.querySelector('button[type=submit]') as HTMLButtonElement).click())
}

const search = (text: string) => type(element.querySelector<HTMLInputElement>('input:not([required])')!, text)
const excerpts = () => [...element.querySelectorAll('article p')].map(node => node.textContent)

it('queries the scope on the Host so a match past the first page still shows up', async () => {
  const list = vi.spyOn(api, 'memoryEntries').mockImplementation(async (_scope, _signal, _memoryId, _cursor, query) =>
    query === undefined
      ? { items: Array.from({ length: 25 }, (_, index) => row(index)), nextCursor: 'page-2' }
      : { items: [row(201)], nextCursor: null })
  vi.spyOn(api, 'memoryStats').mockResolvedValue({ active: 205, archived: 0 })

  await act(async () => root.render(<MemoryInspector api={api} zh={false} />))
  await load('workspace:fixture')
  expect(element.querySelectorAll('article')).toHaveLength(25)

  await search('batch 201 records')
  await vi.waitFor(() => expect(excerpts()).toEqual(['webhook batch 201 records the retry policy decision.']))
  // The match was never on a loaded page: the Host answered the query.
  expect(list.mock.calls.at(-1)?.[4]).toBe('batch 201 records')
  expect(list.mock.calls.every(([, , , cursor]) => cursor === undefined)).toBe(true)
})

it('keeps pin, retention, archive state and history reachable on a searched row', async () => {
  vi.spyOn(api, 'memoryEntries').mockImplementation(async (_scope, _signal, _memoryId, _cursor, query) =>
    query === undefined
      ? { items: [], nextCursor: null }
      : { items: [{ ...row(7), pinned: true, decayScore: 1, version: 2 }, row(9, 'workspace:foreign')], nextCursor: null })
  vi.spyOn(api, 'memoryStats').mockResolvedValue({ active: 2, archived: 0 })

  await act(async () => root.render(<MemoryInspector api={api} zh={false} />))
  await load('workspace:fixture')
  await search('batch')
  await vi.waitFor(() => expect(element.querySelectorAll('article')).toHaveLength(1))
  const article = element.querySelector('article')!
  expect(article.textContent).toContain('active · v2')
  expect(article.querySelector('progress')?.getAttribute('value')).toBe('1')
  expect(article.textContent).toContain('Unpin')
  expect(article.textContent).toContain('History')
  // A same-named row from another scope never leaks in.
  expect(element.textContent).not.toContain('webhook batch 9 records')
})

it('shows the empty notice for a query with no match anywhere in the scope', async () => {
  vi.spyOn(api, 'memoryEntries').mockImplementation(async (_scope, _signal, _memoryId, _cursor, query) =>
    query === undefined ? { items: [row(1)], nextCursor: null } : { items: [], nextCursor: null })
  vi.spyOn(api, 'memoryStats').mockResolvedValue({ active: 1, archived: 0 })

  await act(async () => root.render(<MemoryInspector api={api} zh={false} />))
  await load('workspace:fixture')
  await search('nothing matches this')
  await vi.waitFor(() => expect(element.textContent).toContain('No matching entries.'))
})

it('ignores a late answer from a query that has already been replaced', async () => {
  const pending: (() => void)[] = []
  vi.spyOn(api, 'memoryEntries').mockImplementation((_scope, _signal, _memoryId, _cursor, query) => {
    if (query === undefined) return Promise.resolve({ items: [row(0)], nextCursor: null })
    return new Promise<MemoryEntries>(resolve => {
      pending.push(() => resolve({ items: [row(query.length)], nextCursor: null }))
      pending.push(() => resolve({ items: [], nextCursor: null }))
    })
  })
  vi.spyOn(api, 'memoryStats').mockResolvedValue({ active: 1, archived: 0 })

  await act(async () => root.render(<MemoryInspector api={api} zh={false} />))
  await load('workspace:fixture')
  await search('stale needles')
  await search('fresh')
  // Answer the newest query first, then the stale one; the stale answer must not win.
  await act(async () => { pending[2]?.(); pending[3]?.() })
  await act(async () => { pending[0]?.(); pending[1]?.() })
  await vi.waitFor(() => expect(excerpts()).toEqual(['webhook batch 5 records the retry policy decision.']))
})

it('reports a failed query instead of an empty result', async () => {
  vi.spyOn(api, 'memoryEntries').mockImplementation(async (_scope, _signal, _memoryId, _cursor, query) => {
    if (query === undefined) return { items: [row(1)], nextCursor: null }
    throw new Error('host unavailable')
  })
  vi.spyOn(api, 'memoryStats').mockResolvedValue({ active: 1, archived: 0 })

  await act(async () => root.render(<MemoryInspector api={api} zh={false} />))
  await load('workspace:fixture')
  await search('boom')
  await vi.waitFor(() => expect(element.querySelector('[role=alert]')?.textContent).toBe('Could not search memories.'))
  expect(element.textContent).not.toContain('No matching entries.')
})

it('re-runs the query under the new scope when the scope changes', async () => {
  const list = vi.spyOn(api, 'memoryEntries').mockImplementation(async (scope, _signal, _memoryId, _cursor, query) =>
    query === undefined ? { items: [row(1, scope)], nextCursor: null } : { items: [row(2, scope)], nextCursor: null })
  vi.spyOn(api, 'memoryStats').mockResolvedValue({ active: 1, archived: 0 })

  await act(async () => root.render(<MemoryInspector api={api} zh={false} />))
  await load('workspace:fixture')
  await search('batch')
  await vi.waitFor(() => expect(element.querySelectorAll('article')).toHaveLength(1))
  expect(element.textContent).toContain('webhook batch 2 records')
  await load('workspace:other')
  await vi.waitFor(() => expect(list.mock.calls.at(-1)?.[0]).toBe('workspace:other'))
  expect(list.mock.calls.at(-1)?.[4]).toBe('batch')
  // Rows of the previous scope are gone immediately, not after the new answer lands.
  expect(element.textContent).not.toContain('webhook batch 1 records')
})

it('offers independent full-text results with archived entries and cursor paging', async () => {
  const list = vi.spyOn(api, 'memoryEntries').mockResolvedValue({ items: [], nextCursor: null })
  vi.spyOn(api, 'memoryStats').mockResolvedValue({ active: 2, archived: 1 })
  const fts = vi.spyOn(api, 'searchMemory').mockImplementation(async (_scope, _query, includeArchived, _signal, cursor) => ({
    items: [{
      memoryId: cursor === undefined ? 'mem-fts' : 'mem-archive',
      type: 'fact',
      status: cursor === undefined ? 'active' : 'archived',
      excerpt: cursor === undefined ? 'FTS match' : 'Archived match',
      evidenceRefs: [],
      version: 1,
    }],
    nextCursor: includeArchived && cursor === undefined ? 'second-page' : null,
  }))

  await act(async () => root.render(<MemoryInspector api={api} zh={false} />))
  await load('workspace:fixture')
  await act(async () => {
    const mode = element.querySelector('select')!
    mode.value = 'full-text'
    mode.dispatchEvent(new Event('change', { bubbles: true }))
    element.querySelector<HTMLInputElement>('input[type=checkbox]')!.click()
  })
  await search('retry-policy')
  expect(excerpts()).toEqual(['FTS match'])
  expect(fts).toHaveBeenCalledWith('workspace:fixture', 'retry-policy', true, expect.any(AbortSignal), undefined)
  expect(list.mock.calls.every(([, , , , query]) => query === undefined)).toBe(true)

  const more = [...element.querySelectorAll('button')].find(button => button.textContent === 'Load more')
  await act(async () => more!.click())
  expect(fts).toHaveBeenLastCalledWith('workspace:fixture', 'retry-policy', true, undefined, 'second-page')
  expect(excerpts()).toEqual(['FTS match', 'Archived match'])
})
