// 复用形态: F2 | 来源: packages/orchestration/contracts/src/v03-ports.ts:6
import type {
  MemoryConsolidationResult, MemoryHit, Page, PagedSessionIndexEntry, PagedSessionMessage, PagedSessionPage, ProviderHealthState,
  RollbackOutcome, TurnCheckpointManifest,
} from '@tzs/contracts'
import { byokProtocols, type ByokProtocol } from '../../../../packages/client/ui-settings-models/src/client/wave2-protocols.ts'
import type { DirectSessionDetail, TzsHostClient } from './host-client.ts'

export type Checkpoint = Omit<TurnCheckpointManifest, 'entries'> & {
  readonly entries: readonly (TurnCheckpointManifest['entries'][number] & { readonly diff?: string })[]
}

export interface ModelRoute { readonly providerId: string; readonly modelId: string }
export interface FailoverSettings {
  readonly autoFailoverEnabled: boolean
  readonly failoverChain: readonly ModelRoute[]
  readonly health: readonly ProviderHealthState[]
}
export interface DiscoveredModel {
  readonly id: string
  readonly displayName?: string
  readonly contextWindow?: number
  readonly realServingCeiling?: number
  readonly tools?: boolean
  readonly vision?: boolean
  readonly capabilities?: { readonly vision?: boolean }
}
export interface ByokProvider {
  readonly id: string
  readonly protocol: ByokProtocol
  readonly baseUrl: string
  readonly models?: readonly DiscoveredModel[]
}
export interface MemoryEntryView {
  readonly id: string
  readonly scope: string
  readonly excerpt: string
  readonly pinned: boolean
  readonly decayScore: number
  readonly status: string
  readonly version: number
  readonly consolidatedInto?: string | null
}
export interface MemoryOperationView {
  readonly id: string
  readonly memoryId: string
  readonly version: number
  readonly opType: string
  readonly at: string
  readonly snapshot?: MemoryEntryView
  readonly sources?: readonly MemoryEntryView[]
  readonly target?: MemoryEntryView
  readonly consolidatedEntryId?: string
}
export interface MemoryEntries {
  readonly items: readonly MemoryEntryView[]
  readonly history?: readonly { readonly operation: MemoryOperationView; readonly snapshot: MemoryEntryView;
    readonly changes: readonly { readonly field: string; readonly before: unknown; readonly after: unknown }[] }[]
  readonly nextCursor?: string | null
}
export interface MemoryStats {
  readonly active: number
  readonly archived: number
  readonly operations?: number
}
export interface ChatFailure {
  readonly code?: string
  readonly manualCandidates: readonly ModelRoute[]
}

function object(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? value as Record<string, unknown> : {}
}

export function chatFailure(value: unknown): ChatFailure {
  const top = object(value)
  const nested = object(top.error)
  const failure = object(top.failure ?? nested.failure)
  const details = object(top.details ?? nested.details ?? failure.details)
  const code = top.code ?? nested.code ?? failure.code
  const raw = top.manualCandidates ?? nested.manualCandidates ?? failure.manualCandidates ?? details.manualCandidates
  const candidates = Array.isArray(raw) ? raw.flatMap((item: unknown): ModelRoute[] => {
    const candidate = object(item)
    const provider = candidate.providerId ?? candidate.provider
    return typeof provider === 'string' && provider.length > 0 && typeof candidate.modelId === 'string' && candidate.modelId.length > 0
      ? [{ providerId: provider, modelId: candidate.modelId }] : []
  }) : []
  return { ...(typeof code === 'string' ? { code } : {}), manualCandidates: candidates }
}

export function conflictPaths(value: unknown): string[] {
  const raw = object(value)
  const error = object(raw.error)
  const conflicts = raw.conflicts ?? object(raw.details).conflicts ?? raw.paths
    ?? error.conflicts ?? object(error.details).conflicts
  if (!Array.isArray(conflicts)) return []
  return conflicts.flatMap((entry: unknown) => {
    const path = typeof entry === 'string' ? entry : object(entry).path
    return typeof path === 'string' && path.length > 0 ? [path] : []
  })
}

const sessionPath = (id: string) => `/api/v1/sessions/${encodeURIComponent(id)}`
const failoverPath = '/api/v1/llm/failover'
interface FailoverWire {
  readonly autoFailoverEnabled: boolean
  readonly failoverChain: readonly { readonly provider: string; readonly modelId: string }[]
}
const fromFailover = (wire: FailoverWire) => ({
  autoFailoverEnabled: wire.autoFailoverEnabled,
  failoverChain: wire.failoverChain.map(({ provider, modelId }) => ({ providerId: provider, modelId })),
})
const memoryPath = '/api/v1/memory/'

export class Wave2HostApi {
  constructor(private readonly client: TzsHostClient) {}

  async failover(signal?: AbortSignal): Promise<FailoverSettings> {
    const [settings, health] = await Promise.all([
      this.client.get<FailoverWire>(failoverPath, signal),
      this.providerHealth(signal),
    ])
    return { ...fromFailover(settings), health }
  }
  async providerHealth(signal?: AbortSignal): Promise<readonly ProviderHealthState[]> {
    const result = await this.client.get<{ readonly providers: readonly ProviderHealthState[] }>('/api/v1/llm/health', signal)
    return result.providers
  }
  async saveFailover(settings: Pick<FailoverSettings, 'autoFailoverEnabled' | 'failoverChain'>): Promise<Pick<FailoverSettings, 'autoFailoverEnabled' | 'failoverChain'>> {
    const wire = await this.client.put<FailoverWire>(failoverPath, {
      autoFailoverEnabled: settings.autoFailoverEnabled,
      failoverChain: settings.failoverChain.map(({ providerId, modelId }) => ({ provider: providerId, modelId })),
    })
    return fromFailover(wire)
  }
  async saveProvider(provider: ByokProvider & { readonly apiKey?: string }): Promise<void> {
    const protocol = byokProtocols.find(item => item.id === provider.protocol)
    if (protocol === undefined) throw new Error('Unknown provider protocol')
    const keyRef = 'TZS_BYOK_' + provider.id.toUpperCase().replaceAll('-', '_')
    const baseURL = provider.protocol === 'ollama' ? new URL('v1', provider.baseUrl.replace(/\/?$/u, '/')).href : provider.baseUrl
    const ns = 'llm-pi-ai'
    const config = await this.client.rpc<{ readonly writable: boolean; readonly namespaces: readonly { readonly ns: string; readonly revision: number; readonly value: unknown }[] }>('settings/describe', {})
    const current = config.namespaces.find(item => item.ns === ns)
    if (!config.writable || current === undefined) throw new Error('Provider settings are unavailable')
    const settings = object(current.value)
    const prior = object(object(settings.providers)[provider.id])
    const existing = Array.isArray(prior.models) ? prior.models.map(object) : []
    const models = new Map(existing.flatMap(model => typeof model.id === 'string' ? [[model.id, model] as const] : []))
    for (const model of provider.models ?? []) {
      const vision = model.vision ?? model.capabilities?.vision
      models.set(model.id, {
        ...models.get(model.id), id: model.id,
        ...(model.displayName === undefined ? {} : { name: model.displayName }),
        ...(model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow }),
        ...(vision === undefined ? {} : { input: vision ? ['text', 'image'] : ['text'] }),
      })
    }
    const profile = {
      ...prior, api: protocol.wire, baseURL,
      ...(provider.apiKey === undefined ? {} : { apiKeyEnv: keyRef }),
      models: [...models.values()],
    }
    await this.client.rpc('settings/mutate', {
      ns,
      ops: [{ op: 'set', path: ['providers', provider.id], value: profile }],
      expectedRevision: current.revision,
    })
    if (provider.apiKey !== undefined) await this.client.rpc('credentials/set', { ref: keyRef, value: provider.apiKey })
  }
  async discoverProvider(provider: 'ollama' | 'lm-studio'): Promise<{ readonly models: readonly DiscoveredModel[] }> {
    const result = await this.client.post<{ readonly models?: readonly DiscoveredModel[] } | readonly DiscoveredModel[]>('/api/v1/llm/local/probe', { provider })
    if (Array.isArray(result)) return { models: result }
    return { models: (result as { readonly models?: readonly DiscoveredModel[] }).models ?? [] }
  }
  selectDefault(route: ModelRoute): Promise<unknown> {
    return this.client.put('/api/v1/llm/defaults', { provider: route.providerId, modelId: route.modelId })
  }
  selectSession(sessionId: string, route: ModelRoute): Promise<DirectSessionDetail> {
    return this.client.patch(sessionPath(sessionId), { provider: route.providerId, modelId: route.modelId })
  }

  checkpoints(sessionId: string, signal?: AbortSignal): Promise<{ readonly items: readonly Checkpoint[] }> {
    return this.client.get(`${sessionPath(sessionId)}/checkpoints`, signal)
  }
  rollbackCheckpoint(sessionId: string, targetTurnSeq: number, files?: readonly string[], force = false): Promise<RollbackOutcome> {
    return this.client.post(`${sessionPath(sessionId)}/checkpoints/rollback`, {
      turnSeq: targetTurnSeq, ...(files === undefined ? {} : { files }), ...(force ? { force: true } : {}),
    })
  }
  redoCheckpoint(sessionId: string, checkpointId: string): Promise<RollbackOutcome> {
    return this.client.post(`${sessionPath(sessionId)}/checkpoints/redo`, { checkpointId })
  }

  memoryEntries(scope: string, signal?: AbortSignal, memoryId?: string, cursor?: string, query?: string): Promise<MemoryEntries> {
    return this.client.get(`${memoryPath}entries?${new URLSearchParams({ scope, limit: '25', ...(memoryId === undefined ? {} : { memoryId }), ...(cursor === undefined ? {} : { cursor }), ...(query === undefined ? {} : { q: query }) })}`, signal)
  }
  searchMemory(scope: string, query: string, includeArchived: boolean, signal?: AbortSignal, cursor?: string): Promise<Page<MemoryHit>> {
    const params = new URLSearchParams({ scope, q: query, limit: '25' })
    if (includeArchived) params.set('includeArchived', 'true')
    if (cursor !== undefined) params.set('cursor', cursor)
    return this.client.get(`${memoryPath}search?${params}`, signal)
  }
  memoryStats(scope: string, signal?: AbortSignal): Promise<MemoryStats> {
    return this.client.get(`${memoryPath}stats?${new URLSearchParams({ scope })}`, signal)
  }
  pinMemory(scope: string, memoryId: string, pinned: boolean): Promise<unknown> {
    return this.client.post(`${memoryPath}pin`, { scope, memoryId, pinned })
  }
  archiveMemory(scope: string, memoryId: string): Promise<unknown> {
    return this.client.post(`${memoryPath}archive`, { scope, memoryId })
  }
  consolidateMemory(scope: string): Promise<readonly MemoryConsolidationResult[]> {
    return this.client.post(`${memoryPath}consolidate`, { scope })
  }
  rollbackMemory(scope: string, operation: { readonly memoryId: string; readonly targetVersion?: number }): Promise<unknown> {
    return this.client.post(`${memoryPath}rollback`, { scope, ...operation })
  }

  async sessionIndex(sessionId: string, cursor?: string, signal?: AbortSignal): Promise<Extract<PagedSessionPage, { kind: 'index' }>> {
    const query = new URLSearchParams({ limit: '100' })
    if (cursor !== undefined) query.set('cursor', cursor)
    const page = await this.client.get<PagedSessionPage>(`${sessionPath(sessionId)}/index?${query}`, signal)
    if (page.kind !== 'index' || !Array.isArray(page.items)) throw new Error('Invalid session index')
    return page
  }
  async sessionFragment(sessionId: string, seq: PagedSessionIndexEntry['seq'], signal: AbortSignal): Promise<PagedSessionMessage | undefined> {
    return (await this.sessionFragments(sessionId, [seq], signal))[0]
  }
  async sessionFragments(sessionId: string, seqs: readonly number[], signal: AbortSignal): Promise<readonly PagedSessionMessage[]> {
    if (seqs.length === 0) return []
    if (seqs.length > 20) throw new RangeError('Expected up to 20 fragment sequences')
    const query = new URLSearchParams({ seqs: seqs.join(','), limit: String(seqs.length) })
    const items: PagedSessionMessage[] = []
    const wanted = new Set(seqs)
    do {
      signal.throwIfAborted()
      const page = await this.client.get<PagedSessionPage>(`${sessionPath(sessionId)}/pages?${query}`, signal)
      if (page.kind !== 'full' || !Array.isArray(page.items)) throw new Error('Invalid session fragment')
      for (const item of page.items) if (wanted.delete(item.seq)) items.push(item)
      if (page.nextCursor === null || wanted.size === 0) return items
      if (Number(page.nextCursor) <= Number(query.get('cursor') ?? -1) || page.items.length === 0) throw new Error('Invalid session fragment cursor')
      query.set('cursor', page.nextCursor)
    } while (true)
  }
  continueSession(sessionId: string, continuationAt: { readonly seq: number; readonly parentSeq?: number; readonly path: readonly number[] }): Promise<{ readonly sessionId: string }> {
    return this.client.rpc('session/fork', { request: { sessionId, atSeq: continuationAt.seq } })
  }
}
