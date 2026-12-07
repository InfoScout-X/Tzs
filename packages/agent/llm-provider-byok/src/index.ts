// reuse-exempt: Owns bundled BYOK configuration; delegates transport and secure storage to existing services.
import { credentialRef, type CredentialProvider } from '@tzs/credentials'
import {
  createMessagesProvider, createOpenAICompatibleProvider,
  type ByokProviderAdapter, type ProviderModelConfig,
} from '@tzs/llm-providers'

export const providerPlugin = {
  id: 'llm-provider-byok',
  settingsNs: 'llm-provider-byok',
  displayName: 'OpenAI / Anthropic compatible',
  labels: { en: 'OpenAI / Anthropic compatible', zh: 'OpenAI / Anthropic 兼容' },
  providers: ['openai-chat', 'openai-responses', 'anthropic-messages'],
} as const

export interface ProviderPluginContext {
  readonly credentials: CredentialProvider
  readonly env?: NodeJS.ProcessEnv
  readonly stateDir: string
  readonly settings?: unknown
}

type Protocol = (typeof providerPlugin.providers)[number]
interface Endpoint {
  readonly id: string
  readonly protocol: Protocol
  readonly baseUrl: string
  readonly models: readonly ProviderModelConfig[]
}

// A new endpoint must never take over a saved model binding when its original
// bundled provider is disabled. These route IDs remain owned by their plugins.
const reservedIds = new Set<string>([
  ...providerPlugin.providers, 'ollama', 'lm-studio', 'workbuddy', 'workbuddy-global',
  'our-free-model', 'our-free-model-region', 'qoder', 'qodercn', 'trae', 'zcode',
])

function invalid(field: string): never {
  // Never interpolate the supplied value: invalid URLs and input can carry secrets.
  throw new Error('Invalid BYOK provider configuration: ' + field)
}

function object(input: unknown, fields: readonly string[], tag: string): Record<string, unknown> {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) invalid(tag)
  const record = input as Record<string, unknown>
  if (Object.keys(record).some(key => !fields.includes(key))) invalid(tag)
  return record
}

function fieldText(value: unknown, tag: string, max: number): string {
  if (typeof value !== 'string' || value.trim() === '' || value.length > max) invalid(tag)
  return value.trim()
}

function modelConfig(input: unknown): ProviderModelConfig {
  const record = object(input, ['id', 'displayName', 'tools', 'vision', 'reasoning', 'reasoningEfforts', 'defaultReasoningEffort', 'contextWindow', 'maxOutputTokens'], 'models')
  const id = fieldText(record['id'], 'model ID', 200)
  const displayName = record['displayName'] === undefined ? undefined : fieldText(record['displayName'], 'model display name', 120)
  const flags = (key: 'tools' | 'vision' | 'reasoning'): boolean | undefined => {
    const value = record[key]
    if (value !== undefined && typeof value !== 'boolean') invalid(key)
    return value
  }
  const limit = (key: 'contextWindow' | 'maxOutputTokens'): number | undefined => {
    const value = record[key]
    if (value !== undefined && (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0)) invalid(key)
    return value
  }
  const tools = flags('tools'), vision = flags('vision'), reasoning = flags('reasoning')
  type Effort = NonNullable<ProviderModelConfig['defaultReasoningEffort']>
  const isEffort = (value: unknown): value is Effort => value === 'off' || value === 'low' || value === 'medium' || value === 'high'
  const rawEfforts = record['reasoningEfforts']
  if (rawEfforts !== undefined && (!Array.isArray(rawEfforts) || rawEfforts.length === 0
    || rawEfforts.length > 4 || rawEfforts.some(value => !isEffort(value))
    || new Set(rawEfforts).size !== rawEfforts.length || reasoning !== true)) invalid('reasoningEfforts')
  const reasoningEfforts = Array.isArray(rawEfforts) ? rawEfforts.filter(isEffort) : undefined
  const defaultReasoningEffort = record['defaultReasoningEffort']
  if (defaultReasoningEffort !== undefined && (!isEffort(defaultReasoningEffort) || reasoning !== true
    || (defaultReasoningEffort !== 'off' && reasoningEfforts !== undefined && !reasoningEfforts.includes(defaultReasoningEffort)))) invalid('defaultReasoningEffort')
  const contextWindow = limit('contextWindow') ?? 32_768, maxOutputTokens = limit('maxOutputTokens')
  return {
    id, contextWindow,
    ...(displayName === undefined ? {} : { displayName }),
    ...(tools === undefined ? {} : { tools }),
    ...(vision === undefined ? {} : { vision }),
    ...(reasoning === undefined ? {} : { reasoning }),
    ...(reasoningEfforts === undefined ? {} : { reasoningEfforts }),
    ...(defaultReasoningEffort === undefined ? {} : { defaultReasoningEffort }),
    ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
  }
}

export interface ByokProviderSettings {
  readonly endpoints: readonly Endpoint[]
}

export function parseProviderSettings(input: unknown): ByokProviderSettings {
  if (input === undefined) return { endpoints: [] }
  const list = object(input, ['endpoints'], 'endpoints')['endpoints']
  if (list === undefined) return { endpoints: [] }
  if (!Array.isArray(list) || list.length > 32) invalid('endpoints')
  const ids = new Set<string>(reservedIds)
  const endpoints = list.map((value: unknown): Endpoint => {
    const row = object(value, ['id', 'protocol', 'baseUrl', 'models'], 'endpoint')
    const id = fieldText(row['id'], 'provider ID', 48)
    if (!/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(id) || ids.has(id)) invalid('provider ID')
    ids.add(id)
    const protocol = row['protocol']
    if (protocol !== 'openai-chat' && protocol !== 'openai-responses' && protocol !== 'anthropic-messages') invalid('protocol')
    const rawUrl = fieldText(row['baseUrl'], 'Base URL', 2048)
    const url = URL.canParse(rawUrl) ? new URL(rawUrl) : undefined
    if (url === undefined || (url.protocol !== 'http:' && url.protocol !== 'https:')
      || url.username || url.password || url.search || url.hash) invalid('Base URL')
    const rawModels = row['models']
    if (!Array.isArray(rawModels) || rawModels.length === 0 || rawModels.length > 128) invalid('models')
    const models = rawModels.map(modelConfig)
    if (new Set(models.map(model => model.id)).size !== models.length) invalid('duplicate model ID')
    return { id, protocol, baseUrl: url.href.replace(/\/+$/, ''), models }
  })
  return { endpoints }
}

export function endpointCredentialRef(id: string): string {
  if (id.length > 48 || !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(id) || reservedIds.has(id)) invalid('provider ID')
  return 'TZS_BYOK_' + id.toUpperCase().replaceAll('-', '_') + '_API_KEY'
}

export async function createProviderAdapters(context: ProviderPluginContext): Promise<readonly ByokProviderAdapter[]> {
  const { endpoints } = parseProviderSettings(context.settings)
  const { credentials } = context
  const env = context.env ?? process.env
  const [chat, messages, ...custom] = await Promise.all([
    credentials.resolve(credentialRef('OPENAI_API_KEY')),
    credentials.resolve(credentialRef('ANTHROPIC_API_KEY')),
    ...endpoints.map(endpoint => credentials.resolve(credentialRef(endpointCredentialRef(endpoint.id)))),
  ])
  const messagesUrl = env['TZS_MESSAGES_BASE_URL']?.trim()
  const messagesModel = env['TZS_MESSAGES_MODEL']?.trim()
  const configuredContext = Number(env['TZS_MESSAGES_CONTEXT_WINDOW'])
  const messagesContextWindow = Number.isSafeInteger(configuredContext) && configuredContext > 0
    ? configuredContext : 32_768
  return [
    ...(chat === undefined ? [] : [
      createOpenAICompatibleProvider({ id: 'openai-chat', apiKey: chat.value, models: [{ id: 'gpt-4o-mini', tools: true, vision: true }] }),
      createOpenAICompatibleProvider({ id: 'openai-responses', protocol: 'openai-responses', apiKey: chat.value, models: [{ id: 'gpt-4o-mini', tools: true, vision: true }] }),
    ]),
    ...(messages === undefined || !messagesUrl || !messagesModel ? [] : [
      createMessagesProvider({ baseUrl: messagesUrl, apiKey: messages.value,
        models: [{ id: messagesModel, tools: true, vision: true, contextWindow: messagesContextWindow }] }),
    ]),
    ...endpoints.flatMap(({ id, protocol, baseUrl, models }, index) => {
      const key = custom[index]
      if (key === undefined) return []
      const options = { id, displayName: id, baseUrl, models, apiKey: key.value }
      return [protocol === 'anthropic-messages' ? createMessagesProvider(options)
        : createOpenAICompatibleProvider({ ...options, protocol })]
    }),
  ]
}
