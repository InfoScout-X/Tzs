/**
 * AME S5 search engine (`§7.4`, `§8.9`, `§12.1` Sample E).
 *
 * Queries with 3 or more Unicode code points run against the `memory_fts` FTS5 trigram
 * index; queries with 1–2 code points fall back to `LIKE ? ESCAPE '\'` because trigrams
 * cannot index substrings shorter than 3 characters. Archived entries can be included explicitly.
 * @module @tzs/ame-memory/search
 */

import {
  ApiError,
  DEFAULT_PAGE_LIMIT,
  MAX_PAGE_LIMIT,
  decodeCursor,
  encodeCursor,
  normalizeText,
  resolveSearchQuery,
  type MemoryHit,
  type Page,
} from '@tzs/contracts'
import { parseEvidenceRefsJson, type MemoryDb, type SqlParam } from './operations.ts'

/** Wire item returned by `GET /memory/search` (`§8.9`), identical to `@tzs/contracts` `MemoryHit`. */
export type MemorySearchItem = MemoryHit

/** Wire page returned by `GET /memory/search` (`§8.9`), identical to `@tzs/contracts` `Page<MemoryHit>`. */
export type MemorySearchResponse = Page<MemorySearchItem>

/** Search backend selected according to `§7.4` and `§12.1` Sample E. */
export type MemorySearchEngine = 'fts5-trigram' | 'like'

/** Query parameters accepted by {@link searchMemory}. */
export interface MemorySearchParams {
  readonly q: string | undefined
  readonly scope?: string | undefined
  /** Explicit authorized scopes. An empty list matches no rows. */
  readonly scopes?: readonly string[]
  readonly limit?: number | undefined
  readonly cursor?: string | undefined
  readonly includeArchived?: boolean
}

/** Diagnostic search result exposing both the wire response and the SQL path executed. */
export interface MemorySearchDiagnostics {
  readonly response: MemorySearchResponse
  readonly engine: MemorySearchEngine
}

/** Input accepted by the `@tzs/api`-compatible `MemorySearchHandler` returned by {@link createMemorySearchHandler}. */
export interface MemorySearchHandlerInput {
  readonly q: string
  readonly trigram?: boolean
  readonly scope?: string
  readonly limit?: number
  readonly cursor?: string
  readonly includeArchived?: boolean
}

/** Narrow port interface compatible with `@tzs/api` `MemorySearchHandler`. */
export type MemorySearchHandlerFn = (query: MemorySearchHandlerInput) => MemorySearchResponse

/** Minimal store surface required by {@link createMemorySearchHandler}. */
export interface MemorySearchable {
  search(params: MemorySearchParams): MemorySearchResponse
}

interface SearchResultRow {
  readonly id: string
  readonly type: string
  readonly status: string
  readonly excerpt: string
  readonly evidence_refs: string
  readonly version: number
  readonly created_at: string
}

/**
 * Format an arbitrary query string as a safe FTS5 phrase literal for the trigram tokenizer.
 * Wrapping in double quotes with doubled interior quotes disables FTS5 operator syntax.
 * @param query - normalized non-empty query of at least 3 code points.
 * @returns FTS5 `MATCH` expression.
 */
export function buildFtsTrigramQuery(query: string): string {
  return `"${query.replaceAll('"', '""')}"`
}

/**
 * Escape SQL `LIKE` wildcard characters (`%`, `_`, `\`) and wrap with `%...%`.
 * @param query - normalized non-empty query of 1–2 code points.
 * @returns escaped `LIKE` pattern paired with `ESCAPE '\'`.
 */
export function buildLikePattern(query: string): string {
  const escaped = query.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_')
  return `%${escaped}%`
}

function resolveLimit(limit: number | undefined): number {
  if (limit === undefined) return DEFAULT_PAGE_LIMIT
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE_LIMIT) {
    throw new ApiError(
      'invalid-params',
      `limit must be an integer between 1 and ${String(MAX_PAGE_LIMIT)}`,
      { field: 'limit' },
    )
  }
  return limit
}

function resolveScope(scope: string | undefined): string | undefined {
  if (scope === undefined) return undefined
  const normalized = normalizeText(scope).trim()
  if (normalized.length === 0) {
    throw new ApiError('invalid-params', 'scope must not be empty', { field: 'scope' })
  }
  return normalized
}

/**
 * Execute a memory search and return both the `§8.9` response and the SQL engine used.
 * @param db - database handle.
 * @param params - query string, optional SQL hard scope filter, limit, and cursor.
 * @returns wire search response paired with `'fts5-trigram'` or `'like'`.
 * @throws ApiError `empty-query` when `q` is empty or whitespace-only.
 * @throws ApiError `invalid-params` when `limit`, `scope`, or `cursor` is invalid.
 */
export function searchMemoryWithDiagnostics(
  db: MemoryDb,
  params: MemorySearchParams,
): MemorySearchDiagnostics {
  const resolved = resolveSearchQuery(params.q)
  const limit = resolveLimit(params.limit)
  const scope = resolveScope(params.scope)
  const cursor = params.cursor === undefined ? undefined : decodeCursor(params.cursor)
  if (params.cursor !== undefined && cursor === undefined) {
    throw new ApiError('invalid-params', 'Invalid cursor format', { field: 'cursor' })
  }

  const engine: MemorySearchEngine = resolved.trigram ? 'fts5-trigram' : 'like'
  const whereClauses: string[] = params.includeArchived ? [] : ["m.status != 'archived'"]
  const sqlParams: SqlParam[] = []

  let from = 'memory_entry m'
  if (resolved.trigram && !params.includeArchived) {
    from = 'memory_fts JOIN memory_entry m ON m.id = memory_fts.memory_id'
    whereClauses.push('memory_fts MATCH ?')
    sqlParams.push(buildFtsTrigramQuery(resolved.q))
  } else {
    const pattern = buildLikePattern(resolved.q)
    const like = `(m.excerpt LIKE ? ESCAPE '\\'
      OR COALESCE(m.entity, '') LIKE ? ESCAPE '\\'
      OR COALESCE(m.attribute, '') LIKE ? ESCAPE '\\'
      OR COALESCE(m.value_text, '') LIKE ? ESCAPE '\\')`
    if (resolved.trigram) {
      // Earlier consolidations removed archived sources from FTS. Search those rows directly.
      whereClauses.push(`(m.id IN (SELECT memory_id FROM memory_fts WHERE memory_fts MATCH ?)
        OR (m.status = 'archived' AND ${like}))`)
      sqlParams.push(buildFtsTrigramQuery(resolved.q))
    } else {
      whereClauses.push(like)
    }
    sqlParams.push(pattern, pattern, pattern, pattern)
  }

  if (scope !== undefined) {
    whereClauses.push('m.scope = ?')
    sqlParams.push(scope)
  }
  if (params.scopes !== undefined) {
    const scopes = [...new Set(params.scopes.map(value => resolveScope(value)!))]
    whereClauses.push(scopes.length > 0 ? `m.scope IN (${scopes.map(() => '?').join(', ')})` : '0')
    sqlParams.push(...scopes)
  }

  if (cursor !== undefined) {
    whereClauses.push('(m.created_at < ? OR (m.created_at = ? AND m.id > ?))')
    sqlParams.push(cursor.at, cursor.at, cursor.id)
  }

  const sql = `SELECT m.id, m.type, m.status, m.excerpt, m.evidence_refs, m.version, m.created_at
    FROM ${from}
    WHERE ${whereClauses.join(' AND ')}
    ORDER BY m.created_at DESC, m.id ASC
    LIMIT ?`
  sqlParams.push(limit + 1)

  const rows = db.all<SearchResultRow>(sql, ...sqlParams)
  const hasMore = rows.length > limit
  const pageRows = hasMore ? rows.slice(0, limit) : rows
  const lastRow = pageRows.at(-1)
  const nextCursor =
    hasMore && lastRow !== undefined ? encodeCursor({ at: lastRow.created_at, id: lastRow.id }) : null

  const items: MemorySearchItem[] = pageRows.map(row => ({
    memoryId: row.id,
    type: row.type,
    status: row.status,
    excerpt: row.excerpt,
    evidenceRefs: parseEvidenceRefsJson(row.evidence_refs),
    version: Number(row.version),
  }))

  return {
    response: { items, nextCursor },
    engine,
  }
}

/**
 * Execute a memory search returning the exact `§8.9` wire response `{ items, nextCursor }`.
 * @param db - database handle.
 * @param params - search query, optional scope, limit, and cursor.
 * @returns paginated search response.
 */
export function searchMemory(db: MemoryDb, params: MemorySearchParams): MemorySearchResponse {
  return searchMemoryWithDiagnostics(db, params).response
}

/**
 * Create a handler compatible with `@tzs/api`'s `MemorySearchHandler` port (`§8.9`).
 * @param store - memory store backing the HTTP route.
 * @returns synchronous search handler returning `Page<MemoryHit>`.
 */
export function createMemorySearchHandler(store: MemorySearchable): MemorySearchHandlerFn {
  return (query: MemorySearchHandlerInput): MemorySearchResponse =>
    store.search({
      q: query.q,
      ...(query.scope === undefined ? {} : { scope: query.scope }),
      ...(query.limit === undefined ? {} : { limit: query.limit }),
      ...(query.cursor === undefined ? {} : { cursor: query.cursor }),
      ...(query.includeArchived === undefined ? {} : { includeArchived: query.includeArchived }),
    })
}
