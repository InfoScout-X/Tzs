/** Shared projection of the live LLM registry into the browser model catalog. */

import { RemoteError } from '@tzs/typert-protocol'
import { credentialRef } from '@tzs/credentials'
import type {} from '@tzs/settings'
import type { LlmModelInfo } from '@tzs/llm'
import type { Context } from '@tzs/cordis'
import type {
  ModelCatalog,
  ModelCatalogModel,
  ModelReasoning,
  ModelSelection,
} from './types.ts'

/** Build the model catalog from a Host's configured default and live registry. */
export function buildModelCatalog(
  ctx: Context,
  defaultSelection: ModelSelection = ctx.agentDefaultModel.currentSelection(),
): Promise<ModelCatalog> {
  return buildModelCatalogForRegistry(ctx.llm, defaultSelection)
}

/**
 * Build the browser model catalog without requiring a Session.
 * @param llm - Live LLM registry used by the model-call owner.
 * @param defaultSelection - deployment default used before a Session selects a model.
 * @param options - Desktop can use the same visible snapshot as its REST catalog.
 * @returns successful non-empty provider groups and isolated provider failures.
 */
export async function buildModelCatalogForRegistry(
  llm: Context['llm'],
  defaultSelection: ModelSelection,
  options?: { readonly registrySnapshot?: boolean },
): Promise<ModelCatalog> {
  const providers = llm.listProviders()
  if (options?.registrySnapshot === true) {
    const byProvider = new Map<string, ModelCatalogModel[]>()
    for (const model of llm.listModels()) {
      const published = model.origin === 'external' ? llm.getPublishedModelInfo(model.provider, model.id) : undefined
      const reasoning: ModelReasoning | undefined = published?.reasoning
        ?? (model.reasoning.supported && model.reasoning.efforts.length > 0 ? {
          efforts: model.reasoning.efforts.map(effort => ({ id: effort, name: effort })),
          defaultEffort: model.reasoning.defaultEffort,
        } : undefined)
      const entry: ModelCatalogModel = {
        id: model.id,
        name: published?.name ?? (model.displayName || model.id),
        ...(published?.description === undefined ? {} : { description: published.description }),
        ...(published?.badge === undefined ? {} : { badge: published.badge }),
        ...(reasoning === undefined ? {} : { reasoning }),
      }
      const group = byProvider.get(model.provider)
      if (group === undefined) byProvider.set(model.provider, [entry])
      else group.push(entry)
    }
    const groups = providers.flatMap(provider => {
      const models = byProvider.get(provider.id)
      return models === undefined ? [] : [{ id: provider.id, name: provider.name, models }]
    })
    return { default: { ...defaultSelection }, routableProviders: groups.map(group => group.id), groups, failures: [] }
  }
  const catalog = await Promise.all(providers.map(async (provider) => {
    try {
      const models = await llm.listModels(provider.id)
      const entries = await Promise.all(models.map(async (model) => {
        const resolved = await llm.resolveModelInfo(provider.id, model.id)
        const reasoning: ModelReasoning | undefined = resolved.reasoning === undefined
          ? undefined
          : {
            efforts: resolved.reasoning.efforts.map(effort => ({
              id: effort.id,
              name: effort.name,
              ...(effort.description === undefined ? {} : { description: effort.description }),
            })),
            ...(resolved.reasoning.defaultEffort === undefined
              ? {}
              : { defaultEffort: resolved.reasoning.defaultEffort }),
          }
        return {
          id: model.id,
          name: model.name,
          ...(model.description === undefined ? {} : { description: model.description }),
          ...(reasoning === undefined ? {} : { reasoning }),
          ...(model.badge === undefined ? {} : { badge: model.badge }),
        }
      }))
      return {
        kind: 'group' as const,
        group: { id: provider.id, name: provider.name, models: entries },
      }
    } catch (error) {
      return {
        kind: 'failure' as const,
        failure: {
          id: provider.id,
          name: provider.name,
          message: error instanceof Error ? error.message : String(error),
        },
      }
    }
  }))
  const groups = catalog.flatMap(item => item.kind === 'group' ? [item.group] : [])
    .filter(group => group.models.length > 0)
  return {
    default: { ...defaultSelection },
    routableProviders: groups.map(group => group.id),
    groups,
    failures: catalog.flatMap(item => item.kind === 'failure' ? [item.failure] : []),
  }
}

/**
 * Check a GUI selection against the current available provider catalog.
 * @param ctx - Host LLM registry.
 * @param selection - stored or explicitly requested selection.
 * @returns whether the exact model is currently advertised as available.
 */
export async function modelAvailable(ctx: Context, selection: ModelSelection): Promise<boolean> {
  if (!ctx.llm.listProviders().some(provider => provider.id === selection.provider)) return false
  let models: readonly LlmModelInfo[]
  try { models = await ctx.llm.listModels(selection.provider) }
  catch (error) {
    throw new RemoteError('session/model-unavailable',
      error instanceof Error ? error.message : String(error),
      { provider: selection.provider, model: selection.model })
  }
  return models.some(model => model.id === selection.model)
}

/**
 * Check configured provider API-key references independently of model availability.
 * @param ctx - Host registry, settings, and credential services.
 * @returns whether any API-key provider has a configured credential.
 */
export async function hasProviderApiKey(ctx: Context): Promise<boolean> {
  const settings = ctx.get('settings')
  const credentials = ctx.get('credentials')
  if (settings === undefined || credentials === undefined) {
    throw new RemoteError('session/provider-credentials-unavailable', 'provider credentials are unavailable', {})
  }
  const namespaces = settings.describe({ redactSecrets: true })
  for (const provider of ctx.llm.listConfigurableProviders()) {
    if (provider.provider === 'deepseek-account') continue
    let profile = namespaces.find(namespace => namespace.ns === provider.settingsNs)?.value
    for (const key of provider.settingsPath) {
      profile = typeof profile === 'object' && profile !== null ? Reflect.get(profile, key) : undefined
    }
    if (typeof profile !== 'object' || profile === null) continue
    const ref: unknown = Reflect.get(profile, 'apiKeyEnv')
    if (typeof ref === 'string' && ref.length > 0
      && (await credentials.describe(credentialRef(ref))).configured) return true
  }
  return false
}
