// reuse-exempt: Verifies the shipped LM Studio provider plugin factory and its HTTP discovery entry point.
import { Context } from '@tzs/cordis'
import { afterEach, expect, it, vi } from 'vitest'
import { MemoryCredentials } from '../../../credentials/credentials/tests/memory.ts'
import { createProviderAdapters, parseProviderSettings, providerPlugin } from '../src/index.ts'

afterEach(() => vi.unstubAllGlobals())

it('validates LM Studio settings, preserving the default loopback path', () => {
  expect(parseProviderSettings(undefined)).toEqual({ baseUrl: 'http://127.0.0.1:1234/v1' })
  expect(parseProviderSettings({ baseUrl: ' http://localhost:17001/custom/ ' })).toEqual({ baseUrl: 'http://localhost:17001/custom' })
  expect(() => parseProviderSettings({ baseUrl: 'file:///tmp/config' })).toThrow('Base URL')
  expect(() => parseProviderSettings({ baseUrl: 'https://user:fixture-password@example.invalid' })).toThrow('Base URL')
  expect(() => parseProviderSettings({ apiKey: 'fixture-secret' })).toThrow('configuration')
})

it('discovers models at the configured endpoint through the existing adapter', async () => {
  const credentials = new MemoryCredentials(new Context())
  const [adapter] = await createProviderAdapters({ credentials, stateDir: '', settings: { baseUrl: 'http://127.0.0.1:17001/custom' } })
  expect(adapter?.id).toBe(providerPlugin.providers[0])
  const fetch = vi.fn(async (url: string) => {

    if (url === 'http://127.0.0.1:17001/custom/api/v1/models') return Response.json({ models: [{ key: 'example:latest', capabilities: { tools: true, reasoning: true }, loaded_instances: [{ config: { context_length: 4096 } }] }] })
    throw new Error('Unexpected discovery URL')
  })
  vi.stubGlobal('fetch', fetch)
  expect(await adapter?.refreshModels()).toMatchObject([{ provider: providerPlugin.providers[0], id: 'example:latest', tools: true, reasoning: { supported: true } }])
  expect(fetch).toHaveBeenCalledWith('http://127.0.0.1:17001/custom/api/v1/models', expect.objectContaining({ redirect: 'error' }))
})
