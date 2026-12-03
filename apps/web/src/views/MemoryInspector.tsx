// 复用形态: F2 | 来源: apps/web/src/api/wave2.ts:176
import React, { useEffect, useState } from 'react'
import type { MemoryEntries, MemoryStats, Wave2HostApi } from '../api/wave2.ts'

const display = (value: unknown): string => typeof value === 'string' ? value : JSON.stringify(value) ?? '—'

// Rows carry pin/decay/consolidation state, so filtering must use the entry list rather than
// `GET /memory/search` hits. 8 pages × the API's 25-row page covers 200 rows.
// shortcut: filters scan at most 200 rows of the scope, switch to a Host-side filtered list when a scope can exceed that.
const FILTER_SCAN_PAGES = 8

export function MemoryInspector({ api, zh }: { readonly api: Wave2HostApi; readonly zh: boolean }): React.ReactElement {
  const [draft, setDraft] = useState('')
  const [scope, setScope] = useState('')
  const [filter, setFilter] = useState('')
  const [data, setData] = useState<MemoryEntries>()
  const [stats, setStats] = useState<MemoryStats>()
  const [detail, setDetail] = useState<MemoryEntries>()
  const [selected, setSelected] = useState<string>()
  const [revision, setRevision] = useState(0)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [message, setMessage] = useState('')
  const [merges, setMerges] = useState<Readonly<Record<string, readonly string[]>>>({})
  const [sourceRows, setSourceRows] = useState<MemoryEntries['items']>([])
  const [scan, setScan] = useState<{ readonly key: string; readonly rows: MemoryEntries['items'] }>()

  useEffect(() => {
    if (!scope) return
    const abort = new AbortController()
    void Promise.all([api.memoryEntries(scope, abort.signal), api.memoryStats(scope, abort.signal)]).then(([entries, totals]) => {
      if (!abort.signal.aborted) { setData(entries); setStats(totals) }
    }, () => { if (!abort.signal.aborted) setError(zh ? '无法加载记忆。' : 'Could not load memories.') })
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
  useEffect(() => {
    // The list page is capped at 25 rows by the Host API, so filtering only the loaded page hides
    // matches that exist further down. Page through the scope until the needle is found or the
    // budget runs out, so this box searches the scope instead of one screenful.
    const needle = filter.trim().toLowerCase()
    if (!scope || needle === '') return
    const key = `${scope}\u0000${needle}`
    const abort = new AbortController()
    void (async () => {
      const rows: MemoryEntries['items'] = []
      let next = await api.memoryEntries(scope, abort.signal)
      for (let page = 0; page < FILTER_SCAN_PAGES; page += 1) {
        rows.push(...next.items)
        if (rows.some(row => row.scope === scope && row.excerpt.toLowerCase().includes(needle))) break
        if (next.nextCursor == null) break
        next = await api.memoryEntries(scope, abort.signal, undefined, next.nextCursor)
      }
      if (!abort.signal.aborted) setScan({ key, rows })
    })().catch(() => { if (!abort.signal.aborted) setScan({ key, rows: [] }) })
    return () => abort.abort()
  }, [api, scope, filter, revision])

  const needle = filter.trim().toLowerCase()
  const scanned = scan?.key === `${scope}\u0000${needle}` ? scan.rows : undefined
  const entries = (needle === '' || scanned === undefined ? data?.items ?? [] : scanned)
    .filter(row => row.scope === scope && row.excerpt.toLowerCase().includes(needle))
  const selectedEntry = detail?.items.find(entry => entry.id === selected && entry.scope === scope)
  const cursor = data?.nextCursor
  const sources = selectedEntry === undefined ? [] : sourceRows.length > 0
    ? sourceRows.filter(source => source.scope === scope && source.consolidatedInto === selectedEntry.id)
    : (data?.items ?? []).filter(source => source.consolidatedInto === selectedEntry.id)

  return <section className="tzs-settings-card tzs-wave2-panel" aria-label={zh ? '记忆检查器' : 'Memory inspector'}>
    <strong>{zh ? '记忆检查器' : 'Memory inspector'}</strong>
    <form className="tzs-wave2-controls" onSubmit={event => {
      event.preventDefault()
      const value = draft.normalize('NFC').trim()
      if (!value) return
      setData(undefined); setStats(undefined); setDetail(undefined); setSelected(undefined); setMerges({}); setSourceRows([])
      setError(''); setMessage(''); setScope(value); setRevision(current => current + 1)
    }}>
      <label>{zh ? '作用域' : 'Scope'} <input required value={draft} onChange={event => setDraft(event.target.value)} /></label>
      <button disabled={busy} type="submit">{zh ? '加载记忆' : 'Load memories'}</button>
    </form>
    {scope && <div className="tzs-wave2-controls">
      <label>{zh ? '筛选已加载条目' : 'Filter loaded entries'} <input value={filter} onChange={event => setFilter(event.target.value)} /></label>
      <button disabled={busy || data === undefined} type="button" onClick={() => void run(async () => {
        const result = await api.consolidateMemory(scope)
        setMerges(previous => ({ ...previous, ...Object.fromEntries(result.map(item => [item.consolidatedEntryId, item.archivedEntryIds])) }))
        const ids = result.map(item => item.consolidatedEntryId)
        setMessage(zh ? `合并了 ${ids.length} 组记忆。` : `${ids.length} memory group(s) consolidated.`)
      })}>{zh ? '合并低热度记忆' : 'Consolidate decayed memories'}</button>
      {stats && <span>{zh ? '活跃' : 'Active'} {stats.active} · {zh ? '归档' : 'Archived'} {stats.archived}</span>}
    </div>}
    {Object.keys(merges).map(id => <div className="tzs-wave2-controls" key={id}>
      <button type="button" disabled={busy} onClick={() => { setDetail(undefined); setSelected(id) }}>{zh ? '查看合并结果' : 'Inspect merge'} {id}</button>
      <button type="button" disabled={busy} onClick={() => void run(async () => {
        await api.rollbackMemory(scope, { memoryId: id })
        setMerges(previous => Object.fromEntries(Object.entries(previous).filter(([item]) => item !== id)))
      })}>{zh ? '撤销合并' : 'Undo consolidation'}</button>
    </div>)}
    {data !== undefined && entries.length === 0 && <p>{zh ? '当前没有匹配条目。' : 'No matching entries.'}</p>}
    {entries.map(row => <article key={row.id} className="tzs-wave2-row">
      <p>{row.excerpt}</p>
      <div className="tzs-wave2-controls">
        <span>{row.status} · v{row.version}</span>
        <label>{zh ? '热度' : 'Retention'} <progress max={1} value={Math.max(0, Math.min(1, row.decayScore))} /></label>
        <button disabled={busy || row.status === 'archived'} type="button"
          onClick={() => void run(async () => { await api.pinMemory(scope, row.id, !row.pinned) })}>
          {row.pinned ? (zh ? '取消固定' : 'Unpin') : (zh ? '固定' : 'Pin')}
        </button>
        <button disabled={busy || row.status === 'archived'} type="button"
          onClick={() => void run(async () => { await api.archiveMemory(scope, row.id) })}>{zh ? '归档' : 'Archive'}</button>
        <button disabled={busy} type="button" onClick={() => { if (selected !== row.id) { setDetail(undefined); setSelected(row.id) } }}>
          {zh ? '版本历史' : 'History'}
        </button>
      </div>
    </article>)}
    {cursor && <button type="button" disabled={busy} onClick={() => void run(async () => {
      const next = await api.memoryEntries(scope, undefined, undefined, cursor)
      setData(previous => ({ ...next, items: [...(previous?.items ?? []), ...next.items] }))
    }, false)}>{zh ? '加载更多' : 'Load more'}</button>}
    {selectedEntry && <section className="tzs-wave2-row" aria-label={zh ? '记忆变更记录' : 'Memory operation history'}>
      <strong>{selectedEntry.excerpt}</strong>
      {sources.map(source => <p key={source.id}>
        {zh ? '来源' : 'Source'} · <del>{source.excerpt}</del> → <ins>{selectedEntry.excerpt}</ins>
      </p>)}
      {detail?.history?.map(({ operation, changes }) => <details key={operation.id}>
        <summary>{operation.opType} · v{operation.version} · {operation.at}</summary>
        <dl>{changes.map(change => <React.Fragment key={change.field}>
          <dt>{change.field}</dt><dd><del>{display(change.before)}</del> → <ins>{display(change.after)}</ins></dd>
        </React.Fragment>)}</dl>
        {operation.version < selectedEntry.version && <button disabled={busy} type="button" onClick={() => void run(async () => {
          await api.rollbackMemory(scope, { memoryId: selectedEntry.id, targetVersion: operation.version })
        })}>{zh ? '恢复到此版本' : 'Restore this version'}</button>}
      </details>)}
    </section>}
    {message && <p role="status">{message}</p>}
    {error && <p role="alert">{error}</p>}
  </section>
}
