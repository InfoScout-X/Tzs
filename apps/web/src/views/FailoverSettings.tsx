// 复用形态: F2 | 来源: packages/client/ui-settings-models/src/client/wave2-protocols.ts:2
import { Button, Switch } from '@tzs/client-ui-primitives'
import React, { useEffect, useState } from 'react'
import { byokProtocols, type ByokProtocol } from '../../../../packages/client/ui-settings-models/src/client/wave2-protocols.ts'
import type { LlmCatalogModel } from '../api/host-client.ts'
import type { DiscoveredModel, FailoverSettings as Settings, ModelRoute, Wave2HostApi } from '../api/wave2.ts'

const key = (route: ModelRoute) => JSON.stringify([route.providerId, route.modelId])
const disabled: Settings = { autoFailoverEnabled: false, failoverChain: [], health: [] }

export function FailoverSettings({ api, models, zh, onCatalogChanged }: {
  readonly api: Wave2HostApi
  readonly models: readonly LlmCatalogModel[]
  readonly zh: boolean
  readonly onCatalogChanged: () => void
}): React.ReactElement {
  const [settings, setSettings] = useState(disabled)
  const [ready, setReady] = useState(false)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const [selected, setSelected] = useState('')
  const [protocol, setProtocol] = useState<ByokProtocol>(byokProtocols[0].id)
  const [providerId, setProviderId] = useState<string>(byokProtocols[0].id)
  const [baseUrl, setBaseUrl] = useState<string>(byokProtocols[0].baseUrl)
  const [apiKey, setApiKey] = useState('')
  const [modelId, setModelId] = useState('')
  const [probed, setProbed] = useState<Partial<Record<ByokProtocol, readonly DiscoveredModel[]>>>({})
  const [now, setNow] = useState(Date.now)
  const cooling = settings.health.some(row => row.status === 'cooldown')
  useEffect(() => {
    const abort = new AbortController()
    void api.failover(abort.signal).then(value => {
      if (!abort.signal.aborted) { setSettings(value); setReady(true) }
    }, () => {
      if (!abort.signal.aborted) setNotice(zh ? '当前 Host 未提供自动降级设置。' : 'Failover settings are unavailable on this Host.')
    })
    return () => abort.abort()
  }, [api, zh])
  useEffect(() => {
    if (!ready) return
    const abort = new AbortController()
    const timer = setInterval(() => {
      void api.providerHealth(abort.signal).then(health => {
        if (!abort.signal.aborted) setSettings(previous => ({ ...previous, health }))
      }, () => undefined)
    }, 15_000)
    return () => { clearInterval(timer); abort.abort() }
  }, [api, ready])
  useEffect(() => {
    if (!cooling) return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [cooling])

  const run = async (operation: () => Promise<unknown>) => {
    setBusy(true)
    setNotice('')
    try { await operation() } catch {
      setNotice(zh ? '操作失败，请检查渠道、模型和 Host 连接。' : 'The operation failed. Check the provider, model and Host connection.')
    } finally { setBusy(false) }
  }
  const save = (enabled: boolean, routes: readonly ModelRoute[]) => run(async () => {
    const result = await api.saveFailover({ autoFailoverEnabled: enabled, failoverChain: routes })
    setSettings(previous => ({ ...previous, ...result }))
  })
  const setChannel = (id: ByokProtocol, model = '') => {
    const spec = byokProtocols.find(item => item.id === id)
    if (spec === undefined) return
    setProtocol(spec.id); setProviderId(spec.id); setBaseUrl(spec.baseUrl); setModelId(model); setApiKey('')
  }
  const probe = (id: 'ollama' | 'lm-studio') => run(async () => {
    const result = await api.discoverProvider(id)
    setProbed(previous => ({ ...previous, [id]: result.models }))
    onCatalogChanged()
  })
  const choices = models.map(model => ({ providerId: model.provider, modelId: model.id }))
    .filter(route => !settings.failoverChain.some(item => key(item) === key(route)))
  const reorder = (index: number, offset: -1 | 1) => {
    const routes = [...settings.failoverChain]
    const entry = routes[index]
    const swap = routes[index + offset]
    if (entry === undefined || swap === undefined) return
    routes[index] = swap
    routes[index + offset] = entry
    void save(true, routes)
  }

  const failoverLabel = zh ? '自动降级（Auto-Failover）' : 'Auto-Failover'

  return <section className="tzs-settings-card tzs-wave2-panel" aria-label={zh ? '模型渠道与自动降级' : 'Providers and failover'}>
    <form className="tzs-wave2-panel" onSubmit={event => {
      event.preventDefault()
      void run(async () => {
        const url = new URL(baseUrl)
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('Invalid endpoint')
        const model = probed[protocol]?.find(item => item.id === modelId.trim()) ?? { id: modelId.trim() }
        if (!model.id) throw new Error('Enter a model ID')
        await api.saveProvider({ id: providerId.trim(), protocol, baseUrl: url.href, models: [model],
          ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}) })
        setApiKey('')
        setNotice(zh ? '渠道已保存。' : 'Provider saved.')
        onCatalogChanged()
      })
    }}>
      <strong>{zh ? 'BYOK 与本地模型' : 'BYOK and local models'}</strong>
      <div className="tzs-wave2-controls">
        <label>{zh ? '协议' : 'Protocol'} <select value={protocol} disabled={busy} onChange={event => setChannel(event.target.value as ByokProtocol)}>
          {byokProtocols.map(spec => <option key={spec.id} value={spec.id}>{spec.label}</option>)}
        </select></label>
        <label>{zh ? '渠道 ID' : 'Provider ID'} <input required pattern="[a-z][a-z0-9]*(?:-[a-z0-9]+)*" value={providerId} onChange={event => setProviderId(event.target.value)} /></label>
        <label>{zh ? '服务地址' : 'Base URL'} <input required type="url" value={baseUrl} onChange={event => setBaseUrl(event.target.value)} /></label>
        <label>{zh ? '模型 ID' : 'Model ID'} <input required value={modelId} onChange={event => setModelId(event.target.value)} /></label>
        <label>API Key <input type="password" autoComplete="off" value={apiKey} onChange={event => setApiKey(event.target.value)} /></label>
        <Button size="sm" variant="primary" type="submit" disabled={busy}>{zh ? '保存渠道' : 'Save provider'}</Button>
      </div>
    </form>
    <div className="tzs-wave2-controls">
      <Button size="sm" variant="outline" type="button" disabled={busy} onClick={() => void probe('ollama')}>{zh ? '探测 Ollama' : 'Discover Ollama'}</Button>
      <Button size="sm" variant="outline" type="button" disabled={busy} onClick={() => void probe('lm-studio')}>{zh ? '探测 LM Studio' : 'Discover LM Studio'}</Button>
      <Button size="sm" variant="outline" type="button" disabled={busy} onClick={() => void run(async () => { setSettings(await api.failover()); setReady(true); setNow(Date.now()) })}>
        {zh ? '刷新健康状态' : 'Refresh health'}
      </Button>
    </div>
    {byokProtocols.map(spec => {
      const results = probed[spec.id]
      if (results === undefined) return null
      return <div key={spec.id} className="tzs-wave2-panel">
        <strong>{spec.label}</strong>
        {results.length === 0 && <span>{zh ? '未发现模型' : 'No models found'}</span>}
        {results.map(model => <div className="tzs-wave2-controls" key={model.id}>
          <Button size="sm" variant="ghost" type="button" onClick={() => setChannel(spec.id, model.id)}>{model.displayName ?? model.id}</Button>
          {(model.realServingCeiling ?? model.contextWindow) !== undefined && <span>{zh ? '上下文' : 'Context'} {model.realServingCeiling ?? model.contextWindow}</span>}
          {model.tools && <span className="tzs-wave2-badge">{zh ? '工具' : 'Tools'}</span>}
          {(model.vision ?? model.capabilities?.vision) && <span className="tzs-wave2-badge">{zh ? '视觉' : 'Vision'}</span>}
        </div>)}
      </div>
    })}
    {settings.health.map(row => {
      const duration = row.cooldownUntil === undefined ? 0 : Math.ceil((Date.parse(row.cooldownUntil) - now) / 1000)
      return <div className="tzs-wave2-controls" key={key(row)}>
        <span className="tzs-wave2-health" data-health={row.status} aria-hidden="true" />
        <span>{row.providerId} · {row.modelId}</span>
        <span>{row.status}{row.status === 'cooldown' && Number.isFinite(duration) ? ` · ${Math.max(0, duration)}s` : ''}</span>
      </div>
    })}
    <div className="tzs-wave2-controls">
      <Switch label={failoverLabel} checked={settings.autoFailoverEnabled} disabled={!ready || busy}
        onChange={enabled => void save(enabled, settings.failoverChain)} />
      <span>{failoverLabel}</span>
    </div>
    {settings.autoFailoverEnabled && <div aria-label={zh ? '降级链优先级' : 'Failover priority'}>
      <ol>{settings.failoverChain.map((route, index) => <li className="tzs-wave2-controls" key={key(route)}>
        <span>{index === 0 ? (zh ? '主' : 'Primary') : (zh ? `备${index}` : `Backup ${index}`)}</span>
        <span>{route.providerId} · {route.modelId}</span>
        <Button size="sm" variant="ghost" type="button" aria-label={zh ? '向上移动' : 'Move up'} disabled={busy || index === 0} onClick={() => reorder(index, -1)}>↑</Button>
        <Button size="sm" variant="ghost" type="button" aria-label={zh ? '向下移动' : 'Move down'} disabled={busy || index === settings.failoverChain.length - 1} onClick={() => reorder(index, 1)}>↓</Button>
        <Button size="sm" variant="outline" type="button" disabled={busy} onClick={() => void save(true, settings.failoverChain.filter(item => key(item) !== key(route)))}>
          {zh ? '移除' : 'Remove'}
        </Button>
      </li>)}</ol>
      <label>{zh ? '候选模型' : 'Candidate model'} <select value={selected} onChange={event => setSelected(event.target.value)}>
        <option value="">{zh ? '选择模型' : 'Select a model'}</option>
        {choices.map(route => <option key={key(route)} value={key(route)}>{route.providerId} · {route.modelId}</option>)}
      </select></label>{' '}
      <Button size="sm" variant="outline" type="button" disabled={busy || !selected || settings.failoverChain.length >= 32} onClick={() => {
        const route = choices.find(item => key(item) === selected)
        if (route !== undefined) { setSelected(''); void save(true, [...settings.failoverChain, route]) }
      }}>{zh ? '加入降级链' : 'Add to chain'}</Button>
    </div>}
    {notice && <p role="status">{notice}</p>}
  </section>
}
