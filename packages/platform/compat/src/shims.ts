/**
 * Explicit degraded shims for DSH services stripped from Tzs (`07 §2`, `12 R8`).
 *
 * Every shim declares its exact degradation semantics and never contacts DeepSeek
 * cloud endpoints or fakes silent success for unavailable capabilities.
 * @module @tzs/compat/shims
 */

import { ApiError } from '@tzs/contracts'
import type { StrippedDshServiceName } from './baseline.ts'

/** Canonical operator-facing reason when a plugin invokes the stripped DeepSeek marketplace. */
export const MARKETPLACE_STRIPPED_REASON =
  'DeepSeek official marketplace is stripped in Tzs; configure a Tzs index instead' as const

/** Declarative descriptor shared by every stripped-service shim. */
export interface ShimDescriptor {
  /** Stripped DSH service name this shim stands in for. */
  readonly service: StrippedDshServiceName
  /** Whether the shim represents a degraded/unavailable capability. */
  readonly degraded: boolean
  /** Local implementation or shim identifier. */
  readonly source: string
  /** English explanation of the shim behavior. */
  readonly reason: string
  /** Always `null`; stripped-service shims never contact remote cloud endpoints. */
  readonly remoteEndpoint: null
}

/** Stored local credential record managed by {@link LocalCredentialsShim}. */
export interface LocalCredentialRecord {
  readonly providerId: string
  readonly secret: string
  readonly label?: string
  readonly updatedAt: string
}

/** Pluggable local persistence backend (e.g. OS keychain adapter or in-memory store). */
export interface LocalCredentialStore {
  get(providerId: string): LocalCredentialRecord | null | Promise<LocalCredentialRecord | null>
  set(record: LocalCredentialRecord): void | Promise<void>
  delete(providerId: string): boolean | Promise<boolean>
  listProviderIds(): readonly string[] | Promise<readonly string[]>
}

/** Status snapshot returned by {@link LocalCredentialsShim.getAccountStatus}. */
export interface LocalCredentialsStatus {
  readonly authenticated: boolean
  readonly degraded: false
  readonly source: 'local-credentials'
  readonly remoteEndpoint: null
  readonly providerCount: number
}

/** Options for {@link LocalCredentialsShim}. */
export interface LocalCredentialsShimOptions {
  /** Custom keychain/store implementation; defaults to an in-memory map. */
  readonly store?: LocalCredentialStore
  /** Optional clock for deterministic timestamps in tests. */
  readonly now?: () => Date
}

class InMemoryCredentialStore implements LocalCredentialStore {
  private readonly records = new Map<string, LocalCredentialRecord>()

  get(providerId: string): LocalCredentialRecord | null {
    return this.records.get(providerId) ?? null
  }

  set(record: LocalCredentialRecord): void {
    this.records.set(record.providerId, record)
  }

  delete(providerId: string): boolean {
    return this.records.delete(providerId)
  }

  listProviderIds(): readonly string[] {
    return [...this.records.keys()].sort()
  }
}

/**
 * Local credentials replacement for the stripped `deepseekAccount` service (`07 §2`, `12 R8`).
 *
 * Resolves credentials strictly from a local in-memory or OS keychain store, explicitly
 * marks `degraded: false, source: 'local-credentials'`, and never contacts DeepSeek cloud endpoints.
 */
export class LocalCredentialsShim {
  readonly service = 'deepseekAccount' as const
  readonly degraded = false as const
  readonly source = 'local-credentials' as const
  readonly remoteEndpoint = null

  private readonly store: LocalCredentialStore
  private readonly now: () => Date

  constructor(options: LocalCredentialsShimOptions = {}) {
    this.store = options.store ?? new InMemoryCredentialStore()
    this.now = options.now ?? (() => new Date())
  }

  /**
   * Look up a locally stored credential by provider identifier.
   * @param providerId - local provider key (e.g. `openai`, `deepseek-api`, `local-ollama`).
   * @returns the stored credential record, or `null` if absent.
   */
  async getCredential(providerId: string): Promise<LocalCredentialRecord | null> {
    const key = providerId.trim()
    if (key === '') return null
    return await this.store.get(key)
  }

  /**
   * Save or update a local credential without touching any remote account service.
   * @param providerId - non-empty local provider identifier.
   * @param secret - credential secret value.
   * @param label - optional display label (never the secret itself).
   */
  async setCredential(providerId: string, secret: string, label?: string): Promise<void> {
    const key = providerId.trim()
    if (key === '') {
      throw new ApiError('invalid-params', 'Provider identifier must not be empty', { field: 'providerId' })
    }
    if (secret.trim() === '') {
      throw new ApiError('invalid-params', 'Credential secret must not be empty', { field: 'secret' })
    }
    const record: LocalCredentialRecord = {
      providerId: key,
      secret,
      updatedAt: this.now().toISOString(),
      ...(label === undefined ? {} : { label }),
    }
    await this.store.set(record)
  }

  /**
   * Remove a locally stored credential.
   * @param providerId - local provider identifier.
   * @returns `true` if a credential existed and was removed.
   */
  async deleteCredential(providerId: string): Promise<boolean> {
    const key = providerId.trim()
    if (key === '') return false
    return await this.store.delete(key)
  }

  /**
   * Check whether a local credential exists for a provider without returning the secret.
   * @param providerId - local provider identifier.
   * @returns `true` when a local credential is present.
   */
  async hasCredential(providerId: string): Promise<boolean> {
    return (await this.getCredential(providerId)) !== null
  }

  /**
   * List configured local provider identifiers (secrets are never exposed).
   * @returns sorted provider identifiers.
   */
  async listProviders(): Promise<readonly string[]> {
    return await this.store.listProviderIds()
  }

  /**
   * Report local credential availability in place of remote DeepSeek account status.
   * @returns explicit local-credentials status metadata with `remoteEndpoint: null`.
   */
  async getAccountStatus(): Promise<LocalCredentialsStatus> {
    const providers = await this.listProviders()
    return {
      authenticated: providers.length > 0,
      degraded: false,
      source: 'local-credentials',
      remoteEndpoint: null,
      providerCount: providers.length,
    }
  }

  /**
   * Describe this shim's provenance and local-only contract.
   * @returns immutable shim descriptor.
   */
  describe(): ShimDescriptor {
    return {
      service: this.service,
      degraded: this.degraded,
      source: this.source,
      reason: 'Replaced stripped deepseekAccount with local credentials storage; no remote account endpoint is used',
      remoteEndpoint: null,
    }
  }
}

/** Explicit unavailability payload returned by {@link MarketplaceShim.checkAvailability}. */
export interface MarketplaceUnavailableResult {
  readonly available: false
  readonly code: 'unavailable'
  readonly reason: typeof MARKETPLACE_STRIPPED_REASON
  readonly degraded: true
  readonly remoteEndpoint: null
}

/**
 * Explicit unavailable shim for the stripped `deepseekMarketplace` service (`07 §2`, `07 §3`, `12 R8`).
 *
 * Never fakes success and never reaches DeepSeek marketplace servers: status inspection
 * returns an explicit `{ available: false, code: 'unavailable', reason }` payload, and
 * active marketplace operations throw `ApiError('compat-preflight-failed', ...)`.
 */
export class MarketplaceShim {
  readonly service = 'deepseekMarketplace' as const
  readonly degraded = true as const
  readonly source = 'stripped-marketplace-shim' as const
  readonly remoteEndpoint = null

  /**
   * Inspect marketplace availability without throwing.
   * @returns explicit unavailable status explaining that the official marketplace is stripped.
   */
  checkAvailability(): MarketplaceUnavailableResult {
    return {
      available: false,
      code: 'unavailable',
      reason: MARKETPLACE_STRIPPED_REASON,
      degraded: true,
      remoteEndpoint: null,
    }
  }

  /**
   * Reject marketplace search requests explicitly instead of returning a fake empty list.
   * @param _query - ignored search query.
   * @throws ApiError with code `compat-preflight-failed` (422).
   */
  search(_query: string): never {
    throw new ApiError('compat-preflight-failed', MARKETPLACE_STRIPPED_REASON, {
      service: this.service,
      code: 'unavailable',
      degraded: true,
    })
  }

  /**
   * Reject marketplace package resolution explicitly instead of silently returning `null`.
   * @param _packageName - ignored package name.
   * @throws ApiError with code `compat-preflight-failed` (422).
   */
  resolvePackage(_packageName: string): never {
    throw new ApiError('compat-preflight-failed', MARKETPLACE_STRIPPED_REASON, {
      service: this.service,
      code: 'unavailable',
      degraded: true,
    })
  }

  /**
   * Reject marketplace index fetches explicitly.
   * @throws ApiError with code `compat-preflight-failed` (422).
   */
  fetchIndex(): never {
    throw new ApiError('compat-preflight-failed', MARKETPLACE_STRIPPED_REASON, {
      service: this.service,
      code: 'unavailable',
      degraded: true,
    })
  }

  /**
   * Describe this shim's explicit degradation semantics.
   * @returns immutable shim descriptor.
   */
  describe(): ShimDescriptor {
    return {
      service: this.service,
      degraded: this.degraded,
      source: this.source,
      reason: MARKETPLACE_STRIPPED_REASON,
      remoteEndpoint: null,
    }
  }
}

/** Local telemetry event accepted by {@link LocalTelemetryShim}. */
export interface LocalTelemetryEvent {
  readonly name: string
  readonly at: string
  readonly attributes?: Readonly<Record<string, string | number | boolean>>
}

/** Outcome of recording a telemetry event through {@link LocalTelemetryShim}. */
export interface LocalTelemetryRecordResult {
  readonly recorded: boolean
  readonly degraded: true
  readonly remoteEndpoint: null
  readonly reason?: string
}

/** Local sink callback invoked when local telemetry is explicitly enabled. */
export type LocalTelemetrySink = (event: LocalTelemetryEvent) => void

/** Options for {@link LocalTelemetryShim}. */
export interface LocalTelemetryShimOptions {
  /** Whether local telemetry capture is enabled; defaults to `false` (`§2.1 #3`, `10 §5`). */
  readonly enabled?: boolean
  /** Optional local-only sink callback; never used for remote OTEL export. */
  readonly sink?: LocalTelemetrySink
  /** Maximum in-memory events retained when enabled; defaults to 500. */
  readonly maxBufferedEvents?: number
  /** Optional clock for deterministic timestamps in tests. */
  readonly now?: () => Date
}

/**
 * Local-only replacement for the stripped `productTelemetryOtel` service (`§2.1 #3`, `07 §2`, `10 §5`, `12 R8`).
 *
 * Disabled by default; when explicitly enabled, writes solely to a local in-memory buffer
 * and optional local sink callback, and always declares `remoteEndpoint: null`.
 */
export class LocalTelemetryShim {
  readonly service = 'productTelemetryOtel' as const
  readonly degraded = true as const
  readonly source = 'local-telemetry' as const
  readonly remoteEndpoint = null

  private enabled: boolean
  private readonly sink: LocalTelemetrySink | undefined
  private readonly maxBufferedEvents: number
  private readonly now: () => Date
  private readonly buffer: LocalTelemetryEvent[] = []

  constructor(options: LocalTelemetryShimOptions = {}) {
    this.enabled = options.enabled ?? false
    this.sink = options.sink
    this.maxBufferedEvents = options.maxBufferedEvents ?? 500
    this.now = options.now ?? (() => new Date())
  }

  /** Whether local-only telemetry capture is currently enabled. */
  isEnabled(): boolean {
    return this.enabled
  }

  /**
   * Toggle local-only telemetry capture. Enabling still never configures any remote endpoint.
   * @param enabled - `true` to capture locally, `false` to disable.
   */
  setEnabled(enabled: boolean): void {
    this.enabled = enabled
  }

  /**
   * Record a telemetry event locally if enabled, or drop it explicitly when disabled.
   * @param name - event name.
   * @param attributes - optional primitive attributes (must never include secrets).
   * @returns explicit record result indicating local-only handling and `remoteEndpoint: null`.
   */
  record(
    name: string,
    attributes?: Readonly<Record<string, string | number | boolean>>,
  ): LocalTelemetryRecordResult {
    if (!this.enabled) {
      return {
        recorded: false,
        degraded: true,
        remoteEndpoint: null,
        reason: 'Product telemetry is disabled by default in Tzs',
      }
    }
    const event: LocalTelemetryEvent = {
      name,
      at: this.now().toISOString(),
      ...(attributes === undefined ? {} : { attributes }),
    }
    if (this.buffer.length >= this.maxBufferedEvents) {
      this.buffer.shift()
    }
    this.buffer.push(event)
    this.sink?.(event)
    return {
      recorded: true,
      degraded: true,
      remoteEndpoint: null,
    }
  }

  /**
   * Return a shallow copy of locally buffered telemetry events.
   * @returns buffered events captured while enabled.
   */
  getEvents(): readonly LocalTelemetryEvent[] {
    return [...this.buffer]
  }

  /**
   * Clear the local event buffer. Never performs network I/O.
   * @returns count of cleared events and `remoteEndpoint: null`.
   */
  flush(): { readonly cleared: number; readonly remoteEndpoint: null } {
    const cleared = this.buffer.length
    this.buffer.length = 0
    return { cleared, remoteEndpoint: null }
  }

  /**
   * Describe this shim's local-only degraded semantics.
   * @returns immutable shim descriptor.
   */
  describe(): ShimDescriptor {
    return {
      service: this.service,
      degraded: this.degraded,
      source: this.source,
      reason: this.enabled
        ? 'Product OTEL remote telemetry is stripped in Tzs; recording locally only with no remote endpoint'
        : 'Product OTEL remote telemetry is stripped and disabled by default in Tzs',
      remoteEndpoint: null,
    }
  }
}

/** Collection of all explicit shims for stripped DSH services. */
export interface StrippedServiceShims {
  readonly deepseekAccount: LocalCredentialsShim
  readonly deepseekMarketplace: MarketplaceShim
  readonly productTelemetryOtel: LocalTelemetryShim
}

/**
 * Instantiate the default set of explicit shims for all stripped DSH services.
 * @param options - optional per-shim configuration.
 * @returns keyed shim instances for `deepseekAccount`, `deepseekMarketplace`, and `productTelemetryOtel`.
 */
export function createStrippedServiceShims(options?: {
  readonly credentials?: LocalCredentialsShimOptions
  readonly telemetry?: LocalTelemetryShimOptions
}): StrippedServiceShims {
  return {
    deepseekAccount: new LocalCredentialsShim(options?.credentials),
    deepseekMarketplace: new MarketplaceShim(),
    productTelemetryOtel: new LocalTelemetryShim(options?.telemetry),
  }
}
