/**
 * AME Long-Term Memory Search & Inspection Page (`MemoryView`).
 */

import React, { useCallback, useState } from 'react'
import {
  Button,
  IconSearchOutlineRegular,
  Tag,
} from '@tzs/client-ui-primitives'
import type { TzsHostClient } from '../api/host-client.ts'
import { MemoryInspector } from './MemoryInspector.tsx'
import type { Locale } from '../shell/AppShell.tsx'

export interface MemoryViewProps {
  readonly client: TzsHostClient
  readonly locale: Locale
}

interface MemoryHitRow {
  readonly memoryId: string
  readonly type: string
  readonly status: string
  readonly excerpt: string
  readonly evidenceRefs: readonly { readonly sessionId: string; readonly seqRange: readonly [number, number] }[]
  readonly version: number
}

export function MemoryView({ client, locale }: MemoryViewProps): React.ReactElement {
  const zh = locale === 'zh-Hans'
  const [query, setQuery] = useState('')
  const [scope, setScope] = useState('')
  const [trigram, setTrigram] = useState(false)
  const [items, setItems] = useState<readonly MemoryHitRow[]>([])
  const [searchedQuery, setSearchedQuery] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const runSearch = useCallback(
    async (qOverride?: string) => {
      const q = (qOverride ?? query).trim()
      if (q.length === 0) {
        setError(zh ? '请输入检索关键词（支持 FTS5 全文与 Trigram 子串匹配）' : 'Enter a search query first.')
        return
      }
      setLoading(true)
      setError(null)
      try {
        const params = new URLSearchParams({ q, limit: '50' })
        if (scope.trim().length > 0) params.set('scope', scope.trim())
        if (trigram) params.set('trigram', 'true')
        const res = await client.get<{ readonly items?: readonly MemoryHitRow[] }>(
          `/api/v1/memory/search?${params.toString()}`,
        )
        setItems(res.items ?? [])
        setSearchedQuery(q)
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err))
      } finally {
        setLoading(false)
      }
    },
    [client, query, scope, trigram, zh],
  )

  return (
    <div className="tzs-page-scroll">
      <div className="tzs-page-inner">
        <div>
          <h2 style={{ margin: 0, fontSize: 18, fontWeight: 600 }}>
            {zh ? 'AME 自进化长期记忆库' : 'AME Long-Term Memory Store'}
          </h2>
          <p style={{ margin: '4px 0 0', fontSize: 13, color: 'var(--dsw-alias-label-tertiary)' }}>
            {zh
              ? '按关键词或作用域检索 SQLite FTS5 / Trigram 持久化记忆与证据链（sessionId + seqRange）。'
              : 'Search SQLite FTS5 / Trigram persistent agent memories and verify their session evidence references.'}
          </p>
        </div>

        <MemoryInspector api={client.wave2} zh={zh} />

        <div className="tzs-settings-card" style={{ gap: 10 }}>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
            <div
              style={{
                flex: '2 1 260px',
                display: 'flex',
                alignItems: 'center',
                gap: 6,
                padding: '6px 10px',
                borderRadius: 8,
                border: '0.5px solid var(--dsw-alias-border-l2)',
                background: 'var(--dsw-alias-bg-base)',
              }}
            >
              <IconSearchOutlineRegular size={14} />
              <input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void runSearch()
                }}
                placeholder={zh ? '输入关键词检索长期记忆（如 build、spring、fix）...' : 'Search memory items...'}
                style={{
                  flex: 1,
                  border: 'none',
                  outline: 'none',
                  background: 'transparent',
                  color: 'var(--dsw-alias-label-primary)',
                  fontSize: 13,
                }}
              />
            </div>
            <input
              value={scope}
              onChange={(e) => setScope(e.target.value)}
              placeholder={zh ? '作用域（可选）' : 'Scope (optional)'}
              style={{
                flex: '1 1 140px',
                padding: '7px 10px',
                borderRadius: 8,
                border: '0.5px solid var(--dsw-alias-border-l2)',
                background: 'var(--dsw-alias-bg-base)',
                color: 'var(--dsw-alias-label-primary)',
                fontSize: 13,
              }}
            />
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12.5 }}>
              <input type="checkbox" checked={trigram} onChange={(e) => setTrigram(e.target.checked)} />
              <span>Trigram</span>
            </label>
            <Button variant="primary" size="sm" disabled={loading} onClick={() => void runSearch()}>
              {loading ? (zh ? '检索中...' : 'Searching...') : zh ? '检索' : 'Search'}
            </Button>
          </div>
          {error !== null && (
            <div style={{ fontSize: 12.5, color: 'var(--dsw-alias-state-error-primary)' }}>{error}</div>
          )}
        </div>

        {searchedQuery === null ? (
          <div style={{ padding: 24, textAlign: 'center', fontSize: 13, color: 'var(--dsw-alias-label-tertiary)' }}>
            {zh
              ? '输入关键词并按回车即可检索跨会话沉淀的经验、决策与代码结构记忆。'
              : 'Enter a query above to search persistent agent memories and evidence citations.'}
          </div>
        ) : items.length === 0 ? (
          <div style={{ padding: 24, textAlign: 'center', fontSize: 13, color: 'var(--dsw-alias-label-tertiary)' }}>
            {zh ? `未找到匹配 "${searchedQuery}" 的记忆条目。` : `No memories found matching "${searchedQuery}".`}
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            {items.map((hit) => (
              <div key={hit.memoryId} className="tzs-settings-card" style={{ gap: 8 }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <Tag tone="info">{hit.type}</Tag>
                    <Tag tone="neutral">{hit.status}</Tag>
                    <span style={{ fontSize: 11.5, color: 'var(--dsw-alias-label-caption)' }}>
                      {`${hit.memoryId} · v${String(hit.version)}`}
                    </span>
                  </div>
                </div>
                <div style={{ fontSize: 13, lineHeight: 1.55, whiteSpace: 'pre-wrap' }}>{hit.excerpt}</div>
                {hit.evidenceRefs.length > 0 && (
                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', fontSize: 11.5, color: 'var(--dsw-alias-label-caption)' }}>
                    {hit.evidenceRefs.map((ref, idx) => (
                      <Tag key={`${ref.sessionId}-${String(idx)}`} tone="neutral">
                        {`${ref.sessionId} [${String(ref.seqRange[0])}..${String(ref.seqRange[1])}]`}
                      </Tag>
                    ))}
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}
