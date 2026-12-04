// 复用形态: F2 | 来源: apps/web/src/api/wave2.ts:176
import { Button, Checkbox } from '@tzs/client-ui-primitives'
import React, { useEffect, useRef, useState } from 'react'
import type { MemoryHit, Page } from '@tzs/contracts'
import type { MemoryEntries, MemoryStats, Wave2HostApi } from '../api/wave2.ts'

const display = (value: unknown): string => typeof value === 'string' ? value : JSON.stringify(value) ?? '—'

type SearchRow = MemoryEntries['items'][number] | (Pick<MemoryHit, 'status' | 'excerpt' | 'version'> & { readonly id: string })

interface Found extends Page<SearchRow> {
  readonly key: string
}

export function MemoryInspector({ api, zh }: { readonly api: Wave2HostApi; readonly zh: boolean }): React.ReactElement {
  const [draft, setDraft] = useState('')
  const [scope, setScope] = useState('')
  const [filter, setFilter] = useState('')
  const [fullText, setFullText] = useState(false)
  const [includeArchived, setIncludeArchived] = useState(false)
  const [loaded, setLoaded] = useState<Found>()
  const [stats, setStats] = useState<MemoryStats>()
  const [detail, setDetail] = useState<MemoryEntries>()
  const [selected, setSelected] = useState<string>()
  const [revision, setRevision] = useState(0)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [message, setMessage] = useState('')
  const [merges, setMerges] = useState<Readonly<Record<string, readonly string[]>>>({})
  const [sourceRows, setSourceRows] = useState<MemoryEntries['items']>([])
  const sequence = useRef(0)

  const query = filter.trim()
  const useFullText = fullText && query !== ''
  const normalizedQuery = query.normalize('NFC')
  const key = JSON.stringify([scope, useFullText ? normalizedQuery : normalizedQuery.toLowerCase(), useFullText, useFullText && includeArchived])
  // Keep the plain call shape for an unfiltered load; the trailing arguments only appear when used.
  const load = async (signal?: AbortSignal, cursor?: string): Promise<Page<SearchRow>> => {
    if (useFullText) {
      const page = await api.searchMemory(scope, query, includeArchived, signal, cursor)
      return { ...page, items: page.items.map(({ memoryId, status, excerpt, version }) => ({ id: memoryId, status, excerpt, version })) }
    }
    return query === '' && cursor === undefined
      ? api.memoryEntries(scope, signal)
      : api.memoryEntries(scope, signal, undefined, cursor, query === '' ? undefined : query)
  }

  useEffect(() => {
    if (!scope) return
    const abort = new AbortController()
    const mine = sequence.current + 1
    sequence.current = mine
    setLoaded(undefined)
    setError('')
    void load(abort.signal).then(
      entries => { if (!abort.signal.aborted && sequence.current === mine) setLoaded({ ...entries, key }) },
      () => { if (!abort.signal.aborted && sequence.current === mine) setError(zh ? '无法检索记忆。' : 'Could not search memories.') },
    )
    return () => abort.abort()
  }, [api, key, revision, zh])

  useEffect(() => {
    if (!scope) return
    const abort = new AbortController()
    void api.memoryStats(scope, abort.signal).then(
      totals => { if (!abort.signal.aborted) setStats(totals) },
      () => { if (!abort.signal.aborted) setError(zh ? '无法加载记忆。' : 'Could not load memories.') },
    )
    return () => abort.abort()
  }, [api, scope, revision, zh])

  useEffect(() => {
    if (!scope || selected === undefined) return
    const abort = new AbortController()
    void Promise.all([
      api.memoryEntries(scope, abort.signal, selected),
      Promise.all((merges[selected] ?? []).map(id => api.memoryEntries(scope, abort.signal, id).catch(() => undefined))),
    ]).then(
      ([value, sources]) => {
        if (!abort.signal.aborted) {
          setDetail(value)
          setSourceRows(sources.flatMap(source => source?.items ?? []))
        }
      },
      () => { if (!abort.signal.aborted) setError(zh ? '无法加载版本历史。' : 'Could not load version history.') },
    )
    return () => abort.abort()
  }, [api, scope, selected, revision, zh, merges])

  const run = async (operation: () => Promise<void>, reload = true) => {
    setBusy(true); setError(''); setMessage('')
    try {
      await operation()
      if (reload) setRevision(value => value + 1)
    } catch {
      setError(zh ? '记忆操作失败。' : 'Memory operation failed.')
    } finally { setBusy(false) }
  }
  const shown = loaded?.key === key ? loaded : undefined
  const entries = shown?.items.filter(row => !('scope' in row) || row.scope === scope) ?? []
  const selectedEntry = detail?.items.find(entry => entry.id === selected && entry.scope === scope)
  const cursor = shown?.nextCursor ?? null
  const sources = selectedEntry === undefined ? [] : sourceRows.length > 0
    ? sourceRows.filter(source => source.scope === scope && source.consolidatedInto === selectedEntry.id)
    : entries.filter(source => 'consolidatedInto' in source && source.consolidatedInto === selectedEntry.id)

  return <section className="tzs-settings-card tzs-wave2-panel" aria-label={zh ? '记忆检查器' : 'Memory inspector'}>
    <form className="tzs-wave2-controls" onSubmit={event => {
      event.preventDefault()
      const value = draft.normalize('NFC').trim()
      if (!value) return
      setLoaded(undefined); setStats(undefined); setDetail(undefined); setSelected(undefined); setMerges({}); setSourceRows([])
      setError(''); setMessage(''); setScope(value); setRevision(current => current + 1)
    }}>
      <label>{zh ? '作用域' : 'Scope'} <input required value={draft} onChange={event => setDraft(event.target.value)} /></label>
      <Button size="sm" variant="primary" disabled={busy} type="submit">{zh ? '加载记忆' : 'Load memories'}</Button>
    </form>
    {scope && <div className="tzs-wave2-controls">
      <label>{zh ? '检索记忆' : 'Search memories'} <input value={filter} onChange={event => setFilter(event.target.value)} /></label>
      <label>{zh ? '检索方式' : 'Search mode'} <select value={fullText ? 'full-text' : 'excerpt'} onChange={event => setFullText(event.target.value === 'full-text')}>
        <option value="excerpt">{zh ? '摘要筛选' : 'Filter excerpts'}</option>
        <option value="full-text">{zh ? '全文检索' : 'Full-text search'}</option>
      </select></label>
      {fullText && <Checkbox label={zh ? '包含归档' : 'Include archived'} checked={includeArchived} onChange={setIncludeArchived} />}
      <Button size="sm" variant="outline" disabled={busy || shown === undefined} type="button" onClick={() => void run(async () => {
        const result = await api.consolidateMemory(scope)
        setMerges(previous => ({ ...previous, ...Object.fromEntries(result.map(item => [item.consolidatedEntryId, item.archivedEntryIds])) }))
        const ids = result.map(item => item.consolidatedEntryId)
        setMessage(zh ? `合并了 ${ids.length} 组记忆。` : `${ids.length} memory group(s) consolidated.`)
      })}>{zh ? '合并低热度记忆' : 'Consolidate decayed memories'}</Button>
      {stats && <span>{zh ? '活跃' : 'Active'} {stats.active} · {zh ? '归档' : 'Archived'} {stats.archived}</span>}
    </div>}
    {Object.keys(merges).map(id => <div className="tzs-wave2-controls" key={id}>
      <Button size="sm" variant="ghost" type="button" disabled={busy} onClick={() => { setDetail(undefined); setSelected(id) }}>{zh ? '查看合并结果' : 'Inspect merge'} {id}</Button>
      <Button size="sm" variant="ghost" type="button" disabled={busy} onClick={() => void run(async () => {
        await api.rollbackMemory(scope, { memoryId: id })
        setMerges(previous => Object.fromEntries(Object.entries(previous).filter(([item]) => item !== id)))
      })}>{zh ? '撤销合并' : 'Undo consolidation'}</Button>
    </div>)}
    {shown !== undefined && entries.length === 0 && <p>{zh ? '当前没有匹配条目。' : 'No matching entries.'}</p>}
    {entries.map(row => <article key={row.id} className="tzs-wave2-row">
      <p>{row.excerpt}</p>
      <div className="tzs-wave2-controls">
        <span>{row.status} · v{row.version}</span>
        {'decayScore' in row && <>
          <label>{zh ? '热度' : 'Retention'} <progress max={1} value={Math.max(0, Math.min(1, row.decayScore))} /></label>
          <Button size="sm" variant="ghost" disabled={busy || row.status === 'archived'} type="button"
            onClick={() => void run(async () => { await api.pinMemory(scope, row.id, !row.pinned) })}>
            {row.pinned ? (zh ? '取消固定' : 'Unpin') : (zh ? '固定' : 'Pin')}
          </Button>
          <Button size="sm" variant="ghost" disabled={busy || row.status === 'archived'} type="button"
            onClick={() => void run(async () => { await api.archiveMemory(scope, row.id) })}>{zh ? '归档' : 'Archive'}</Button>
        </>}
        <Button size="sm" variant="ghost" disabled={busy} type="button" onClick={() => { if (selected !== row.id) { setDetail(undefined); setSelected(row.id) } }}>
          {zh ? '版本历史' : 'History'}
        </Button>
      </div>
    </article>)}
    {cursor && <Button size="sm" variant="outline" type="button" disabled={busy} onClick={() => void run(async () => {
      const mine = sequence.current
      try {
        const next = await load(undefined, cursor)
        if (sequence.current !== mine) return
        setLoaded(previous => previous?.key === key && previous.nextCursor === cursor
          ? { ...next, key, items: [...previous.items, ...next.items] }
          : previous)
      } catch (failure) {
        if (sequence.current === mine) throw failure
      }
    }, false)}>{zh ? '加载更多' : 'Load more'}</Button>}
    {selectedEntry && <section className="tzs-wave2-row" aria-label={zh ? '记忆变更记录' : 'Memory operation history'}>
      <strong>{selectedEntry.excerpt}</strong>
      {sources.map(source => <p key={source.id}>
        {zh ? '来源' : 'Source'} · <del>{source.excerpt}</del> → <ins>{selectedEntry.excerpt}</ins>
      </p>)}
      {detail?.history?.map(({ operation, changes }) => <details key={operation.id} className="tzs-wave2-disclosure">
        <summary>{operation.opType} · v{operation.version} · {operation.at}</summary>
        <dl>{changes.map(change => <React.Fragment key={change.field}>
          <dt>{change.field}</dt><dd><del>{display(change.before)}</del> → <ins>{display(change.after)}</ins></dd>
        </React.Fragment>)}</dl>
        {operation.version < selectedEntry.version && <Button size="sm" variant="ghost" disabled={busy} type="button" onClick={() => void run(async () => {
          await api.rollbackMemory(scope, { memoryId: selectedEntry.id, targetVersion: operation.version })
        })}>{zh ? '恢复到此版本' : 'Restore this version'}</Button>}
      </details>)}
    </section>}
    {message && <p role="status">{message}</p>}
    {error && <p role="alert">{error}</p>}
  </section>
}
