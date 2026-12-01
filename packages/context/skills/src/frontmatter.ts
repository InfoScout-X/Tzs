/**
 * YAML frontmatter parser and validator for `SKILL.md` and persona markdown files.
 * @module @tzs/skills/frontmatter
 */

import { TzsError } from '@tzs/error'
import { parseDocument } from 'yaml'

/** Stable error code emitted when a skill document fails frontmatter validation. */
export const SKILL_FRONTMATTER_INVALID = 'skill-frontmatter-invalid' as const

/** Required kebab-case pattern for skill and persona identifiers. */
export const KEBAB_CASE_NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

/** Leading YAML frontmatter block delimited by `---` lines. */
const FRONTMATTER_BLOCK_PATTERN = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/

/** Parsed and validated YAML frontmatter metadata from a skill document. */
export interface SkillFrontmatter {
  /** Unique kebab-case skill identifier. */
  readonly name: string
  /** Trigger description explaining when and why the skill should be used. */
  readonly description: string
  /** Optional SPDX license identifier declared in frontmatter. */
  readonly license?: string
  /** Optional flag restricting implicit model-initiated invocation. */
  readonly disableModelInvocation?: boolean
  /** Full parsed frontmatter mapping for downstream inspection. */
  readonly raw: Readonly<Record<string, unknown>>
}

/** Parsed skill document consisting of validated frontmatter and non-empty markdown body. */
export interface ParsedSkillDocument {
  readonly frontmatter: SkillFrontmatter
  readonly body: string
}

/**
 * Error thrown when a skill markdown document has missing or invalid YAML frontmatter
 * or an empty body.
 */
export class SkillFrontmatterError extends TzsError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, SKILL_FRONTMATTER_INVALID, options)
  }
}

/** Check whether a value is a non-null plain record (not an array). */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Strip a leading UTF-8 BOM if present. */
export function stripUtf8Bom(content: string): string {
  return content.startsWith('\uFEFF') ? content.slice(1) : content
}

/**
 * Extract the raw YAML frontmatter block and trailing markdown body from a document.
 * @param markdown - Raw markdown content.
 * @returns The extracted YAML block and body, or `undefined` if no frontmatter block is present.
 */
export function extractFrontmatterBlock(
  markdown: string,
): { readonly yamlBlock: string; readonly body: string } | undefined {
  const normalized = stripUtf8Bom(markdown)
  const match = FRONTMATTER_BLOCK_PATTERN.exec(normalized)
  if (match === null) return undefined
  const yamlBlock = match[1] ?? ''
  const body = normalized.slice(match[0].length).trim()
  return { yamlBlock, body }
}

/**
 * Check whether a skill identifier is valid kebab-case.
 * @param value - Candidate skill name.
 * @returns `true` if `value` is a non-empty kebab-case identifier.
 */
export function isKebabCaseName(value: string): boolean {
  return KEBAB_CASE_NAME_PATTERN.test(value)
}

/**
 * Parse and validate YAML frontmatter (`--- ... ---`) and markdown body for a skill document.
 * Requires a valid kebab-case `name`, a non-empty `description`, and a non-empty body.
 * @param markdown - Full UTF-8 contents of a `SKILL.md` (or frontmatter-bearing persona) file.
 * @returns Validated frontmatter metadata and trimmed markdown body.
 * @throws {SkillFrontmatterError} When frontmatter is missing, malformed, incomplete, or the body is empty.
 */
export function parseSkillFrontmatter(markdown: string): ParsedSkillDocument {
  const extracted = extractFrontmatterBlock(markdown)
  if (extracted === undefined) {
    throw new SkillFrontmatterError(
      'Skill document is missing a YAML frontmatter block delimited by "---".',
    )
  }

  const doc = parseDocument(extracted.yamlBlock, { strict: true, uniqueKeys: true })
  if (doc.errors.length > 0) {
    const first = doc.errors[0]
    const detail = first === undefined ? 'unknown YAML syntax error' : (first.message.split('\n')[0] ?? first.message)
    throw new SkillFrontmatterError(`Invalid YAML frontmatter: ${detail}`)
  }

  const data: unknown = doc.toJS()
  if (!isRecord(data)) {
    throw new SkillFrontmatterError('YAML frontmatter must deserialize to a key-value mapping.')
  }

  const rawName = data.name
  if (typeof rawName !== 'string' || rawName.trim().length === 0) {
    throw new SkillFrontmatterError('Skill frontmatter is missing a non-empty "name" field.')
  }
  const name = rawName.trim()
  if (!isKebabCaseName(name)) {
    throw new SkillFrontmatterError(
      `Skill frontmatter "name" must be kebab-case (lowercase letters, digits, and single hyphens), received "${name}".`,
    )
  }

  const rawDescription = data.description
  if (typeof rawDescription !== 'string' || rawDescription.trim().length === 0) {
    throw new SkillFrontmatterError('Skill frontmatter is missing a non-empty "description" field.')
  }
  const description = rawDescription.trim()

  if (extracted.body.length === 0) {
    throw new SkillFrontmatterError('Skill document must contain a non-empty markdown body after frontmatter.')
  }

  const rawLicense = data.license
  const license = typeof rawLicense === 'string' && rawLicense.trim().length > 0
    ? rawLicense.trim()
    : undefined

  const rawDisableModelInvocation = data['disable-model-invocation']
  const disableModelInvocation = typeof rawDisableModelInvocation === 'boolean'
    ? rawDisableModelInvocation
    : undefined

  const frontmatter: SkillFrontmatter = {
    name,
    description,
    ...(license !== undefined ? { license } : {}),
    ...(disableModelInvocation !== undefined ? { disableModelInvocation } : {}),
    raw: data,
  }

  return {
    frontmatter,
    body: extracted.body,
  }
}
