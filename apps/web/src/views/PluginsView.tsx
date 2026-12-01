/**
 * Plugin Management & External DSH Client UI Registry Page (`PluginsView`).
 */

import React, { useCallback, useEffect, useState } from 'react'
import {
  Button,
  IconFolderOpenRegular,
  IconPlusOutlineRegular,
  IconRefreshOutlineRegular,
  PluginArtworkDefault,
  PluginArtworkLoop,
  PluginArtworkSearch,
  PluginArtworkSubagent,
  PluginArtworkTerminal,
  Switch,
  Tag,
} from '@tzs/client-ui-primitives'
import type { PluginSummary, TzsHostClient } from '../api/host-client.ts'
import type { ClientPluginLoadState } from '../plugins/plugin-loader.ts'
import type { Locale } from '../shell/AppShell.tsx'

export interface PluginsViewProps {
  readonly client: TzsHostClient
  readonly locale: Locale
  readonly loadState: ClientPluginLoadState
  readonly onSyncPlugins: () => Promise<void>
}

function renderArtwork(id: string): React.ReactElement {
  const lower = id.toLowerCase()
  if (lower.includes('terminal') || lower.includes('shell')) return <PluginArtworkTerminal size={36} />
  if (lower.includes('loop') || lower.includes('cron') || lower.includes('auto')) return <PluginArtworkLoop size={36} />
  if (lower.includes('search') || lower.includes('memory')) return <PluginArtworkSearch size={36} />
  if (lower.includes('subagent') || lower.includes('agent')) return <PluginArtworkSubagent size={36} />
  return <PluginArtworkDefault size={36} />
}

export function PluginsView({
  client,
  locale,
  loadState,
  onSyncPlugins,
}: PluginsViewProps): React.ReactElement {
  const zh = locale === 'zh-Hans'
  const [plugins, setPlugins] = useState<readonly PluginSummary[]>([])
  const [loading, setLoading] = useState(true)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [localPath, setLocalPath] = useState('')
  const [specInput, setSpecInput] = useState('')
  const [feedback, setFeedback] = useState<string | null>(null)

  const fetchPlugins = useCallback(async () => {
    setLoading(true)
    try {
      const res = await client.get<{ readonly items?: readonly PluginSummary[] }>('/api/v1/plugins')
      setPlugins(res.items ?? [])
    } catch (error) {
      setFeedback(error instanceof Error ? error.message : String(error))
    } finally {
      setLoading(false)
    }
  }, [client])

  useEffect(() => {
    void fetchPlugins()
  }, [fetchPlugins])

  const handleToggle = async (plugin: PluginSummary, nextEnabled: boolean): Promise<void> => {
    setBusyId(plugin.id)
    setFeedback(null)
    try {
      await client.post('/api/v1/plugins/toggle', { id: plugin.id, enabled: nextEnabled })
      await fetchPlugins()
      await onSyncPlugins()
    } catch (error) {
      setFeedback(error instanceof Error ? error.message : String(error))
    } finally {
      setBusyId(null)
    }
  }

  const handleRegisterLocal = async (targetPath?: string): Promise<void> => {
    const chosen = (targetPath ?? localPath).trim()
    if (chosen.length === 0) return
    setBusyId('register-local')
    setFeedback(null)
    try {
      const created = await client.post<PluginSummary>('/api/v1/plugins/register-local', { path: chosen })
      setLocalPath('')
      setFeedback(zh ? `已注册插件：${created.name}` : `Registered plugin: ${created.name}`)
      await fetchPlugins()
      await onSyncPlugins()
    } catch (error) {
      setFeedback(error instanceof Error ? error.message : String(error))
    } finally {
      setBusyId(null)
    }
  }

  const handleInstallSpec = async (): Promise<void> => {
    const spec = specInput.trim()
    if (spec.length === 0) return
    setBusyId('install-spec')
    setFeedback(null)
    try {
      await client.post('/api/v1/plugins/install', { spec })
      setSpecInput('')
      setFeedback(zh ? `已提交插件安装请求：${spec}` : `Submitted install request: ${spec}`)
      await fetchPlugins()
    } catch (error) {
      setFeedback(error instanceof Error ? error.message : String(error))
    } finally {
      setBusyId(null)
    }
  }

  return (
    <div className="tzs-page-scroll">
      <div className="tzs-page-inner">
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
          <div>
            <h2 style={{ margin: 0, fontSize: 18, fontWeight: 600 }}>
              {zh ? '插件管理与外部 DSH 插件加载' : 'Plugins & External DSH UI Registry'}
            </h2>
            <p style={{ margin: '4px 0 0', fontSize: 13, color: 'var(--dsw-alias-label-tertiary)' }}>
              {zh
                ? '启用或禁用内置插件与本地第三方插件包，支持实时挂载符合 Cordis + ModuleLoader 规范的扩展界面。'
                : 'Manage built-in capabilities and load local DSH-compatible plugin UI bundles live via Cordis slots.'}
            </p>
          </div>
          <Button variant="outline" size="sm" onClick={() => void fetchPlugins()} disabled={loading}>
            <IconRefreshOutlineRegular size={14} />
            <span style={{ marginLeft: 4 }}>{zh ? '刷新' : 'Refresh'}</span>
          </Button>
        </div>

        {/* Registration & Install bar */}
        <div className="tzs-settings-card" style={{ gap: 10 }}>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
            <input
              value={localPath}
              onChange={(e) => setLocalPath(e.target.value)}
              placeholder={zh ? '输入本地插件目录路径（含 package.json / client.js）' : 'Local plugin folder path (with package.json / client.js)'}
              style={{
                flex: '1 1 280px',
                padding: '7px 10px',
                borderRadius: 8,
                border: '0.5px solid var(--dsw-alias-border-l2)',
                background: 'var(--dsw-alias-bg-base)',
                color: 'var(--dsw-alias-label-primary)',
                fontSize: 13,
              }}
            />
            {window.tzsShell?.pickDirectory !== undefined && (
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  void window.tzsShell?.pickDirectory().then((dir) => {
                    if (dir) {
                      setLocalPath(dir)
                      void handleRegisterLocal(dir)
                    }
                  })
                }}
              >
                <IconFolderOpenRegular size={14} />
                <span style={{ marginLeft: 4 }}>{zh ? '浏览目录' : 'Browse'}</span>
              </Button>
            )}
            <Button
              variant="primary"
              size="sm"
              disabled={localPath.trim().length === 0 || busyId !== null}
              onClick={() => void handleRegisterLocal()}
            >
              <IconPlusOutlineRegular size={14} />
              <span style={{ marginLeft: 4 }}>{zh ? '挂载本地插件' : 'Register Local'}</span>
            </Button>
          </div>

          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
            <input
              value={specInput}
              onChange={(e) => setSpecInput(e.target.value)}
              placeholder={zh ? '通过插件标识或包名安装（如 workbuddy / dsh-our-free-model）' : 'Install plugin by package spec'}
              style={{
                flex: '1 1 280px',
                padding: '7px 10px',
                borderRadius: 8,
                border: '0.5px solid var(--dsw-alias-border-l2)',
                background: 'var(--dsw-alias-bg-base)',
                color: 'var(--dsw-alias-label-primary)',
                fontSize: 13,
              }}
            />
            <Button
              variant="outline"
              size="sm"
              disabled={specInput.trim().length === 0 || busyId !== null}
              onClick={() => void handleInstallSpec()}
            >
              {zh ? '安装 / 注册 Spec' : 'Install Spec'}
            </Button>
          </div>

          {feedback !== null && (
            <div style={{ fontSize: 12.5, color: 'var(--dsw-alias-state-business-primary)' }}>{feedback}</div>
          )}
        </div>

        <div className="tzs-card-grid">
          {plugins.map((plugin) => {
            const clientMounted = loadState.activeIds.has(plugin.id)
            const clientError = loadState.errors[plugin.id]
            return (
              <div key={plugin.id} className="tzs-settings-card" style={{ justifyContent: 'space-between' }}>
                <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 12 }}>
                  <div style={{ display: 'flex', gap: 12, minWidth: 0 }}>
                    <div style={{ flexShrink: 0 }}>{renderArtwork(plugin.id)}</div>
                    <div style={{ minWidth: 0 }}>
                      <div style={{ fontWeight: 600, fontSize: 14, display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                        <span>{plugin.name}</span>
                        <Tag tone={plugin.kind === 'builtin' ? 'neutral' : 'info'}>
                          {plugin.kind === 'builtin' ? (zh ? '内置' : 'Built-in') : zh ? '扩展' : 'External'}
                        </Tag>
                        {plugin.hasClientUi && (
                          <Tag tone={clientMounted ? 'info' : 'neutral'}>
                            {clientMounted ? (zh ? 'UI 已挂载' : 'UI Mounted') : zh ? '含前端扩展' : 'Client UI'}
                          </Tag>
                        )}
                      </div>
                      <div style={{ fontSize: 11.5, color: 'var(--dsw-alias-label-caption)', marginTop: 2 }}>
                        {`${plugin.id} · v${plugin.version}`}
                      </div>
                    </div>
                  </div>
                  <Switch
                    checked={plugin.enabled}
                    disabled={busyId === plugin.id}
                    label={plugin.name}
                    onChange={(next) => void handleToggle(plugin, next)}
                  />
                </div>

                <p style={{ margin: 0, fontSize: 12.5, color: 'var(--dsw-alias-label-secondary)', lineHeight: 1.5 }}>
                  {plugin.description || (zh ? '暂无描述' : 'No description')}
                </p>

                {plugin.sourcePath && (
                  <div style={{ fontSize: 11, color: 'var(--dsw-alias-label-caption)', wordBreak: 'break-all' }}>
                    {plugin.sourcePath}
                  </div>
                )}

                {clientError !== undefined && (
                  <div style={{ fontSize: 11.5, color: 'var(--dsw-alias-state-error-primary)' }}>
                    {`${zh ? '前端加载异常：' : 'UI load error: '}${clientError}`}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      </div>
    </div>
  )
}
