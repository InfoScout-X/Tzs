// reuse-exempt: Verifies bundled BYOK settings, credential isolation, and protocol routing.
import { Context } from '@tzs/cordis'
import { afterEach, expect, it, vi } from 'vitest'
import { MemoryCredentials } from '../../../credentials/credentials/tests/memory.ts'
import { createProviderAdapters, endpointCredentialRef, parseProviderSettings } from '../src/index.ts'

afterEach(() => vi.unstubAllGlobals())

const basicEndpoint = {
  baseUrl: 'https://provider.example.invalid/v1/',
  models: [{ id: 'fixture-model', tools: true, vision: true, reasoning: true, reasoningEfforts: ['medium', 'high'], defaultReasoningEffort: 'medium' }],
}

const endpoints = [
  { ...basicEndpoint, id: 'test-chat', protocol: 'openai-chat' },
  { ...basicEndpoint, id: 'test-responses', protocol: 'openai-responses' },
  { ...basicEndpoint, id: 'test-messages', protocol: 'anthropic-messages' },
]

it('rejects duplicate routes, keys in ordinary settings, and URL credentials without echoing values', () => {
  expect(() => parseProviderSettings({ endpoints: [endpoints[0], endpoints[0]] })).toThrow('provider ID')
  expect(() => parseProviderSettings({ endpoints: [{ ...endpoints[0], apiKey: 'fixture-key' }] })).toThrow(/^Invalid BYOK provider configuration: endpoint$/)
  expect(() => parseProviderSettings({ endpoints: [{ ...endpoints[0], baseUrl: 'https://fixture-key@provider.example.invalid/v1' }] })).toThrow(/^Invalid BYOK provider configuration: Base URL$/)
  expect(() => parseProviderSettings({ endpoints: [{ ...endpoints[0], models: [{ id: 'same' }, { id: 'same' }] }] })).toThrow('duplicate model ID')
  expect(() => parseProviderSettings({ endpoints: [{ ...endpoints[0], id: 'anthropic-messages' }] })).toThrow('provider ID')
  expect(endpointCredentialRef('test-messages')).toBe('TZS_BYOK_TEST_MESSAGES_API_KEY')
})

it('preserves headless model routes and environment settings without persisting credentials', async () => {
  const credentials = new MemoryCredentials(new Context(), { OPENAI_API_KEY: 'fixture-chat', ANTHROPIC_API_KEY: 'fixture-messages' })
  const adapters = await createProviderAdapters({ credentials, stateDir: '', env: {
    TZS_MESSAGES_BASE_URL: 'http://127.0.0.1:18002',
    TZS_MESSAGES_MODEL: 'qa-fixture', TZS_MESSAGES_CONTEXT_WINDOW: '49152',
  } })
  expect(adapters.map(adapter => adapter.id)).toEqual(['openai-chat', 'openai-responses', 'anthropic-messages'])
  expect(adapters[2]?.listModels()).toMatchObject([{ id: 'qa-fixture', contextWindow: 49152 }])
  expect(JSON.stringify(adapters).includes('fixture-chat')).toBe(false)
  expect(JSON.stringify(adapters).includes('fixture-messages')).toBe(false)
})

it('registers only keyed endpoints and uses isolated sealed references and the declared protocol', async () => {
  const settings = { endpoints }
  const credentials = new MemoryCredentials(new Context(), {
    [endpointCredentialRef('test-chat')]: 'fixture-chat',
    [endpointCredentialRef('test-responses')]: 'fixture-responses',
    [endpointCredentialRef('test-messages')]: 'fixture-messages',
  })
  const adapters = await createProviderAdapters({ credentials, stateDir: '', env: {}, settings })
  const fetch = vi.fn(async () => new Response('', { status: 401 }))
  vi.stubGlobal('fetch', fetch)
  expect(adapters.map(adapter => adapter.id)).toEqual(['test-chat', 'test-responses', 'test-messages'])
  for (const adapter of adapters) {
    expect(adapter.listModels()).toMatchObject([{ id: 'fixture-model', provider: adapter.id, reasoning: { supported: true, efforts: ['off', 'medium', 'high'], defaultEffort: 'medium' } }])
    await expect(adapter.complete({ model: 'fixture-model', messages: [{ role: 'user', content: 'synthetic' }] })).rejects.toThrow()
  }
  expect(fetch).toHaveBeenNthCalledWith(1, 'https://provider.example.invalid/v1/chat/completions',
    expect.objectContaining({ headers: expect.objectContaining({ authorization: 'Bearer fixture-chat' }) }))
  expect(fetch).toHaveBeenNthCalledWith(2, 'https://provider.example.invalid/v1/responses',
    expect.objectContaining({ headers: expect.objectContaining({ authorization: 'Bearer fixture-responses' }) }))
  expect(fetch).toHaveBeenNthCalledWith(3, 'https://provider.example.invalid/v1/messages',
    expect.objectContaining({ headers: expect.objectContaining({ 'x-api-key': 'fixture-messages' }) }))
  const notConfigured = new MemoryCredentials(new Context())
  expect(await createProviderAdapters({ credentials: notConfigured, stateDir: '', env: {}, settings })).toEqual([])
})
