// reuse-exempt: production Models settings component regression with injected snapshots
// @vitest-environment jsdom
import { act, createElement, type ComponentType } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { Context } from '@tzs/cordis'
import { mountByokModelPluginCard, mountLocalModelPluginCard } from '../../../packages/client/ui-settings-models/src/client/ModelPluginCards.tsx'
import type { ModelPluginCardOwnerProps } from '../../../packages/client/ui-settings-models/src/client/slot-contract.ts'
import type { ModelsOperations } from '../../../packages/client/ui-settings-models/src/client/operations.ts'
import { ModelsSection, type ModelsSectionProps } from '../../../packages/client/ui-settings-models/src/client/ModelsSection.tsx'
import { en, zh } from '../../../packages/client/ui-settings-models/src/client/locales.ts'
import type { ModelsSettingsState, ProviderRow } from '../../../packages/client/ui-settings-models/src/client/store.ts'

let element: HTMLDivElement
let root: Root
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  element = document.createElement('div')
  document.body.append(element)
  root = createRoot(element)
})
afterEach(async () => {
  await act(async () => root.unmount())
  element.remove()
  vi.unstubAllGlobals()
})

function renderProps(rows: readonly ProviderRow[], t: NonNullable<ModelsSectionProps['t']> = key => en[key]): ModelsSectionProps {
  const state: ModelsSettingsState = {
    status: 'ready', writable: true, rows, namespaces: new Map(), credentialError: null, error: null,
  }
  return {
    controller: {} as NonNullable<ModelsSectionProps['controller']>,
    operations: {} as NonNullable<ModelsSectionProps['operations']>,
    schema: {} as NonNullable<ModelsSectionProps['schema']>,
    useSnapshot: select => select(state),
    t,
    renderSlot: () => null,
  }
}

function row(provider: string, active: boolean): ProviderRow {
  return {
    entry: { provider, settingsNs: '', settingsPath: [], displayName: provider, active },
    configured: false, removable: false, apiKeyEnv: undefined, credential: undefined,
  }
}

it('updates the Models section as provider registrations change, without a host-managed tier', async () => {
  await act(async () => root.render(createElement(ModelsSection, renderProps([
    row('enabled-provider', true), row('disabled-provider', false),
  ]))))
  expect(element.textContent).toContain('enabled-provider')
  expect(element.textContent).not.toContain('disabled-provider')
  expect(element.textContent).not.toContain('Managed by host')
  await act(async () => root.render(createElement(ModelsSection, renderProps([row('disabled-provider', false)]))))
  expect(element.textContent).not.toContain('enabled-provider')
  expect(element.textContent).toContain(en.noEnabledProviders)
})

it('opens Plugins from the localized empty state and closes Settings only on successful navigation', async () => {
  const close = vi.fn()
  const openPlugins = vi.fn<() => boolean>().mockReturnValueOnce(false).mockReturnValueOnce(true)
  await act(async () => root.render(createElement(ModelsSection, {
    ...renderProps([], key => zh[key]), close, openPlugins,
  })))
  expect(element.textContent).toContain(zh.noEnabledProviders)
  const button = [...element.querySelectorAll('button')].find(node => node.textContent === zh.openPluginManager)
  expect(button).toBeDefined()
  await act(async () => button?.click())
  expect(close).not.toHaveBeenCalled()
  await act(async () => button?.click())
  expect(openPlugins).toHaveBeenCalledTimes(2)
  expect(close).toHaveBeenCalledOnce()
})


// Provider registrations are keyed by the same settings namespaces as the Host directory.
it('renders the enabled plugin slot and hides it on disable even if the settings schema remains mounted', async () => {
  const ns = 'llm-provider-byok'
  const namespace = { ns, value: { endpoints: [] }, schema: {}, revision: 4, autoGenerate: false, applies: 'live' as const, secrets: [] }
  const synthetic = { ...row(ns, false), entry: { ...row(ns, false).entry, settingsNs: ns } }
  const slot = vi.fn<ModelsSectionProps['renderSlot']>((name) => name === 'settings.models.plugin-config' ? 'BYOK configuration' : null)
  const draw = async (rows: readonly ProviderRow[]) => {
    const state: ModelsSettingsState = {
      status: 'ready', writable: true, rows, namespaces: new Map([[ns, namespace]]), credentialError: null, error: null,
    }
    await act(async () => root.render(createElement(ModelsSection, {
      ...renderProps(rows), useSnapshot: select => select(state), renderSlot: slot,
    })))
  }
  await draw([synthetic])
  expect(element.textContent).toContain('BYOK configuration')
  expect(element.textContent).not.toContain(en.noEnabledProviders)
  expect(slot).toHaveBeenCalledWith('settings.models.plugin-config', expect.objectContaining({ namespace }), { entryKey: ns })
  await draw([])
  expect(element.textContent).not.toContain('BYOK configuration')
  expect(element.textContent).toContain(en.noEnabledProviders)
})


it('probes a local plugin endpoint and persists only the selected base URL', async () => {
  const ns = 'llm-provider-ollama'
  const namespace = { ns, value: {}, schema: {}, revision: 3, autoGenerate: false, applies: 'live' as const, secrets: [] }
  const discovered = vi.fn<ModelsOperations['discoverModels']>().mockResolvedValue({
    kind: 'found', models: [{ id: 'fixture-local' }],
  })
  const writeSettings = vi.fn<ModelsOperations['writeSettings']>().mockResolvedValue({ kind: 'written', view: namespace })
  const Card = registeredCard(ctx => mountLocalModelPluginCard(ctx, { title: 'Ollama', settingsNs: ns, defaultBaseUrl: 'http://127.0.0.1:11434' }))
  await act(async () => root.render(createElement(Card, {
    namespace, writable: true, t: key => en[key], operations: { ...mockOperations(), writeSettings, discoverModels: discovered },
    reload: async () => {},
  })))
  await setInput(en.baseUrl, 'http://127.0.0.1:11435')
  await clickCard(en.fetchModels)
  expect(discovered).toHaveBeenCalledWith(ns, { baseURL: 'http://127.0.0.1:11435' })
  expect(element.textContent).toContain('fixture-local')
  expect(writeSettings).not.toHaveBeenCalled()
  await clickCard(en.apply)
  expect(writeSettings).toHaveBeenCalledWith(ns, [{ op: 'set', path: ['baseUrl'], value: 'http://127.0.0.1:11435' }], 3)
})

it('keeps a BYOK key out of the settings delta and out of the rendered card after save', async () => {
  const ns = 'llm-provider-byok'
  const namespace = { ns, value: { endpoints: [] }, schema: {}, revision: 9, autoGenerate: false, applies: 'live' as const, secrets: [] }
  const writeSettings = vi.fn<ModelsOperations['writeSettings']>().mockResolvedValue({ kind: 'written', view: namespace })
  const storeCredential = vi.fn<ModelsOperations['storeCredential']>().mockResolvedValue(undefined)
  const Card = registeredCard(ctx => mountByokModelPluginCard(ctx, ns))
  await act(async () => root.render(createElement(Card, {
    namespace, writable: true, t: key => en[key], operations: { ...mockOperations(), writeSettings, storeCredential },
    reload: async () => {},
  })))
  await clickCard(en.addCustom)
  const key = 'fixture-private-key-replacement'
  await setInput(en.provider, 'fixture-gateway')
  await setInput(en.baseUrl, 'https://endpoint.example/v1')
  await setInput(en.keyInput, key)
  await setInput(en.modelId, 'fixture-model')
  expect(element.querySelector('input[type=password]')).not.toBeNull()
  await clickCard(en.apply)
  expect(writeSettings).toHaveBeenCalledWith(ns, [{ op: 'set', path: ['endpoints'], value: [{
    id: 'fixture-gateway', baseUrl: 'https://endpoint.example/v1', protocol: 'openai-chat',
    models: [{ id: 'fixture-model' }],
  }] }], 9)
  expect(storeCredential).toHaveBeenCalledWith('TZS_BYOK_FIXTURE_GATEWAY_API_KEY', key)
  expect(element.querySelector('input[type=password]')).toBeNull()
  expect(element.textContent).not.toContain(key)
})

function registeredCard(mount: (ctx: Context) => void): ComponentType<ModelPluginCardOwnerProps> {
  let card: ComponentType<ModelPluginCardOwnerProps> | undefined
  mount({ slots: {
    inject: (_name: string, register: () => void) => register(),
    register: (_options: unknown, component: ComponentType<ModelPluginCardOwnerProps>) => { card = component },
  } } as unknown as Context)
  if (card === undefined) throw new Error('Missing provider settings card registration')
  return card
}

const mockOperations = (): ModelsOperations => ({
  storeCredential: vi.fn(), removeCredential: vi.fn(), writeSettings: vi.fn(), discoverModels: vi.fn(),
})

async function clickCard(label: string): Promise<void> {
  const button = [...element.querySelectorAll('button')].find(node => node.textContent === label)
  if (button === undefined) throw new Error('Missing button: ' + label)
  await act(async () => button.click())
}

async function setInput(label: string, value: string): Promise<void> {
  const field = [...element.querySelectorAll('label')].find(node => node.textContent?.trim() === label)?.querySelector('input')
  if (field === undefined || field === null) throw new Error('Missing input: ' + label)
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(field, value)
    field.dispatchEvent(new Event('input', { bubbles: true }))
  })
}
