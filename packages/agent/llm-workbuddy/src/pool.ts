/**
 * Full WorkBuddy Account Pool: `0o600` credential vault (`@tzs/llm`), atomic
 * runtime probe store (`withFileLock` + `writeFileAtomic`), CN/EN `6004` reset
 * timestamp healing, exact 8-step deterministic ranking, session-affinity
 * pinning, serial 25K-token probing, and redacted diagnostics.
 *
 * Ported from `dsh-connect-workbuddy` (v5.18.2, MIT, Copyright (c) 2026 LaoDing).
 * @module @tzs/llm-workbuddy/pool
 */

import { createHash } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { z } from 'zod'
import { withFileLock, writeFileAtomic } from '@tzs/atomic-write'
import {
  BoundedMap,
  CredentialVault,
  redactCredentialDiagnostics,
  type CredentialVaultBackup,
  type ImportBackupResult,
  type LlmPoolStatusSummary,
} from '@tzs/llm'
import { redactSecrets } from '@tzs/outbound-guard'
import { providerIdForRegion, type WorkBuddyRegion } from './catalog.ts'

/** Default CN chat gateway base URL. */
export const CN_CHAT_BASE = 'https://copilot.tencent.com'

/** Default CN billing and OAuth base URL. */
export const CN_BILLING_BASE = 'https://www.codebuddy.cn'

/** Default Global gateway and OAuth base URL. */
export const GLOBAL_BASE = 'https://www.workbuddy.ai'

/** Vault subdirectory name under `stateDir`. */
export const WORKBUDDY_VAULT_DIRNAME = 'workbuddy-vault'

/** Runtime probe store filename prefix under `stateDir`. */
export const WORKBUDDY_POOL_STORE_PREFIX = '.workbuddy-pool'

/** Default probe payload size in tokens (sized against the measured 20k-30k throttle). */
export const DEFAULT_PROBE_INPUT_TOKENS = 25_000

/** Valid user-selectable probe input sizes in tokens. */
export const PROBE_INPUT_TOKEN_CHOICES: readonly number[] = [
  10_000,
  20_000,
  30_000,
  50_000,
  100_000,
]

/** Leading system message sent on every connectivity probe (required by Global gateway). */
export const PROBE_SYSTEM_PROMPT = 'You are a connectivity check. Reply with a single word.'

/** Output token cap for connectivity probes. */
export const PROBE_MAX_TOKENS = 1

/** Inter-account serial probe gap in milliseconds. */
export const POOL_BATCH_GAP_MS = 400

/** Fallback cooldown (30 minutes) when upstream states no reset timestamp. */
export const POOL_UNKNOWN_COOLDOWN_MS = 30 * 60_000

/** Short cooldown (2 minutes) for model-scoped busy throttling (code 14003). */
export const MODEL_BUSY_COOLDOWN_MS = 2 * 60_000

/** In-memory credit snapshot cache TTL (10 minutes). */
export const CREDITS_CACHE_TTL_MS = 10 * 60_000

/** Window (3 days) defining credits considered "expiring soon". */
export const EXPIRING_SOON_WINDOW_MS = 3 * 24 * 60 * 60_000

const STORE_FORMAT_VERSION = 1
const CREDENTIAL_FILE_MODE = 0o600
const VAULT_DIR_MODE = 0o700
const CHARS_PER_TOKEN = 4.5
const FILLER_LINE = 'The quick brown fox jumps over the lazy dog. '
const PROBE_MESSAGE_LIMIT = 300
const CONTEXT_TOO_LONG_CODE = /"code"\s*:\s*11115(?!\d)|code\s+11115(?!\d)/u

const RESET_STAMP =
  String.raw`(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})\s*UTC\s*([+-])(\d{1,2})(?::?(\d{2}))?`
const UPSTREAM_RESET_PATTERN_ZH = new RegExp(`将在?\\s*${RESET_STAMP}[\\s\\S]*?重置`, 'u')
const UPSTREAM_RESET_PATTERN_EN = new RegExp(
  `(?:reset|resets|refresh|refreshes)\\s+(?:at|on)\\s+${RESET_STAMP}`,
  'iu',
)

/** WorkBuddy account credential persisted inside `@tzs/llm` `CredentialVault`. */
export interface WorkBuddyCredential {
  readonly accessToken: string
  readonly refreshToken: string
  /** Access-token expiry in epoch ms (`0` means unknown / refresh required). */
  readonly expiresAtMs: number
  /** Refresh-token expiry in epoch ms when provided by upstream. */
  readonly refreshExpiresAtMs?: number
  /** Login domain binding this token (e.g. `codebuddy.cn`, `workbuddy.ai`, `codebuddy.ai`). */
  readonly domain: string
  /** Upstream account UID. */
  readonly uid: string
  /** Human-readable account nickname. */
  readonly nickname?: string
  /** Optional platform UIN. */
  readonly uin?: string
  /** Enterprise tenant ID when the account belongs to an enterprise tenant. */
  readonly enterpriseId?: string
}

/** One account entry tracked by {@link WorkBuddyAccountPool}. */
export interface WorkBuddyPoolAccount {
  /** Deterministic 24-hex account identifier matching `<24-hex>.json` in vault. */
  readonly id: string
  /** Human display name (or `''` when absent). */
  readonly accountName: string
  /** `true` when the account belongs to an enterprise tenant. */
  readonly enterprise?: boolean
}

/** Writer origin of one stored {@link WorkBuddyPoolProbe}. */
export type WorkBuddyPoolProbeSource = 'test-batch' | 'live-request'

/** Outcome classification of a WorkBuddy probe or live failure. */
export type WorkBuddyProbeOutcome =
  | 'ok'
  | 'rate-limited'
  | 'model-busy'
  | 'out-of-credit'
  | 'credential-rejected'
  | 'policy-rejected'
  | 'account-restricted'
  | 'channel-rejected'
  | 'unavailable'
  | 'not-found'
  | 'failed'

/** Exclusion reason preventing an account from being selected right now. */
export type WorkBuddyPoolExclusion =
  | 'unusable'
  | 'rate-limited'
  | 'model-busy'
  | 'out-of-credit'
  | 'credential-rejected'
  | 'account-restricted'
  | 'not-found'
  | 'unavailable'
  | 'failed'

/** Machine-routable upstream failure category shared by pool and adapter. */
export type WorkBuddyUpstreamFailureKind =
  | 'hard_credit'
  | 'soft_rate'
  | 'model_busy'
  | 'session_dead'
  | 'account_restricted'
  | 'policy_reject'
  | 'channel_reject'
  | 'context_overflow'
  | 'not_found'
  | 'transport'
  | 'server'
  | 'client'

/** Measured account health probe stored in `.workbuddy-pool.<region>.json`. */
export interface WorkBuddyPoolProbe {
  readonly outcome: WorkBuddyProbeOutcome
  readonly atMs: number
  readonly source?: WorkBuddyPoolProbeSource
  readonly retryAtMs?: number
  readonly message?: string
  readonly modelId?: string
  readonly accountName?: string
}

/** Individual credit package entry with optional expiry timestamp. */
export interface WorkBuddyCreditPackage {
  readonly amount: number
  readonly expiresAtMs?: number
}

/** Cached live credit snapshot for one pool account. */
export interface WorkBuddyPoolCredits {
  readonly total: number
  /** Credits expiring within the 3-day soon window. */
  readonly expiringSoon: number
  /** Earliest package expiry timestamp in epoch ms, when any package expires. */
  readonly nearestExpiryMs?: number
}

/** Member record accepted by {@link rankPool}. */
export interface WorkBuddyPoolMember {
  readonly account: WorkBuddyPoolAccount
  readonly credits?: WorkBuddyPoolCredits
  readonly probe?: WorkBuddyPoolProbe
  readonly tokenExpiresAtMs?: number
}

/** Optional controls for {@link rankPool}. */
export interface RankPoolOptions {
  /** Reference epoch timestamp in ms (defaults to `Date.now()`). */
  readonly nowMs?: number
  /** User-specified manual account ID ordering (step 3 of 8-step ranking). */
  readonly orderAccountIds?: readonly string[]
  /** Optional external credits map overriding inline `member.credits`. */
  readonly creditsByAccountId?: Readonly<Record<string, WorkBuddyPoolCredits | undefined>>
}

/** One ranked account returned by {@link rankPool}. */
export interface WorkBuddyPoolRanked {
  readonly account: WorkBuddyPoolAccount
  /** Credit score (`credits.total ?? 0`). Higher wins on tie-break step 6. */
  readonly score: number
  /** Present when excluded from candidacy; absent when usable. */
  readonly excludedBy?: WorkBuddyPoolExclusion
}

/** Result of one connectivity probe against one account. */
export interface WorkBuddyProbeResult {
  readonly modelId: string
  readonly outcome: WorkBuddyProbeOutcome
  readonly elapsedMs?: number
  /** HTTP status code (`0` indicates transport failure that never reached upstream). */
  readonly status?: number
  readonly message?: string
  readonly retryAtMs?: number
  readonly retrySource?: 'retry-after' | 'upstream-message' | 'quota-refresh' | 'upstream-tips'
}

/** One account row produced by {@link WorkBuddyAccountPool.probeAllSerial}. */
export interface WorkBuddyPoolTestRow {
  readonly accountId: string
  readonly accountName: string
  readonly result: WorkBuddyProbeResult
}

/** Selected account and live credential returned by {@link WorkBuddyAccountPool.selectAccount}. */
export interface SelectedWorkBuddyAccount {
  readonly account: WorkBuddyPoolAccount
  readonly credential: WorkBuddyCredential
  readonly pinned: boolean
}

/** Redacted diagnostic status snapshot for a {@link WorkBuddyAccountPool}. */
export interface WorkBuddyPoolStatus extends LlmPoolStatusSummary {
  readonly region: WorkBuddyRegion
  readonly vaultDir: string
  readonly probeStorePath: string
  readonly sessionPinning: boolean
  readonly pinnedSessionCount: number
  readonly memberCount: number
  readonly usableCount: number
  readonly excludedCount: number
  readonly ranked: readonly {
    readonly accountId: string
    readonly accountName: string
    readonly enterprise: boolean
    readonly score: number
    readonly excludedBy?: WorkBuddyPoolExclusion
    readonly probe?: WorkBuddyPoolProbe
  }[]
}

/** Options for constructing a {@link WorkBuddyAccountPool}. */
export interface WorkBuddyAccountPoolOptions {
  readonly region: WorkBuddyRegion
  readonly stateDir: string
  /** Enable per-session account pinning to preserve isolated prefix caches (default `true`). */
  readonly sessionPinning?: boolean
  /** Maximum session-affinity pins retained in memory via LRU (default `2000`). */
  readonly maxPinnedSessions?: number
  /** Injectable wall clock for deterministic testing. */
  readonly now?: () => number
  /** Credits cache TTL in ms (default 10 minutes). */
  readonly creditsCacheTtlMs?: number
}

/** Input passed to {@link WorkBuddyAccountPool.recordLiveFailure}. */
export interface LiveFailureInput {
  readonly status: number
  readonly body?: string
  readonly retryAfter?: string | null
  readonly modelId?: string
  readonly quotaRefreshAtMs?: number
}

/** Options for {@link WorkBuddyAccountPool.probeAllSerial}. */
export interface ProbeAllSerialOptions {
  readonly modelId: string
  readonly inputTokens?: number
  readonly quotaRefreshAtMs?: number
  readonly gapMs?: number
  readonly signal?: AbortSignal
  readonly wait?: (ms: number) => Promise<void>
  readonly probeChat: (
    credential: WorkBuddyCredential,
    bodyJson: string,
    signal?: AbortSignal,
  ) => Promise<{
    readonly ok: boolean
    readonly status: number
    readonly retryAfter: string | null
    readonly body?: string
    readonly response?: Response
  }>
  readonly onRow?: (row: WorkBuddyPoolTestRow) => void
}

const WorkBuddyCredentialDataSchema = z.object({
  accessToken: z.string().min(1),
  refreshToken: z.string(),
  expiresAtMs: z.number().finite(),
  refreshExpiresAtMs: z.number().finite().optional(),
  domain: z.string(),
  uid: z.string(),
  nickname: z.string().optional(),
  uin: z.string().optional(),
  enterpriseId: z.string().optional(),
})

const VALID_PROBE_OUTCOMES: ReadonlySet<string> = new Set<WorkBuddyProbeOutcome>([
  'ok',
  'rate-limited',
  'model-busy',
  'out-of-credit',
  'credential-rejected',
  'policy-rejected',
  'account-restricted',
  'channel-rejected',
  'unavailable',
  'not-found',
  'failed',
])

const PoolProbeRecordSchema = z.object({
  outcome: z.string(),
  atMs: z.number().finite(),
  source: z.string().optional(),
  retryAtMs: z.number().finite().optional(),
  message: z.string().optional(),
  modelId: z.string().optional(),
  accountName: z.string().optional(),
})

const PoolStoreDocumentSchema = z.object({
  version: z.literal(STORE_FORMAT_VERSION),
  probes: z.record(z.string(), PoolProbeRecordSchema),
})

/**
 * Determine the WorkBuddy deployment region for a login domain.
 *
 * @param domain - Credential domain string.
 * @returns `'global'` for `workbuddy.ai` / `codebuddy.ai`, otherwise `'cn'`.
 */
export function regionOf(domain: string): WorkBuddyRegion {
  const lowered = domain.trim().toLowerCase()
  if (lowered === 'workbuddy.ai' || lowered.endsWith('.workbuddy.ai')) return 'global'
  if (lowered === 'codebuddy.ai' || lowered.endsWith('.codebuddy.ai')) return 'global'
  return 'cn'
}

/**
 * Strict domain-to-region classifier used when validating imported credentials.
 *
 * @param domain - Candidate login domain.
 * @returns `'cn'`, `'global'`, or `undefined` if unrecognized.
 */
export function knownRegionOf(domain: string): WorkBuddyRegion | undefined {
  const lowered = domain.trim().toLowerCase()
  if (lowered === '') return undefined
  if (lowered === 'workbuddy.ai' || lowered.endsWith('.workbuddy.ai')) return 'global'
  if (lowered === 'codebuddy.ai' || lowered.endsWith('.codebuddy.ai')) return 'global'
  if (lowered === 'workbuddy.cn' || lowered.endsWith('.workbuddy.cn')) return 'cn'
  if (lowered === 'codebuddy.cn' || lowered.endsWith('.codebuddy.cn')) return 'cn'
  if (lowered === 'copilot.tencent.com' || lowered.endsWith('.copilot.tencent.com')) return 'cn'
  return undefined
}

/**
 * Resolve the Global gateway base URL matching a credential's brand domain.
 *
 * @param domain - Global login domain (`workbuddy.ai` or `codebuddy.ai`).
 * @returns HTTPS base URL without trailing slash.
 */
export function globalBase(domain: string): string {
  const lowered = domain.trim().toLowerCase()
  if (lowered === 'codebuddy.ai' || lowered.endsWith('.codebuddy.ai')) {
    return 'https://www.codebuddy.ai'
  }
  return GLOBAL_BASE
}

/**
 * Resolve the chat gateway base URL for a credential.
 *
 * @param credential - Target account credential.
 * @returns HTTPS base URL for `/v2/chat/completions`.
 */
export function chatBaseFor(credential: Pick<WorkBuddyCredential, 'domain'>): string {
  return regionOf(credential.domain) === 'global' ? globalBase(credential.domain) : CN_CHAT_BASE
}

/**
 * Resolve the billing/auth/account gateway base URL for a credential.
 *
 * @param credential - Target account credential.
 * @returns HTTPS base URL for `/v2/plugin/*`.
 */
export function billingBaseFor(credential: Pick<WorkBuddyCredential, 'domain'>): string {
  return regionOf(credential.domain) === 'global' ? globalBase(credential.domain) : CN_BILLING_BASE
}

/**
 * Compute the deterministic 24-hex vault account ID for a WorkBuddy credential.
 *
 * @param credential - Credential identity fields.
 * @param regionOverride - Optional region override.
 * @returns 24-character lowercase hexadecimal identifier.
 */
export function workbuddyAccountId(
  credential: Pick<WorkBuddyCredential, 'uid' | 'uin' | 'domain' | 'accessToken'>,
  regionOverride?: WorkBuddyRegion,
): string {
  const region = regionOverride ?? regionOf(credential.domain)
  const key = credential.uid.trim() !== ''
    ? `uid:${region}:${credential.uid.trim()}`
    : credential.uin !== undefined && credential.uin.trim() !== ''
      ? `uin:${region}:${credential.uin.trim()}`
      : `tok:${region}:${credential.accessToken}`
  return createHash('sha256').update(key).digest('hex').slice(0, 24)
}

/**
 * Resolve the vault directory path `$stateDir/workbuddy-vault/<region>`.
 *
 * @param stateDir - Base state directory.
 * @param region - Target region.
 * @returns Absolute vault directory path.
 */
export function workbuddyVaultDir(stateDir: string, region: WorkBuddyRegion): string {
  return join(resolve(stateDir), WORKBUDDY_VAULT_DIRNAME, region)
}

/**
 * Resolve the runtime probe store path `$stateDir/.workbuddy-pool.<region>.json`.
 *
 * @param stateDir - Base state directory.
 * @param region - Target region.
 * @returns Absolute runtime probe store path.
 */
export function workbuddyPoolStorePath(stateDir: string, region: WorkBuddyRegion): string {
  return join(resolve(stateDir), `${WORKBUDDY_POOL_STORE_PREFIX}.${region}.json`)
}

/**
 * Coerce a requested probe input size into a supported choice or the 25K default.
 *
 * @param requested - Optional token count.
 * @returns Effective probe token count.
 */
export function resolveProbeInputTokens(requested: number | undefined): number {
  return requested !== undefined && PROBE_INPUT_TOKEN_CHOICES.includes(requested)
    ? requested
    : DEFAULT_PROBE_INPUT_TOKENS
}

/**
 * Build the JSON body for a real-volume WorkBuddy connectivity probe.
 * Includes the required leading `system` prompt and 25K default filler tokens.
 *
 * @param modelId - Target model ID to probe.
 * @param inputTokens - Optional input token size (defaults to 25,000).
 * @returns Serialized OpenAI Chat Completions request body.
 */
export function probeRequestBody(
  modelId: string,
  inputTokens: number = DEFAULT_PROBE_INPUT_TOKENS,
): string {
  const targetChars = Math.ceil(resolveProbeInputTokens(inputTokens) * CHARS_PER_TOKEN)
  const filler = FILLER_LINE.repeat(Math.ceil(targetChars / FILLER_LINE.length))
  return JSON.stringify({
    model: modelId,
    messages: [
      { role: 'system', content: PROBE_SYSTEM_PROMPT },
      { role: 'user', content: `${filler}Reply with a single word.` },
    ],
    max_tokens: PROBE_MAX_TOKENS,
    stream: true,
  })
}

/**
 * Redact tokens, query secrets, and sensitive fragments from raw upstream text.
 *
 * @param text - Raw upstream response body or error message.
 * @returns Sanitized string bounded to 300 characters.
 */
export function redactUpstreamText(text: string): string {
  return redactSecrets(text)
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/gu, '[REDACTED]')
    .replace(/(\b(?:code|token|refresh_token|access_token)=)[^&\s]+/giu, '$1[REDACTED]')
    .slice(0, PROBE_MESSAGE_LIMIT)
}

/**
 * Parse an HTTP `Retry-After` header (delay-seconds or HTTP-date) into epoch ms.
 *
 * @param value - Header value or `null`.
 * @param nowMs - Current epoch timestamp in ms.
 * @returns Future epoch timestamp in ms, or `undefined` if absent/past/invalid.
 */
export function parseRetryAfter(value: string | null, nowMs: number): number | undefined {
  if (value === null) return undefined
  const trimmed = value.trim()
  if (trimmed === '') return undefined
  if (/^\d+$/u.test(trimmed)) {
    const seconds = Number(trimmed)
    if (!Number.isFinite(seconds) || seconds <= 0) return undefined
    return nowMs + seconds * 1_000
  }
  const parsed = Date.parse(trimmed)
  if (Number.isNaN(parsed) || parsed <= nowMs) return undefined
  return parsed
}

/**
 * Parse a WorkBuddy `6004` reset timestamp from either CN or EN upstream messages.
 *
 * Supports:
 * - CN: `将在 2026-09-30 02:30:30 UTC+8 重置`
 * - EN: `will reset at 2026-10-16 11:34:04 UTC+8` / `refresh on ...`
 *
 * Validates calendar components and explicit UTC offsets independently of host timezone.
 *
 * @param message - Raw or redacted upstream message text.
 * @returns Epoch timestamp in ms, or `undefined` if no valid reset timestamp is present.
 */
export function parseUpstreamResetAt(message: string): number | undefined {
  const match = UPSTREAM_RESET_PATTERN_ZH.exec(message) ?? UPSTREAM_RESET_PATTERN_EN.exec(message)
  if (match === null) return undefined
  const [, year, month, day, hour, minute, second, sign, offsetHours, offsetMinutes] = match
  const y = Number(year)
  const mo = Number(month)
  const d = Number(day)
  const h = Number(hour)
  const mi = Number(minute)
  const s = Number(second)
  const offsetTotalMinutes = (sign === '-' ? -1 : 1) * (Number(offsetHours) * 60 + Number(offsetMinutes ?? '0'))
  if (Math.abs(offsetTotalMinutes) > 14 * 60) return undefined

  const utcMs = Date.UTC(y, mo - 1, d, h, mi, s)
  const check = new Date(utcMs)
  if (
    check.getUTCFullYear() !== y
    || check.getUTCMonth() !== mo - 1
    || check.getUTCDate() !== d
    || check.getUTCHours() !== h
    || check.getUTCMinutes() !== mi
    || check.getUTCSeconds() !== s
  ) {
    return undefined
  }
  return utcMs - offsetTotalMinutes * 60_000
}

function statesBusinessCode(body: string, code: number): boolean {
  try {
    const parsed: unknown = JSON.parse(body)
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      const rec = parsed as Record<string, unknown>
      const topCode = rec['code']
      if (topCode === code || topCode === String(code)) return true
      const errObj = rec['error']
      if (typeof errObj === 'object' && errObj !== null && !Array.isArray(errObj)) {
        const nested = (errObj as Record<string, unknown>)['code']
        if (nested === code || nested === String(code)) return true
      }
    }
  } catch {
    // Fall back to bounded regex check on non-JSON or truncated envelopes.
  }
  const re = new RegExp(`"(?:code|errcode|error_code)"\\s*:\\s*"?${String(code)}"?(?!\\d)`, 'iu')
  return re.test(body)
}

function extractNormalizedVerdictText(body: string): string {
  const normalize = (value: string): string =>
    value
      .normalize('NFKC')
      .replace(/[\u200b-\u200d\ufeff]/gu, '')
      .replace(/\s+/gu, ' ')
      .trim()
      .toLowerCase()

  try {
    const parsed: unknown = JSON.parse(body)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return ''
    const rec = parsed as Record<string, unknown>
    const parts: string[] = []
    for (const key of ['displayMsg', 'displayTips', 'msg', 'message']) {
      const val = rec[key]
      if (typeof val === 'string') {
        parts.push(val)
      } else if (typeof val === 'object' && val !== null && !Array.isArray(val)) {
        const localized = val as Record<string, unknown>
        if (typeof localized['en'] === 'string') parts.push(localized['en'])
        if (typeof localized['zh'] === 'string') parts.push(localized['zh'])
      }
    }
    return normalize(parts.join(' '))
  } catch {
    return normalize(body)
  }
}

/**
 * Detect whether an upstream body signals WorkBuddy context-window overflow (code `11115`).
 *
 * @param body - Raw upstream response body.
 * @returns `true` if the body carries business code `11115`.
 */
export function isContextTooLongBody(body: string): boolean {
  return CONTEXT_TOO_LONG_CODE.test(body) || statesBusinessCode(body, 11115)
}

/**
 * Classify a WorkBuddy HTTP failure into a canonical {@link WorkBuddyUpstreamFailureKind}.
 *
 * @param status - HTTP status code (`0` for network/transport failure).
 * @param body - Raw upstream response text.
 * @returns Failure category used by both pool cooldowns and adapter failover.
 */
export function classifyWorkBuddyFailure(status: number, body: string): WorkBuddyUpstreamFailureKind {
  if (status === 0) return 'transport'
  if (isContextTooLongBody(body)) return 'context_overflow'
  if (status === 402 || statesBusinessCode(body, 14018)) return 'hard_credit'

  const lower = body.toLowerCase()
  const verdict = extractNormalizedVerdictText(body)

  const hardCreditMarkers = [
    'credits exhausted',
    'insufficient credit',
    'out of credit',
    'quota exhausted',
    '积分不足',
    '额度不足',
    '余额不足',
  ]
  if (hardCreditMarkers.some(marker => lower.includes(marker) || verdict.includes(marker))) {
    return 'hard_credit'
  }

  if (statesBusinessCode(body, 6020) || statesBusinessCode(body, 6021) || statesBusinessCode(body, 6022)) {
    return 'session_dead'
  }

  const restrictedMarkers = [
    'account restricted',
    'unusual activity',
    'account has been restricted',
    'account suspended',
    'account disabled',
    '账号受限',
    '异常活动',
    '已被限制',
  ]
  if (
    (statesBusinessCode(body, 11140) || status === 403)
    && restrictedMarkers.some(marker => verdict.includes(marker))
  ) {
    return 'account_restricted'
  }

  const policyMarkers = [
    'content policy',
    'content moderation',
    'safety filter',
    'sensitive content',
    'violates our policy',
    '敏感内容',
    '内容审核',
    '违规内容',
  ]
  if (
    (statesBusinessCode(body, 11140) || status === 403)
    && policyMarkers.some(marker => verdict.includes(marker))
  ) {
    return 'policy_reject'
  }

  if (statesBusinessCode(body, 11128)) {
    return 'channel_reject'
  }

  if (statesBusinessCode(body, 14003)) {
    return 'model_busy'
  }

  if (statesBusinessCode(body, 6004) || statesBusinessCode(body, 12153) || status === 429) {
    return 'soft_rate'
  }

  if (status === 401 || statesBusinessCode(body, 11140)) {
    return 'session_dead'
  }

  if (status === 403) {
    return 'session_dead'
  }

  if (status === 404) {
    return 'not_found'
  }

  if (status >= 500) {
    return 'server'
  }

  return 'client'
}

/**
 * Convert an HTTP status and body into a {@link WorkBuddyProbeOutcome}.
 *
 * @param status - HTTP status code (`0` for transport error).
 * @param body - Raw upstream body.
 * @returns Probe outcome vocabulary entry.
 */
export function outcomeOfFailure(status: number, body: string): WorkBuddyProbeOutcome {
  switch (classifyWorkBuddyFailure(status, body)) {
    case 'hard_credit':
      return 'out-of-credit'
    case 'soft_rate':
      return 'rate-limited'
    case 'model_busy':
      return 'model-busy'
    case 'session_dead':
      return 'credential-rejected'
    case 'account_restricted':
      return 'account-restricted'
    case 'policy_reject':
      return 'policy-rejected'
    case 'channel_reject':
      return 'channel-rejected'
    case 'not_found':
      return 'not-found'
    case 'transport':
    case 'server':
      return 'unavailable'
    case 'context_overflow':
    case 'client':
      return 'failed'
  }
}

/**
 * Determine the stated cooldown timestamp for a probe outcome.
 * Returns `{}` for `'ok'` outcomes unconditionally (even if a 200 carried `Retry-After`).
 *
 * @param input - Outcome, optional `Retry-After`, failure body, and monthly refresh hint.
 * @returns Resolved `retryAtMs` and `retrySource`, or `{}` when none is stated.
 */
export function cooldownOf(input: {
  readonly outcome: WorkBuddyProbeOutcome
  readonly retryAfter: string | null
  readonly nowMs: number
  readonly body?: string
  readonly quotaRefreshAtMs?: number
}): Pick<WorkBuddyProbeResult, 'retryAtMs' | 'retrySource'> {
  if (input.outcome === 'ok') return {}
  const fromHeader = parseRetryAfter(input.retryAfter, input.nowMs)
  if (fromHeader !== undefined) {
    return { retryAtMs: fromHeader, retrySource: 'retry-after' }
  }
  const fromBody = input.body === undefined ? undefined : parseUpstreamResetAt(input.body)
  if (fromBody !== undefined) {
    return { retryAtMs: fromBody, retrySource: 'upstream-message' }
  }
  if (input.outcome === 'out-of-credit' && input.quotaRefreshAtMs !== undefined) {
    return { retryAtMs: input.quotaRefreshAtMs, retrySource: 'quota-refresh' }
  }
  if (input.outcome === 'model-busy') {
    return { retryAtMs: input.nowMs + MODEL_BUSY_COOLDOWN_MS, retrySource: 'upstream-tips' }
  }
  return {}
}

function retryDue(
  probe: WorkBuddyPoolProbe,
  nowMs: number,
  fallbackMs: number = POOL_UNKNOWN_COOLDOWN_MS,
): boolean {
  const until = probe.retryAtMs ?? probe.atMs + fallbackMs
  return nowMs >= until
}

/**
 * Determine whether an account is currently excluded from candidacy at `nowMs`.
 *
 * - Usable (`undefined`): untested, `'ok'`, `'policy-rejected'`, `'channel-rejected'`.
 * - Cooldown-recoverable: `'rate-limited'` (30m/parsed), `'out-of-credit'` (30m/monthly),
 *   `'model-busy'` (2m), `'unavailable'` / `'failed'` (30m).
 * - Permanently excluded: `'credential-rejected'`, `'account-restricted'`, `'not-found'`, `'unusable'`.
 *
 * @param probe - Latest measured probe, or `undefined` if never probed.
 * @param nowMs - Current epoch timestamp in ms.
 * @returns Exclusion reason, or `undefined` if usable right now.
 */
export function exclusionOf(
  probe: WorkBuddyPoolProbe | undefined,
  nowMs: number,
): WorkBuddyPoolExclusion | undefined {
  if (probe === undefined) return undefined
  switch (probe.outcome) {
    case 'ok':
    case 'policy-rejected':
    case 'channel-rejected':
      return undefined
    case 'credential-rejected':
      return 'credential-rejected'
    case 'account-restricted':
      return 'account-restricted'
    case 'not-found':
      return 'not-found'
    case 'unavailable':
      return retryDue(probe, nowMs) ? undefined : 'unavailable'
    case 'failed':
      return retryDue(probe, nowMs) ? undefined : 'failed'
    case 'rate-limited':
      return retryDue(probe, nowMs) ? undefined : 'rate-limited'
    case 'model-busy':
      return retryDue(probe, nowMs, MODEL_BUSY_COOLDOWN_MS) ? undefined : 'model-busy'
    case 'out-of-credit':
      return retryDue(probe, nowMs) ? undefined : 'out-of-credit'
    default:
      return 'unusable'
  }
}

/**
 * Merge a fresh {@link WorkBuddyPoolProbe} over an existing stored record.
 *
 * Rules:
 * - Preserves `existing.accountName` if `update.accountName` is omitted.
 * - Clears `retryAtMs` unconditionally when `update.outcome === 'ok'`.
 * - Preserves future `existing.retryAtMs` (`> update.atMs`) when `update.retryAtMs` is omitted.
 * - NEVER inherits `existing.modelId` (model scope belongs only to the new measurement).
 *
 * @param existing - Previously stored probe, if any.
 * @param update - Incoming probe measurement.
 * @returns Merged probe record ready for atomic persistence.
 */
export function mergePoolProbe(
  existing: WorkBuddyPoolProbe | undefined,
  update: WorkBuddyPoolProbe,
): WorkBuddyPoolProbe {
  const base: WorkBuddyPoolProbe =
    existing !== undefined && update.accountName === undefined && existing.accountName !== undefined
      ? { ...update, accountName: existing.accountName }
      : { ...update }

  if (update.outcome === 'ok') {
    const { retryAtMs: _dropped, ...rest } = base
    return rest
  }

  if (update.retryAtMs !== undefined) {
    return base
  }

  if (existing !== undefined && existing.retryAtMs !== undefined && existing.retryAtMs > update.atMs) {
    return { ...base, retryAtMs: existing.retryAtMs }
  }

  return base
}

function healedRetryAtMs(probe: WorkBuddyPoolProbe): number | undefined {
  if (probe.outcome === 'ok') return undefined
  if (probe.retryAtMs !== undefined) return probe.retryAtMs
  if (probe.outcome !== 'rate-limited' && probe.outcome !== 'out-of-credit') return undefined
  if (probe.message === undefined) return undefined
  return parseUpstreamResetAt(probe.message)
}

function normalizeProbeSource(value: string | undefined): WorkBuddyPoolProbeSource | undefined {
  return value === 'test-batch' || value === 'live-request' ? value : undefined
}

/**
 * Read and heal one region's runtime probe store from disk.
 * Never throws on missing, malformed, or version-mismatched files.
 *
 * @param storePath - Absolute path to `.workbuddy-pool.<region>.json`.
 * @returns Map of account ID to healed {@link WorkBuddyPoolProbe}.
 */
export async function readPoolProbes(
  storePath: string,
): Promise<Record<string, WorkBuddyPoolProbe>> {
  let raw: string
  try {
    raw = await readFile(storePath, 'utf8')
  } catch {
    return {}
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return {}
  }

  const validated = PoolStoreDocumentSchema.safeParse(parsed)
  if (!validated.success) {
    return {}
  }

  const probes: Record<string, WorkBuddyPoolProbe> = {}
  for (const [accountId, entry] of Object.entries(validated.data.probes)) {
    if (accountId === '') continue
    const outcome = (VALID_PROBE_OUTCOMES.has(entry.outcome)
      ? entry.outcome
      : 'failed') as WorkBuddyProbeOutcome
    const source = normalizeProbeSource(entry.source)
    const candidate: WorkBuddyPoolProbe = {
      outcome,
      atMs: entry.atMs,
      ...(source === undefined ? {} : { source }),
      ...(entry.retryAtMs === undefined ? {} : { retryAtMs: entry.retryAtMs }),
      ...(entry.message === undefined ? {} : { message: entry.message }),
      ...(entry.accountName === undefined ? {} : { accountName: entry.accountName }),
      ...(entry.modelId === undefined ? {} : { modelId: entry.modelId }),
    }
    const retryAtMs = healedRetryAtMs(candidate)
    const { retryAtMs: _oldRetry, ...withoutRetry } = candidate
    probes[accountId] = retryAtMs === undefined ? withoutRetry : { ...withoutRetry, retryAtMs }
  }
  return probes
}

/**
 * Merge probe measurements into `.workbuddy-pool.<region>.json` atomically
 * using `withFileLock` + `writeFileAtomic` (`0o600`).
 *
 * @param storePath - Absolute path to `.workbuddy-pool.<region>.json`.
 * @param updates - Map of account ID to incoming probe measurement.
 */
export async function writePoolProbes(
  storePath: string,
  updates: Readonly<Record<string, WorkBuddyPoolProbe>>,
): Promise<void> {
  if (Object.keys(updates).length === 0) return
  await withFileLock(storePath, async () => {
    const existing = await readPoolProbes(storePath)
    const merged: Record<string, WorkBuddyPoolProbe> = { ...existing }
    for (const [accountId, update] of Object.entries(updates)) {
      const normalizedRetry = healedRetryAtMs(update)
      const { retryAtMs: _oldRetry, ...withoutRetry } = update
      const healedUpdate: WorkBuddyPoolProbe = normalizedRetry === undefined
        ? withoutRetry
        : { ...withoutRetry, retryAtMs: normalizedRetry }
      merged[accountId] = mergePoolProbe(existing[accountId], healedUpdate)
    }
    const document = {
      version: STORE_FORMAT_VERSION,
      probes: merged,
    }
    await writeFileAtomic(storePath, `${JSON.stringify(document, null, 2)}\n`, {
      mode: CREDENTIAL_FILE_MODE,
      dirMode: VAULT_DIR_MODE,
    })
  })
}

/**
 * Compute {@link WorkBuddyPoolCredits} from a list of credit packages using the
 * 3-day expiring-soon window.
 *
 * @param packages - Active credit packages.
 * @param nowMs - Reference epoch timestamp in ms.
 * @returns Aggregated total, expiringSoon, and nearestExpiryMs.
 */
export function summarizeCreditPackages(
  packages: readonly WorkBuddyCreditPackage[],
  nowMs: number = Date.now(),
): WorkBuddyPoolCredits {
  let total = 0
  let expiringSoon = 0
  let nearestExpiryMs: number | undefined
  const soonCutoff = nowMs + EXPIRING_SOON_WINDOW_MS

  for (const pkg of packages) {
    if (!Number.isFinite(pkg.amount) || pkg.amount <= 0) continue
    if (pkg.expiresAtMs !== undefined && pkg.expiresAtMs <= nowMs) continue
    total += pkg.amount
    if (pkg.expiresAtMs !== undefined) {
      if (nearestExpiryMs === undefined || pkg.expiresAtMs < nearestExpiryMs) {
        nearestExpiryMs = pkg.expiresAtMs
      }
      if (pkg.expiresAtMs <= soonCutoff) {
        expiringSoon += pkg.amount
      }
    }
  }

  return {
    total,
    expiringSoon,
    ...(nearestExpiryMs === undefined ? {} : { nearestExpiryMs }),
  }
}

/**
 * Exact 8-step deterministic account ranking:
 * 1. Usable (`excludedBy === undefined`) before excluded;
 * 2. Expiring credits (`expiringSoon > 0`) before non-expiring;
 * 3. User manual `orderAccountIds`;
 * 4. Earliest `nearestExpiryMs` (among expiring accounts);
 * 5. Largest `expiringSoon`;
 * 6. Highest total credits;
 * 7. Freshest `tokenExpiresAtMs`;
 * 8. Lexicographic `account.id`.
 *
 * @param accounts - Pool member records to rank.
 * @param probes - Optional probe map keyed by account ID (overrides inline `member.probe`).
 * @param options - Optional clock, manual `orderAccountIds`, and credits snapshot map.
 * @returns Deterministically ordered {@link WorkBuddyPoolRanked} array.
 */
export function rankPool(
  accounts: readonly WorkBuddyPoolMember[],
  probes?: Readonly<Record<string, WorkBuddyPoolProbe | undefined>>,
  options?: RankPoolOptions,
): WorkBuddyPoolRanked[] {
  const nowMs = options?.nowMs ?? Date.now()
  const order = new Map<string, number>()
  for (const [index, id] of (options?.orderAccountIds ?? []).entries()) {
    if (!order.has(id)) {
      order.set(id, index)
    }
  }

  const rows = accounts.map((member) => {
    const probe = probes?.[member.account.id] ?? member.probe
    const credits = options?.creditsByAccountId?.[member.account.id] ?? member.credits
    const excludedBy = exclusionOf(probe, nowMs)
    const expiringSoon = credits?.expiringSoon ?? 0
    return {
      account: member.account,
      score: credits?.total ?? 0,
      ...(excludedBy === undefined ? {} : { excludedBy }),
      usable: excludedBy === undefined,
      atRisk: expiringSoon > 0,
      orderIndex: order.get(member.account.id) ?? Number.POSITIVE_INFINITY,
      nearestExpiryMs: credits?.nearestExpiryMs ?? Number.POSITIVE_INFINITY,
      expiringSoon,
      tokenExpiresAtMs: member.tokenExpiresAtMs ?? 0,
    }
  })

  rows.sort((left, right) => {
    // 1. Usable before excluded
    if (left.usable !== right.usable) return left.usable ? -1 : 1
    // 2. Expiring credits (within 3-day window) before non-expiring
    if (left.atRisk !== right.atRisk) return left.atRisk ? -1 : 1
    // 3. User manual orderAccountIds
    if (left.orderIndex !== right.orderIndex) return left.orderIndex - right.orderIndex
    // 4. Earliest nearestExpiryMs
    if (left.atRisk && right.atRisk && left.nearestExpiryMs !== right.nearestExpiryMs) {
      return left.nearestExpiryMs - right.nearestExpiryMs
    }
    // 5. Largest expiringSoon
    if (left.expiringSoon !== right.expiringSoon) {
      return right.expiringSoon - left.expiringSoon
    }
    // 6. Highest total credits
    if (left.score !== right.score) {
      return right.score - left.score
    }
    // 7. Freshest tokenExpiresAtMs
    if (left.tokenExpiresAtMs !== right.tokenExpiresAtMs) {
      return right.tokenExpiresAtMs - left.tokenExpiresAtMs
    }
    // 8. Lexicographic account.id
    return left.account.id < right.account.id ? -1 : left.account.id > right.account.id ? 1 : 0
  })

  return rows.map(({ account, score, excludedBy }) => ({
    account,
    score,
    ...(excludedBy === undefined ? {} : { excludedBy }),
  }))
}

function extractCreditFromStreamText(text: string): number | undefined {
  const match = /"credit"\s*:\s*(-?[0-9]*\.?[0-9]+)/u.exec(text)
  if (match === null) return undefined
  const value = Number(match[1])
  return Number.isFinite(value) ? value : undefined
}

function defaultWait(ms: number): Promise<void> {
  return new Promise(resolvePromise => {
    const timer = setTimeout(resolvePromise, ms)
    timer.unref?.()
  })
}

function parseStoredCredentialData(raw: Readonly<Record<string, unknown>>): WorkBuddyCredential | undefined {
  const parsed = WorkBuddyCredentialDataSchema.safeParse(raw)
  if (!parsed.success) return undefined
  return {
    accessToken: parsed.data.accessToken,
    refreshToken: parsed.data.refreshToken,
    expiresAtMs: parsed.data.expiresAtMs,
    ...(parsed.data.refreshExpiresAtMs === undefined ? {} : { refreshExpiresAtMs: parsed.data.refreshExpiresAtMs }),
    domain: parsed.data.domain,
    uid: parsed.data.uid,
    ...(parsed.data.nickname === undefined ? {} : { nickname: parsed.data.nickname }),
    ...(parsed.data.uin === undefined ? {} : { uin: parsed.data.uin }),
    ...(parsed.data.enterpriseId === undefined ? {} : { enterpriseId: parsed.data.enterpriseId }),
  }
}

interface CachedCreditsEntry {
  readonly credits: WorkBuddyPoolCredits
  readonly fetchedAtMs: number
}

interface CachedPoolDiskSnapshot {
  readonly vaultMtimeMs: number
  readonly probeMtimeMs: number
  readonly records: readonly import('@tzs/llm').StoredCredential[]
  readonly probes: Readonly<Record<string, WorkBuddyPoolProbe>>
}

const DEFAULT_MAX_PINNED_SESSIONS = 2_000

async function statMtimeMs(filePath: string): Promise<number> {
  try {
    return (await stat(filePath)).mtimeMs
  } catch {
    return -1
  }
}

/**
 * Full WorkBuddy Account Pool backed by `@tzs/llm` `CredentialVault`, atomic
 * runtime probe persistence, 10-minute credit caching, exact 8-step ranking,
 * and optional bounded session-affinity pinning.
 */
export class WorkBuddyAccountPool {
  readonly region: WorkBuddyRegion
  readonly vault: CredentialVault
  readonly probeStorePath: string
  readonly sessionPinning: boolean

  private readonly now: () => number
  private readonly creditsCacheTtlMs: number
  private orderAccountIds: string[] = []
  private memberAccountIds: string[] | undefined
  private readonly creditsCache = new Map<string, CachedCreditsEntry>()
  private readonly sessionPins: BoundedMap<string, string>
  private diskCache: CachedPoolDiskSnapshot | undefined

  /**
   * @param options - Region, state directory, session pinning flag, and optional clock.
   */
  constructor(options: WorkBuddyAccountPoolOptions) {
    this.region = options.region
    this.now = options.now ?? Date.now
    this.sessionPinning = options.sessionPinning ?? true
    this.creditsCacheTtlMs = options.creditsCacheTtlMs ?? CREDITS_CACHE_TTL_MS
    this.sessionPins = new BoundedMap<string, string>(
      options.maxPinnedSessions ?? DEFAULT_MAX_PINNED_SESSIONS,
    )
    this.vault = new CredentialVault({
      baseDir: workbuddyVaultDir(options.stateDir, options.region),
      now: this.now,
    })
    this.probeStorePath = workbuddyPoolStorePath(options.stateDir, options.region)
  }

  /** Invalidate cached disk reads after local mutations. */
  private invalidateDiskCache(): void {
    this.diskCache = undefined
  }

  /**
   * Add or update an account credential in the `0o600` vault.
   * Explicitly clears any prior dismissal tombstone for this account ID.
   *
   * @param credential - Account credential payload.
   * @param options - Optional explicit 24-hex `accountId` override.
   * @returns Stored {@link WorkBuddyPoolAccount} metadata.
   */
  async addAccount(
    credential: WorkBuddyCredential,
    options?: { readonly accountId?: string },
  ): Promise<WorkBuddyPoolAccount> {
    const accountId = options?.accountId ?? workbuddyAccountId(credential, this.region)
    const accountName = credential.nickname?.trim() ?? credential.uid.trim()
    await this.vault.save(
      {
        accountId,
        provider: providerIdForRegion(this.region),
        ...(accountName === '' ? {} : { label: accountName }),
        data: {
          accessToken: credential.accessToken,
          refreshToken: credential.refreshToken,
          expiresAtMs: credential.expiresAtMs,
          ...(credential.refreshExpiresAtMs === undefined ? {} : { refreshExpiresAtMs: credential.refreshExpiresAtMs }),
          domain: credential.domain,
          uid: credential.uid,
          ...(credential.nickname === undefined ? {} : { nickname: credential.nickname }),
          ...(credential.uin === undefined ? {} : { uin: credential.uin }),
          ...(credential.enterpriseId === undefined ? {} : { enterpriseId: credential.enterpriseId }),
        },
      },
      { allowResurrect: true },
    )
    this.invalidateDiskCache()
    return {
      id: accountId,
      accountName,
      ...(credential.enterpriseId !== undefined && credential.enterpriseId.trim() !== ''
        ? { enterprise: true }
        : {}),
    }
  }

  /**
   * Delete an account from the vault and record a dismissal tombstone in `.dismissed.json`.
   *
   * @param accountId - Account identifier to remove.
   * @param reason - Optional English dismissal reason.
   * @returns `true` if the account existed and was deleted.
   */
  async removeAccount(accountId: string, reason = 'Removed from WorkBuddy account pool'): Promise<boolean> {
    const deleted = await this.vault.delete(accountId, { tombstone: true, reason })
    this.orderAccountIds = this.orderAccountIds.filter(id => id !== accountId)
    if (this.memberAccountIds !== undefined) {
      this.memberAccountIds = this.memberAccountIds.filter(id => id !== accountId)
    }
    this.creditsCache.delete(accountId)
    this.clearPinsForAccount(accountId)
    this.invalidateDiskCache()
    return deleted
  }

  /**
   * Read the stored credential for one account ID.
   *
   * @param accountId - Vault account identifier.
   * @returns Parsed {@link WorkBuddyCredential}, or `undefined` if absent/invalid.
   */
  async getCredential(accountId: string): Promise<WorkBuddyCredential | undefined> {
    const stored = await this.vault.get(accountId)
    if (stored === undefined) return undefined
    return parseStoredCredentialData(stored.data)
  }

  /**
   * List all accounts currently stored in this region's vault.
   *
   * @returns Accounts sorted by vault ID.
   */
  async listAccounts(): Promise<readonly WorkBuddyPoolAccount[]> {
    const records = await this.vault.list()
    const accounts: WorkBuddyPoolAccount[] = []
    for (const record of records) {
      const cred = parseStoredCredentialData(record.data)
      if (cred === undefined) continue
      const accountName = cred.nickname?.trim() ?? record.label?.trim() ?? cred.uid.trim()
      accounts.push({
        id: record.accountId,
        accountName,
        ...(cred.enterpriseId !== undefined && cred.enterpriseId.trim() !== ''
          ? { enterprise: true }
          : {}),
      })
    }
    return accounts
  }

  /**
   * Configure user manual preference ordering (`orderAccountIds`, step 3 of ranking).
   *
   * @param accountIds - Ordered list of account IDs (duplicates keep first occurrence).
   */
  setOrder(accountIds: readonly string[]): void {
    const seen = new Set<string>()
    const deduped: string[] = []
    for (const id of accountIds) {
      if (!seen.has(id)) {
        seen.add(id)
        deduped.push(id)
      }
    }
    this.orderAccountIds = deduped
  }

  /**
   * Restrict the active pool to a specific subset of account IDs.
   * Pass an empty array or `undefined` to include all stored vault accounts.
   *
   * @param accountIds - Active pool member IDs.
   */
  setMembers(accountIds: readonly string[] | undefined): void {
    if (accountIds === undefined || accountIds.length === 0) {
      this.memberAccountIds = undefined
      return
    }
    this.memberAccountIds = [...new Set(accountIds)]
  }

  /**
   * Store a live credit snapshot in the 10-minute in-memory cache.
   *
   * @param accountId - Account identifier.
   * @param credits - Pre-aggregated credits or raw package list.
   * @param fetchedAtMs - Optional fetch timestamp (defaults to pool clock).
   */
  updateCreditsSnapshot(
    accountId: string,
    credits: WorkBuddyPoolCredits | readonly WorkBuddyCreditPackage[],
    fetchedAtMs: number = this.now(),
  ): WorkBuddyPoolCredits {
    const resolved = Array.isArray(credits)
      ? summarizeCreditPackages(credits, fetchedAtMs)
      : (credits as WorkBuddyPoolCredits)
    this.creditsCache.set(accountId, { credits: resolved, fetchedAtMs })
    return resolved
  }

  /**
   * Read an account's cached credit snapshot if still within the 10-minute TTL.
   *
   * @param accountId - Account identifier.
   * @param nowMs - Reference clock timestamp.
   * @returns Cached credits or `undefined` if absent/expired.
   */
  getCachedCredits(accountId: string, nowMs: number = this.now()): WorkBuddyPoolCredits | undefined {
    const entry = this.creditsCache.get(accountId)
    if (entry === undefined) return undefined
    if (nowMs - entry.fetchedAtMs > this.creditsCacheTtlMs) {
      this.creditsCache.delete(accountId)
      return undefined
    }
    return entry.credits
  }

  /**
   * Persist one probe measurement atomically into `.workbuddy-pool.<region>.json`.
   * Transport failures (`status === 0`) are NEVER persisted so transient network blips
   * cannot bench healthy accounts.
   *
   * @param accountId - Target account identifier.
   * @param probe - Probe record to merge and store.
   * @param options - Optional HTTP `status` (`0` skips persistence).
   * @returns `true` if persisted, `false` if skipped as a transport failure.
   */
  async recordProbe(
    accountId: string,
    probe: WorkBuddyPoolProbe,
    options?: { readonly status?: number },
  ): Promise<boolean> {
    if (options?.status === 0) {
      return false
    }
    const sanitizedProbe: WorkBuddyPoolProbe = probe.message === undefined
      ? probe
      : { ...probe, message: redactUpstreamText(probe.message) }
    await writePoolProbes(this.probeStorePath, { [accountId]: sanitizedProbe })
    this.invalidateDiskCache()
    if (exclusionOf(sanitizedProbe, this.now()) !== undefined) {
      this.clearPinsForAccount(accountId)
    }
    return true
  }

  /**
   * Classify and persist a live chat failure for an account (`source: 'live-request'`).
   * Skips persistence for `status === 0` transport failures and `context_overflow` (`11115`).
   *
   * @param accountId - Account identifier that encountered the failure.
   * @param failure - HTTP status, body, optional `Retry-After`, and model ID.
   * @returns Persisted probe record, or `undefined` if intentionally not persisted.
   */
  async recordLiveFailure(
    accountId: string,
    failure: LiveFailureInput,
  ): Promise<WorkBuddyPoolProbe | undefined> {
    if (failure.status === 0) {
      return undefined
    }
    const body = failure.body ?? ''
    const kind = classifyWorkBuddyFailure(failure.status, body)
    if (kind === 'context_overflow') {
      return undefined
    }
    const nowMs = this.now()
    const outcome = outcomeOfFailure(failure.status, body)
    const cooldown = cooldownOf({
      outcome,
      retryAfter: failure.retryAfter ?? null,
      nowMs,
      body,
      ...(failure.quotaRefreshAtMs === undefined ? {} : { quotaRefreshAtMs: failure.quotaRefreshAtMs }),
    })
    const cred = await this.getCredential(accountId)
    const accountName = cred?.nickname?.trim() ?? cred?.uid.trim()
    const probe: WorkBuddyPoolProbe = {
      outcome,
      atMs: nowMs,
      source: 'live-request',
      ...(failure.modelId === undefined ? {} : { modelId: failure.modelId }),
      ...(accountName === undefined || accountName === '' ? {} : { accountName }),
      ...(cooldown.retryAtMs === undefined ? {} : { retryAtMs: cooldown.retryAtMs }),
      ...(body === '' ? {} : { message: redactUpstreamText(body) }),
    }
    await this.recordProbe(accountId, probe, { status: failure.status })
    return probe
  }

  /** Return the currently pinned account ID for `sessionId`, if any. */
  getPinnedAccountId(sessionId: string): string | undefined {
    return this.sessionPins.get(sessionId)
  }

  /** Clear any session-affinity pin for `sessionId`. */
  unpinSession(sessionId: string): boolean {
    return this.sessionPins.delete(sessionId)
  }

  private clearPinsForAccount(accountId: string): void {
    for (const [sessionId, pinnedId] of this.sessionPins.entries()) {
      if (pinnedId === accountId) {
        this.sessionPins.delete(sessionId)
      }
    }
  }

  private async loadPoolMembers(nowMs: number): Promise<{
    readonly members: readonly WorkBuddyPoolMember[]
    readonly credentialsById: ReadonlyMap<string, WorkBuddyCredential>
    readonly probes: Readonly<Record<string, WorkBuddyPoolProbe>>
  }> {
    const [vaultMtimeMs, probeMtimeMs] = await Promise.all([
      statMtimeMs(this.vault.baseDir),
      statMtimeMs(this.probeStorePath),
    ])
    let records: readonly import('@tzs/llm').StoredCredential[]
    let probes: Readonly<Record<string, WorkBuddyPoolProbe>>
    if (
      this.diskCache !== undefined
      && this.diskCache.vaultMtimeMs === vaultMtimeMs
      && this.diskCache.probeMtimeMs === probeMtimeMs
    ) {
      records = this.diskCache.records
      probes = this.diskCache.probes
    } else {
      ;[records, probes] = await Promise.all([
        this.vault.list(),
        readPoolProbes(this.probeStorePath),
      ])
      this.diskCache = { vaultMtimeMs, probeMtimeMs, records, probes }
    }
    const allowedSet = this.memberAccountIds === undefined
      ? undefined
      : new Set(this.memberAccountIds)

    const members: WorkBuddyPoolMember[] = []
    const credentialsById = new Map<string, WorkBuddyCredential>()

    for (const record of records) {
      if (allowedSet !== undefined && !allowedSet.has(record.accountId)) {
        continue
      }
      const cred = parseStoredCredentialData(record.data)
      if (cred === undefined) continue
      const accountName = cred.nickname?.trim() ?? record.label?.trim() ?? cred.uid.trim()
      const account: WorkBuddyPoolAccount = {
        id: record.accountId,
        accountName,
        ...(cred.enterpriseId !== undefined && cred.enterpriseId.trim() !== ''
          ? { enterprise: true }
          : {}),
      }
      const credits = this.getCachedCredits(record.accountId, nowMs)
      const probe = probes[record.accountId]
      members.push({
        account,
        tokenExpiresAtMs: cred.expiresAtMs,
        ...(credits === undefined ? {} : { credits }),
        ...(probe === undefined ? {} : { probe }),
      })
      credentialsById.set(record.accountId, cred)
    }

    return { members, credentialsById, probes }
  }

  /**
   * Select the best usable account for a request, honoring session-affinity pinning
   * when `sessionId` is provided and `sessionPinning` is enabled.
   *
   * @param sessionId - Optional conversation session ID for cache-preserving pinning.
   * @returns Selected account + credential, or `undefined` if no usable account exists.
   */
  async selectAccount(sessionId?: string): Promise<SelectedWorkBuddyAccount | undefined> {
    const nowMs = this.now()
    const { members, credentialsById, probes } = await this.loadPoolMembers(nowMs)
    if (members.length === 0) return undefined

    const ranked = rankPool(members, probes, {
      nowMs,
      orderAccountIds: this.orderAccountIds,
    })

    if (this.sessionPinning && sessionId !== undefined && sessionId !== '') {
      const pinnedId = this.sessionPins.get(sessionId)
      if (pinnedId !== undefined) {
        const pinnedRow = ranked.find(row => row.account.id === pinnedId)
        if (pinnedRow !== undefined && pinnedRow.excludedBy === undefined) {
          const cred = credentialsById.get(pinnedId)
          if (cred !== undefined) {
            return { account: pinnedRow.account, credential: cred, pinned: true }
          }
        }
        // Auto-unpin excluded or removed account.
        this.sessionPins.delete(sessionId)
      }
    }

    const best = ranked.find(row => row.excludedBy === undefined)
    if (best === undefined) return undefined
    const credential = credentialsById.get(best.account.id)
    if (credential === undefined) return undefined

    if (this.sessionPinning && sessionId !== undefined && sessionId !== '') {
      this.sessionPins.set(sessionId, best.account.id)
    }

    return { account: best.account, credential, pinned: false }
  }

  /**
   * Select the next best usable account excluding `triedIds`.
   * Automatically unpins `sessionId` from any tried/excluded account and pins the
   * newly chosen healthy failover account when `sessionPinning` is enabled.
   *
   * @param triedIds - Account IDs already attempted for this request.
   * @param sessionId - Optional session ID whose affinity pin should be updated.
   * @returns Next candidate account + credential, or `undefined` when exhausted.
   */
  async selectFailoverAccount(
    triedIds: readonly string[],
    sessionId?: string,
  ): Promise<SelectedWorkBuddyAccount | undefined> {
    const tried = new Set(triedIds)
    if (sessionId !== undefined && sessionId !== '') {
      const pinnedId = this.sessionPins.get(sessionId)
      if (pinnedId !== undefined && tried.has(pinnedId)) {
        this.sessionPins.delete(sessionId)
      }
    }

    const nowMs = this.now()
    const { members, credentialsById, probes } = await this.loadPoolMembers(nowMs)
    if (members.length === 0) return undefined

    const ranked = rankPool(members, probes, {
      nowMs,
      orderAccountIds: this.orderAccountIds,
    })

    const next = ranked.find(row => row.excludedBy === undefined && !tried.has(row.account.id))
    if (next === undefined) return undefined
    const credential = credentialsById.get(next.account.id)
    if (credential === undefined) return undefined

    if (this.sessionPinning && sessionId !== undefined && sessionId !== '') {
      this.sessionPins.set(sessionId, next.account.id)
    }

    return { account: next.account, credential, pinned: false }
  }

  /**
   * Probe every active pool member serially with a configurable inter-account gap
   * (default 400ms) and real-volume 25K-token request payload.
   *
   * Never throws on individual account errors; `status: 0` transport timeouts are
   * reported in the returned rows but NEVER persisted to disk.
   *
   * @param options - Probe model ID, client callback, and pacing options.
   * @returns Per-account test results in pool order.
   */
  async probeAllSerial(options: ProbeAllSerialOptions): Promise<WorkBuddyPoolTestRow[]> {
    const nowMs = this.now()
    const { members, credentialsById } = await this.loadPoolMembers(nowMs)
    const gapMs = options.gapMs ?? POOL_BATCH_GAP_MS
    const waitFn = options.wait ?? defaultWait
    const bodyJson = probeRequestBody(options.modelId, options.inputTokens)

    const rows: WorkBuddyPoolTestRow[] = []
    const updatesToPersist: Record<string, WorkBuddyPoolProbe> = {}

    for (const [index, member] of members.entries()) {
      if (index > 0 && gapMs > 0) {
        await waitFn(gapMs)
      }
      const credential = credentialsById.get(member.account.id)
      const startedAt = this.now()
      let result: WorkBuddyProbeResult

      if (credential === undefined) {
        result = {
          modelId: options.modelId,
          outcome: 'credential-rejected',
          message: 'No stored credential found for this account',
        }
      } else {
        try {
          const answer = await options.probeChat(credential, bodyJson, options.signal)
          const elapsedMs = Math.max(0, this.now() - startedAt)
          if (answer.ok) {
            let credit: number | undefined
            if (answer.response !== undefined) {
              try {
                credit = extractCreditFromStreamText(await answer.response.text())
              } catch {
                // Stream body read failure does not negate a 200 answer.
              }
            }
            result = {
              modelId: options.modelId,
              outcome: 'ok',
              elapsedMs,
              status: answer.status,
              ...(credit === undefined ? {} : { message: `credit ${String(credit)}` }),
            }
          } else {
            const body = answer.body ?? ''
            const outcome = outcomeOfFailure(answer.status, body)
            const cooldown = cooldownOf({
              outcome,
              retryAfter: answer.retryAfter,
              nowMs: this.now(),
              body,
              ...(options.quotaRefreshAtMs === undefined ? {} : { quotaRefreshAtMs: options.quotaRefreshAtMs }),
            })
            result = {
              modelId: options.modelId,
              outcome,
              elapsedMs,
              status: answer.status,
              ...(body === '' ? {} : { message: redactUpstreamText(body) }),
              ...(cooldown.retryAtMs === undefined ? {} : { retryAtMs: cooldown.retryAtMs }),
              ...(cooldown.retrySource === undefined ? {} : { retrySource: cooldown.retrySource }),
            }
          }
        } catch (error: unknown) {
          result = {
            modelId: options.modelId,
            outcome: 'unavailable',
            status: 0,
            message: redactUpstreamText(error instanceof Error ? error.message : String(error)),
          }
        }
      }

      const row: WorkBuddyPoolTestRow = {
        accountId: member.account.id,
        accountName: member.account.accountName,
        result,
      }
      rows.push(row)
      options.onRow?.(row)

      // Never persist status: 0 transport timeouts or missing-credential errors.
      const isTransport = result.status === 0
      const isMissingCred = result.outcome === 'credential-rejected'
        && result.message?.startsWith('No stored credential') === true
      if (!isTransport && !isMissingCred) {
        const probeAtMs = this.now()
        updatesToPersist[member.account.id] = {
          outcome: result.outcome,
          atMs: probeAtMs,
          source: 'test-batch',
          modelId: result.modelId,
          ...(member.account.accountName === '' ? {} : { accountName: member.account.accountName }),
          ...(result.retryAtMs === undefined ? {} : { retryAtMs: result.retryAtMs }),
          ...(result.message === undefined ? {} : { message: result.message }),
        }
      }
    }

    if (Object.keys(updatesToPersist).length > 0) {
      await writePoolProbes(this.probeStorePath, updatesToPersist)
      this.invalidateDiskCache()
      for (const [accountId, probe] of Object.entries(updatesToPersist)) {
        if (exclusionOf(probe, this.now()) !== undefined) {
          this.clearPinsForAccount(accountId)
        }
      }
    }

    return rows
  }

  /**
   * Export a portable backup bundle of all stored accounts and `.dismissed.json` tombstones.
   *
   * @returns Structured {@link CredentialVaultBackup}.
   */
  exportAccounts(): Promise<CredentialVaultBackup> {
    return this.vault.exportBackup()
  }

  /**
   * Import accounts and tombstones from a portable backup object or JSON string.
   *
   * @param backup - Backup bundle or JSON string.
   * @param options - Overwrite and tombstone handling flags.
   * @returns Import summary.
   */
  async importAccounts(
    backup: string | CredentialVaultBackup,
    options?: { readonly overwrite?: boolean; readonly respectDismissed?: boolean },
  ): Promise<ImportBackupResult> {
    const result = await this.vault.importBackup(backup, options)
    this.invalidateDiskCache()
    return result
  }

  /**
   * Build a redacted diagnostic snapshot of the current pool state.
   *
   * @param nowMs - Optional evaluation timestamp.
   * @returns Redacted {@link WorkBuddyPoolStatus} containing zero secrets.
   */
  async status(nowMs: number = this.now()): Promise<WorkBuddyPoolStatus> {
    const { members, probes } = await this.loadPoolMembers(nowMs)
    const ranked = rankPool(members, probes, {
      nowMs,
      orderAccountIds: this.orderAccountIds,
    })

    let usableCount = 0
    let excludedCount = 0
    const rankedViews = ranked.map((row) => {
      if (row.excludedBy === undefined) {
        usableCount += 1
      } else {
        excludedCount += 1
      }
      const probe = probes[row.account.id]
      return {
        accountId: row.account.id,
        accountName: row.account.accountName,
        enterprise: row.account.enterprise === true,
        score: row.score,
        ...(row.excludedBy === undefined ? {} : { excludedBy: row.excludedBy }),
        ...(probe === undefined ? {} : { probe: redactCredentialDiagnostics(probe) }),
      }
    })

    return {
      provider: providerIdForRegion(this.region),
      totalAccounts: members.length,
      usableAccounts: usableCount,
      excludedAccounts: excludedCount,
      region: this.region,
      vaultDir: this.vault.baseDir,
      probeStorePath: this.probeStorePath,
      sessionPinning: this.sessionPinning,
      pinnedSessionCount: this.sessionPins.size,
      memberCount: members.length,
      usableCount,
      excludedCount,
      ranked: rankedViews,
    }
  }
}
