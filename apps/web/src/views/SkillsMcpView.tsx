/**
 * Built-in Engineering Skills & MCP Presets Browser (`SkillsMcpView`).
 */

import React, { useEffect, useMemo, useState } from 'react'
import {
  Button,
  IconRefreshOutlineRegular,
  IconSearchOutlineRegular,
  SegmentedTabs,
  Tag,
} from '@tzs/client-ui-primitives'
import type { TzsHostClient } from '../api/host-client.ts'
import type { Locale } from '../shell/AppShell.tsx'
import { McpServersPanel } from './McpServersPanel.tsx'

export interface SkillsMcpViewProps {
  readonly client: TzsHostClient
  readonly locale: Locale
}

interface SkillItem {
  readonly name: string
  readonly description: string
  readonly license?: string | undefined
  readonly disableModelInvocation?: boolean | undefined
  /** Precedence tier the winning copy came from (`user` / `project` / `bundled`). */
  readonly tier?: string | undefined
}

/** Per-root discovery result reported by the Host skill catalog. */
interface SkillSource {
  readonly tier: string
  readonly path: string
  readonly exists: boolean
  readonly skillCount: number
}

/** A problem attached to one skill or one root, never to the whole catalog. */
interface SkillDiagnostic {
  readonly code: string
  readonly severity: string
  readonly message: string
  readonly path?: string | undefined
}

interface SkillsResponse {
  /** Canonical `§7.4` key. */
  readonly skills?: readonly SkillItem[]
  /** Deprecated alias for hosts that only return the flat list. */
  readonly items?: readonly SkillItem[]
  readonly sources?: readonly SkillSource[]
  readonly diagnostics?: readonly SkillDiagnostic[]
  readonly nextCursor?: string | null
  readonly total?: number
}

interface McpPresetItem {
  readonly id: string
  readonly displayName: string
  readonly description: string
  readonly category?: string | undefined
  readonly tags?: readonly string[] | undefined
  readonly availability?: string | undefined
  readonly hasMcpConfig?: boolean | undefined
  readonly requiredCredentials?: readonly string[] | undefined
  readonly spdx?: string | undefined
}

export function SkillsMcpView({ client, locale }: SkillsMcpViewProps): React.ReactElement {
  const zh = locale === 'zh-Hans'
  const [tab, setTab] = useState<'skills' | 'mcp'>('skills')
  const [query, setQuery] = useState('')
  const [skills, setSkills] = useState<readonly SkillItem[]>([])
  const [skillSources, setSkillSources] = useState<readonly SkillSource[]>([])
  const [skillDiagnostics, setSkillDiagnostics] = useState<readonly SkillDiagnostic[]>([])
  const [nextCursor, setNextCursor] = useState<string | null>(null)
  const [mcps, setMcps] = useState<readonly McpPresetItem[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const applySkillsPage = (page: SkillsResponse, append: boolean): void => {
    const incoming = page.skills ?? page.items ?? []
    setSkills((current) => (append ? [...current, ...incoming] : incoming))
    setSkillSources(page.sources ?? [])
    setSkillDiagnostics(page.diagnostics ?? [])
    setNextCursor(page.nextCursor ?? null)
  }

  const loadAll = async (): Promise<void> => {
    setLoading(true)
    setError(null)
    try {
      const [sRes, mRes] = await Promise.all([
        client.get<SkillsResponse>('/api/v1/skills'),
        client.get<{ readonly items?: readonly McpPresetItem[] }>('/api/v1/mcp'),
      ])
      applySkillsPage(sRes, false)
      setMcps(mRes.items ?? [])
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }

  const loadMoreSkills = async (): Promise<void> => {
    if (nextCursor === null) return
    setLoading(true)
    setError(null)
    try {
      applySkillsPage(
        await client.get<SkillsResponse>(`/api/v1/skills?cursor=${encodeURIComponent(nextCursor)}`),
        true,
      )
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    void loadAll()
  }, [client])

  const filteredSkills = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return skills
    return skills.filter((s) => `${s.name} ${s.description}`.toLowerCase().includes(q))
  }, [skills, query])

  const filteredMcps = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return mcps
    return mcps.filter((m) =>
      `${m.id} ${m.displayName} ${m.description} ${(m.tags ?? []).join(' ')}`.toLowerCase().includes(q),
    )
  }, [mcps, query])

  return (
    <div className="tzs-page-scroll">
      <div className="tzs-page-inner">
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
          <div>
            <h2 style={{ margin: 0, fontSize: 18, fontWeight: 600 }}>
              {zh ? '工程技能与 MCP 工具预设' : 'Engineering Skills & MCP Presets'}
            </h2>
            <p style={{ margin: '4px 0 0', fontSize: 13, color: 'var(--dsw-alias-label-tertiary)' }}>
              {zh
                ? '查看 Agent 可调用的内置编码规范技能与标准化 MCP Server 连接预设。'
                : 'Browse built-in agent skills and ready-to-bind Model Context Protocol presets.'}
            </p>
          </div>
          <Button variant="outline" size="sm" onClick={() => void loadAll()} disabled={loading}>
            <IconRefreshOutlineRegular size={14} />
            <span style={{ marginLeft: 4 }}>{zh ? '刷新' : 'Refresh'}</span>
          </Button>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
          <SegmentedTabs
            size="sm"
            label={zh ? '目录分类' : 'Catalog sections'}
            value={tab}
            onChange={setTab}
            items={[
              {
                value: 'skills',
                label: `${zh ? '技能 Skills' : 'Skills'} (${String(skills.length)})`,
                id: 'sm-tab-skills',
                panelId: 'sm-panel',
              },
              {
                value: 'mcp',
                label: `${zh ? 'MCP 预设' : 'MCP Presets'} (${String(mcps.length)})`,
                id: 'sm-tab-mcp',
                panelId: 'sm-panel',
              },
            ]}
          />

          <div
            style={{
              flex: '1 1 220px',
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
              placeholder={zh ? '搜索技能名称、标签或描述...' : 'Filter by name, tag, or description...'}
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
        </div>

        {error !== null && (
          <div style={{ fontSize: 13, color: 'var(--dsw-alias-state-error-primary)' }}>{error}</div>
        )}

        {tab === 'skills' && skillSources.length > 0 && (
          <div
            id="sm-skill-sources"
            style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12, color: 'var(--dsw-alias-label-tertiary)' }}
          >
            {skillSources.map((source) => (
              <div key={`${source.tier}:${source.path}`} style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                <Tag tone={source.tier === 'user' ? 'info' : 'neutral'}>{source.tier}</Tag>
                <span style={{ wordBreak: 'break-all' }}>{source.path}</span>
                <span>{source.exists ? `${String(source.skillCount)} ${zh ? '项' : 'skills'}` : (zh ? '目录不存在' : 'missing')}</span>
              </div>
            ))}
          </div>
        )}

        {tab === 'skills' && skillDiagnostics.length > 0 && (
          <ul id="sm-skill-diagnostics" style={{ margin: 0, paddingLeft: 18, fontSize: 12 }}>
            {skillDiagnostics.map((diagnostic, index) => (
              <li
                key={`${diagnostic.code}:${diagnostic.path ?? ''}:${String(index)}`}
                style={{
                  color: diagnostic.severity === 'error'
                    ? 'var(--dsw-alias-state-error-primary)'
                    : 'var(--dsw-alias-state-warning-primary)',
                }}
              >
                {`${diagnostic.code}: ${diagnostic.message}`}
              </li>
            ))}
          </ul>
        )}

        {tab === 'mcp' && <McpServersPanel client={client} locale={locale} />}

        <div id="sm-panel" className="tzs-card-grid">
          {tab === 'skills'
            ? filteredSkills.map((skill) => (
                <div key={skill.name} className="tzs-settings-card">
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                    <strong style={{ fontSize: 14 }}>{skill.name}</strong>
                    <div style={{ display: 'flex', gap: 4 }}>
                      {skill.tier && <Tag tone={skill.tier === 'user' ? 'info' : 'neutral'}>{skill.tier}</Tag>}
                      {skill.license && <Tag tone="neutral">{skill.license}</Tag>}
                      {skill.disableModelInvocation && (
                        <Tag tone="warning">{zh ? '仅手动' : 'Manual'}</Tag>
                      )}
                    </div>
                  </div>
                  <p style={{ margin: 0, fontSize: 12.5, color: 'var(--dsw-alias-label-secondary)', lineHeight: 1.5 }}>
                    {skill.description}
                  </p>
                </div>
              ))
            : filteredMcps.map((mcp) => (
                <div key={mcp.id} className="tzs-settings-card">
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                    <strong style={{ fontSize: 14 }}>{mcp.displayName || mcp.id}</strong>
                    <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                      {mcp.category && <Tag tone="info">{mcp.category}</Tag>}
                      {mcp.availability && <Tag tone="neutral">{mcp.availability}</Tag>}
                      {mcp.hasMcpConfig && <Tag tone="info">MCP</Tag>}
                    </div>
                  </div>
                  <p style={{ margin: 0, fontSize: 12.5, color: 'var(--dsw-alias-label-secondary)', lineHeight: 1.5 }}>
                    {mcp.description}
                  </p>
                  {(mcp.tags?.length ?? 0) > 0 && (
                    <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                      {mcp.tags!.map((tag) => (
                        <Tag key={tag} tone="neutral">
                          {tag}
                        </Tag>
                      ))}
                    </div>
                  )}
                  {(mcp.requiredCredentials?.length ?? 0) > 0 && (
                    <div style={{ fontSize: 11.5, color: 'var(--dsw-alias-label-caption)' }}>
                      {`${zh ? '所需凭据：' : 'Credentials: '}${mcp.requiredCredentials!.join(', ')}`}
                    </div>
                  )}
                </div>
              ))}
        </div>

        {tab === 'skills' && nextCursor !== null && (
          <div style={{ display: 'flex', justifyContent: 'center' }}>
            <Button id="sm-skill-load-more" variant="outline" size="sm" onClick={() => void loadMoreSkills()} disabled={loading}>
              {zh ? '加载更多技能' : 'Load more skills'}
            </Button>
          </div>
        )}
      </div>
    </div>
  )
}
