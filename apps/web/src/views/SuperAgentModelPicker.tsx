// 复用形态: F2 | 来源: packages/client/ui-model-selection/src/client/ModelSelect.tsx
import { useSyncExternalStore } from 'react'
import type { ModelCatalogModel, ModelSelection } from '../../../../packages/api/session-controller/src/types.ts'
import { ModelSelectControl } from '../../../../packages/client/ui-model-selection/src/client/ModelSelect.tsx'
import type { ModelCatalogDirectory, ModelCatalogState } from '../../../../packages/client/ui-model-selection/src/client/catalog.ts'
import type { ModelDirectoryState } from '../../../../packages/client/ui-model-selection/src/client/directory.ts'
import { en, zh as zhModel } from '../../../../packages/client/ui-model-selection/src/client/locales.ts'
import type {} from '../../../../packages/client/ui-model-selection/src/client/service.ts'
import type { LlmCatalogModel, LlmDefaultSelection } from '../api/host-client.ts'

const EMPTY_CATALOG: ModelCatalogState = { value: null, status: 'loading', error: null }

export function selectionOf(binding: LlmDefaultSelection | null): ModelSelection | null {
  if (binding === null || !binding.provider || !binding.modelId) return null
  return { provider: binding.provider, model: binding.modelId,
    ...binding.reasoningEffort === undefined ? {} : { reasoningEffort: binding.reasoningEffort } }
}

export function bindingOf(selection: ModelSelection): LlmDefaultSelection {
  return { provider: selection.provider, modelId: selection.model,
    ...selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort } }
}

export function hasModel(catalog: ModelCatalogState, selection: ModelSelection | null): boolean {
  return selection !== null && (catalog.value?.groups.some(group => group.id === selection.provider
    && group.models.some(model => model.id === selection.model)) ?? false)
}

export function useSharedModelCatalog(directory: ModelCatalogDirectory | undefined): ModelCatalogState {
  const read = () => directory?.store.getSnapshot() ?? EMPTY_CATALOG
  return useSyncExternalStore(fn => directory?.store.subscribe(fn) ?? (() => {}), read, read)
}

/** Compatibility for the static AppShell, where no Host boot graph is available. */
export function staticShellModelCatalog(models: readonly LlmCatalogModel[]): ModelCatalogState {
  const groups = new Map<string, { id: string; name: string; models: ModelCatalogModel[] }>()
  for (const item of models) {
    const group = groups.get(item.provider) ?? { id: item.provider, name: item.providerName ?? item.provider, models: [] }
    group.models.push({
      id: item.id, name: item.displayName ?? item.id,
      ...item.description === undefined ? {} : { description: item.description },
      ...item.reasoning?.supported !== true ? {} : { reasoning: {
        efforts: item.reasoning.efforts.map(id => ({ id, name: id })),
        ...item.reasoning.defaultEffort === undefined ? {} : { defaultEffort: item.reasoning.defaultEffort },
      } },
    })
    groups.set(item.provider, group)
  }
  return { status: 'ready', error: null, value: {
    default: { provider: '', model: '' },
    groups: [...groups.values()], failures: [], routableProviders: [...groups.keys()],
  } }
}

/** The actual Direct Chat control with a separate SuperAgent selection and writer. */
export function SuperAgentModelPicker({ catalog, current, zh, locked, testId, ariaLabel, onSelect, reload, refresh, follow }: {
  readonly catalog: ModelCatalogState
  readonly current: ModelSelection | null
  readonly zh: boolean
  readonly locked: boolean
  readonly testId: string
  readonly ariaLabel: string
  readonly onSelect: (next: ModelSelection) => void
  readonly reload: () => void
  readonly refresh?: () => void
  readonly follow?: { readonly active: boolean; readonly label: string; readonly onSelect: () => void }
}) {
  const dict = zh ? zhModel : en
  const state: ModelDirectoryState = {
    current, groups: catalog.value?.groups ?? [], failures: catalog.value?.failures ?? [],
    status: catalog.status, error: catalog.error, pending: null,
    routable: catalog.status !== 'ready' || current === null ? null : hasModel(catalog, current),
  }
  const emptyLabel = zh ? '暂无可用模型。请在插件管理启用或配置模型插件。'
    : 'No models available. Enable or configure a model plugin in Plugin Management.'
  return <ModelSelectControl available locked={locked} state={state} load={reload}
    testId={testId} ariaLabel={ariaLabel} emptyLabel={emptyLabel}
    {...follow === undefined ? {} : { follow }}
    {...refresh === undefined ? {} : { refresh }}
    {...current === null ? {} : { unavailableLabel: current.provider + ' · ' + current.model + (zh ? '（不可用）' : ' (unavailable)') }}
    select={next => { onSelect(next); return Promise.resolve({ ok: true, value: undefined }) }}
    resolveText={value => typeof value === 'string' ? value : (zh ? value['zh-hans'] ?? value.en : value.en)}
    t={(key, args) => (key === 'retry' ? dict['action.reload'] : key in dict ? dict[key as keyof typeof dict] : key).replace(/\{([^}]+)\}/g, (token, name: string) => {
      const value = (args as Record<string, unknown> | undefined)?.[name]
      return typeof value === 'string' || typeof value === 'number' ? String(value) : token
    })}
  />
}
