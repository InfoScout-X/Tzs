// reuse-exempt: shared configuration controls for official model-provider plugins
import { useEffect, useState, type ReactNode } from 'react'
import type { Context } from '@tzs/cordis'
import type { JsonValue } from '@tzs/util-values'
import type { ModelPluginCardOwnerProps } from './slot-contract.ts'
import type { ModelsKey } from './locales.ts'
import styles from './ModelsSection.module.css'

type Card = ModelPluginCardOwnerProps
type LocalOptions = { readonly title: string; readonly settingsNs: string; readonly defaultBaseUrl: string }

function validBaseUrl(value: string): boolean {
  try {
    const url = new URL(value)
    return ['http:', 'https:'].includes(url.protocol) && url.hostname !== '' && !url.username && !url.password && !url.search && !url.hash
  } catch { return false }
}

function objectOf(value: JsonValue): Readonly<Record<string, JsonValue>> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value : {}
}

/** Mount the URL and discovery card owned by one bundled local adapter. */
export function mountLocalModelPluginCard(ctx: Context, options: LocalOptions): void {
  ctx.slots.inject('settings.models.plugin-config', () => ctx.slots.register({
    name: 'settings.models.plugin-config', key: options.settingsNs,
  }, (props: Card) => <LocalModelPluginCard {...props} {...options} />))
}

/** Mount configuration for compatible endpoints only while the BYOK plugin owns its namespace. */
export function mountByokModelPluginCard(ctx: Context, settingsNs: string): void {
  ctx.slots.inject('settings.models.plugin-config', () => ctx.slots.register({
    name: 'settings.models.plugin-config', key: settingsNs,
  }, ByokModelPluginCard))
}

function LocalModelPluginCard({ namespace, t, operations, reload, writable, ...options }: Card & LocalOptions): ReactNode {
  const stored = objectOf(namespace.value)['baseUrl']
  const current = typeof stored === 'string' && stored !== '' ? stored : options.defaultBaseUrl
  const [url, setUrl] = useState(current)
  const [message, setMessage] = useState('')
  const [busy, setBusy] = useState(false)
  const [models, setModels] = useState<readonly string[] | undefined>()
  useEffect(() => { setUrl(current); setModels(undefined) }, [current])
  const run = (probe: boolean): void => {
    if (busy || (!probe && !writable)) return
    if (!validBaseUrl(url.trim())) { setMessage(t('customBaseUrlInvalid')); return }
    setBusy(true)
    setMessage('')
    void (async () => {
      if (probe) {
        const result = await operations.discoverModels(namespace.ns, { baseURL: url.trim() })
        if (result.kind === 'refused') { setModels(undefined); setMessage(t('pluginProbeError')); return }
        setModels(result.models.map(model => model.id))
        // The Host refreshes the active model registry when probing the saved endpoint.
        await reload()
      } else {
        const result = await operations.writeSettings(namespace.ns, [{ op: 'set', path: ['baseUrl'], value: url.trim() }], namespace.revision)
        if (result.kind !== 'written') { setMessage(t('pluginSaveError')); return }
        await reload()
        setMessage(t('savedProvider').replace('{provider}', options.title))
      }
    })().catch(() => { setMessage(t(probe ? 'pluginProbeError' : 'pluginSaveError')) }).finally(() => { setBusy(false) })
  }
  return (
    <div className={styles['rowCard']}>
      <strong>{options.title}</strong>
      <label className={styles['field']}>
        <span className={styles['fieldLabel']}>{t('baseUrl')}</span>
        <input className={styles['input']} disabled={!writable || busy} value={url} placeholder={options.defaultBaseUrl}
          onChange={event => { setUrl(event.target.value); setModels(undefined) }} />
      </label>
      <div className={styles['rowActions']}>
        <button type="button" className={styles['secondaryButton']} disabled={busy || !writable} onClick={() => { run(true) }}>{t('fetchModels')}</button>
        <button type="button" className={styles['primaryButton']} disabled={busy || !writable} onClick={() => { run(false) }}>{t('apply')}</button>
      </div>
      {models === undefined ? null : <p role="status">{models.length === 0 ? t('fetchEmpty') : models.join(', ')}</p>}
      {message === '' ? null : <p role="status">{message}</p>}
    </div>
  )
}

const PROTOCOLS = [
  ['openai-chat', 'protocolOpenAiCompletions'],
  ['openai-responses', 'protocolOpenAiResponses'],
  ['anthropic-messages', 'protocolAnthropicMessages'],
] as const satisfies readonly (readonly [string, ModelsKey])[]
type Protocol = typeof PROTOCOLS[number][0]

interface EndpointDraft {
  readonly id: string
  readonly baseUrl: string
  readonly protocol: Protocol
  readonly models: Readonly<Record<string, JsonValue>>[]
}

function loadEndpoints(value: JsonValue): EndpointDraft[] {
  const raw = objectOf(value)['endpoints']
  if (!Array.isArray(raw)) return []
  return raw.flatMap(item => {
    const rawItem = objectOf(item)
    const { id, baseUrl, protocol, models } = rawItem
    if (typeof id !== 'string' || typeof baseUrl !== 'string' || !Array.isArray(models)) return []
    if (protocol !== 'openai-chat' && protocol !== 'openai-responses' && protocol !== 'anthropic-messages') return []
    return [{ id, baseUrl, protocol, models: models.map(objectOf) }]
  })
}

const blank = (): EndpointDraft => ({ id: '', baseUrl: '', protocol: 'openai-chat', models: [{ id: '' }] })

const REASONING_EFFORTS = ['off', 'low', 'medium', 'high'] as const

function ByokModelPluginCard({ namespace, t, operations, reload, writable }: Card): ReactNode {
  const [editing, setEditing] = useState<EndpointDraft | undefined>()
  const [existingId, setExistingId] = useState<string | undefined>()
  const [draftRevision, setDraftRevision] = useState<number | undefined>()
  const [key, setKey] = useState('')
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [removeId, setRemoveId] = useState<string | undefined>()
  const endpoints = loadEndpoints(namespace.value)
  const select = (entry?: EndpointDraft): void => {
    setEditing(entry ?? blank())
    setExistingId(entry?.id)
    setDraftRevision(namespace.revision)
    setKey('')
    setMessage('')
    setRemoveId(undefined)
  }
  const editModel = (index: number, update: (model: EndpointDraft['models'][number]) => EndpointDraft['models'][number]): void => {
    if (editing === undefined) return
    setEditing({ ...editing, models: editing.models.map((item, i) => i === index ? update(item) : item) })
  }
  const run = (remove?: string): void => {
    if (!writable || busy) return
    let next: EndpointDraft[]
    if (remove !== undefined) {
      next = endpoints.filter(entry => entry.id !== remove)
    } else {
      if (editing === undefined) return
      if (!/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u.test(editing.id) || editing.id.length > 48
        || (existingId === undefined && endpoints.some(entry => entry.id === editing.id))) {
        setMessage(t('pluginEndpointIdInvalid'))
        return
      }
      if (!validBaseUrl(editing.baseUrl.trim())) { setMessage(t('customBaseUrlInvalid')); return }
      const ids = editing.models.map(model => typeof model['id'] === 'string' ? model['id'].trim() : '')
      if (ids.length === 0 || ids.some(id => id === '' || id.length > 200)) { setMessage(t('customNeedsModels')); return }
      if (new Set(ids).size !== ids.length) { setMessage(t('modelIdDuplicate')); return }
      const config = {
        ...editing, baseUrl: editing.baseUrl.trim(),
        models: editing.models.map((model, index) => ({ ...model, id: ids[index] ?? '' })),
      }
      next = existingId === undefined ? [...endpoints, config] : endpoints.map(entry => entry.id === existingId ? config : entry)
    }
    setBusy(true)
    setMessage('')
    void (async () => {
      const result = await operations.writeSettings(namespace.ns, [{ op: 'set', path: ['endpoints'], value: next.map(endpoint => ({ ...endpoint })) }],
        remove === undefined ? draftRevision : namespace.revision)
      if (result.kind !== 'written') { setMessage(t('pluginSaveError')); return }
      // Only the dedicated, OS-sealed credential write sees the key. It never enters a settings delta.
      if (remove === undefined && editing !== undefined && key !== '') {
        const ref = 'TZS_BYOK_' + editing.id.toUpperCase().replaceAll('-', '_') + '_API_KEY'
        const failure = await operations.storeCredential(ref, key)
        if (failure !== undefined) {
          setExistingId(editing.id)
          setDraftRevision(result.view.revision)
          await reload()
          setMessage(t('pluginCredentialError'))
          return
        }
      }
      setEditing(undefined)
      setRemoveId(undefined)
      setKey('')
      await reload()
      setMessage(t('savedProvider').replace('{provider}', 'BYOK'))
    })().catch(() => { setMessage(t('pluginSaveError')) }).finally(() => { setBusy(false) })
  }
  return (
    <div className={styles['rowCard']}>
      <strong>BYOK · OpenAI / Anthropic</strong>
      {endpoints.map(entry => (
        <div key={entry.id} className={styles['rowHead']}>
          <span className={styles['rowName']}>{entry.id}</span>
          <div className={styles['rowActions']}>
            <button type="button" className={styles['secondaryButton']} disabled={!writable || busy}
              aria-label={t('editProvider').replace('{provider}', entry.id)}
              onClick={() => { select(entry) }}>{t('edit')}</button>
            <button type="button" className={styles['secondaryButton']} disabled={!writable || busy}
              onClick={() => {
                if (removeId === entry.id) run(entry.id)
                else setRemoveId(entry.id)
              }}>{removeId === entry.id ? t('deleteConfirm').replace('{provider}', entry.id) : t('remove')}</button>
          </div>
        </div>
      ))}
      {editing === undefined ? (
        <button type="button" className={styles['secondaryButton']} disabled={!writable || busy} onClick={() => { select() }}>{t('addCustom')}</button>
      ) : (
        <fieldset disabled={!writable || busy} className={styles['field']}>
          <label>{t('provider')} <input className={styles['input']} value={editing.id} readOnly={existingId !== undefined}
            onChange={event => { setEditing({ ...editing, id: event.target.value }) }} /></label>
          <label>{t('customApi')} <select className={styles['input']} value={editing.protocol}
            onChange={event => {
              const match = PROTOCOLS.find(([value]) => value === event.target.value)
              if (match !== undefined) setEditing({ ...editing, protocol: match[0] })
            }}>{PROTOCOLS.map(([value, label]) => <option key={value} value={value}>{t(label)}</option>)}</select></label>
          <label>{t('baseUrl')} <input className={styles['input']} value={editing.baseUrl}
            onChange={event => { setEditing({ ...editing, baseUrl: event.target.value }) }} /></label>
          <label>{t('keyInput')} <input className={styles['input']} type="password" autoComplete="new-password" value={key}
            placeholder={t('keyPlaceholder')} onChange={event => { setKey(event.target.value) }} /></label>
          <div className={styles['field']}>
            <span>{t('models')}</span>
            {editing.models.map((model, index) => (
              <div key={index} className={styles['rowHead']}>
                <label>{t('modelId')} <input className={styles['input']} value={typeof model['id'] === 'string' ? model['id'] : ''}
                  onChange={event => { editModel(index, item => ({ ...item, id: event.target.value })) }} /></label>
                <label>{t('modelReasoning')} <input type="checkbox" checked={model['reasoning'] === true}
                  onChange={event => {
                    editModel(index, item => {
                      const next: Record<string, JsonValue> = { ...item, reasoning: event.target.checked }
                      if (!next.reasoning) { delete next['reasoningEfforts']; delete next['defaultReasoningEffort'] }
                      return next
                    })
                  }} /></label>
                {model['reasoning'] === true ? (
                  <label>{t('modelReasoningLevel')} <select className={styles['input']}
                    value={typeof model['defaultReasoningEffort'] === 'string' ? model['defaultReasoningEffort'] : ''}
                    onChange={event => {
                      editModel(index, item => {
                        const next: Record<string, JsonValue> = { ...item }
                        if (event.target.value === '') delete next['defaultReasoningEffort']
                        else next['defaultReasoningEffort'] = event.target.value
                        return next
                      })
                    }}>
                    <option value="">{t('modelsInherited')}</option>
                    {REASONING_EFFORTS.filter(effort => effort === 'off' || !Array.isArray(model['reasoningEfforts'])
                      || model['reasoningEfforts'].includes(effort)).map(effort => (
                      <option key={effort} value={effort}>{effort}</option>
                    ))}
                  </select></label>
                ) : null}
                <button type="button" className={styles['secondaryButton']} onClick={() => {
                  setEditing({ ...editing, models: editing.models.filter((_, i) => i !== index) })
                }}>{t('removeModel')}</button>
              </div>
            ))}
            <button type="button" className={styles['secondaryButton']}
              onClick={() => { setEditing({ ...editing, models: [...editing.models, { id: '' }] }) }}>{t('addModel')}</button>
          </div>
          <div className={styles['rowActions']}>
            <button type="button" className={styles['secondaryButton']}
              onClick={() => { setEditing(undefined); setKey(''); setMessage('') }}>{t('cancel')}</button>
            <button type="button" className={styles['primaryButton']} onClick={() => { run() }}>{t('apply')}</button>
          </div>
        </fieldset>
      )}
      {message === '' ? null : <p role="status">{message}</p>}
    </div>
  )
}
