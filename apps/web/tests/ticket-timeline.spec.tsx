// reuse-exempt: browser regression of the desktop ticket timeline
// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { TzsHostClient, type TicketRunEvent } from '../src/api/host-client.ts'
import { ConversationView } from '../src/views/ConversationView.tsx'

it('hydrates a reopened long ticket and keeps its persisted and live events ordered without overlap', async () => {
  vi.useFakeTimers()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  const node = document.body.appendChild(document.createElement('div'))
  const root = createRoot(node)
  const client = new TzsHostClient({ origin: 'http://127.0.0.1:1', token: 'isolated-test' })
  const event = (seq: number, text: string): TicketRunEvent => ({
    seq, ticketId: 'ticket', assignmentId: 'run', kind: 'text-delta', step: 1, payload: { text }, at: '',
  })
  const persisted = Array.from({ length: 201 }, (_, i) =>
    event(i + 1, i === 0 ? 'Opening marker. ' : i === 200 ? 'Reopened tail. ' : 'x '))
  const get = vi.spyOn(client, 'get').mockImplementation(async path => {
    if (!path.includes('/run-log')) return { ticketId: 'ticket', title: 'Fixture', stage: { stage: 'ended' }, artifacts: [] }
    const params = new URLSearchParams(path.split('?')[1])
    const cursor = Number(params.get('afterSeq') ?? 0)
    const limit = Number(params.get('limit') ?? 200)
    return { events: persisted.filter(item => item.seq > cursor).slice(0, limit) }
  })
  let live: ((event: TicketRunEvent) => void) | undefined
  vi.spyOn(client, 'subscribeTicketEvents').mockImplementation((_ticketId, receive) => {
    live = receive
    return () => { live = undefined }
  })
  const report = vi.fn()
  try {
    await act(async () => root.render(<ConversationView client={client} ticketId="ticket" locale="en" onRunLogLoaded={report} />))
    expect(node.textContent).toContain('Opening marker.')
    expect(node.textContent).toContain('Reopened tail.')
    expect(get).toHaveBeenCalledWith('/api/v1/tickets/ticket/run-log?limit=200&afterSeq=200')

    const missing = event(202, 'Polled gap. ')
    const overlap = event(203, 'Overlap. ')
    persisted.push(missing, overlap)
    await act(async () => live?.(overlap))
    expect(node.textContent).toContain('Overlap.')
    await act(async () => vi.advanceTimersByTimeAsync(3500))
    expect(node.textContent).toContain('Reopened tail. Polled gap. Overlap.')
    expect(node.textContent?.match(/Overlap\./gu)).toHaveLength(1)
    expect(get).toHaveBeenCalledWith('/api/v1/tickets/ticket/run-log?limit=200&afterSeq=201')
    expect(report).toHaveBeenLastCalledWith({ events: persisted })
  } finally {
    await act(async () => root.unmount())
    node.remove()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})
