/**
 * 复用形态: F1 | 来源: ./capabilities.ts 的读取骨架（pageFetch 凭据载体 + AbortSignal.timeout + 失败返回 undefined）
 *
 * Client projection of the Host's `/api/v1/health` board.
 *
 * The capability report answers "may this page call that endpoint"; the health
 * board answers "is the Host itself well". A diagnostics surface needs both, and
 * the health read has to inherit the same credentials the Remote calls use, so
 * it rides the page transport exactly like the capability read does.
 *
 * The read is best-effort: an unreachable or malformed board yields `undefined`
 * and the caller renders "unknown" rather than claiming everything is fine.
 * @module @tzs/api-gateway/client/health
 */

/** Path the health board is served on, relative to the page's Host origin. */
export const HOST_HEALTH_PATH = '/api/v1/health'

/** One health check as the Host reports it. */
export type HostCheckStatus = 'ok' | 'degraded' | 'down'

/** One row of the Host's health board. */
export interface HostHealthCheck {
  /** Stable check name (`store`, `effects`, `outbox`, `watchdog`, `capabilities`). */
  readonly name: string
  /** The check's own verdict. */
  readonly status: HostCheckStatus
  /** Host-supplied sentence; may name no path and no credential. */
  readonly detail?: string
}

/** The board as this page reads it. */
export interface HostHealthSnapshot {
  /** Worst verdict across the checks. */
  readonly status: HostCheckStatus
  /** Checks in the order the Host listed them. */
  readonly checks: readonly HostHealthCheck[]
  /** When this page received the board (`Date.now()` based). */
  readonly receivedAt: number
}

/** Fetch shape the board read needs; the page transport supplies the credentials. */
export type HealthFetch = (input: string, init?: RequestInit) => Promise<Response>

const RANK: Readonly<Record<HostCheckStatus, number>> = { ok: 0, degraded: 1, down: 2 }

/**
 * One check row, or undefined when the row is not the shape the board promises.
 * @param value - one row of `checks`.
 * @returns the parsed check, or undefined for a malformed row.
 */
function parseCheck(value: unknown): HostHealthCheck | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const row = value as Record<string, unknown>
  const { name, status, detail } = row
  if (typeof name !== 'string' || status !== 'ok' && status !== 'degraded' && status !== 'down') return undefined
  return { name, status, ...(typeof detail === 'string' ? { detail } : {}) }
}

/**
 * Turn the wire body into a board.
 * @param body - parsed JSON.
 * @param receivedAt - page clock when the body arrived.
 * @returns the board, or undefined when the body is not a health board.
 */
export function parseHostHealth(body: unknown, receivedAt: number): HostHealthSnapshot | undefined {
  if (typeof body !== 'object' || body === null) return undefined
  const rows = (body as Record<string, unknown>).checks
  if (!Array.isArray(rows)) return undefined
  const checks: HostHealthCheck[] = []
  for (const row of rows) {
    const check = parseCheck(row)
    if (check !== undefined) checks.push(check)
  }
  // An empty board is not an "all fine" board: the Host always reports its own
  // checks, so zero rows means this page read something else.
  if (checks.length === 0) return undefined
  const status = checks.reduce<HostCheckStatus>(
    (worst, check) => RANK[check.status] > RANK[worst] ? check.status : worst,
    'ok',
  )
  return { status, checks, receivedAt }
}

/**
 * Read the health board once.
 * @param doFetch - credentialed carrier, normally the page transport.
 * @param options - path, clock, and timeout overrides.
 * @returns the board, or undefined when the Host did not answer one.
 */
export async function readHostHealth(
  doFetch: HealthFetch,
  options: { readonly path?: string; readonly now?: () => number; readonly timeoutMs?: number } = {},
): Promise<HostHealthSnapshot | undefined> {
  const now = options.now ?? (() => Date.now())
  try {
    const response = await doFetch(options.path ?? HOST_HEALTH_PATH, {
      method: 'GET',
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(options.timeoutMs ?? 4_000),
    })
    if (!response.ok) return undefined
    return parseHostHealth(await response.json(), now())
  } catch {
    return undefined
  }
}
