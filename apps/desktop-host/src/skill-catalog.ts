/**
 * 复用形态: F2 | 来源: packages/context/skills/src/registry.ts:294
 *
 * Read-only skill catalog for the Desktop Host.
 *
 * Discovery is per entry, not per root: one unparsable `SKILL.md` becomes a
 * diagnostic and every sibling still loads. Roots are scanned in precedence
 * order (user state > project presets > packaged presets), so a same-name winner
 * is the first one seen and every loser is reported instead of silently shadowed.
 * @module @tzs/desktop-host/skill-catalog
 */

import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { parseSkillFrontmatter, stripUtf8Bom } from '@tzs/skills'
import type { SkillCatalogRoot, SkillCatalogTier } from './skill-resources.ts'

/** One discovered skill as the catalog view exposes it. */
export interface SkillCatalogEntry {
  readonly name: string
  readonly description: string
  readonly license: string | null
  /** `true` for `disable-model-invocation` skills: manual entry only. */
  readonly disableModelInvocation: boolean
  readonly tier: SkillCatalogTier
  /** Root directory that produced this entry. */
  readonly source: string
  /** `SKILL.md` (or flat markdown file) the entry was parsed from. */
  readonly path: string
}

/** Per-root discovery result, always present even when the directory is missing. */
export interface SkillCatalogSourceView {
  readonly tier: SkillCatalogTier
  readonly path: string
  readonly exists: boolean
  readonly skillCount: number
}

/** One problem attached to a skill or a root, never to the whole catalog. */
export interface SkillCatalogDiagnostic {
  readonly code: 'missing-root' | 'invalid-skill' | 'source-conflict'
  readonly severity: 'error' | 'warning'
  readonly message: string
  readonly path?: string
  readonly name?: string
  readonly chosenSource?: string
  readonly shadowedSources?: readonly string[]
}

/** Complete scan result before filtering and pagination. */
export interface SkillCatalog {
  readonly skills: readonly SkillCatalogEntry[]
  readonly sources: readonly SkillCatalogSourceView[]
  readonly diagnostics: readonly SkillCatalogDiagnostic[]
}

/** Catalog view options mirroring `GET /api/v1/skills`. */
export interface SkillCatalogQuery {
  /** Tier name (`user`/`project`/`bundled`) or an exact root path. */
  readonly source?: string | undefined
  readonly includeErrors?: boolean | undefined
  readonly cursor?: string | undefined
  readonly limit?: number | undefined
}

/** One page of the catalog plus the opaque cursor for the next page. */
export interface SkillCatalogPage {
  /** Canonical `§7.4` key: the skills visible for this filter and page. */
  readonly skills: readonly SkillCatalogEntry[]
  /** Deprecated alias kept for callers written against the flat `{ items }` list. */
  readonly items: readonly SkillCatalogEntry[]
  readonly sources: readonly SkillCatalogSourceView[]
  readonly diagnostics: readonly SkillCatalogDiagnostic[]
  readonly nextCursor: string | null
  readonly total: number
}

/** Raised when a cursor does not belong to the current filter or scan. */
export class SkillCatalogCursorError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SkillCatalogCursorError'
  }
}

/** Default and maximum page sizes from the remediation plan §6.1. */
export const SKILLS_PAGE_DEFAULT_LIMIT = 50
export const SKILLS_PAGE_MAX_LIMIT = 200

/** Compare skill names by code point so the order never depends on the host locale. */
function compareNames(left: string, right: string): number {
  if (left === right) return 0
  return left < right ? -1 : 1
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

interface DiscoveredRoot {
  readonly entries: readonly SkillCatalogEntry[]
  readonly diagnostics: readonly SkillCatalogDiagnostic[]
}

/** Discover every valid skill below one root, isolating per-entry parse failures. */
function discoverRoot(root: SkillCatalogRoot): DiscoveredRoot {
  const entries: SkillCatalogEntry[] = []
  const diagnostics: SkillCatalogDiagnostic[] = []
  let dirents
  try {
    dirents = readdirSync(root.path, { withFileTypes: true })
  } catch (error) {
    diagnostics.push({
      code: 'missing-root',
      severity: 'error',
      message: `skill root is not readable: ${errorMessage(error)}`,
      path: root.path,
    })
    return { entries, diagnostics }
  }

  const candidates = dirents
    .filter((entry) => !entry.name.startsWith('.'))
    .sort((left, right) => compareNames(left.name, right.name))

  for (const dirent of candidates) {
    const fullPath = join(root.path, dirent.name)
    let skillPath: string
    try {
      if (dirent.isDirectory()) {
        skillPath = join(fullPath, 'SKILL.md')
        if (!statSync(skillPath, { throwIfNoEntry: false })?.isFile()) continue
      } else if (dirent.isFile() && dirent.name.endsWith('.md')) {
        skillPath = fullPath
      } else {
        continue
      }
      const parsed = parseSkillFrontmatter(stripUtf8Bom(readFileSync(skillPath, 'utf8')))
      entries.push({
        name: parsed.frontmatter.name,
        description: parsed.frontmatter.description,
        license: parsed.frontmatter.license ?? null,
        disableModelInvocation: parsed.frontmatter.disableModelInvocation === true,
        tier: root.tier,
        source: root.path,
        path: skillPath,
      })
    } catch (error) {
      // A broken file must not take its siblings down: report it and keep scanning.
      diagnostics.push({
        code: 'invalid-skill',
        severity: 'error',
        message: errorMessage(error),
        path: dirent.isDirectory() ? join(fullPath, 'SKILL.md') : fullPath,
      })
    }
  }
  return { entries, diagnostics }
}

/**
 * Scan every root in precedence order and merge same-name skills deterministically.
 * @param roots - roots in precedence order, as built by `skillCatalogRoots`.
 * @returns the merged catalog with per-root counts and diagnostics.
 */
export function buildSkillCatalog(roots: readonly SkillCatalogRoot[]): SkillCatalog {
  const skills: SkillCatalogEntry[] = []
  const sources: SkillCatalogSourceView[] = []
  const diagnostics: SkillCatalogDiagnostic[] = []
  const winners = new Map<string, SkillCatalogEntry>()

  for (const root of roots) {
    const exists = existsSync(root.path)
    const discovered = exists
      ? discoverRoot(root)
      : {
          entries: [],
          diagnostics: [{
            code: 'missing-root' as const,
            severity: 'error' as const,
            message: 'skill root does not exist',
            path: root.path,
          }],
        }
    sources.push({
      tier: root.tier,
      path: root.path,
      exists,
      skillCount: discovered.entries.length,
    })
    diagnostics.push(...discovered.diagnostics)

    for (const entry of discovered.entries) {
      const winner = winners.get(entry.name)
      if (winner === undefined) {
        winners.set(entry.name, entry)
        skills.push(entry)
        continue
      }
      diagnostics.push({
        code: 'source-conflict',
        severity: 'warning',
        message: `skill "${entry.name}" exists in more than one root; ${winner.source} wins over ${entry.source}`,
        path: entry.path,
        name: entry.name,
        chosenSource: winner.source,
        shadowedSources: [entry.source],
      })
    }
  }

  skills.sort((left, right) => compareNames(left.name, right.name))
  return { skills, sources, diagnostics }
}

interface CursorPayload {
  readonly o: number
  readonly f: string
}

/** Fingerprint the filter so a cursor cannot be replayed against another view. */
function filterFingerprint(query: SkillCatalogQuery): string {
  return createHash('sha1')
    .update(JSON.stringify({ source: query.source ?? null, includeErrors: query.includeErrors !== false }))
    .digest('hex')
    .slice(0, 12)
}

function encodeCursor(payload: CursorPayload): string {
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
}

function decodeCursor(cursor: string, fingerprint: string): number {
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))
  } catch {
    throw new SkillCatalogCursorError('cursor is not a valid skill catalog cursor')
  }
  if (typeof parsed !== 'object' || parsed === null) {
    throw new SkillCatalogCursorError('cursor is not a valid skill catalog cursor')
  }
  const payload = parsed as Partial<CursorPayload>
  if (payload.f !== fingerprint) {
    throw new SkillCatalogCursorError('cursor does not match the current skill filter')
  }
  if (typeof payload.o !== 'number' || !Number.isInteger(payload.o) || payload.o < 0) {
    throw new SkillCatalogCursorError('cursor offset is invalid')
  }
  return payload.o
}

/**
 * Filter, paginate, and report one catalog scan.
 * @param catalog - result of {@link buildSkillCatalog}.
 * @param query - source filter, error visibility, cursor, and page size.
 * @returns the page plus the cursor for the next one, or `null` at the end.
 */
export function presentSkillCatalog(
  catalog: SkillCatalog,
  query: SkillCatalogQuery = {},
): SkillCatalogPage {
  const includeErrors = query.includeErrors !== false
  const source = query.source?.trim()
  const filtered = source === undefined || source.length === 0
    ? [...catalog.skills]
    : catalog.skills.filter((skill) => skill.tier === source || skill.source === source)
  const diagnostics = includeErrors
    ? catalog.diagnostics
    : catalog.diagnostics.filter((entry) => entry.severity !== 'error')

  const limit = Math.min(
    Math.max(Math.trunc(query.limit ?? SKILLS_PAGE_DEFAULT_LIMIT), 1),
    SKILLS_PAGE_MAX_LIMIT,
  )
  const fingerprint = filterFingerprint(query)
  const offset = query.cursor === undefined || query.cursor.length === 0
    ? 0
    : decodeCursor(query.cursor, fingerprint)
  const items = filtered.slice(offset, offset + limit)
  const nextOffset = offset + items.length
  return {
    skills: items,
    items,
    sources: catalog.sources,
    diagnostics,
    nextCursor: nextOffset < filtered.length ? encodeCursor({ o: nextOffset, f: fingerprint }) : null,
    total: filtered.length,
  }
}
