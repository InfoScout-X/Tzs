// 复用形态: F2 | 来源: packages/bundle/session-map/src/index.ts:67
import { Button } from '@tzs/client-ui-primitives'
import React, { useEffect, useMemo, useState } from 'react'
import { buildSessionMapGraph, diffSessionBranches, type SessionMapGraph } from '@tzs/bundle-session-map'
import type { PagedSessionIndexEntry } from '@tzs/contracts'
import type { Wave2HostApi } from '../api/wave2.ts'

export function layoutSessionMap(graph: SessionMapGraph): ReadonlyMap<number, { x: number; y: number }> {
  const placed = new Map<number, { x: number; y: number }>()
  const usedParent = new Set<number>()
  let lane = 0
  for (const node of graph.nodes) {
    const parent = node.parentSeq === undefined ? undefined : placed.get(node.parentSeq)
    const inline = node.parentSeq !== undefined && parent !== undefined && !usedParent.has(node.parentSeq)
    if (node.parentSeq !== undefined) usedParent.add(node.parentSeq)
    placed.set(node.seq, { x: inline ? parent.x : lane++ * 136, y: parent === undefined ? 0 : parent.y + 56 })
  }
  return placed
}

export function SessionMap({ api, sessionId, zh, onContinued, fork }: {
  readonly api: Wave2HostApi
  readonly sessionId: string
  readonly zh: boolean
  readonly onContinued: (sessionId: string) => void
  readonly fork?: (seq: number) => Promise<string>
}): React.ReactElement {
  const [rows, setRows] = useState<readonly PagedSessionIndexEntry[]>([])
  const [cursor, setCursor] = useState<string | null>()
  const [selected, setSelected] = useState<number>()
  const [comparison, setComparison] = useState<number>()
  const [zoom, setZoom] = useState(1)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const graph = useMemo(() => buildSessionMapGraph(rows), [rows])
  const placed = useMemo(() => layoutSessionMap(graph), [graph])
  const scale = [...placed.values()].reduce((size, point) => ({ x: Math.max(size.x, point.x), y: Math.max(size.y, point.y) }), { x: 0, y: 0 })
  const comparisonDiff = selected === undefined || comparison === undefined ? undefined : diffSessionBranches(graph, selected, comparison)
  const left = new Set(comparisonDiff?.leftOnly)
  const right = new Set(comparisonDiff?.rightOnly)
  const shared = new Set(comparisonDiff?.shared)
  const node = graph.nodes.find(item => item.seq === selected)
  const [request, setRequest] = useState<{ readonly cursor?: string }>({})
  useEffect(() => {
    const abort = new AbortController()
    void api.sessionIndex(sessionId, request.cursor, abort.signal).then(page => {
      if (abort.signal.aborted) return
      setRows(previous => request.cursor === undefined ? page.items : [...new Map([...previous, ...page.items].map(item => [item.seq, item])).values()])
      setCursor(page.nextCursor)
      setBusy(false)
    }, () => {
      if (!abort.signal.aborted) { setError(zh ? '无法加载会话地图。' : 'Could not load the session map.'); setBusy(false) }
    })
    return () => abort.abort()
  }, [api, request, sessionId, zh])

  return <section className="tzs-wave2-panel tzs-session-map" aria-label={zh ? '会话地图' : 'Session map'}>
    <div className="tzs-wave2-controls">
      <Button size="sm" variant="outline" aria-label={zh ? '缩小地图' : 'Zoom out'} type="button" disabled={zoom <= 0.5} onClick={() => setZoom(value => Math.max(0.5, value - 0.25))}>−</Button>
      <Button size="sm" variant="outline" aria-label={zh ? '放大地图' : 'Zoom in'} type="button" disabled={zoom >= 2} onClick={() => setZoom(value => Math.min(2, value + 0.25))}>+</Button>
      <span>{Math.round(zoom * 100)}%</span>
      {cursor && <Button size="sm" variant="outline" disabled={busy} type="button" onClick={() => { setBusy(true); setRequest({ cursor }) }}>{zh ? '加载更多节点' : 'Load more nodes'}</Button>}
    </div>
    <div className="tzs-session-map-scroll" tabIndex={0} aria-label={zh ? '平移会话地图' : 'Pan session map'}>
      <div style={{ position: 'relative', width: (scale.x + 144) * zoom, height: (scale.y + 62) * zoom }}>
        <svg aria-hidden="true" className="tzs-session-map-edges" width="100%" height="100%">
          {graph.edges.map(edge => {
            const a = placed.get(edge.parentSeq)
            const b = placed.get(edge.childSeq)
            if (a === undefined || b === undefined) return null
            return <line key={edge.childSeq} x1={(a.x + 62) * zoom} y1={(a.y + 33) * zoom}
              x2={(b.x + 62) * zoom} y2={(b.y + 7) * zoom} stroke="currentColor" />
          })}
        </svg>
        {graph.nodes.map(item => {
          const point = placed.get(item.seq)
          if (point === undefined) return null
          return <button key={item.seq} type="button" className="tzs-session-map-node"
            data-branch={left.has(item.seq) ? 'left' : right.has(item.seq) ? 'right' : shared.has(item.seq) ? 'shared' : undefined}
            style={{ left: (point.x + 4) * zoom, top: (point.y + 7) * zoom, width: 116 * zoom, height: 30 * zoom, fontSize: 12 * zoom }}
            aria-pressed={item.seq === selected} onClick={() => setSelected(item.seq)} title={item.preview}>
            #{item.seq} {item.kind}{graph.forks.includes(item.seq) ? ' ↗' : ''}
          </button>
        })}
      </div>
    </div>
    {node && <div className="tzs-wave2-panel">
      <span>#{node.seq} {node.kind}</span>
      <p>{node.preview}</p>
      <div className="tzs-wave2-controls">
        <Button size="sm" variant="outline" type="button" onClick={() => setComparison(node.seq)}>{zh ? '设为对比分支' : 'Set comparison branch'}</Button>
        <Button size="sm" variant="primary" type="button" disabled={busy} onClick={() => {
          const continuation = graph.continuationAt(node.seq)
          if (continuation === undefined) return
          setBusy(true); setError('')
          const request = fork?.(continuation.seq) ?? api.continueSession(sessionId, continuation).then(result => result.sessionId)
          void request.then(onContinued).catch(() => {
            setError(zh ? '无法从此节点继续。' : 'Could not continue from this node.')
          }).finally(() => setBusy(false))
        }}>{zh ? '从此节点分叉继续' : 'Fork and continue here'}</Button>
      </div>
      {comparisonDiff && <span>{zh ? '共同祖先' : 'Common ancestor'} {comparisonDiff.commonAncestor ?? '—'} · {left.size} / {right.size}</span>}
    </div>}
    {graph.nodes.length === 0 && cursor === null && <span>{zh ? '暂无会话节点。' : 'No session nodes yet.'}</span>}
    {error && <p role="alert">{error}</p>}
  </section>
}
