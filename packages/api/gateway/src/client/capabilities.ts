/**
 * 复用形态: F6 | 四问全否：Q1 仓内没有"客户端读 Host 能力报告并据此抑制 Remote 调用"的同构实现（Host 侧 `capability-manifest.ts` 是声明与判定，不含 HTTP 读取、快照与调度策略）/ Q2 依赖方向不允许把 Host 包拉进浏览器 face，也不允许反向让 `@tzs/desktop-host` 依赖 Client 面 / Q3 非单例需求：每个页面各自持有一份快照，没有 Cordis/zod 式唯一实例约束 / Q4 无上游可跟随，形态由本仓 Client 面的既有失败构造决定
 *
 * Client projection of the Host's capability report.
 *
 * The Host answers `GET /api/v1/capabilities` with every Remote endpoint the
 * shipped UI calls and whether that endpoint is callable right now. A page that
 * has that answer must not fire a request the Host already said it cannot
 * serve: a 404 that lands in a panel reads as a broken feature rather than an
 * absent one, and a `200` carrying `gateway/service-unavailable` reads as a
 * working call with no data. This module owns the read, the snapshot, and the
 * staleness rule; the Remote face asks it before every unary dispatch, so
 * "unavailable" becomes one typed local failure instead of a wire round trip.
 *
 * Fail-open is deliberate and bounded: an endpoint the report never mentions,
 * a Host that does not serve the report at all, and an unreadable body all keep
 * today's behaviour (send the call). Only an explicit `do-not-send` declaration
 * suppresses a request, and a stale snapshot is re-read once before a refusal.
 * @module @tzs/api-gateway/client/capabilities
 */

import { RemoteError } from '@tzs/typert-protocol'
import type { RemoteResult } from '@tzs/typert-protocol'

/** Path the report is served on, relative to the page's Host origin. */
export const CAPABILITY_REPORT_PATH = '/api/v1/capabilities'

/** Whether an endpoint is a boot precondition or an optional UI entry. */
export type ClientCapabilityRequirement = 'required' | 'optional'

/** The Host's own answer for one declared endpoint. */
export interface ClientCapabilityEntry {
  /** Stable dotted id used by diagnostics. */
  readonly id: string
  /** Canonical `<namespace>/<method>` endpoint. */
  readonly endpoint: string
  /** Whether readiness depends on this endpoint. */
  readonly requirement: ClientCapabilityRequirement
  /** Whether the Host can answer it now. */
  readonly state: 'available' | 'unavailable'
  /** `do-not-send` means the page must render an entry without calling it. */
  readonly requestPolicy: 'send' | 'do-not-send'
  /** Why the Host cannot answer it, when it cannot. */
  readonly reason?: string
  /** UI surface that owns the entry. */
  readonly consumer: string
}

/** One page's view of the report, keyed by endpoint. */
export interface ClientCapabilitySnapshot {
  /** Whether every required endpoint was callable when the Host looked. */
  readonly ready: boolean
  /** The Host's readiness verdict. */
  readonly status: 'ready' | 'failed'
  /** When the Host evaluated the picture. */
  readonly checkedAt: string
  /** When this page received it (`Date.now()` based). */
  readonly receivedAt: number
  /** Declared endpoints by canonical `<namespace>/<method>`. */
  readonly endpoints: ReadonlyMap<string, ClientCapabilityEntry>
  /** Required endpoints the Host could not answer, by id. */
  readonly missingRequired: readonly string[]
}

/** What the dispatch path should do with one endpoint. */
export type CapabilityDecision =
  | { readonly send: true; readonly because: 'available' | 'undeclared' | 'no-report' }
  | { readonly send: false; readonly because: 'do-not-send'; readonly detail: string }

/** Fetch shape the report read needs; the page transport supplies the credentials. */
export type CapabilityFetch = (input: string, init?: RequestInit) => Promise<Response>

/** Tunables; defaults are what the page composition uses. */
export interface ClientCapabilityOptions {
  /** Carrier for the read; defaults to the page transport, then the bare browser fetch. */
  readonly fetch?: CapabilityFetch
  /** Path override, for a Host mounted beneath a prefix. */
  readonly path?: string
  /** Clock seam. */
  readonly now?: () => number
  /** Age at which a snapshot is re-read before it refuses a call. */
  readonly staleMs?: number
  /** Floor between two reads, so a Host without the report is asked at most this often. */
  readonly retryMs?: number
  /** Floor between two reads triggered by a refusal, so a poll does not become a GET loop. */
  readonly refusalFloorMs?: number
  /** Upper bound on one read. */
  readonly timeoutMs?: number
}

/** Page global carrying the credentialed transport, when the composition publishes one. */
interface TransportGlobal {
  readonly __DSH_TRANSPORT__?: { readonly fetch?: CapabilityFetch }
}

/**
 * The carrier the page composition published, falling back to the bare fetch.
 * The transport stamps `x-tzs-request` and the bearer token and refuses any
 * origin but the bound Host, so the report read inherits exactly the Remote
 * calls' credentials.
 * @returns a fetch bound at call time, never captured before boot published it.
 */
function pageFetch(): CapabilityFetch {
  const transport = (globalThis as TransportGlobal).__DSH_TRANSPORT__
  if (transport?.fetch !== undefined) return transport.fetch
  return (input, init) => globalThis.fetch(input, init)
}

/** The credentialed carrier this page published, shared by the Host-facing readers. */
export const hostPageFetch: () => CapabilityFetch = pageFetch

/**
 * One entry, or undefined when the row is not the shape the report promises.
 * @param value - one row of `required` or `optional`.
 * @param requirement - which array the row came from.
 * @returns the parsed entry, or undefined for a malformed row.
 */
function parseEntry(value: unknown, requirement: ClientCapabilityRequirement): ClientCapabilityEntry | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const row = value as Record<string, unknown>
  const { id, endpoint, consumer, state, requestPolicy, reason } = row
  if (typeof id !== 'string' || typeof endpoint !== 'string' || typeof consumer !== 'string') return undefined
  if (state !== 'available' && state !== 'unavailable') return undefined
  if (requestPolicy !== 'send' && requestPolicy !== 'do-not-send') return undefined
  return {
    id,
    endpoint,
    requirement,
    state,
    requestPolicy,
    ...(typeof reason === 'string' ? { reason } : {}),
    consumer,
  }
}

/**
 * Read one declared group, dropping rows this page cannot act on.
 * @param value - the report's `required` or `optional` array.
 * @param requirement - which group it is.
 * @returns the parsed entries, or undefined when the group is not an array.
 */
function parseGroup(
  value: unknown,
  requirement: ClientCapabilityRequirement,
): readonly ClientCapabilityEntry[] | undefined {
  if (!Array.isArray(value)) return undefined
  const entries: ClientCapabilityEntry[] = []
  for (const row of value) {
    const entry = parseEntry(row, requirement)
    if (entry !== undefined) entries.push(entry)
  }
  return entries
}

/**
 * Turn the wire body into a snapshot.
 * @param body - parsed JSON.
 * @param receivedAt - page clock when the body arrived.
 * @returns the snapshot, or undefined when the body is not this report.
 */
export function parseCapabilityReport(body: unknown, receivedAt: number): ClientCapabilitySnapshot | undefined {
  if (typeof body !== 'object' || body === null) return undefined
  const report = body as Record<string, unknown>
  if (report.version !== 1) return undefined
  if (report.status !== 'ready' && report.status !== 'failed') return undefined
  if (typeof report.checkedAt !== 'string') return undefined
  const required = parseGroup(report.required, 'required')
  const optional = parseGroup(report.optional, 'optional')
  if (required === undefined || optional === undefined) return undefined
  const endpoints = new Map<string, ClientCapabilityEntry>()
  for (const entry of [...required, ...optional]) endpoints.set(entry.endpoint, entry)
  const missingRequired = Array.isArray(report.missingRequired)
    ? report.missingRequired.filter((id): id is string => typeof id === 'string')
    : []
  return {
    ready: report.readiness !== null && typeof report.readiness === 'object'
      ? (report.readiness as { ready?: unknown }).ready === true
      : report.status === 'ready',
    status: report.status,
    checkedAt: report.checkedAt,
    receivedAt,
    endpoints,
    missingRequired,
  }
}

/** The latest report and the rule for when to read it again. */
export class ClientCapabilities {
  private readonly doFetch: CapabilityFetch
  private readonly path: string
  private readonly now: () => number
  private readonly staleMs: number
  private readonly retryMs: number
  private readonly timeoutMs: number
  private readonly refusalFloorMs: number
  private current: ClientCapabilitySnapshot | undefined
  private lastAttempt: number | undefined
  private lastRefusalRead: number | undefined
  private pending: Promise<ClientCapabilitySnapshot | undefined> | undefined
  private error: string | undefined
  private readonly listeners = new Set<() => void>()

  /** @param options - carrier, path, clock, and staleness tunables. */
  constructor(options: ClientCapabilityOptions = {}) {
    this.doFetch = options.fetch ?? pageFetch()
    this.path = options.path ?? CAPABILITY_REPORT_PATH
    this.now = options.now ?? (() => Date.now())
    this.staleMs = options.staleMs ?? 10_000
    this.retryMs = options.retryMs ?? 30_000
    this.timeoutMs = options.timeoutMs ?? 4_000
    this.refusalFloorMs = options.refusalFloorMs ?? 1_000
  }

  /** The latest report, or undefined before this page ever read one. */
  get snapshot(): ClientCapabilitySnapshot | undefined {
    return this.current
  }

  /** Why the last read produced no snapshot; never carries a path or a credential. */
  get lastError(): string | undefined {
    return this.error
  }

  /**
   * Subscribe to snapshot replacement.
   * @param listener - called after every accepted report.
   * @returns disposer.
   */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  /**
   * Whether one endpoint may be called, from the snapshot the page holds.
   * @param endpoint - canonical `<namespace>/<method>`.
   * @returns the dispatch decision; undeclared endpoints and absent reports stay open.
   */
  decide(endpoint: string): CapabilityDecision {
    const snapshot = this.current
    if (snapshot === undefined) return { send: true, because: 'no-report' }
    const entry = snapshot.endpoints.get(endpoint)
    if (entry === undefined) return { send: true, because: 'undeclared' }
    if (entry.state === 'available' && entry.requestPolicy === 'send') return { send: true, because: 'available' }
    return {
      send: false,
      because: 'do-not-send',
      detail: entry.reason === undefined ? `${entry.state} (${entry.consumer})` : `${entry.state}: ${entry.reason}`,
    }
  }

  /**
   * Read the report if the held one is missing or older than the freshness window.
   * A Host that never answers is asked at most once per retry window, so the
   * dispatch path never degrades into one failed GET per call.
   * @returns nothing; the snapshot is read through {@link snapshot}.
   */
  async ensureFresh(): Promise<void> {
    const at = this.now()
    const held = this.current
    if (held !== undefined && at - held.receivedAt < this.staleMs) return
    if (this.lastAttempt !== undefined && at - this.lastAttempt < this.retryMs) return
    await this.refresh()
  }

  /**
   * Read the report now, collapsing concurrent reads into one request.
   * A failed read keeps the held snapshot: a transient outage must not re-open
   * requests the Host already refused, and an absent report stays absent.
   * @returns the snapshot after the attempt, or undefined when none was ever read.
   */
  async refresh(): Promise<ClientCapabilitySnapshot | undefined> {
    if (this.pending !== undefined) return this.pending
    const read = this.read().finally(() => { this.pending = undefined })
    this.pending = read
    return read
  }

  /**
   * Read the report before refusing a call, even when the held picture is
   * fresh: a plugin mounted after the last read (a restart, an install) turns
   * the very next call into a send instead of a stale refusal. Concurrent
   * refusals share one read, and a floor keeps a polling consumer from turning
   * every refresh into a report GET.
   * @returns nothing; the snapshot is read through {@link snapshot}.
   */
  async ensureFreshBeforeRefusal(): Promise<void> {
    if (this.pending !== undefined) {
      await this.pending
      return
    }
    const at = this.now()
    if (this.lastRefusalRead !== undefined && at - this.lastRefusalRead < this.refusalFloorMs) return
    this.lastRefusalRead = at
    await this.refresh()
  }

  /**
   * The failure a refused dispatch carries.
   * @param endpoint - canonical `<namespace>/<method>`.
   * @param detail - why the report refused it.
   * @returns the failed result, shaped exactly like a Host-side unavailability.
   */
  refusal(endpoint: string, detail: string): Extract<RemoteResult<never>, { readonly ok: false }> {
    return {
      ok: false,
      error: new RemoteError(
        'gateway/invocation-unavailable',
        `client api: ${endpoint} is declared unavailable by this Host (${detail}); no request was sent`,
        { endpoint },
      ),
    }
  }

  private async read(): Promise<ClientCapabilitySnapshot | undefined> {
    this.lastAttempt = this.now()
    try {
      const response = await this.doFetch(this.path, {
        method: 'GET',
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(this.timeoutMs),
      })
      if (!response.ok) {
        this.error = `HTTP ${String(response.status)}`
        return this.current
      }
      const snapshot = parseCapabilityReport(await response.json(), this.now())
      if (snapshot === undefined) {
        this.error = 'unreadable capability report'
        return this.current
      }
      this.error = undefined
      this.current = snapshot
      for (const listener of [...this.listeners]) {
        try {
          listener()
        } catch (failure) {
          console.error('[capabilities] listener threw:', failure)
        }
      }
      return snapshot
    } catch (failure) {
      this.error = failure instanceof Error ? failure.message : String(failure)
      return this.current
    }
  }
}
