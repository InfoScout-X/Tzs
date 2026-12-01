/**
 * WorkBuddy authentication, single-flight token refresh, and CN daily auto-check-in:
 * - {@link WorkBuddyOAuthFlow}: QR OAuth start/poll (600s TTL) saving tokens into the account pool vault.
 * - {@link TokenRefresher}: per-account single-flight deduplicated token refresh (5-min margin, 30s fallback).
 * - {@link DailyAutoCheckin}: CN-only, enterprise-skipping, idempotent check-before-claim daily check-in.
 *
 * Ported from `dsh-connect-workbuddy` (v5.18.2, MIT, Copyright (c) 2026 LaoDing).
 * @module @tzs/llm-workbuddy/auth
 */

import { readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { z } from 'zod'
import { withFileLock, writeFileAtomic } from '@tzs/atomic-write'
import { TzsError } from '@tzs/error'
import type { WorkBuddyRegion } from './catalog.ts'
import {
  CN_BILLING_BASE,
  GLOBAL_BASE,
  POOL_BATCH_GAP_MS,
  billingBaseFor,
  redactUpstreamText,
  type WorkBuddyAccountPool,
  type WorkBuddyCredential,
  type WorkBuddyPoolAccount,
} from './pool.ts'

/** Upstream plugin API prefix shared by both WorkBuddy gateways. */
export const WORKBUDDY_API_PREFIX = '/v2/plugin'

/** QR OAuth login session lifetime in seconds (10 minutes). */
export const OAUTH_LOGIN_TIMEOUT_SECONDS = 600

/** Access tokens within 5 minutes of expiry trigger a proactive refresh. */
export const TOKEN_REFRESH_MARGIN_MS = 5 * 60_000

/** Minimum remaining token lifetime (30s) allowing fallback on transient refresh failure. */
export const TOKEN_FALLBACK_MIN_REMAINING_MS = 30_000

const CHECKIN_STORE_FILENAME = '.workbuddy-checkin.cn.json'
const CHECKIN_STORE_VERSION = 1
const CHECKIN_FILE_MODE = 0o600
const CHECKIN_DIR_MODE = 0o700

/** Error codes raised by WorkBuddy authentication and refresh workflows. */
export type WorkBuddyAuthErrorCode =
  | 'WORKBUDDY_OAUTH_START_FAILED'
  | 'WORKBUDDY_TOKEN_REFRESH_FAILED'

/** Domain error raised by {@link WorkBuddyOAuthFlow} and {@link TokenRefresher}. */
export class WorkBuddyAuthError extends TzsError {
  override readonly code: WorkBuddyAuthErrorCode
  /** `true` when upstream permanently rejected/revoked credentials (e.g. HTTP 401/403). */
  readonly permanent: boolean

  constructor(
    code: WorkBuddyAuthErrorCode,
    message: string,
    options?: ErrorOptions & { readonly permanent?: boolean },
  ) {
    super(message, code, options)
    this.code = code
    this.permanent = options?.permanent === true
  }
}

/** Result returned by {@link WorkBuddyOAuthFlow.startLogin}. */
export interface WorkBuddyOAuthStartResult {
  readonly state: string
  readonly authUrl: string
  readonly region: WorkBuddyRegion
  readonly expiresAtMs: number
  readonly expiresInSeconds: number
}

/** Result returned by {@link WorkBuddyOAuthFlow.pollLogin}. */
export type WorkBuddyOAuthPollResult =
  | { readonly done: false; readonly status: 'pending' }
  | {
      readonly done: true
      readonly status: 'authenticated'
      readonly credential: WorkBuddyCredential
      readonly account?: WorkBuddyPoolAccount
    }
  | { readonly done: true; readonly status: 'expired' | 'error'; readonly error: string }

/** Options for constructing a {@link WorkBuddyOAuthFlow}. */
export interface WorkBuddyOAuthFlowOptions {
  /** Custom fetch implementation for HTTP calls (defaults to global `fetch`). */
  readonly fetchImpl?: typeof fetch
  /** Optional clock in epoch ms for deterministic testing. */
  readonly now?: () => number
  /** Login session TTL in seconds (default 600). */
  readonly timeoutSeconds?: number
  /** Optional per-region account pools where authenticated tokens are automatically saved. */
  readonly pools?: Partial<Record<WorkBuddyRegion, WorkBuddyAccountPool>>
}

interface LoginSession {
  readonly region: WorkBuddyRegion
  readonly base: string
  readonly state: string
  readonly expiresAtMs: number
  done: boolean
  credential?: WorkBuddyCredential
  account?: WorkBuddyPoolAccount
  error?: string
}

/**
 * Resolve the OAuth billing base URL for a region.
 *
 * @param region - Target WorkBuddy region.
 * @param explicitBase - Optional explicit base URL override (global only).
 * @returns Normalized base URL without trailing slash.
 */
export function oauthBillingBase(region: WorkBuddyRegion, explicitBase?: string): string {
  if (region === 'cn') return CN_BILLING_BASE
  const trimmed = explicitBase?.trim()
  if (trimmed !== undefined && trimmed !== '') {
    return trimmed.replace(/\/+$/u, '')
  }
  return GLOBAL_BASE
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

async function readJsonObject(response: Response): Promise<Record<string, unknown> | undefined> {
  try {
    const text = await response.text()
    const parsed: unknown = JSON.parse(text)
    return isRecord(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

function envelopeData(doc: Record<string, unknown>): Record<string, unknown> {
  const data = doc['data']
  return isRecord(data) ? data : doc
}

function firstString(source: Record<string, unknown>, keys: readonly string[]): string {
  for (const key of keys) {
    const value = source[key]
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
    if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  }
  return ''
}

function optionalString(source: Record<string, unknown>, keys: readonly string[]): string | undefined {
  const value = firstString(source, keys)
  return value === '' ? undefined : value
}

function parseExpiryMs(
  source: Record<string, unknown>,
  absoluteKeys: readonly string[],
  ttlKeys: readonly string[],
  nowMs: number,
): number | undefined {
  for (const key of absoluteKeys) {
    const value = source[key]
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
      return value > 1e12 ? value : value * 1_000
    }
    if (typeof value === 'string' && value.trim() !== '') {
      const parsed = Number(value.trim())
      if (Number.isFinite(parsed) && parsed > 0) {
        return parsed > 1e12 ? parsed : parsed * 1_000
      }
    }
  }
  for (const key of ttlKeys) {
    const value = source[key]
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
      return nowMs + value * 1_000
    }
  }
  return undefined
}

function decodeJwtPayload(accessToken: string): Record<string, unknown> {
  const payload = accessToken.split('.')[1]
  if (payload === undefined || payload === '') return {}
  try {
    const parsed: unknown = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
    return isRecord(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Pluggable WorkBuddy QR OAuth login manager with 600-second session TTL and
 * direct persistence into {@link WorkBuddyAccountPool}.
 */
export class WorkBuddyOAuthFlow {
  private readonly fetchImpl: typeof fetch
  private readonly now: () => number
  private readonly timeoutSeconds: number
  private readonly pools: Partial<Record<WorkBuddyRegion, WorkBuddyAccountPool>>
  private readonly sessions = new Map<string, LoginSession>()

  constructor(options: WorkBuddyOAuthFlowOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? fetch
    this.now = options.now ?? Date.now
    this.timeoutSeconds = options.timeoutSeconds ?? OAUTH_LOGIN_TIMEOUT_SECONDS
    this.pools = options.pools ?? {}
  }

  /**
   * Request a fresh OAuth `state` and authorization URL from the region gateway.
   *
   * @param region - Target region (`'cn'` or `'global'`).
   * @param options - Optional global gateway base override.
   * @returns Login state, verification URL, and expiry metadata.
   * @throws {WorkBuddyAuthError} When the upstream sign-in service is unreachable or rejects the request.
   */
  async startLogin(
    region: WorkBuddyRegion,
    options?: { readonly base?: string },
  ): Promise<WorkBuddyOAuthStartResult> {
    const base = oauthBillingBase(region, options?.base)
    let response: Response
    try {
      response = await this.fetchImpl(`${base}${WORKBUDDY_API_PREFIX}/auth/state?platform=workbuddy`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: '{}',
        signal: AbortSignal.timeout(30_000),
      })
    } catch (error: unknown) {
      throw new WorkBuddyAuthError(
        'WORKBUDDY_OAUTH_START_FAILED',
        `Unable to reach WorkBuddy sign-in service at ${base}: ${redactUpstreamText(messageOf(error))}`,
        { cause: error },
      )
    }

    const doc = await readJsonObject(response)
    if (doc === undefined) {
      throw new WorkBuddyAuthError(
        'WORKBUDDY_OAUTH_START_FAILED',
        `WorkBuddy sign-in service returned a non-JSON response (HTTP ${String(response.status)})`,
      )
    }

    const data = envelopeData(doc)
    const state = firstString(data, ['state', 'State'])
    if (state === '') {
      throw new WorkBuddyAuthError(
        'WORKBUDDY_OAUTH_START_FAILED',
        `WorkBuddy sign-in service did not return an OAuth state (HTTP ${String(response.status)})`,
      )
    }

    const authUrl = firstString(data, ['authUrl', 'auth_url', 'url', 'Url'])
      || `${base}/login?state=${encodeURIComponent(state)}`
    const nowMs = this.now()
    // Evict abandoned expired sessions so unpolled QR logins never leak memory.
    for (const [existingState, existingSession] of this.sessions.entries()) {
      if (nowMs > existingSession.expiresAtMs || existingSession.done) {
        this.sessions.delete(existingState)
      }
    }
    const expiresAtMs = nowMs + this.timeoutSeconds * 1_000

    this.sessions.set(state, {
      region,
      base,
      state,
      expiresAtMs,
      done: false,
    })

    return {
      state,
      authUrl,
      region,
      expiresAtMs,
      expiresInSeconds: this.timeoutSeconds,
    }
  }

  /**
   * Poll once for completion of an active QR OAuth login session.
   * On authentication, fetches `/v2/plugin/account` profile metadata (falling back
   * to JWT claims) and saves the credential into the target {@link WorkBuddyAccountPool}.
   *
   * @param state - OAuth state token returned by {@link startLogin}.
   * @param options - Optional region assertion and target account pool.
   * @returns Pending, authenticated, expired, or error result.
   */
  async pollLogin(
    state: string,
    options?: { readonly region?: WorkBuddyRegion; readonly pool?: WorkBuddyAccountPool },
  ): Promise<WorkBuddyOAuthPollResult> {
    const session = this.sessions.get(state)
    if (session === undefined) {
      return { done: true, status: 'error', error: 'Sign-in session not found; please start a new login' }
    }
    if (options?.region !== undefined && session.region !== options.region) {
      return { done: true, status: 'error', error: 'Sign-in session belongs to a different WorkBuddy region' }
    }
    if (session.done) {
      if (session.credential !== undefined) {
        return {
          done: true,
          status: 'authenticated',
          credential: session.credential,
          ...(session.account === undefined ? {} : { account: session.account }),
        }
      }
      return { done: true, status: 'error', error: session.error ?? 'Sign-in session ended without a credential' }
    }

    if (this.now() > session.expiresAtMs) {
      session.done = true
      session.error = 'Sign-in session expired after 600 seconds; please start again'
      this.sessions.delete(state)
      return { done: true, status: 'expired', error: session.error }
    }

    let response: Response
    try {
      response = await this.fetchImpl(
        `${session.base}${WORKBUDDY_API_PREFIX}/auth/token?state=${encodeURIComponent(session.state)}`,
        {
          method: 'GET',
          headers: { Accept: 'application/json' },
          signal: AbortSignal.timeout(30_000),
        },
      )
    } catch {
      // Transient transport error does not invalidate an in-progress QR scan.
      return { done: false, status: 'pending' }
    }

    const doc = await readJsonObject(response)
    if (doc === undefined) {
      return { done: false, status: 'pending' }
    }

    const code = typeof doc['code'] === 'number' ? doc['code'] : (response.ok ? 0 : -1)
    if (code !== 0 && code !== 200) {
      return { done: false, status: 'pending' }
    }

    const data = envelopeData(doc)
    const accessToken = firstString(data, ['accessToken', 'access_token', 'AccessToken'])
    if (accessToken === '') {
      return { done: false, status: 'pending' }
    }

    session.done = true
    try {
      const credential = await this.collectCredential(session, accessToken, data)
      const targetPool = options?.pool ?? this.pools[session.region]
      const account = targetPool !== undefined
        ? await targetPool.addAccount(credential)
        : undefined
      session.credential = credential
      if (account !== undefined) {
        session.account = account
      }
      this.sessions.delete(state)
      return {
        done: true,
        status: 'authenticated',
        credential,
        ...(account === undefined ? {} : { account }),
      }
    } catch (error: unknown) {
      session.error = redactUpstreamText(messageOf(error))
      this.sessions.delete(state)
      return { done: true, status: 'error', error: session.error }
    }
  }

  /** Number of active in-flight OAuth sessions tracked in memory. */
  get activeSessionCount(): number {
    return this.sessions.size
  }

  private async collectCredential(
    session: LoginSession,
    accessToken: string,
    tokenData: Record<string, unknown>,
  ): Promise<WorkBuddyCredential> {
    const tokenDomain = firstString(tokenData, ['domain', 'Domain'])
    const headers: Record<string, string> = {
      Authorization: `Bearer ${accessToken}`,
      Accept: 'application/json',
    }
    if (tokenDomain !== '') {
      headers['X-Domain'] = tokenDomain
    }

    let profile: Record<string, unknown> = {}
    try {
      const profileResponse = await this.fetchImpl(`${session.base}${WORKBUDDY_API_PREFIX}/account`, {
        method: 'GET',
        headers,
        signal: AbortSignal.timeout(30_000),
      })
      const profileDoc = await readJsonObject(profileResponse)
      if (profileDoc !== undefined) {
        profile = envelopeData(profileDoc)
      }
    } catch {
      // Profile lookup is display metadata; JWT claims supply fallback identity.
    }

    const claims = decodeJwtPayload(accessToken)
    const uid = firstString(profile, ['uid', 'Uid', 'userId', 'UserID']) || firstString(claims, ['sub'])
    const nickname = optionalString(profile, ['nickname', 'NickName', 'ScreenName'])
      ?? optionalString(claims, ['preferred_username'])
    const uin = optionalString(profile, ['uin', 'Uin'])
    const enterpriseId = optionalString(profile, ['enterpriseId', 'EnterpriseId'])
    const nowMs = this.now()
    const expiresAtMs = parseExpiryMs(tokenData, ['expiresAt', 'expires_at'], ['expiresIn', 'expires_in'], nowMs) ?? 0
    const refreshExpiresAtMs = parseExpiryMs(
      tokenData,
      ['refreshExpiresAt', 'refresh_expires_at'],
      ['refreshExpiresIn', 'refresh_expires_in'],
      nowMs,
    )
    const refreshToken = firstString(tokenData, ['refreshToken', 'refresh_token', 'RefreshToken'])
    const resolvedDomain = tokenDomain !== ''
      ? tokenDomain
      : (firstString(profile, ['domain', 'Domain']) || new URL(session.base).hostname)

    return {
      accessToken,
      refreshToken,
      expiresAtMs,
      ...(refreshExpiresAtMs === undefined ? {} : { refreshExpiresAtMs }),
      domain: resolvedDomain,
      uid,
      ...(nickname === undefined ? {} : { nickname }),
      ...(uin === undefined ? {} : { uin }),
      ...(enterpriseId === undefined ? {} : { enterpriseId }),
    }
  }
}

/** Options for constructing a {@link TokenRefresher}. */
export interface TokenRefresherOptions {
  /** Custom fetch implementation for HTTP refresh calls. */
  readonly fetchImpl?: typeof fetch
  /** Optional custom refresh handler overriding the default HTTP POST call. */
  readonly refreshFn?: (credential: WorkBuddyCredential) => Promise<WorkBuddyCredential>
  /** Optional clock in epoch ms. */
  readonly now?: () => number
  /** Proactive refresh margin before expiry in ms (default 5 minutes). */
  readonly refreshMarginMs?: number
  /** Minimum remaining lifetime to allow falling back to old token on transient error (default 30s). */
  readonly fallbackMinRemainingMs?: number
  /** Optional account pool used to persist refreshed credentials back to disk. */
  readonly pool?: WorkBuddyAccountPool
}

/**
 * Single-flight per-account token refresher.
 *
 * Deduplicates concurrent refreshes for the same `accountId`, proactively refreshes
 * tokens within a 5-minute window of expiry, persists refreshed credentials to the
 * vault, and falls back to the existing token if more than 30 seconds remain on a
 * transient refresh failure.
 */
export class TokenRefresher {
  private readonly fetchImpl: typeof fetch
  private readonly refreshFn: ((credential: WorkBuddyCredential) => Promise<WorkBuddyCredential>) | undefined
  private readonly now: () => number
  private readonly refreshMarginMs: number
  private readonly fallbackMinRemainingMs: number
  private readonly pool: WorkBuddyAccountPool | undefined
  private readonly inflight = new Map<string, Promise<WorkBuddyCredential>>()

  constructor(options: TokenRefresherOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? fetch
    this.refreshFn = options.refreshFn
    this.now = options.now ?? Date.now
    this.refreshMarginMs = options.refreshMarginMs ?? TOKEN_REFRESH_MARGIN_MS
    this.fallbackMinRemainingMs = options.fallbackMinRemainingMs ?? TOKEN_FALLBACK_MIN_REMAINING_MS
    this.pool = options.pool
  }

  /**
   * Check whether a credential requires proactive refresh under the configured margin.
   *
   * @param credential - Current account credential.
   * @returns `true` if `expiresAtMs === 0` or within `refreshMarginMs` of expiry.
   */
  needsRefresh(credential: WorkBuddyCredential): boolean {
    if (credential.expiresAtMs <= 0) return true
    return this.now() + this.refreshMarginMs >= credential.expiresAtMs
  }

  /**
   * Ensure `credential` is fresh for `accountId`, coalescing concurrent refresh calls
   * into a single in-flight upstream request per `accountId`.
   *
   * @param accountId - Stable pool account identifier.
   * @param credential - Current stored credential.
   * @param options - Optional pool override or forced refresh flag.
   * @returns Fresh credential (or existing credential if >30s left on transient error).
   */
  ensureFresh(
    accountId: string,
    credential: WorkBuddyCredential,
    options?: { readonly force?: boolean; readonly pool?: WorkBuddyAccountPool },
  ): Promise<WorkBuddyCredential> {
    if (options?.force !== true && !this.needsRefresh(credential)) {
      return Promise.resolve(credential)
    }

    const existing = this.inflight.get(accountId)
    if (existing !== undefined) {
      return existing
    }

    const targetPool = options?.pool ?? this.pool
    const task = this.executeRefresh(accountId, credential, targetPool).finally(() => {
      if (this.inflight.get(accountId) === task) {
        this.inflight.delete(accountId)
      }
    })
    this.inflight.set(accountId, task)
    return task
  }

  private async executeRefresh(
    accountId: string,
    credential: WorkBuddyCredential,
    targetPool: WorkBuddyAccountPool | undefined,
  ): Promise<WorkBuddyCredential> {
    const canFallbackToExisting = (): boolean =>
      credential.expiresAtMs > this.now() + this.fallbackMinRemainingMs

    if (credential.refreshToken.trim() === '') {
      if (canFallbackToExisting()) return credential
      throw new WorkBuddyAuthError(
        'WORKBUDDY_TOKEN_REFRESH_FAILED',
        'WorkBuddy credential has no refresh token and access token is expired',
      )
    }

    try {
      const refreshed = this.refreshFn !== undefined
        ? await this.refreshFn(credential)
        : await this.refreshOverHttp(credential)
      if (targetPool !== undefined) {
        await targetPool.addAccount(refreshed, { accountId })
      }
      return refreshed
    } catch (error: unknown) {
      const isPermanentAuthRejection = error instanceof WorkBuddyAuthError && error.permanent
      if (!isPermanentAuthRejection && canFallbackToExisting()) {
        return credential
      }
      if (error instanceof WorkBuddyAuthError) {
        throw error
      }
      throw new WorkBuddyAuthError(
        'WORKBUDDY_TOKEN_REFRESH_FAILED',
        `WorkBuddy token refresh failed: ${redactUpstreamText(messageOf(error))}`,
        { cause: error },
      )
    }
  }

  private async refreshOverHttp(credential: WorkBuddyCredential): Promise<WorkBuddyCredential> {
    const base = billingBaseFor(credential)
    const response = await this.fetchImpl(`${base}${WORKBUDDY_API_PREFIX}/auth/refresh`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `Bearer ${credential.accessToken}`,
        ...(credential.domain !== '' ? { 'X-Domain': credential.domain } : {}),
      },
      body: JSON.stringify({ refreshToken: credential.refreshToken }),
      signal: AbortSignal.timeout(30_000),
    })

    const doc = await readJsonObject(response)
    if (!response.ok || doc === undefined) {
      const permanent = response.status === 401 || response.status === 403
      throw new WorkBuddyAuthError(
        'WORKBUDDY_TOKEN_REFRESH_FAILED',
        `WorkBuddy refresh endpoint failed with HTTP ${String(response.status)}`,
        { permanent },
      )
    }

    const code = typeof doc['code'] === 'number' ? doc['code'] : 0
    if (code !== 0 && code !== 200) {
      const msg = firstString(doc, ['msg', 'message']) || `business code ${String(code)}`
      const permanent = code === 6020 || code === 6021 || code === 6022 || code === 11140
      throw new WorkBuddyAuthError(
        'WORKBUDDY_TOKEN_REFRESH_FAILED',
        `WorkBuddy refresh endpoint rejected request: ${redactUpstreamText(msg)}`,
        { permanent },
      )
    }

    const data = envelopeData(doc)
    const nextAccessToken = firstString(data, ['accessToken', 'access_token', 'AccessToken'])
    if (nextAccessToken === '') {
      throw new WorkBuddyAuthError(
        'WORKBUDDY_TOKEN_REFRESH_FAILED',
        'WorkBuddy refresh response omitted accessToken',
      )
    }

    const nextRefreshToken = firstString(data, ['refreshToken', 'refresh_token', 'RefreshToken'])
      || credential.refreshToken
    const nowMs = this.now()
    const nextExpiresAtMs = parseExpiryMs(
      data,
      ['expiresAt', 'expires_at'],
      ['expiresIn', 'expires_in'],
      nowMs,
    ) ?? credential.expiresAtMs
    const nextRefreshExpiresAtMs = parseExpiryMs(
      data,
      ['refreshExpiresAt', 'refresh_expires_at'],
      ['refreshExpiresIn', 'refresh_expires_in'],
      nowMs,
    ) ?? credential.refreshExpiresAtMs

    return {
      ...credential,
      accessToken: nextAccessToken,
      refreshToken: nextRefreshToken,
      expiresAtMs: nextExpiresAtMs,
      ...(nextRefreshExpiresAtMs === undefined ? {} : { refreshExpiresAtMs: nextRefreshExpiresAtMs }),
    }
  }
}

/** Check-in availability response returned by upstream check-in status check. */
export interface WorkBuddyCheckinStatus {
  readonly active: boolean
  readonly todayCheckedIn: boolean
}

/** Reward returned after claiming a daily check-in. */
export interface WorkBuddyCheckinClaimResult {
  readonly credit: number
  readonly streakDays: number
}

/** Per-account outcome emitted by {@link DailyAutoCheckin.run}. */
export interface WorkBuddyCheckinRow {
  readonly accountId: string
  readonly accountName: string
  readonly status: 'claimed' | 'already' | 'failed' | 'skipped'
  readonly credit?: number
  readonly streakDays?: number
  readonly message?: string
}

/** Persisted daily check-in state stored in `$stateDir/.workbuddy-checkin.cn.json`. */
export interface PersistedCheckinState {
  readonly version: 1
  readonly lastCheckinDate: string
  readonly doneAccountIds: readonly string[]
  readonly lastAttemptAtMs?: number
}

/** Summary returned by {@link DailyAutoCheckin.run}. */
export interface DailyAutoCheckinRunResult {
  readonly region: WorkBuddyRegion
  readonly supported: boolean
  readonly day: string
  readonly rows: readonly WorkBuddyCheckinRow[]
  readonly done: number
  readonly total: number
  readonly pending: number
}

/** Options for constructing a {@link DailyAutoCheckin}. */
export interface DailyAutoCheckinOptions {
  readonly stateDir: string
  readonly fetchCheckinStatus: (credential: WorkBuddyCredential) => Promise<WorkBuddyCheckinStatus>
  readonly claimDailyCheckin: (credential: WorkBuddyCredential) => Promise<WorkBuddyCheckinClaimResult>
  readonly now?: () => number
  readonly gapMs?: number
  readonly wait?: (ms: number) => Promise<void>
}

const PersistedCheckinSchema = z.object({
  version: z.literal(CHECKIN_STORE_VERSION),
  lastCheckinDate: z.string().min(1),
  doneAccountIds: z.array(z.string()),
  lastAttemptAtMs: z.number().finite().optional(),
})

/**
 * Compute local calendar date `YYYY-MM-DD` matching upstream's local-midnight reset.
 *
 * @param nowMs - Epoch timestamp in ms.
 * @returns Local calendar date string.
 */
export function localDayKey(nowMs: number): string {
  const date = new Date(nowMs)
  const year = String(date.getFullYear())
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

function defaultWait(ms: number): Promise<void> {
  return new Promise((resolvePromise) => {
    const timer = setTimeout(resolvePromise, ms)
    timer.unref?.()
  })
}

/**
 * CN-only idempotent daily auto-check-in runner.
 *
 * Guarantees:
 * - Global region is skipped (`supported: false`) with zero network calls.
 * - Enterprise accounts are skipped (`status: 'skipped'`) with zero network calls.
 * - Checks status before claiming (`todayCheckedIn: true` -> `'already'`, never double-claims).
 * - Persists the last check-in date and completed account IDs atomically (`0o600`).
 */
export class DailyAutoCheckin {
  readonly storePath: string
  private readonly fetchCheckinStatus: (credential: WorkBuddyCredential) => Promise<WorkBuddyCheckinStatus>
  private readonly claimDailyCheckin: (credential: WorkBuddyCredential) => Promise<WorkBuddyCheckinClaimResult>
  private readonly now: () => number
  private readonly gapMs: number
  private readonly wait: (ms: number) => Promise<void>

  constructor(options: DailyAutoCheckinOptions) {
    this.storePath = join(resolve(options.stateDir), CHECKIN_STORE_FILENAME)
    this.fetchCheckinStatus = options.fetchCheckinStatus
    this.claimDailyCheckin = options.claimDailyCheckin
    this.now = options.now ?? Date.now
    this.gapMs = options.gapMs ?? POOL_BATCH_GAP_MS
    this.wait = options.wait ?? defaultWait
  }

  /**
   * Read the persisted check-in state from disk, or `undefined` when absent/invalid.
   */
  async readState(): Promise<PersistedCheckinState | undefined> {
    let raw: string
    try {
      raw = await readFile(this.storePath, 'utf8')
    } catch {
      return undefined
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      return undefined
    }
    const validated = PersistedCheckinSchema.safeParse(parsed)
    if (!validated.success) return undefined
    return {
      version: 1,
      lastCheckinDate: validated.data.lastCheckinDate,
      doneAccountIds: validated.data.doneAccountIds,
      ...(validated.data.lastAttemptAtMs === undefined ? {} : { lastAttemptAtMs: validated.data.lastAttemptAtMs }),
    }
  }

  private async saveState(state: PersistedCheckinState): Promise<void> {
    await withFileLock(this.storePath, async () => {
      await writeFileAtomic(this.storePath, `${JSON.stringify(state, null, 2)}\n`, {
        mode: CHECKIN_FILE_MODE,
        dirMode: CHECKIN_DIR_MODE,
      })
    })
  }

  /**
   * Execute an idempotent daily check-in pass over `pool`.
   *
   * @param pool - Account pool to check in (only CN pools execute check-ins).
   * @returns Summary and per-account check-in outcomes.
   */
  async run(pool: WorkBuddyAccountPool): Promise<DailyAutoCheckinRunResult> {
    const today = localDayKey(this.now())
    if (pool.region !== 'cn') {
      return {
        region: pool.region,
        supported: false,
        day: today,
        rows: [],
        done: 0,
        total: 0,
        pending: 0,
      }
    }

    const previous = await this.readState()
    const doneSet = new Set<string>(
      previous?.lastCheckinDate === today ? previous.doneAccountIds : [],
    )
    const accounts = await pool.listAccounts()
    const rows: WorkBuddyCheckinRow[] = []
    let eligibleTotal = 0
    let issued = 0

    for (const account of accounts) {
      if (account.enterprise === true) {
        rows.push({
          accountId: account.id,
          accountName: account.accountName,
          status: 'skipped',
          message: 'Enterprise accounts do not participate in consumer daily check-in',
        })
        continue
      }

      eligibleTotal += 1
      if (doneSet.has(account.id)) {
        rows.push({
          accountId: account.id,
          accountName: account.accountName,
          status: 'already',
        })
        continue
      }

      if (issued > 0 && this.gapMs > 0) {
        await this.wait(this.gapMs)
      }
      issued += 1

      const credential = await pool.getCredential(account.id)
      if (credential === undefined) {
        rows.push({
          accountId: account.id,
          accountName: account.accountName,
          status: 'failed',
          message: 'No stored credential found for this account',
        })
        continue
      }

      try {
        const status = await this.fetchCheckinStatus(credential)
        if (!status.active) {
          rows.push({
            accountId: account.id,
            accountName: account.accountName,
            status: 'failed',
            message: 'Daily check-in campaign is not active',
          })
          continue
        }
        if (status.todayCheckedIn) {
          doneSet.add(account.id)
          rows.push({
            accountId: account.id,
            accountName: account.accountName,
            status: 'already',
          })
          continue
        }
        const claim = await this.claimDailyCheckin(credential)
        doneSet.add(account.id)
        rows.push({
          accountId: account.id,
          accountName: account.accountName,
          status: 'claimed',
          credit: claim.credit,
          streakDays: claim.streakDays,
        })
      } catch (error: unknown) {
        rows.push({
          accountId: account.id,
          accountName: account.accountName,
          status: 'failed',
          message: redactUpstreamText(messageOf(error)),
        })
      }
    }

    await this.saveState({
      version: 1,
      lastCheckinDate: today,
      doneAccountIds: [...doneSet],
      lastAttemptAtMs: this.now(),
    })

    const doneCount = Math.min(doneSet.size, eligibleTotal)
    return {
      region: pool.region,
      supported: true,
      day: today,
      rows,
      done: doneCount,
      total: eligibleTotal,
      pending: Math.max(0, eligibleTotal - doneCount),
    }
  }
}
