// reuse-exempt: S29 组件测试，验证检索跨页而非只过滤首屏。
// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { TzsHostClient } from '../src/api/host-client.ts'
import { MemoryInspector } from '../src/views/MemoryInspector.tsx'

const api = new TzsHostClient({ origin: 'https://host.test', token: '' }).wave2
let element: HTMLDivElement
let root: Root

const row = (index: number) => ({
  id: `mem-old-${String(index).padStart(3, '0')}`,
  scope: 'workspace:fixture',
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

it('finds a match that lives past the first page instead of filtering only the loaded rows', async () => {
  const firstPage = Array.from({ length: 25 }, (_, index) => row(index))
  const list = vi.spyOn(api, 'memoryEntries').mockImplementation(async (_scope, _signal, _memoryId, cursor) =>
    cursor === undefined ? { items: firstPage, nextCursor: 'page-2' } : { items: [row(90)], nextCursor: null })
  vi.spyOn(api, 'memoryStats').mockResolvedValue({ active: 101, archived: 0 })

  await act(async () => root.render(<MemoryInspector api={api} zh={false} />))
  const scopeInput = element.querySelector<HTMLInputElement>('form input')!
  await type(scopeInput, 'workspace:fixture')
  await act(async () => (element.querySelector('button[type=submit]') as HTMLButtonElement).click())
  expect(element.querySelectorAll('article')).toHaveLength(25)

  await type(element.querySelector<HTMLInputElement>('input:not([required])')!, 'batch 90 records')
  await vi.waitFor(() => expect(element.querySelectorAll('article')).toHaveLength(1))
  expect(element.textContent).toContain('webhook batch 90 records the retry policy decision.')
  // Page 2 was reached through the cursor, not by widening the first request.
  expect(list.mock.calls.map(([, , , cursor]) => cursor)).toEqual([undefined, undefined, 'page-2'])
})
