/** The @tzs/llm-providers Wave 1 entry point. */
export const VERSION = '0.0.0'

export type {
  ProviderHealthState,
  ProviderCapabilityRequirements,
} from '@tzs/contracts'

export {
  createOpenAICompatibleProvider, createMessagesProvider, isContentChunk,
  type ByokProviderAdapter, type ProviderModel, type ProviderModelConfig,
  type ProviderOptions, type OpenAIProviderOptions, type MessagesProviderOptions, type OllamaProviderOptions,
} from './adapter.ts'
export { createOllamaProvider, createLmStudioProvider } from './local.ts'
export { ProviderError } from './errors.ts'
