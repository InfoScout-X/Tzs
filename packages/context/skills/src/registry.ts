/**
 * Discovery registry for Tzs skills (`SKILL.md`), review personas (`agents/*.md`),
 * and document standards (`resources/*-standard.md`).
 * @module @tzs/skills/registry
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { normalizeText } from '@tzs/contracts'
import {
  extractFrontmatterBlock,
  parseSkillFrontmatter,
  stripUtf8Bom,
} from './frontmatter.ts'

/** Directories skipped during recursive discovery. */
const SKIP_DIRECTORIES = new Set(['node_modules', '.git', 'dist', 'lib', 'coverage'])

/** Common English filler words ignored when scoring multi-word queries. */
const QUERY_STOP_WORDS = new Set([
  'a',
  'an',
  'and',
  'as',
  'at',
  'be',
  'by',
  'for',
  'from',
  'in',
  'is',
  'it',
  'of',
  'on',
  'or',
  'the',
  'to',
  'with',
])

/** Discovered skill loaded from a `SKILL.md` file. */
export interface SkillEntry {
  readonly name: string
  readonly description: string
  readonly body: string
  readonly filePath: string
  readonly rootDir: string
  readonly license?: string
  readonly disableModelInvocation?: boolean
}

/** Discovered review persona loaded from an `agents/*.md` file. */
export interface PersonaEntry {
  readonly name: string
  readonly description: string
  readonly body: string
  readonly filePath: string
  readonly rootDir: string
  readonly license?: string
}

/** Discovered document standard loaded from a `resources/*-standard.md` file. */
export interface StandardEntry {
  readonly name: string
  readonly title: string
  readonly content: string
  readonly filePath: string
  readonly rootDir: string
}

/** Counts of assets indexed in the registry after a discovery pass. */
export interface DiscoverySummary {
  readonly skills: number
  readonly personas: number
  readonly standards: number
}

/** Escape regex special characters for exact word-boundary matching. */
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Check whether a file resides inside a `resources` ancestor directory beneath `rootDir`. */
function isUnderResourcesDir(filePath: string, rootDir: string): boolean {
  let current = dirname(filePath)
  const stop = resolve(rootDir)
  while (true) {
    if (basename(current) === 'resources') return true
    if (resolve(current) === stop) return false
    const parent = dirname(current)
    if (parent === current) return false
    current = parent
  }
}

/** Extract the first level-1 markdown heading from a document, falling back to `fallback`. */
function extractMarkdownTitle(content: string, fallback: string): string {
  const match = /^#\s+(.+)$/m.exec(content)
  return match?.[1]?.trim() || fallback
}

/** Parse a persona file, supporting frontmatter-bearing personas and plain markdown fallbacks. */
function parsePersonaFile(filePath: string, rootDir: string): PersonaEntry {
  const rawContent = stripUtf8Bom(readFileSync(filePath, 'utf8'))
  if (extractFrontmatterBlock(rawContent) !== undefined) {
    const parsed = parseSkillFrontmatter(rawContent)
    return {
      name: parsed.frontmatter.name,
      description: parsed.frontmatter.description,
      body: parsed.body,
      filePath,
      rootDir,
      ...(parsed.frontmatter.license !== undefined ? { license: parsed.frontmatter.license } : {}),
    }
  }

  const stem = basename(filePath, '.md').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
  const trimmed = rawContent.trim()
  const title = extractMarkdownTitle(trimmed, stem)
  return {
    name: stem,
    description: title,
    body: trimmed,
    filePath,
    rootDir,
  }
}

/** Tokenize a normalized lowercase query into searchable terms. */
function tokenizeQuery(normalizedQuery: string): readonly string[] {
  const rawTokens = normalizedQuery
    .split(/[^a-z0-9-]+/i)
    .map(token => token.trim())
    .filter(token => token.length > 0)

  const expanded = new Set<string>()
  for (const token of rawTokens) {
    expanded.add(token)
    if (token.includes('-')) {
      for (const part of token.split('-')) {
        if (part.length >= 2) expanded.add(part)
      }
    }
  }

  const filtered = [...expanded].filter(token => token.length >= 2 && !QUERY_STOP_WORDS.has(token))
  return filtered.length > 0 ? filtered : [...expanded]
}

/** Score a skill against a normalized lowercase query using name, description, and body triggers. */
function scoreSkill(skill: SkillEntry, normalizedQuery: string, tokens: readonly string[]): number {
  const nameLower = normalizeText(skill.name).toLowerCase()
  const descLower = normalizeText(skill.description).toLowerCase()
  const bodyLower = normalizeText(skill.body).toLowerCase()

  let score = 0

  if (nameLower === normalizedQuery) {
    score += 120
  } else if (nameLower.includes(normalizedQuery)) {
    score += 70
  }

  const phraseBoundary = new RegExp(`(^|[^a-z0-9])${escapeRegExp(normalizedQuery)}($|[^a-z0-9])`)
  const phraseDescMatch = phraseBoundary.exec(descLower)
  if (phraseDescMatch !== null) {
    // Earlier occurrences in the trigger description indicate stronger primary relevance.
    const positionBonus = Math.max(0, 10 - Math.floor(phraseDescMatch.index / 15))
    score += 45 + positionBonus
  } else if (descLower.includes(normalizedQuery)) {
    score += 30
  }

  for (const token of tokens) {
    const tokenBoundary = new RegExp(`(^|[^a-z0-9])${escapeRegExp(token)}($|[^a-z0-9])`)
    if (nameLower === token) {
      score += 35
    } else if (tokenBoundary.test(nameLower)) {
      score += 20
    } else if (nameLower.includes(token)) {
      score += 10
    }

    if (tokenBoundary.test(descLower)) {
      score += 12
    } else if (descLower.includes(token)) {
      score += 6
    }

    if (tokenBoundary.test(bodyLower)) {
      score += 2
    }
  }

  return score
}

/**
 * In-memory discovery registry indexing Tzs skills, review personas, and document standards.
 */
export class SkillRegistry {
  readonly #skills = new Map<string, SkillEntry>()
  readonly #personas = new Map<string, PersonaEntry>()
  readonly #standards = new Map<string, StandardEntry>()

  /**
   * Discover all skills (`SKILL.md`), review personas (`agents/*.md`), and
   * document standards (`resources/*-standard.md` or nested under `resources/`)
   * across one or more root directories.
   * @param roots - Directory path or list of directory paths to scan.
   * @returns Total indexed counts of skills, personas, and standards.
   */
  discover(roots: string | readonly string[]): DiscoverySummary {
    const rootList = typeof roots === 'string' ? [roots] : roots
    for (const rawRoot of rootList) {
      const rootDir = resolve(rawRoot)
      if (!existsSync(rootDir) || !statSync(rootDir).isDirectory()) continue
      this.#walkRoot(rootDir, rootDir)
    }
    return {
      skills: this.#skills.size,
      personas: this.#personas.size,
      standards: this.#standards.size,
    }
  }

  /** Remove all indexed skills, personas, and standards from the registry. */
  clear(): void {
    this.#skills.clear()
    this.#personas.clear()
    this.#standards.clear()
  }

  /** Retrieve a discovered skill by exact kebab-case name. */
  getSkill(name: string): SkillEntry | undefined {
    return this.#skills.get(name)
  }

  /** Return all discovered skills sorted alphabetically by name. */
  listSkills(): readonly SkillEntry[] {
    return [...this.#skills.values()].sort((a, b) => a.name.localeCompare(b.name))
  }

  /**
   * Match skills against a free-text query using name, trigger description, and body signals.
   * @param query - Keyword or user request text.
   * @param limit - Optional maximum number of matched skills to return.
   * @returns Matched skills ordered by descending relevance score (tie-broken alphabetically).
   */
  matchSkills(query: string, limit?: number): readonly SkillEntry[] {
    const normalizedQuery = normalizeText(query).trim().toLowerCase()
    if (normalizedQuery.length === 0) return []
    if (limit !== undefined && limit <= 0) return []

    const tokens = tokenizeQuery(normalizedQuery)
    const scored: { readonly skill: SkillEntry; readonly score: number }[] = []

    for (const skill of this.#skills.values()) {
      const score = scoreSkill(skill, normalizedQuery, tokens)
      if (score > 0) {
        scored.push({ skill, score })
      }
    }

    scored.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score
      return a.skill.name.localeCompare(b.skill.name)
    })

    const matched = scored.map(entry => entry.skill)
    return limit === undefined ? matched : matched.slice(0, limit)
  }

  /** Retrieve a discovered review persona by exact name. */
  getPersona(name: string): PersonaEntry | undefined {
    return this.#personas.get(name)
  }

  /** Return all discovered review personas sorted alphabetically by name. */
  listPersonas(): readonly PersonaEntry[] {
    return [...this.#personas.values()].sort((a, b) => a.name.localeCompare(b.name))
  }

  /** Retrieve a discovered document standard by exact name (filename without `.md`). */
  getStandard(name: string): StandardEntry | undefined {
    return this.#standards.get(name)
  }

  /** Return all discovered document standards sorted alphabetically by name. */
  listStandards(): readonly StandardEntry[] {
    return [...this.#standards.values()].sort((a, b) => a.name.localeCompare(b.name))
  }

  #walkRoot(currentDir: string, rootDir: string): void {
    const entries = readdirSync(currentDir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )

    for (const entry of entries) {
      const fullPath = join(currentDir, entry.name)
      if (entry.isDirectory()) {
        if (SKIP_DIRECTORIES.has(entry.name)) continue
        this.#walkRoot(fullPath, rootDir)
        continue
      }

      if (!entry.isFile()) continue

      if (entry.name === 'SKILL.md') {
        const parsed = parseSkillFrontmatter(readFileSync(fullPath, 'utf8'))
        const skill: SkillEntry = {
          name: parsed.frontmatter.name,
          description: parsed.frontmatter.description,
          body: parsed.body,
          filePath: fullPath,
          rootDir,
          ...(parsed.frontmatter.license !== undefined ? { license: parsed.frontmatter.license } : {}),
          ...(parsed.frontmatter.disableModelInvocation !== undefined
            ? { disableModelInvocation: parsed.frontmatter.disableModelInvocation }
            : {}),
        }
        this.#skills.set(skill.name, skill)
        continue
      }

      if (entry.name.endsWith('.md') && basename(currentDir) === 'agents') {
        const persona = parsePersonaFile(fullPath, rootDir)
        this.#personas.set(persona.name, persona)
        continue
      }

      if (entry.name.endsWith('-standard.md') && isUnderResourcesDir(fullPath, rootDir)) {
        const content = stripUtf8Bom(readFileSync(fullPath, 'utf8')).trim()
        const name = basename(fullPath, '.md')
        const title = extractMarkdownTitle(content, name)
        this.#standards.set(name, {
          name,
          title,
          content,
          filePath: fullPath,
          rootDir,
        })
      }
    }
  }
}
