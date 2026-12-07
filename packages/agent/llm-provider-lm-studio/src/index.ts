// reuse-exempt: Owns bundled provider settings and activation; delegates protocol and discovery to the existing adapter.
import type { CredentialProvider } from '@tzs/credentials'
import { createLmStudioProvider, type ByokProviderAdapter } from '@tzs/llm-providers'

export const providerPlugin = {
  id: 'llm-provider-lm-studio',
  settingsNs: 'llm-provider-lm-studio',
  displayName: 'LM Studio',
  labels: { en: 'LM Studio', zh: 'LM Studio' },
  providers: ['lm-studio'],
  defaultBaseUrl: 'http://127.0.0.1:1234/v1',
} as const

export interface ProviderPluginContext {
  readonly credentials: CredentialProvider
  readonly env?: NodeJS.ProcessEnv
  readonly stateDir: string
  readonly settings?: unknown
}

export function parseProviderSettings(input: unknown): { readonly baseUrl: string } {
  if (input === undefined) return { baseUrl: providerPlugin.defaultBaseUrl }
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new Error('Invalid LM Studio provider configuration')
  }
  const config = input as Record<string, unknown>
  if (Object.keys(config).some(key => key !== 'baseUrl')
    || (config['baseUrl'] !== undefined && typeof config['baseUrl'] !== 'string')) {
    throw new Error('Invalid LM Studio provider configuration')
  }
  const value = config['baseUrl']?.trim() || providerPlugin.defaultBaseUrl
  const url = URL.canParse(value) ? new URL(value) : undefined
  if (url === undefined || (url.protocol !== 'http:' && url.protocol !== 'https:')
    || url.username || url.password || url.search || url.hash) {
    throw new Error('Invalid LM Studio Base URL')
  }
  return { baseUrl: url.href.replace(/\/+$/, '') }
}

export async function createProviderAdapters(context: ProviderPluginContext): Promise<readonly ByokProviderAdapter[]> {
  const { baseUrl } = parseProviderSettings(context.settings)
  return [createLmStudioProvider({ baseUrl, responseHeaderTimeoutMs: 5_000 })]
}
