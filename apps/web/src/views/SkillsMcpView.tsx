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
  const [mcps, setMcps] = useState<readonly McpPresetItem[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const loadAll = async (): Promise<void> => {
    setLoading(true)
    setError(null)
    try {
      const [sRes, mRes] = await Promise.all([
        client.get<{ readonly items?: readonly SkillItem[] }>('/api/v1/skills'),
        client.get<{ readonly items?: readonly McpPresetItem[] }>('/api/v1/mcp'),
      ])
      setSkills(sRes.items ?? [])
      setMcps(mRes.items ?? [])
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

        {tab === 'mcp' && <McpServersPanel client={client} locale={locale} />}

        <div id="sm-panel" className="tzs-card-grid">
          {tab === 'skills'
            ? filteredSkills.map((skill) => (
                <div key={skill.name} className="tzs-settings-card">
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                    <strong style={{ fontSize: 14 }}>{skill.name}</strong>
                    <div style={{ display: 'flex', gap: 4 }}>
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
      </div>
    </div>
  )
}
