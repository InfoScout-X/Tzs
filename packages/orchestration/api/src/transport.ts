/**
 * Wire-level primitives: the three checks `§8.0` puts in front of every request, and the
 * envelope every failure is answered with.
 *
 * These live apart from the routes because they are the part of the API that must be true
 * for *every* route, including the ones added later. A check written inside a handler is a
 * check the next handler will forget.
 * @module @tzs/api/transport
 */
import { randomUUID, timingSafeEqual } from 'node:crypto'
import { mkdir, open, readdir, rm, stat, type FileHandle } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'
import { ApiError, utcNow } from '@tzs/contracts'

/** `§8.0`: the request body ceiling, in bytes. */
export const MAX_BODY_BYTES = 1_048_576

/** `§8.0`: every route hangs off this prefix. */
export const API_PREFIX = '/api/v1'

/** `§8.0`: the header a browser page cannot set cross-origin without a preflight. */
export const SAME_ORIGIN_HEADER = 'x-tzs-request'

/** The four bodies `§8.0` names. Requests never get to pick one themselves. */
export type Principal = 'root_user' | 'admin' | 'watchdog' | 'worker'

/**
 * Refuse a request that did not announce itself as ours.
 *
 * A cross-origin `fetch` from a page the person happens to have open cannot add this header
 * without a CORS preflight, and the preflight is never answered. That is the whole
 * mechanism: `§8.0` lists cross-origin requests under `unauthorized`, so the refusal is the
 * same one a bad token gets and reveals nothing about whether the token was right.
 * @param request - incoming request.
 */
export function requireSameOrigin(request: IncomingMessage): void {
  if (request.headers[SAME_ORIGIN_HEADER] !== '1') {
    throw new ApiError('unauthorized', 'cross-origin requests are refused')
  }
}

/**
 * Resolve the bearer token to the body it speaks for.
 *
 * Compared with `timingSafeEqual` and without stopping at the first mismatch, so the time
 * taken does not depend on how much of the token was right. Cheap here, and the alternative
 * is a token oracle on a port any local process can reach.
 * @param request - incoming request.
 * @param tokens - the installation's tokens, mapped to the principal each speaks for.
 * @returns the principal the token belongs to.
 */
export function requireToken(
  request: IncomingMessage,
  tokens: ReadonlyMap<string, Principal>,
): Principal {
  const header = request.headers.authorization ?? ''
  const offered = /^Bearer\s+(?<token>\S+)$/u.exec(header)?.groups?.['token']
  if (offered === undefined) throw new ApiError('unauthorized', 'bearer token is missing')
  const probe = Buffer.from(offered, 'utf8')
  let found: Principal | undefined
  for (const [token, principal] of tokens) {
    const known = Buffer.from(token, 'utf8')
    // Length is public — a wrong-length token cannot match — but equal lengths compare in
    // constant time rather than at the first differing byte.
    if (known.length !== probe.length) continue
    if (timingSafeEqual(known, probe)) found = principal
  }
  if (found === undefined) throw new ApiError('unauthorized', 'bearer token is not recognised')
  return found
}

/**
 * `§11.1` / golden G both accept 400 or 413 for an oversized body; the error table has no
 * dedicated code, and inventing one would put a status on the wire that no client of this
 * contract knows how to read.
 * @param limit - the ceiling that was crossed.
 * @param spillPath - on-disk path where the oversized body was spilled, when configured.
 * @returns the refusal to throw.
 */
function bodyTooLarge(limit: number, spillPath?: string): ApiError {
  const details: Record<string, unknown> =
    spillPath === undefined ? { field: 'body' } : { field: 'body', spillPath }
  return new ApiError('invalid-params', `Body exceeds ${String(limit)} byte limit`, details)
}

/**
 * How far past the ceiling the body is read before the socket is torn down.
 *
 * The refusal has to travel back to the caller, and a caller still uploading cannot read a
 * response until it has finished writing. So an oversized body is drained rather than cut
 * off — but not without a bound, or a client that never stops sending would hold the
 * connection open for as long as it liked.
 */
const MAX_DRAIN_BYTES = 64 * 1024 * 1024
const MAX_SPILL_FILES = 16
const MAX_SPILL_TOTAL_BYTES = 256 * 1024 * 1024

/** Enforce a rolling cap on spilled request files so repeated oversized uploads cannot exhaust disk. */
async function pruneSpillDirectory(spillDirectory: string): Promise<void> {
  let names: string[]
  try {
    names = await readdir(spillDirectory)
  } catch {
    return
  }
  const spillFiles: Array<{ readonly path: string; readonly mtimeMs: number; readonly size: number }> = []
  for (const name of names) {
    if (!name.startsWith('spill-') || !name.endsWith('.bin')) continue
    const full = join(spillDirectory, name)
    try {
      const info = await stat(full)
      if (info.isFile()) {
        spillFiles.push({ path: full, mtimeMs: info.mtimeMs, size: info.size })
      }
    } catch {
      // File may have been removed concurrently.
    }
  }
  // Keep newest files first; prune oldest once count or total bytes exceed cap.
  spillFiles.sort((a, b) => b.mtimeMs - a.mtimeMs)
  let retainedBytes = 0
  for (let index = 0; index < spillFiles.length; index += 1) {
    const file = spillFiles[index]!
    const exceedsCount = index >= MAX_SPILL_FILES - 1
    const exceedsBytes = retainedBytes + file.size > MAX_SPILL_TOTAL_BYTES
    if (exceedsCount || exceedsBytes) {
      await rm(file.path, { force: true }).catch(() => {})
    } else {
      retainedBytes += file.size
    }
  }
}

/**
 * Read the body, refusing anything past `§8.0`'s ceiling.
 *
 * The whole body is read even when it is already too big: an answer the caller cannot
 * receive is not a refusal, it is a dropped connection, and a dropped connection tells the
 * caller nothing about why. When `spillDirectory` is configured (`§11.1`), the raw body is
 * streamed out to `<spillDirectory>/spill-<uuid>.bin` (bounded by `MAX_DRAIN_BYTES`) without
 * buffering more than `limit` bytes in memory; otherwise excess chunks are counted and
 * discarded.
 * @param request - incoming request.
 * @param limit - byte ceiling.
 * @param spillDirectory - optional directory for spilling oversized bodies to disk.
 * @returns the parsed body, or `undefined` when the request carried none.
 */
export async function readJsonBody(
  request: IncomingMessage,
  limit: number = MAX_BODY_BYTES,
  spillDirectory?: string,
): Promise<unknown> {
  const chunks: Buffer[] = []
  let total = 0
  let overflow = false
  let spillPath: string | undefined
  let spillHandle: FileHandle | undefined
  let writeFailed = false
  try {
    for await (const chunk of request) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8')
      const nextTotal = total + buffer.byteLength
      if (!overflow && nextTotal > limit) {
        overflow = true
        if (spillDirectory !== undefined) {
          await mkdir(spillDirectory, { recursive: true })
          await pruneSpillDirectory(spillDirectory)
          spillPath = join(spillDirectory, `spill-${randomUUID()}.bin`)
          spillHandle = await open(spillPath, 'w', 0o600)
          for (const buffered of chunks) {
            await spillHandle.write(buffered)
          }
        }
        // Drop buffered chunks immediately so memory usage stays bounded by `limit`.
        chunks.length = 0
      }
      if (nextTotal > MAX_DRAIN_BYTES) {
        if (spillHandle !== undefined) {
          const remaining = MAX_DRAIN_BYTES - total
          if (remaining > 0) {
            await spillHandle.write(buffer.subarray(0, remaining))
          }
        }
        request.destroy()
        throw bodyTooLarge(limit, spillPath)
      }
      total = nextTotal
      if (!overflow) {
        chunks.push(buffer)
      } else if (spillHandle !== undefined) {
        await spillHandle.write(buffer)
      }
    }
  } catch (error) {
    if (!(error instanceof ApiError)) {
      writeFailed = true
    }
    throw error
  } finally {
    if (spillHandle !== undefined) {
      await spillHandle.close().catch(() => {})
    }
    if (writeFailed && spillPath !== undefined) {
      await rm(spillPath, { force: true }).catch(() => {})
    }
  }
  if (overflow) throw bodyTooLarge(limit, spillPath)
  if (total === 0) return undefined
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
  } catch {
    throw new ApiError('invalid-params', 'Request body is not valid JSON', { field: 'body' })
  }
}

/**
 * Answer with a JSON body and the headers that keep it from being reused.
 *
 * `no-store` because every response here is a projection of live state: a cached `/tickets`
 * page describes work that has since moved.
 * @param response - server response.
 * @param status - HTTP status.
 * @param body - value to serialize.
 * @param headers - extra headers, such as `Retry-After`.
 */
export function writeJson(
  response: ServerResponse,
  status: number,
  body: unknown,
  headers: Readonly<Record<string, string>> = {},
): void {
  const payload = JSON.stringify(body)
  writeSerializedJson(response, status, { chunks: [payload], bytes: Buffer.byteLength(payload, 'utf8') }, headers)
}

/** Validated JSON chunks, with their total wire byte count. */
export interface SerializedJson {
  readonly chunks: readonly string[]
  readonly bytes: number
}

export function writeSerializedJson(
  response: ServerResponse,
  status: number,
  payload: SerializedJson,
  headers: Readonly<Record<string, string>> = {},
): void {

  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(payload.bytes),
    'cache-control': 'no-store',
    ...headers,
  })
  if (payload.chunks.length === 1) {
    response.end(payload.chunks[0])
    return
  }
  // Keep independent small wire pieces instead of rebuilding the whole page.
  response.cork()
  try {
    for (const chunk of payload.chunks) response.write(chunk)
    response.end()
  } finally {
    response.uncork()
  }
}

/**
 * Render any thrown value as the `§8.0` envelope.
 *
 * An `ApiError` already carries the code, the status and the field hints; anything else is
 * `internal`, because a stack trace on the wire is a disclosure and an empty 500 is a
 * support ticket nobody can act on. The `traceId` is what ties the two together.
 * @param response - server response.
 * @param error - whatever the handler threw.
 * @param traceId - trace of this request.
 * @param extraHeaders - optional headers (such as a dynamic `retry-after`) to merge.
 */
export function writeFailure(
  response: ServerResponse,
  error: unknown,
  traceId: string,
  extraHeaders: Readonly<Record<string, string>> = {},
): void {
  const api =
    error instanceof ApiError
      ? error
      : new ApiError('internal', undefined, undefined, { cause: error })
  const headers: Record<string, string> = {}
  // An upstream 429 states its own delay; the code table has none, so `details`
  // carries it from the Host error structure to `Retry-After` and the JSON body.
  const stated = api.details?.['retryAfterMs']
  const retryAfterMs = typeof stated === 'number' && Number.isFinite(stated) && stated >= 0
    ? stated
    : (api.retry.retryable ? api.retry.retryAfterMs : undefined)
  if (api.retry.retryable && retryAfterMs !== undefined) {
    headers['retry-after'] = String(Math.ceil(retryAfterMs / 1000))
  }
  Object.assign(headers, extraHeaders)
  writeJson(response, api.status, api.envelope(traceId), headers)
}

/**
 * Render an HTTP `504 Gateway Timeout` response using the `§8.0` error envelope.
 * @param response - server response.
 * @param traceId - trace of this request.
 */
export function writeTimeout(response: ServerResponse, traceId: string): void {
  writeJson(response, 504, {
    error: {
      code: 'internal',
      message: 'Request processing timed out',
      traceId,
    },
  })
}

/**
 * ISO instant for the current wall clock.
 *
 * Routed through the contract's helper rather than `new Date().toISOString()` so every
 * timestamp this process writes has passed through one function that `§7.2` already pins.
 * @returns the current instant, UTC, millisecond precision.
 */
export function nowIso(): string {
  return utcNow()
}
