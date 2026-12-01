/**
 * Full Channel-Pack Multi-Account Pool (`ChannelPackAccountPool`), background
 * `RefreshScheduler`, per-model `ModelSerialGate`, dead-model 30-day TTL store,
 * isolated permanent-locks store, and self-contained backup export/import.
 *
 * Persistence is split cleanly into 3 atomic files under `$stateDir/channel-pack/`:
 * 1. `state.json` — accounts, disabledModels, gatewayEnabled, providerOrder
 * 2. `permanent-locks.json` — isolated permanent-credit lock map (`channel-pack/permanent-locks/v1`)
 * 3. `dead-models.json` — empirical dead-model ledger with 30-day TTL (`channel-pack/dead-models/v1`)
 *
 * Credential secrets live exclusively in `@tzs/llm` {@link CredentialVault}
 * under `{PREFIX}_ACCOUNT_{ID}` (`QODER`, `QODERCN`, `TRAE`, `ZCODE`).
 *
 * @module @tzs/llm-our-free-model/pool
 */

import { existsSync } from 'node:fs'
import { copyFile, readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { z } from 'zod'
import { writeFileAtomic } from '@tzs/atomic-write'
import { utcNow } from '@tzs/contracts'
import { TzsError } from '@tzs/error'
import { CredentialVault, isEnoent, type StoredCredential } from '@tzs/llm'

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** The four Channel-Pack account providers. */
export const CHANNEL_PACK_PROVIDERS = ['qoder', 'qodercn', 'trae', 'zcode'] as const

/** One of the four Channel-Pack provider identifiers. */
export type ChannelPackProviderId = (typeof CHANNEL_PACK_PROVIDERS)[number]

/** Credential vault key prefix per Channel-Pack provider. */
export const CREDENTIAL_PREFIX_BY_PROVIDER: Readonly<Record<ChannelPackProviderId, string>> = {
  qoder: 'QODER',
  qodercn: 'QODERCN',
  trae: 'TRAE',
  zcode: 'ZCODE',
}

const PROVIDER_BY_PREFIX: Readonly<Record<string, ChannelPackProviderId>> = {
  QODER: 'qoder',
  QODERCN: 'qodercn',
  TRAE: 'trae',
  ZCODE: 'zcode',
}

/** Subdirectory under `stateDir` holding Channel-Pack JSON documents. */
export const CHANNEL_PACK_DIR_NAME = 'channel-pack'

/** File names for the 3 isolated Channel-Pack persistence documents. */
export const STATE_FILE_NAME = 'state.json'
export const PERMANENT_LOCKS_FILE_NAME = 'permanent-locks.json'
export const DEAD_MODELS_FILE_NAME = 'dead-models.json'

/** Schema identifier for `permanent-locks.json`. */
export const PERMANENT_LOCKS_SCHEMA = 'channel-pack/permanent-locks/v1'

/** Schema identifier for `dead-models.json`. */
export const DEAD_MODELS_SCHEMA = 'channel-pack/dead-models/v1'

/** Self-contained backup bundle format identifier and version. */
export const BACKUP_FORMAT = 'channel-pack/backup'
export const BACKUP_VERSION = 1

/** Default fallback rate-limit cooldown for TRAE (1 hour). */
export const TRAE_RATE_LIMIT_FALLBACK_MS = 3_600_000

/** Maximum number of distinct TRAE accounts tried in a single request. */
export const TRAE_MAX_ROTATE = 3

/** Default dead-model TTL before automatic recovery (30 days). */
export const DEAD_MODEL_TTL_MS = 30 * 24 * 60 * 60 * 1_000

/** ZCode `3009` concurrency limit same-account retry maximum. */
export const ZCODE_CONCURRENCY_RETRY_MAX = 2

/** ZCode `3009` linear retry backoff base in milliseconds (`1500 * n`). */
export const ZCODE_CONCURRENCY_RETRY_BASE_MS = 1_500

/** ZCode `1005`/`1113`/fast-empty maximum additional accounts to switch to. */
export const ZCODE_QUOTA_SWITCH_MAX = 2

const UTC_PLUS_8_OFFSET_MS = 8 * 3_600_000
const DAY_MS = 86_400_000
const FILE_MODE = 0o600
const DIR_MODE = 0o700

// ---------------------------------------------------------------------------
// Types & Schemas
// ---------------------------------------------------------------------------

/** Metadata entry for one account in `state.json` (secrets live in CredentialVault). */
export interface ProviderAccountEntry {
  readonly id: string
  readonly provider: ChannelPackProviderId
  /** Key under which secrets are stored in {@link CredentialVault} (`{PREFIX}_ACCOUNT_{ID}`). */
  readonly credentialRef: string
  readonly nickname?: string
  readonly enabled: boolean
  /** Credential expiry timestamp in epoch milliseconds, if known. */
  readonly expiresAt?: number
  /** Whether the credential supports silent token refresh. */
  readonly refreshable?: boolean
  /** Per-model rate-limit reset epoch timestamps (ms). */
  readonly modelRateLimits?: Readonly<Record<string, number>>
  /** Monotonic TRAE check-in device rotation generation. */
  readonly traeCheckinDeviceGeneration?: number
}

/** Map of `provider -> modelId -> true` for user-disabled models. */
export type ModelDisableMap = Readonly<Record<string, Readonly<Record<string, boolean>>>>

/** Map of `provider -> true` for permanent credit locks. */
export type PermanentLockMap = Readonly<Record<string, boolean>>

/** One empirical dead-model record persisted in `dead-models.json`. */
export interface DeadModelRecord {
  readonly at: string
  readonly reason?: string | undefined
}

/** Map of `provider -> modelId -> DeadModelRecord`. */
export type DeadModelLedger = Readonly<Record<string, Readonly<Record<string, DeadModelRecord>>>>

/** Root state persisted in `$stateDir/channel-pack/state.json`. */
export interface ChannelPackState {
  readonly accounts: readonly ProviderAccountEntry[]
  readonly disabledModels: ModelDisableMap
  readonly gatewayEnabled: boolean
  readonly providerOrder: readonly string[]
}

/** Selected account paired with its resolved credential secret payload. */
export interface ResolvedPoolAccount {
  readonly entry: ProviderAccountEntry
  readonly credential: Readonly<Record<string, unknown>>
}

/** Self-contained portable backup bundle for Channel-Pack accounts and vault secrets. */
export interface ChannelPackBackupPayload {
  readonly format: typeof BACKUP_FORMAT
  readonly version: typeof BACKUP_VERSION
  readonly exportedAt: string
  readonly credentials: Readonly<Record<string, Readonly<Record<string, unknown>>>>
  readonly accounts: readonly ProviderAccountEntry[]
  readonly disabledModels: ModelDisableMap
  readonly permanentLocks: PermanentLockMap
  readonly gatewayEnabled: boolean
  readonly providerOrder: readonly string[]
}

/** Result returned by {@link ChannelPackAccountPool.exportBackup}. */
export interface ChannelPackBackupExportResult {
  readonly payload: ChannelPackBackupPayload
  readonly warnings: readonly string[]
}

/** Summary returned by {@link ChannelPackAccountPool.importBackup}. */
export interface ChannelPackBackupImportResult {
  readonly credentialsImported: number
  readonly accountsImported: number
  readonly skipped: readonly string[]
  readonly expiredAccounts: number
  readonly missingCredentials: number
}

/** Domain error raised by {@link ChannelPackAccountPool} operations. */
export class ChannelPackPoolError extends TzsError {
  override readonly code:
    | 'ACCOUNT_NOT_FOUND'
    | 'INVALID_REORDER_SET'
    | 'INVALID_BACKUP_FORMAT'
    | 'QUEUE_ABORTED'

  constructor(
    code: 'ACCOUNT_NOT_FOUND' | 'INVALID_REORDER_SET' | 'INVALID_BACKUP_FORMAT' | 'QUEUE_ABORTED',
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, code, options)
    this.name = 'ChannelPackPoolError'
    this.code = code
  }
}

/** Construction options for {@link ChannelPackAccountPool}. */
export interface ChannelPackAccountPoolOptions {
  /** Base directory under which `channel-pack/{state,permanent-locks,dead-models}.json` are stored. */
  readonly stateDir: string
  /** Credential vault storing `{PREFIX}_ACCOUNT_{ID}` secrets. */
  readonly vault: CredentialVault
  /** Optional clock override for deterministic tests. */
  readonly now?: () => number
  /** Optional dead-model TTL in ms (default 30 days; `0` disables expiry). */
  readonly deadModelTtlMs?: number
  /** Optional listener invoked when a corrupt state file is quarantined to `.corrupt.<ts>`. */
  readonly onCorruption?: (filePath: string, backupPath: string, error: unknown) => void
}

const ChannelPackProviderSchema = z.enum(CHANNEL_PACK_PROVIDERS)

const ProviderAccountEntrySchema = z.object({
  id: z.string().min(1),
  provider: ChannelPackProviderSchema,
  credentialRef: z.string().min(1),
  nickname: z.string().optional(),
  enabled: z.boolean().default(true),
  expiresAt: z.number().finite().optional(),
  refreshable: z.boolean().optional(),
  modelRateLimits: z.record(z.string(), z.number().finite()).optional(),
  traeCheckinDeviceGeneration: z.number().int().positive().optional(),
})

const ChannelPackStateSchema = z.object({
  accounts: z.array(ProviderAccountEntrySchema).default([]),
  disabledModels: z.record(z.string(), z.record(z.string(), z.boolean())).default({}),
  gatewayEnabled: z.boolean().default(true),
  providerOrder: z.array(z.string()).default([]),
})

const PermanentLocksFileSchema = z.object({
  schema: z.string().optional(),
  locks: z.record(z.string(), z.boolean()).default({}),
})

const DeadModelsFileSchema = z.object({
  schema: z.string().optional(),
  providers: z.record(
    z.string(),
    z.record(
      z.string(),
      z.object({
        at: z.string().min(1),
        reason: z.string().optional(),
      }),
    ),
  ).default({}),
})

const BackupPayloadSchema = z.object({
  format: z.literal(BACKUP_FORMAT),
  version: z.literal(BACKUP_VERSION),
  exportedAt: z.string().min(1),
  credentials: z.record(z.string(), z.record(z.string(), z.unknown())),
  accounts: z.array(ProviderAccountEntrySchema),
  disabledModels: z.record(z.string(), z.record(z.string(), z.boolean())),
  permanentLocks: z.record(z.string(), z.boolean()).optional(),
  gatewayEnabled: z.boolean().optional(),
  providerOrder: z.array(z.string()).optional(),
})

// ---------------------------------------------------------------------------
// Pure Helpers (UTC+8 midnight, credential refs, dead-model classifier)
// ---------------------------------------------------------------------------

/**
 * Compute the credential vault key `{PREFIX}_ACCOUNT_{ID}` for a provider account.
 *
 * @param provider - Channel-Pack provider ID.
 * @param accountId - Account identifier.
 * @returns Vault key string (e.g. `'QODER_ACCOUNT_acc1'`).
 */
export function credentialRefForAccount(provider: ChannelPackProviderId, accountId: string): string {
  return `${CREDENTIAL_PREFIX_BY_PROVIDER[provider]}_ACCOUNT_${accountId}`
}

/**
 * Parse a `{PREFIX}_ACCOUNT_{ID}` vault key back into `{ provider, accountId }`,
 * or return `undefined` if it does not match a Channel-Pack account key.
 *
 * @param ref - Vault account identifier.
 * @returns Parsed provider and account ID, or `undefined`.
 */
export function parseChannelCredentialRef(
  ref: string,
): { readonly provider: ChannelPackProviderId; readonly accountId: string } | undefined {
  const match = /^(QODER|QODERCN|TRAE|ZCODE)_ACCOUNT_(.+)$/.exec(ref)
  if (match === null) return undefined
  const prefix = match[1]
  const accountId = match[2]
  if (prefix === undefined || accountId === undefined || accountId === '') return undefined
  const provider = PROVIDER_BY_PREFIX[prefix]
  if (provider === undefined) return undefined
  return { provider, accountId }
}

/**
 * Compute the UTC epoch timestamp of the next UTC+8 midnight (`00:00:00+08:00`),
 * strictly greater than `nowMs`. Used for Qoder `110` daily billing resets and
 * ZCode `1005`/`1113` quota resets.
 *
 * @param nowMs - Current UTC epoch timestamp in ms (defaults to `Date.now()`).
 * @returns Next UTC+8 day-start timestamp in ms.
 */
export function nextUtc8DayStartMs(nowMs: number = Date.now()): number {
  const shifted = nowMs + UTC_PLUS_8_OFFSET_MS
  const msIntoDay = ((shifted % DAY_MS) + DAY_MS) % DAY_MS
  return nowMs + (DAY_MS - msIntoDay)
}

/**
 * Determine whether ALL enabled accounts for a provider are currently rate-limited
 * on `modelId`. Returns the earliest reset timestamp when all are blocked, or
 * `undefined` if at least one enabled account is free (or no accounts exist).
 *
 * @param accounts - Enabled accounts for one provider.
 * @param modelId - Target model identifier.
 * @param nowMs - Current epoch timestamp in ms.
 * @returns Earliest reset timestamp and count, or `undefined`.
 */
export function allAccountsRateLimitedForModel(
  accounts: readonly ProviderAccountEntry[],
  modelId: string,
  nowMs: number = Date.now(),
): { readonly resetAtMs: number; readonly accountCount: number } | undefined {
  if (modelId === '' || accounts.length === 0) return undefined
  let earliest: number | undefined
  for (const account of accounts) {
    const resetAt = account.modelRateLimits?.[modelId]
    if (resetAt === undefined || resetAt <= 0 || nowMs >= resetAt) {
      return undefined
    }
    earliest = earliest === undefined ? resetAt : Math.min(earliest, resetAt)
  }
  return earliest === undefined ? undefined : { resetAtMs: earliest, accountCount: accounts.length }
}

const GONE_PATTERNS: readonly RegExp[] = [
  /model\s+not\s+found/i,
  /(?:unknown|no\s+such|nonexistent)\s+model/i,
  /\bmodel[_\-]not[_\-]found\b(?=\s*(?:[.!;?)}\]'"]|$))/i,
  /\bmodel\s+["'`]?[A-Za-z0-9][A-Za-z0-9._/-]{0,63}["'`]?\s+(?:does\s*not|doesn'?t)\s+exist\b/i,
  /\bmodel\s+["'`]?[A-Za-z0-9][A-Za-z0-9._/-]{0,63}["'`]?\s+not\s+found\b/i,
]

const NOT_GONE_PATTERNS: readonly RegExp[] = [
  /\brate\s*-?\s*limit\b/i,
  /\btoo\s+many\s+requests\b/i,
  /\bquota\b/i,
  /\binsufficient\b/i,
  /\bunauthorized\b|\bforbidden\b|\binvalid\s+(?:token|api\s*key|credential)/i,
  /\b(?:token|session|credential|key|auth)\s+(?:has\s+|is\s+|was\s+)?expired\b/i,
]

const IGNORED_DEAD_MODEL_CODES = new Set([
  'AUTH',
  'QUOTA_EXCEEDED',
  'RATE_LIMIT',
  'MISSING_CREDENTIAL',
  'PERMISSION_DENIED',
])

/**
 * Conservative positive-evidence classifier deciding whether an upstream error
 * proves a model ID no longer exists (and should be recorded in `dead-models.json`).
 * Never triggers on auth, quota, or rate-limit errors.
 *
 * @param error - Thrown error or structured error payload.
 * @returns `true` only when the error unambiguously reports a nonexistent model.
 */
export function isModelGoneError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  const rec = error as { readonly code?: unknown; readonly message?: unknown }
  if (typeof rec.code === 'string' && IGNORED_DEAD_MODEL_CODES.has(rec.code)) {
    return false
  }
  const message = typeof rec.message === 'string' ? rec.message : ''
  if (message === '') return false
  if (NOT_GONE_PATTERNS.some(pattern => pattern.test(message))) {
    return false
  }
  return GONE_PATTERNS.some(pattern => pattern.test(message))
}

function accountCompositeKey(provider: ChannelPackProviderId, accountId: string): string {
  return `${provider}:${accountId}`
}

function matchesAccount(
  entry: ProviderAccountEntry,
  accountId: string,
  provider?: ChannelPackProviderId,
): boolean {
  if (entry.id !== accountId) return false
  return provider === undefined || entry.provider === provider
}

function sanitizeAccountEntry(raw: z.infer<typeof ProviderAccountEntrySchema>): ProviderAccountEntry {
  const cleanLimits: Record<string, number> = {}
  if (raw.modelRateLimits !== undefined) {
    for (const [k, v] of Object.entries(raw.modelRateLimits)) {
      if (k !== '' && Number.isFinite(v) && v > 0) {
        cleanLimits[k] = v
      }
    }
  }
  return {
    id: raw.id,
    provider: raw.provider,
    credentialRef: raw.credentialRef,
    ...(raw.nickname === undefined ? {} : { nickname: raw.nickname }),
    enabled: raw.enabled,
    ...(raw.expiresAt === undefined ? {} : { expiresAt: raw.expiresAt }),
    ...(raw.refreshable === undefined ? {} : { refreshable: raw.refreshable }),
    ...(Object.keys(cleanLimits).length === 0 ? {} : { modelRateLimits: cleanLimits }),
    ...(raw.traeCheckinDeviceGeneration === undefined
      ? {}
      : { traeCheckinDeviceGeneration: raw.traeCheckinDeviceGeneration }),
  }
}

function sanitizeDisabledModels(raw: Readonly<Record<string, Readonly<Record<string, boolean>>>>): Record<string, Record<string, boolean>> {
  const out: Record<string, Record<string, boolean>> = {}
  for (const [provider, models] of Object.entries(raw)) {
    const clean: Record<string, boolean> = {}
    for (const [modelId, disabled] of Object.entries(models)) {
      if (disabled === true) {
        clean[modelId] = true
      }
    }
    if (Object.keys(clean).length > 0) {
      out[provider] = clean
    }
  }
  return out
}

function sanitizePermanentLocks(raw: Readonly<Record<string, boolean>>): Record<string, boolean> {
  const out: Record<string, boolean> = {}
  for (const [provider, locked] of Object.entries(raw)) {
    if (provider !== '' && locked === true) {
      out[provider] = true
    }
  }
  return out
}

// ---------------------------------------------------------------------------
// ChannelPackAccountPool
// ---------------------------------------------------------------------------

/**
 * Multi-account pool for Channel-Pack providers (`qoder`, `qodercn`, `trae`, `zcode`)
 * featuring serialized atomic persistence across 3 isolated files, strict manual
 * priority selection, monotonic-max rate limits, 30-day dead-model pruning,
 * vault bootstrap recovery, and self-contained backup export/import.
 */
export class ChannelPackAccountPool {
  readonly baseDir: string
  readonly statePath: string
  readonly permanentLocksPath: string
  readonly deadModelsPath: string
  readonly vault: CredentialVault

  private readonly now: () => number
  private readonly deadModelTtlMs: number
  private readonly onCorruption: ((filePath: string, backupPath: string, error: unknown) => void) | undefined

  private accounts: ProviderAccountEntry[] = []
  private disabledModels: Record<string, Record<string, boolean>> = {}
  private gatewayEnabledValue = true
  private providerOrderValue: string[] = []
  private permanentLocks: Record<string, boolean> = {}
  private deadModels: Record<string, Record<string, DeadModelRecord>> = {}

  private loaded = false
  private storeChain: Promise<void> = Promise.resolve()
  private lockChain: Promise<void> = Promise.resolve()
  private deadModelChain: Promise<void> = Promise.resolve()

  constructor(options: ChannelPackAccountPoolOptions) {
    this.baseDir = join(resolve(options.stateDir), CHANNEL_PACK_DIR_NAME)
    this.statePath = join(this.baseDir, STATE_FILE_NAME)
    this.permanentLocksPath = join(this.baseDir, PERMANENT_LOCKS_FILE_NAME)
    this.deadModelsPath = join(this.baseDir, DEAD_MODELS_FILE_NAME)
    this.vault = options.vault
    this.now = options.now ?? Date.now
    this.deadModelTtlMs = options.deadModelTtlMs ?? DEAD_MODEL_TTL_MS
    this.onCorruption = options.onCorruption
  }

  /**
   * Load all 3 documents from disk if not already loaded.
   * Safe to call multiple times; subsequent calls are no-ops.
   */
  async load(): Promise<void> {
    if (this.loaded) return
    await this.reloadFromDisk()
  }

  /** Force a fresh read of `state.json`, `permanent-locks.json`, and `dead-models.json`. */
  async reloadFromDisk(): Promise<void> {
    // 1. state.json
    try {
      const raw = await readFile(this.statePath, 'utf8')
      const parsed = ChannelPackStateSchema.safeParse(JSON.parse(raw))
      if (parsed.success) {
        this.accounts = parsed.data.accounts.map(sanitizeAccountEntry)
        this.disabledModels = sanitizeDisabledModels(parsed.data.disabledModels)
        this.gatewayEnabledValue = parsed.data.gatewayEnabled
        this.providerOrderValue = [...new Set(parsed.data.providerOrder.filter(s => s.trim() !== ''))]
      } else {
        await this.quarantineCorruptFile(this.statePath, parsed.error)
        this.accounts = []
        this.disabledModels = {}
        this.gatewayEnabledValue = true
        this.providerOrderValue = []
      }
    } catch (error) {
      if (!isEnoent(error)) {
        // Preserve corrupt state file before falling back to empty defaults so user config is never silently destroyed.
        await this.quarantineCorruptFile(this.statePath, error)
        this.accounts = []
        this.disabledModels = {}
        this.gatewayEnabledValue = true
        this.providerOrderValue = []
      }
    }

    // 2. permanent-locks.json (strictly isolated from state.json)
    try {
      const raw = await readFile(this.permanentLocksPath, 'utf8')
      const parsed = PermanentLocksFileSchema.safeParse(JSON.parse(raw))
      this.permanentLocks = parsed.success ? sanitizePermanentLocks(parsed.data.locks) : {}
    } catch (error) {
      if (!isEnoent(error)) {
        this.permanentLocks = {}
      }
    }

    // 3. dead-models.json (prune expired entries against TTL)
    let prunedAny = false
    try {
      const raw = await readFile(this.deadModelsPath, 'utf8')
      const parsed = DeadModelsFileSchema.safeParse(JSON.parse(raw))
      if (parsed.success) {
        const next: Record<string, Record<string, DeadModelRecord>> = {}
        const currentNow = this.now()
        for (const [provider, bucket] of Object.entries(parsed.data.providers)) {
          const kept: Record<string, DeadModelRecord> = {}
          for (const [modelId, rec] of Object.entries(bucket)) {
            if (this.isDeadRecordExpired(rec, currentNow)) {
              prunedAny = true
              continue
            }
            kept[modelId] = {
              at: rec.at,
              ...(rec.reason === undefined ? {} : { reason: rec.reason }),
            }
          }
          if (Object.keys(kept).length > 0) {
            next[provider] = kept
          }
        }
        this.deadModels = next
      } else {
        this.deadModels = {}
      }
    } catch (error) {
      if (!isEnoent(error)) {
        this.deadModels = {}
      }
    }

    this.loaded = true
    if (prunedAny) {
      await this.queueDeadModelsSave()
    }
  }

  private async quarantineCorruptFile(filePath: string, error: unknown): Promise<void> {
    const backupPath = `${filePath}.corrupt.${String(this.now())}`
    try {
      await copyFile(filePath, backupPath)
    } catch {
      // Best-effort backup; caller still receives corruption callback.
    }
    this.onCorruption?.(filePath, backupPath, error)
  }

  /**
   * Recover account entries from {@link CredentialVault} when `state.json` is
   * absent on disk. Scans vault records matching `{PREFIX}_ACCOUNT_{ID}` for
   * `QODER`, `QODERCN`, `TRAE`, and `ZCODE`, rebuilds `accounts`, and persists
   * `state.json`.
   *
   * @returns Number of accounts recovered from the vault (`0` if `state.json` already exists).
   */
  async bootstrapFromVault(): Promise<number> {
    if (existsSync(this.statePath)) {
      await this.load()
      return 0
    }
    await this.load()
    const vaultRecords = await this.vault.list()
    const existingKeys = new Set(this.accounts.map(a => accountCompositeKey(a.provider, a.id)))
    const recovered: ProviderAccountEntry[] = []

    for (const record of vaultRecords) {
      const parsed = parseChannelCredentialRef(record.accountId)
      if (parsed === undefined) continue
      const key = accountCompositeKey(parsed.provider, parsed.accountId)
      if (existingKeys.has(key)) continue
      existingKeys.add(key)

      const data = record.data
      const expiresAt = typeof data.expiresAt === 'number' && Number.isFinite(data.expiresAt)
        ? data.expiresAt
        : typeof data.expires_at === 'number' && Number.isFinite(data.expires_at)
          ? data.expires_at
          : undefined
      const refreshable = typeof data.refresh_token === 'string' && data.refresh_token.length > 0
        ? true
        : typeof data.refreshable === 'boolean'
          ? data.refreshable
          : undefined
      const nickname = record.label ?? (typeof data.nickname === 'string' ? data.nickname : undefined)

      recovered.push({
        id: parsed.accountId,
        provider: parsed.provider,
        credentialRef: record.accountId,
        ...(nickname === undefined ? {} : { nickname }),
        enabled: true,
        ...(expiresAt === undefined ? {} : { expiresAt }),
        ...(refreshable === undefined ? {} : { refreshable }),
      })
    }

    if (recovered.length > 0) {
      this.accounts = [...this.accounts, ...recovered]
      await this.queueStateSave()
    }
    return recovered.length
  }

  // --- Serialized atomic persistence chains ---

  private queueStateSave(): Promise<void> {
    const next = this.storeChain.then(async () => {
      const snapshot: ChannelPackState = {
        accounts: [...this.accounts],
        disabledModels: this.cloneDisabledModels(),
        gatewayEnabled: this.gatewayEnabledValue,
        providerOrder: [...this.providerOrderValue],
      }
      await writeFileAtomic(
        this.statePath,
        `${JSON.stringify(snapshot, null, 2)}\n`,
        { mode: FILE_MODE, dirMode: DIR_MODE },
      )
    })
    this.storeChain = next.catch(() => {})
    return next
  }

  private queuePermanentLocksSave(): Promise<void> {
    const next = this.lockChain.then(async () => {
      const payload = {
        schema: PERMANENT_LOCKS_SCHEMA,
        locks: { ...this.permanentLocks },
      }
      await writeFileAtomic(
        this.permanentLocksPath,
        `${JSON.stringify(payload, null, 2)}\n`,
        { mode: FILE_MODE, dirMode: DIR_MODE },
      )
    })
    this.lockChain = next.catch(() => {})
    return next
  }

  private queueDeadModelsSave(): Promise<void> {
    const next = this.deadModelChain.then(async () => {
      const payload = {
        schema: DEAD_MODELS_SCHEMA,
        providers: this.cloneDeadModels(),
      }
      await writeFileAtomic(
        this.deadModelsPath,
        `${JSON.stringify(payload, null, 2)}\n`,
        { mode: FILE_MODE, dirMode: DIR_MODE },
      )
    })
    this.deadModelChain = next.catch(() => {})
    return next
  }

  private cloneDisabledModels(): Record<string, Record<string, boolean>> {
    const copy: Record<string, Record<string, boolean>> = {}
    for (const [provider, map] of Object.entries(this.disabledModels)) {
      copy[provider] = { ...map }
    }
    return copy
  }

  private cloneDeadModels(): Record<string, Record<string, DeadModelRecord>> {
    const copy: Record<string, Record<string, DeadModelRecord>> = {}
    for (const [provider, bucket] of Object.entries(this.deadModels)) {
      copy[provider] = { ...bucket }
    }
    return copy
  }

  private isDeadRecordExpired(record: DeadModelRecord, nowMs: number): boolean {
    if (this.deadModelTtlMs <= 0) return false
    const atMs = Date.parse(record.at)
    return !Number.isFinite(atMs) || nowMs - atMs > this.deadModelTtlMs
  }

  // --- Account CRUD & Ordering ---

  /**
   * Add a new account entry (and optionally save its secret payload into
   * {@link CredentialVault} under `{PREFIX}_ACCOUNT_{ID}`).
   *
   * @param input - Account metadata and optional credential secret data.
   * @returns Persisted {@link ProviderAccountEntry}.
   */
  async addAccount(input: {
    readonly id: string
    readonly provider: ChannelPackProviderId
    readonly nickname?: string
    readonly enabled?: boolean
    readonly expiresAt?: number
    readonly refreshable?: boolean
    readonly credential?: Readonly<Record<string, unknown>>
  }): Promise<ProviderAccountEntry> {
    await this.load()
    const credentialRef = credentialRefForAccount(input.provider, input.id)
    if (input.credential !== undefined) {
      await this.vault.save(
        {
          accountId: credentialRef,
          provider: input.provider,
          ...(input.nickname === undefined ? {} : { label: input.nickname }),
          data: input.credential,
        },
        { allowResurrect: true },
      )
    }
    const entry: ProviderAccountEntry = {
      id: input.id,
      provider: input.provider,
      credentialRef,
      ...(input.nickname === undefined ? {} : { nickname: input.nickname }),
      enabled: input.enabled ?? true,
      ...(input.expiresAt === undefined ? {} : { expiresAt: input.expiresAt }),
      ...(input.refreshable === undefined ? {} : { refreshable: input.refreshable }),
    }
    const withoutDup = this.accounts.filter(
      a => !(a.id === input.id && a.provider === input.provider),
    )
    this.accounts = [...withoutDup, entry]
    await this.queueStateSave()
    return entry
  }

  /**
   * Update mutable metadata fields on an existing account.
   *
   * @param accountId - Account identifier.
   * @param patch - Fields to update.
   * @param provider - Optional provider scope when multiple providers share an account ID.
   * @throws {ChannelPackPoolError} `ACCOUNT_NOT_FOUND` if unknown.
   */
  async updateAccount(
    accountId: string,
    patch: Partial<Pick<ProviderAccountEntry, 'nickname' | 'enabled' | 'expiresAt' | 'refreshable'>>,
    provider?: ChannelPackProviderId,
  ): Promise<ProviderAccountEntry> {
    await this.load()
    const idx = this.accounts.findIndex(a => matchesAccount(a, accountId, provider))
    if (idx === -1) {
      throw new ChannelPackPoolError('ACCOUNT_NOT_FOUND', `Account "${accountId}" was not found in pool`)
    }
    const existing = this.accounts[idx]!
    const updated: ProviderAccountEntry = {
      ...existing,
      ...(patch.nickname === undefined ? {} : { nickname: patch.nickname }),
      ...(patch.enabled === undefined ? {} : { enabled: patch.enabled }),
      ...(patch.expiresAt === undefined ? {} : { expiresAt: patch.expiresAt }),
      ...(patch.refreshable === undefined ? {} : { refreshable: patch.refreshable }),
    }
    const next = [...this.accounts]
    next[idx] = updated
    this.accounts = next
    await this.queueStateSave()
    return updated
  }

  /**
   * Update the stored secret payload for an existing account in {@link CredentialVault}
   * and optionally update its `expiresAt` timestamp in `state.json`.
   *
   * @param accountId - Account identifier.
   * @param credential - Fresh credential payload.
   * @param expiresAt - Optional updated expiry timestamp in epoch ms.
   * @param provider - Optional provider scope when multiple providers share an account ID.
   */
  async saveAccountCredential(
    accountId: string,
    credential: Readonly<Record<string, unknown>>,
    expiresAt?: number,
    provider?: ChannelPackProviderId,
  ): Promise<void> {
    await this.load()
    const entry = this.accounts.find(a => matchesAccount(a, accountId, provider))
    if (entry === undefined) {
      throw new ChannelPackPoolError('ACCOUNT_NOT_FOUND', `Account "${accountId}" was not found in pool`)
    }
    await this.vault.save(
      {
        accountId: entry.credentialRef,
        provider: entry.provider,
        ...(entry.nickname === undefined ? {} : { label: entry.nickname }),
        data: credential,
      },
      { allowResurrect: true },
    )
    if (expiresAt !== undefined) {
      await this.updateAccount(accountId, { expiresAt }, entry.provider)
    }
  }

  /**
   * Remove an account from `state.json` and delete its vault credential.
   * Re-reads authoritative in-memory accounts after async vault removal so
   * concurrent `addAccount` calls are never lost.
   *
   * @param accountId - Account identifier to remove.
   * @param provider - Optional provider scope when multiple providers share an account ID.
   * @returns `true` if the account existed and was removed.
   */
  async removeAccount(accountId: string, provider?: ChannelPackProviderId): Promise<boolean> {
    await this.load()
    const existing = this.accounts.find(a => matchesAccount(a, accountId, provider))
    if (existing === undefined) return false
    await this.vault.delete(existing.credentialRef, { tombstone: false }).catch(() => false)
    this.accounts = this.accounts.filter(
      a => !(a.id === existing.id && a.provider === existing.provider),
    )
    await this.queueStateSave()
    return true
  }

  /**
   * Reorder accounts for a single provider in-place without disturbing the
   * positions of any other provider's accounts. The resulting order is the
   * exact priority order honored by {@link getAvailableAccount}.
   *
   * @param provider - Target provider ID.
   * @param orderedIds - Permutation containing every account ID currently belonging to `provider`.
   * @throws {ChannelPackPoolError} `INVALID_REORDER_SET` when `orderedIds` is not an exact permutation.
   */
  async reorderAccounts(provider: ChannelPackProviderId, orderedIds: readonly string[]): Promise<void> {
    await this.load()
    const indices: number[] = []
    const currentIds: string[] = []
    this.accounts.forEach((entry, idx) => {
      if (entry.provider === provider) {
        indices.push(idx)
        currentIds.push(entry.id)
      }
    })

    const expected = new Set(currentIds)
    const got = new Set(orderedIds)
    const isExactPermutation = orderedIds.length === currentIds.length
      && got.size === orderedIds.length
      && orderedIds.every(id => expected.has(id))
    if (!isExactPermutation) {
      throw new ChannelPackPoolError(
        'INVALID_REORDER_SET',
        `Account list for "${provider}" changed; expected ${String(currentIds.length)} IDs but received ${String(orderedIds.length)}`,
      )
    }

    const byKey = new Map(this.accounts.map(a => [accountCompositeKey(a.provider, a.id), a]))
    const next = [...this.accounts]
    indices.forEach((slotIdx, pos) => {
      const id = orderedIds[pos]
      const target = id === undefined ? undefined : byKey.get(accountCompositeKey(provider, id))
      if (target !== undefined) {
        next[slotIdx] = target
      }
    })
    this.accounts = next
    await this.queueStateSave()
  }

  /** Look up one account entry by ID and optional provider (including disabled accounts). */
  findAccount(accountId: string, provider?: ChannelPackProviderId): ProviderAccountEntry | undefined {
    return this.accounts.find(a => matchesAccount(a, accountId, provider))
  }

  /** List all accounts across all providers in storage order (including disabled). */
  listAllAccounts(): readonly ProviderAccountEntry[] {
    return [...this.accounts]
  }

  /** List all accounts for a single provider in priority order (including disabled). */
  listAccountsByProvider(provider: ChannelPackProviderId): readonly ProviderAccountEntry[] {
    return this.accounts.filter(a => a.provider === provider)
  }

  /**
   * Resolve the secret credential payload for a specific account ID regardless
   * of its `enabled` flag (used by proactive refresh, check-in, and diagnostics).
   *
   * @param accountId - Account identifier.
   * @param provider - Optional provider scope when multiple providers share an account ID.
   * @returns Stored credential payload, or `undefined` when absent.
   */
  async resolveCredentialForAccount(
    accountId: string,
    provider?: ChannelPackProviderId,
  ): Promise<Readonly<Record<string, unknown>> | undefined> {
    await this.load()
    const entry = this.accounts.find(a => matchesAccount(a, accountId, provider))
    if (entry === undefined) return undefined
    const stored = await this.vault.get(entry.credentialRef)
    return stored?.data
  }

  /**
   * Select the highest-priority available account for `(provider, modelId)`
   * strictly honoring the user's manual {@link reorderAccounts} priority order:
   * 1. Belongs to `provider` and has `enabled === true`.
   * 2. Not present in `excludedIds`.
   * 3. Not currently rate-limited on `modelId` (`modelRateLimits[modelId] > now`).
   * 4. Has a resolvable credential in {@link CredentialVault}.
   *
   * @param provider - Target Channel-Pack provider ID.
   * @param modelId - Model ID being invoked (empty string skips rate-limit filtering).
   * @param excludedIds - Optional set of account IDs already attempted in this turn.
   * @returns Selected account + credential payload, or `null` when none available.
   */
  async getAvailableAccount(
    provider: ChannelPackProviderId,
    modelId: string,
    excludedIds?: ReadonlySet<string>,
  ): Promise<ResolvedPoolAccount | null> {
    await this.load()
    const currentNow = this.now()
    const candidates = this.accounts.filter((entry) => {
      if (entry.provider !== provider || !entry.enabled) return false
      if (excludedIds !== undefined && excludedIds.has(entry.id)) return false
      if (modelId === '') return true
      const resetAt = entry.modelRateLimits?.[modelId]
      return resetAt === undefined || resetAt <= 0 || currentNow >= resetAt
    })

    for (const entry of candidates) {
      let stored: StoredCredential | undefined
      try {
        stored = await this.vault.get(entry.credentialRef)
      } catch {
        continue
      }
      if (stored === undefined) continue
      return { entry, credential: stored.data }
    }
    return null
  }

  // --- Monotonic-Max Rate Limits ---

  /**
   * Record a per-model rate-limit reset timestamp for `accountId` using
   * **monotonic-max** semantics: never overwrites a longer active cooldown with
   * a shorter fallback cooldown, and ignores non-finite timestamps.
   *
   * @param accountId - Account identifier.
   * @param modelId - Rate-limited model ID.
   * @param resetAtMs - UTC epoch timestamp (ms) when the rate limit expires.
   * @returns `true` if the rate limit was updated and persisted, `false` if skipped.
   */
  async markModelRateLimited(
    accountId: string,
    modelId: string,
    resetAtMs: number,
    provider?: ChannelPackProviderId,
  ): Promise<boolean> {
    await this.load()
    if (modelId === '' || !Number.isFinite(resetAtMs) || resetAtMs <= 0) {
      return false
    }
    const idx = this.accounts.findIndex(a => matchesAccount(a, accountId, provider))
    if (idx === -1) return false

    const existing = this.accounts[idx]!
    const current = existing.modelRateLimits?.[modelId]
    if (current !== undefined && Number.isFinite(current) && current >= resetAtMs) {
      return false
    }

    const updated: ProviderAccountEntry = {
      ...existing,
      modelRateLimits: {
        ...existing.modelRateLimits,
        [modelId]: resetAtMs,
      },
    }
    const next = [...this.accounts]
    next[idx] = updated
    this.accounts = next
    await this.queueStateSave()
    return true
  }

  /**
   * Clear rate-limit entries for one account (all models or a specific subset).
   *
   * @param accountId - Account identifier.
   * @param modelIds - Optional subset of model IDs to clear; omit to clear all.
   * @param provider - Optional provider scope when multiple providers share an account ID.
   * @returns Number of rate-limit entries removed.
   */
  async clearModelRateLimits(
    accountId: string,
    modelIds?: readonly string[],
    provider?: ChannelPackProviderId,
  ): Promise<number> {
    await this.load()
    const idx = this.accounts.findIndex(a => matchesAccount(a, accountId, provider))
    if (idx === -1) return 0
    const existing = this.accounts[idx]!
    if (existing.modelRateLimits === undefined) return 0

    const limits: Record<string, number> = { ...existing.modelRateLimits }
    const targets = modelIds ?? Object.keys(limits)
    let removed = 0
    for (const modelId of targets) {
      if (Object.hasOwn(limits, modelId)) {
        Reflect.deleteProperty(limits, modelId)
        removed += 1
      }
    }
    if (removed === 0) return 0

    const next = [...this.accounts]
    const { modelRateLimits: _old, ...rest } = existing
    next[idx] = Object.keys(limits).length === 0
      ? rest
      : { ...rest, modelRateLimits: limits }
    this.accounts = next
    await this.queueStateSave()
    return removed
  }

  /**
   * Sweep and remove all expired rate-limit markers (`now >= resetAtMs`) across
   * every account, persisting `state.json` only if at least one marker was swept.
   *
   * @returns Total count of expired markers removed.
   */
  async sweepExpiredRateLimits(): Promise<number> {
    await this.load()
    const currentNow = this.now()
    let swept = 0
    const next = this.accounts.map((entry) => {
      if (entry.modelRateLimits === undefined) return entry
      const kept: Record<string, number> = {}
      let entryChanged = false
      for (const [modelId, resetAtMs] of Object.entries(entry.modelRateLimits)) {
        if (resetAtMs > 0 && currentNow >= resetAtMs) {
          swept += 1
          entryChanged = true
        } else {
          kept[modelId] = resetAtMs
        }
      }
      if (!entryChanged) return entry
      const { modelRateLimits: _old, ...rest } = entry
      return Object.keys(kept).length === 0 ? rest : { ...rest, modelRateLimits: kept }
    })
    if (swept > 0) {
      this.accounts = next
      await this.queueStateSave()
    }
    return swept
  }

  // --- Model Disable Map, Gateway Flag, Provider Order ---

  /** Return the set of disabled model IDs for `provider`. */
  disabledModelsFor(provider: string): ReadonlySet<string> {
    const map = this.disabledModels[provider]
    if (map === undefined) return new Set()
    return new Set(Object.keys(map).filter(id => map[id] === true))
  }

  /** Toggle a model's disabled flag and persist `state.json`. */
  async setModelDisabled(provider: string, modelId: string, disabled: boolean): Promise<void> {
    await this.load()
    const perProvider: Record<string, boolean> = { ...(this.disabledModels[provider] ?? {}) }
    if (disabled) {
      perProvider[modelId] = true
    } else {
      Reflect.deleteProperty(perProvider, modelId)
    }
    if (Object.keys(perProvider).length === 0) {
      Reflect.deleteProperty(this.disabledModels, provider)
    } else {
      this.disabledModels[provider] = perProvider
    }
    await this.queueStateSave()
  }

  /** Whether the local OpenAI-compatible gateway flag is enabled (defaults to `true`). */
  gatewayEnabled(): boolean {
    return this.gatewayEnabledValue
  }

  /** Toggle the local gateway enabled flag and persist `state.json`. */
  async setGatewayEnabled(enabled: boolean): Promise<void> {
    await this.load()
    if (this.gatewayEnabledValue === enabled) return
    this.gatewayEnabledValue = enabled
    await this.queueStateSave()
  }

  /** Return the custom provider display order. */
  providerOrder(): readonly string[] {
    return [...this.providerOrderValue]
  }

  /** Persist a custom provider display order in `state.json`. */
  async setProviderOrder(order: readonly string[]): Promise<void> {
    await this.load()
    this.providerOrderValue = [...new Set(order.filter(s => s.trim() !== ''))]
    await this.queueStateSave()
  }

  // --- Isolated Permanent Locks (`permanent-locks.json`) ---

  /** Check whether permanent credit usage is locked for `provider`. */
  permanentLocked(provider: string): boolean {
    return this.permanentLocks[provider] === true
  }

  /** List all providers currently locked in `permanent-locks.json`. */
  listPermanentLocked(): readonly string[] {
    return Object.keys(this.permanentLocks).filter(p => this.permanentLocks[p] === true).sort()
  }

  /** Return a defensive snapshot of the permanent-lock map. */
  permanentLocksSnapshot(): PermanentLockMap {
    return { ...this.permanentLocks }
  }

  /**
   * Set or clear a provider's permanent-credit lock in the isolated
   * `permanent-locks.json` document. Never writes to `state.json`.
   *
   * @param provider - Provider identifier.
   * @param locked - `true` to lock permanent credits, `false` to unlock.
   */
  async setPermanentLocked(provider: string, locked: boolean): Promise<void> {
    await this.load()
    if (provider === '') return
    if (locked) {
      this.permanentLocks[provider] = true
    } else {
      Reflect.deleteProperty(this.permanentLocks, provider)
    }
    await this.queuePermanentLocksSave()
  }

  // --- Empirical Dead-Model Store (`dead-models.json`, 30-day TTL) ---

  /**
   * Record an empirically dead model in `dead-models.json`.
   *
   * @param provider - Provider ID.
   * @param modelId - Model ID confirmed missing/deleted upstream.
   * @param reason - Optional English diagnostic message.
   * @returns `true` if newly recorded, `false` if already recorded and unexpired.
   */
  async recordDeadModel(provider: string, modelId: string, reason?: string): Promise<boolean> {
    await this.load()
    if (provider === '' || modelId === '') return false
    const currentNow = this.now()
    const bucket = this.deadModels[provider] ?? (this.deadModels[provider] = {})
    const existing = bucket[modelId]
    if (existing !== undefined && !this.isDeadRecordExpired(existing, currentNow)) {
      return false
    }
    bucket[modelId] = {
      at: utcNow(this.now),
      ...(reason === undefined ? {} : { reason }),
    }
    await this.queueDeadModelsSave()
    return true
  }

  /**
   * Return currently active (unexpired) dead model IDs for `provider`.
   * Automatically ignores entries older than the configured 30-day TTL.
   *
   * @param provider - Provider ID.
   * @returns Readonly set of dead model IDs.
   */
  deadModelIdsFor(provider: string): ReadonlySet<string> {
    const bucket = this.deadModels[provider]
    if (bucket === undefined) return new Set()
    const currentNow = this.now()
    const active = new Set<string>()
    for (const [modelId, rec] of Object.entries(bucket)) {
      if (!this.isDeadRecordExpired(rec, currentNow)) {
        active.add(modelId)
      }
    }
    return active
  }

  /**
   * Prune expired dead-model entries (older than TTL) from memory and disk.
   *
   * @returns Count of pruned dead-model records.
   */
  async pruneExpiredDeadModels(): Promise<number> {
    await this.load()
    const currentNow = this.now()
    let pruned = 0
    for (const [provider, bucket] of Object.entries(this.deadModels)) {
      for (const [modelId, rec] of Object.entries(bucket)) {
        if (this.isDeadRecordExpired(rec, currentNow)) {
          Reflect.deleteProperty(bucket, modelId)
          pruned += 1
        }
      }
      if (Object.keys(bucket).length === 0) {
        Reflect.deleteProperty(this.deadModels, provider)
      }
    }
    if (pruned > 0) {
      await this.queueDeadModelsSave()
    }
    return pruned
  }

  /**
   * Manually clear dead-model records for one model or an entire provider.
   *
   * @param provider - Provider ID.
   * @param modelId - Optional specific model ID; omit to clear all for `provider`.
   * @returns Number of dead-model records cleared.
   */
  async clearDeadModels(provider: string, modelId?: string): Promise<number> {
    await this.load()
    const bucket = this.deadModels[provider]
    if (bucket === undefined) return 0
    let removed = 0
    if (modelId === undefined) {
      removed = Object.keys(bucket).length
      Reflect.deleteProperty(this.deadModels, provider)
    } else if (Object.hasOwn(bucket, modelId)) {
      Reflect.deleteProperty(bucket, modelId)
      removed = 1
      if (Object.keys(bucket).length === 0) {
        Reflect.deleteProperty(this.deadModels, provider)
      }
    }
    if (removed > 0) {
      await this.queueDeadModelsSave()
    }
    return removed
  }

  // --- Snapshot & Self-Contained Backup Export / Import ---

  /** Return a defensive snapshot of `state.json` fields. */
  getStateSnapshot(): ChannelPackState {
    return {
      accounts: [...this.accounts],
      disabledModels: this.cloneDisabledModels(),
      gatewayEnabled: this.gatewayEnabledValue,
      providerOrder: [...this.providerOrderValue],
    }
  }

  /**
   * Export a self-contained portable backup (`format: 'channel-pack/backup'`)
   * containing all account entries, vault credentials, disabled models,
   * permanent locks, gateway toggle, and provider display order.
   *
   * @returns Backup payload plus any non-fatal warnings for missing credentials.
   */
  async exportBackup(): Promise<ChannelPackBackupExportResult> {
    await this.load()
    const credentials: Record<string, Readonly<Record<string, unknown>>> = {}
    const warnings: string[] = []

    for (const entry of this.accounts) {
      try {
        const stored = await this.vault.get(entry.credentialRef)
        if (stored === undefined) {
          warnings.push(`Account "${entry.id}" has no credential stored in vault`)
        } else {
          credentials[entry.credentialRef] = { ...stored.data }
        }
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error)
        warnings.push(`Account "${entry.id}" credential could not be read: ${detail}`)
      }
    }

    const payload: ChannelPackBackupPayload = {
      format: BACKUP_FORMAT,
      version: BACKUP_VERSION,
      exportedAt: utcNow(this.now),
      credentials,
      accounts: [...this.accounts],
      disabledModels: this.cloneDisabledModels(),
      permanentLocks: this.permanentLocksSnapshot(),
      gatewayEnabled: this.gatewayEnabledValue,
      providerOrder: [...this.providerOrderValue],
    }

    return { payload, warnings }
  }

  /**
   * Import a self-contained `channel-pack/backup` bundle (object or JSON string),
   * restoring credentials into {@link CredentialVault}, pool state into `state.json`,
   * and permanent locks into `permanent-locks.json`.
   *
   * @param raw - Backup payload object or JSON string.
   * @returns Import summary counts.
   * @throws {ChannelPackPoolError} `INVALID_BACKUP_FORMAT` when validation fails.
   */
  async importBackup(raw: unknown): Promise<ChannelPackBackupImportResult> {
    await this.load()
    let parsedInput: unknown = raw
    if (typeof raw === 'string') {
      try {
        parsedInput = JSON.parse(raw)
      } catch (error) {
        throw new ChannelPackPoolError(
          'INVALID_BACKUP_FORMAT',
          'Channel-Pack backup JSON could not be parsed',
          { cause: error },
        )
      }
    }

    const validated = BackupPayloadSchema.safeParse(parsedInput)
    if (!validated.success) {
      throw new ChannelPackPoolError(
        'INVALID_BACKUP_FORMAT',
        `Invalid Channel-Pack backup payload (expected format "${BACKUP_FORMAT}" version ${String(BACKUP_VERSION)})`,
      )
    }

    const payload = validated.data
    const skipped: string[] = []
    let credentialsImported = 0

    for (const [refName, data] of Object.entries(payload.credentials)) {
      const parsedRef = parseChannelCredentialRef(refName)
      const provider = parsedRef?.provider ?? 'channel-pack'
      try {
        await this.vault.save(
          { accountId: refName, provider, data },
          { allowResurrect: true },
        )
        credentialsImported += 1
      } catch {
        skipped.push(refName)
      }
    }

    this.accounts = payload.accounts.map(sanitizeAccountEntry)
    this.disabledModels = sanitizeDisabledModels(payload.disabledModels)
    if (payload.gatewayEnabled !== undefined) {
      this.gatewayEnabledValue = payload.gatewayEnabled
    }
    if (payload.providerOrder !== undefined) {
      this.providerOrderValue = [...new Set(payload.providerOrder.filter(s => s.trim() !== ''))]
    }
    await this.queueStateSave()

    if (payload.permanentLocks !== undefined) {
      this.permanentLocks = sanitizePermanentLocks(payload.permanentLocks)
      await this.queuePermanentLocksSave()
    }

    const currentNow = this.now()
    const skippedSet = new Set(skipped)
    const expiredAccounts = this.accounts.filter(
      a => a.expiresAt !== undefined && Number.isFinite(a.expiresAt) && a.expiresAt <= currentNow,
    ).length
    const missingCredentials = this.accounts.filter(
      a => !Object.hasOwn(payload.credentials, a.credentialRef) || skippedSet.has(a.credentialRef),
    ).length

    return {
      credentialsImported,
      accountsImported: this.accounts.length,
      skipped,
      expiredAccounts,
      missingCredentials,
    }
  }
}

export {
  ModelSerialGate,
  ZCODE_MODEL_GAP_MS,
  type ModelSerialGateOptions,
} from './serial-gate.ts'
export {
  DEFAULT_REFRESH_INTERVAL_MS,
  REFRESH_EXPIRY_LEAD_MS,
  RefreshScheduler,
  type AccountRefreshOutcome,
  type RefreshAllSummary,
  type RefreshSchedulerOptions,
} from './refresh-scheduler.ts'
