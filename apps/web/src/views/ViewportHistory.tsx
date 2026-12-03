// 复用形态: F2 | 来源: packages/client/ui-conversation/src/client/viewport-visit.ts:2
import React, { useEffect, useRef, useState } from 'react'
import { MarkdownText, type MarkdownLabels } from '@tzs/client-ui-primitives'
import type { PagedSessionIndexEntry } from '@tzs/contracts'
import { ViewportVisit } from '../../../../packages/client/ui-conversation/src/client/viewport-visit.ts'
import { ConversationLru, RAW_CACHE_LIMIT, utf8Bytes } from '../../../../packages/client/ui-primitives/src/markdown/conversation-cache.ts'
import type { Wave2HostApi } from '../api/wave2.ts'

/** Hold the transport lifetime while the session's history has mounted consumers. */
export class HistorySessionReference {
  #count = 0
  #controller = new AbortController()

  retain(): { readonly signal: AbortSignal; release(): void } {
    if (this.#count === 0) this.#controller = new AbortController()
    this.#count++
    let released = false
    return {
      signal: this.#controller.signal,
      release: () => {
        if (released) return
        released = true
        if (--this.#count === 0) this.#controller.abort()
      },
    }
  }
}

export function ViewportMessage({ labels, text, preview, streaming, load }: {
  readonly labels: MarkdownLabels
  readonly text?: string
  readonly preview?: string
  readonly streaming?: boolean
  readonly load?: (signal: AbortSignal) => Promise<string>
}): React.ReactElement {
  const row = useRef<HTMLDivElement>(null)
  const visible = useRef(streaming || typeof IntersectionObserver === 'undefined')
  const [shown, setShown] = useState(visible.current)
  const [height, setHeight] = useState<number>()
  const [body, setBody] = useState<string>()
  const watch = useRef(new ViewportVisit())
  useEffect(() => {
    const node = row.current
    if (node === null) return
    if (streaming) {
      visible.current = true
      setShown(true)
      return
    }
    const visit = watch.current
    const root = node.closest('.tzs-conv-stream, .tzs-wave2-dialog')
    let near = false
    const scrollTop = () => root?.scrollTop ?? window.scrollY
    const enter = () => {
      if (!near || !visit.enter(scrollTop())) return
      visible.current = true
      setShown(true)
      const signal = load === undefined ? undefined : visit.begin()
      if (signal !== undefined && load !== undefined) {
        void load(signal).then(value => { if (!signal.aborted) setBody(value) }, () => undefined)
      }
    }
    const leave = () => {
      if (!visible.current) return
      const measured = node.getBoundingClientRect().height
      if (measured > 0) setHeight(measured)
      visit.leave(scrollTop())
      visible.current = false
      setShown(false)
      setBody(undefined)
    }
    if (typeof IntersectionObserver === 'undefined') {
      near = true
      enter()
      return () => visit.dispose()
    }
    const margins = 600
    const observer = new IntersectionObserver(([entry]) => {
      near = entry?.isIntersecting === true
      if (near) enter()
      else leave()
    }, { root, rootMargin: `${margins}px 0px` })
    // A real scroll can re-enable a visit that the height guard declined, even
    // when the browser keeps reporting the same intersection state.
    const scroller = root ?? window
    scroller.addEventListener('scroll', enter, { passive: true })
    observer.observe(node)
    return () => {
      observer.disconnect()
      scroller.removeEventListener('scroll', enter)
      visit.dispose()
    }
  }, [load, streaming])
  return <div ref={row} className="tzs-viewport-message" style={shown || streaming || height === undefined ? undefined : { height }}>
    {streaming || shown ? <MarkdownText text={body ?? text ?? preview ?? ''} streaming={streaming ?? false} labels={labels} />
      : height === undefined ? <span className="tzs-viewport-preview">{preview ?? text?.slice(0, 160)}</span> : null}
  </div>
}

function HistoryRow({ entry, api, sessionId, reference, cache, labels }: {
  readonly entry: PagedSessionIndexEntry
  readonly api: Wave2HostApi
  readonly sessionId: string
  readonly reference: HistorySessionReference
  readonly cache: ConversationLru<number, string>
  readonly labels: MarkdownLabels
}): React.ReactElement {
  const [hold, setHold] = useState<{ signal: AbortSignal }>()
  useEffect(() => {
    const handle = reference.retain()
    setHold(handle)
    return () => handle.release()
  }, [reference])
  const load = React.useCallback(async (signal: AbortSignal) => {
    if (hold === undefined || hold.signal.aborted) return entry.preview
    const resident = cache.get(entry.seq)
    if (resident !== undefined) return resident
    const cancelled = AbortSignal.any([signal, hold.signal])
    const part = await api.sessionFragment(sessionId, entry.seq, cancelled)
    cancelled.throwIfAborted()
    if (part === undefined) return entry.preview
    const body = part.parts.map(item => item.kind === 'text' ? item.text
      : [item.toolName, item.args, item.result].filter(Boolean).join('\n')).join('\n')
    const bytes = utf8Bytes(body)
    cache.put(entry.seq, body, bytes, bytes)
    return body
  }, [api, cache, entry, hold, sessionId])
  return <article className="tzs-wave2-row">
    <small>#{entry.seq} {entry.kind}</small>
    <ViewportMessage labels={labels} preview={entry.preview} {...(hold === undefined ? {} : { load })} />
  </article>
}

export function PagedHistory({ api, sessionId, labels, zh }: {
  readonly api: Wave2HostApi; readonly sessionId: string; readonly labels: MarkdownLabels; readonly zh: boolean
}): React.ReactElement {
  const [resource] = useState(() => ({ cache: new ConversationLru<number, string>(RAW_CACHE_LIMIT), reference: new HistorySessionReference() }))
  const [page, setPage] = useState<string>()
  const [data, setData] = useState<{ items: readonly PagedSessionIndexEntry[]; nextCursor: string | null }>()
  const [error, setError] = useState(false)
  useEffect(() => {
    const held = resource.reference.retain()
    const abort = new AbortController()
    const signal = AbortSignal.any([held.signal, abort.signal])
    void api.sessionIndex(sessionId, page, signal).then(result => {
      if (!signal.aborted) setData(previous => ({
        ...result, items: page === undefined ? result.items : [...(previous?.items ?? []), ...result.items],
      }))
    }, () => { if (!signal.aborted) setError(true) })
    return () => { abort.abort(); held.release() }
  }, [api, page, resource, sessionId])
  return <section className="tzs-wave2-panel" aria-label={zh ? '分页历史' : 'Paged history'}>
    {data?.items.map(item => <HistoryRow key={item.seq} entry={item} api={api} sessionId={sessionId}
      reference={resource.reference} cache={resource.cache} labels={labels} />)}
    {data?.nextCursor && <button type="button" disabled={data.nextCursor === page} onClick={() => setPage(data.nextCursor ?? undefined)}>
      {zh ? '加载下一页' : 'Load next page'}
    </button>}
    {error && <p role="alert">{zh ? '历史分页暂不可用。' : 'Paged history is unavailable.'}</p>}
  </section>
}
