/**
 * Directory linter validating every `SKILL.md` under a root directory.
 * @module @tzs/skills/lint
 */

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { parseDocument } from 'yaml'
import { extractFrontmatterBlock, isKebabCaseName } from './frontmatter.ts'

/** Directories skipped while recursively scanning skill trees. */
const SKIP_DIRECTORIES = new Set(['node_modules', '.git', 'dist', 'lib', 'coverage'])

/** Machine-readable diagnostic codes emitted by `lintSkillDirectory`. */
export type SkillLintIssueCode =
  | 'missing-frontmatter'
  | 'invalid-yaml'
  | 'missing-name'
  | 'invalid-name'
  | 'missing-description'
  | 'empty-body'
  | 'duplicate-name'
  | 'read-error'

/** Single validation error reported for a `SKILL.md` file or scan root. */
export interface SkillLintError {
  readonly filePath: string
  readonly code: SkillLintIssueCode
  readonly message: string
}

/** Aggregate result produced by `lintSkillDirectory`. */
export interface SkillLintResult {
  readonly ok: boolean
  readonly skillCount: number
  readonly errors: readonly SkillLintError[]
}

/** Check whether a value is a non-null plain object. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Recursively collect all `SKILL.md` paths in deterministic sorted order. */
function collectSkillFiles(dir: string, out: string[]): void {
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (SKIP_DIRECTORIES.has(entry.name)) continue
      collectSkillFiles(join(dir, entry.name), out)
    } else if (entry.isFile() && entry.name === 'SKILL.md') {
      out.push(join(dir, entry.name))
    }
  }
}

/**
 * Lint every `SKILL.md` file recursively under `rootDir`.
 * Validates YAML frontmatter syntax, required `name` and `description` fields,
 * kebab-case `name`, non-empty markdown body, and unique skill names across the tree.
 * @param rootDir - Directory to recursively inspect for `SKILL.md` files.
 * @returns Structured lint result with `ok`, total `skillCount`, and English error diagnostics.
 */
export function lintSkillDirectory(rootDir: string): SkillLintResult {
  const errors: SkillLintError[] = []
  const skillFiles: string[] = []

  try {
    const stats = statSync(rootDir)
    if (!stats.isDirectory()) {
      return {
        ok: false,
        skillCount: 0,
        errors: [
          {
            filePath: rootDir,
            code: 'read-error',
            message: `Skill root "${rootDir}" is not a directory.`,
          },
        ],
      }
    }
    collectSkillFiles(rootDir, skillFiles)
  } catch (err: unknown) {
    const detail = err instanceof Error ? err.message : String(err)
    return {
      ok: false,
      skillCount: 0,
      errors: [
        {
          filePath: rootDir,
          code: 'read-error',
          message: `Failed to scan skill directory "${rootDir}": ${detail}`,
        },
      ],
    }
  }

  const seenNames = new Map<string, string>()

  for (const filePath of skillFiles) {
    let rawContent: string
    try {
      rawContent = readFileSync(filePath, 'utf8')
    } catch (err: unknown) {
      const detail = err instanceof Error ? err.message : String(err)
      errors.push({
        filePath,
        code: 'read-error',
        message: `Failed to read skill file: ${detail}`,
      })
      continue
    }

    const extracted = extractFrontmatterBlock(rawContent)
    if (extracted === undefined) {
      errors.push({
        filePath,
        code: 'missing-frontmatter',
        message: 'Missing YAML frontmatter block delimited by "---".',
      })
      continue
    }

    const doc = parseDocument(extracted.yamlBlock, { strict: true, uniqueKeys: true })
    if (doc.errors.length > 0) {
      const first = doc.errors[0]
      const detail = first === undefined ? 'unknown YAML syntax error' : (first.message.split('\n')[0] ?? first.message)
      errors.push({
        filePath,
        code: 'invalid-yaml',
        message: `Invalid YAML frontmatter: ${detail}`,
      })
      continue
    }

    const data: unknown = doc.toJS()
    if (!isRecord(data)) {
      errors.push({
        filePath,
        code: 'invalid-yaml',
        message: 'YAML frontmatter must deserialize to a key-value mapping.',
      })
      continue
    }

    const rawName = data.name
    if (typeof rawName !== 'string' || rawName.trim().length === 0) {
      errors.push({
        filePath,
        code: 'missing-name',
        message: 'Missing required frontmatter field "name".',
      })
    } else {
      const name = rawName.trim()
      if (!isKebabCaseName(name)) {
        errors.push({
          filePath,
          code: 'invalid-name',
          message: `Frontmatter "name" must be kebab-case, received "${name}".`,
        })
      } else {
        const existingPath = seenNames.get(name)
        if (existingPath !== undefined) {
          errors.push({
            filePath,
            code: 'duplicate-name',
            message: `Duplicate skill name "${name}" already declared in "${existingPath}".`,
          })
        } else {
          seenNames.set(name, filePath)
        }
      }
    }

    const rawDescription = data.description
    if (typeof rawDescription !== 'string' || rawDescription.trim().length === 0) {
      errors.push({
        filePath,
        code: 'missing-description',
        message: 'Missing required frontmatter field "description".',
      })
    }

    if (extracted.body.length === 0) {
      errors.push({
        filePath,
        code: 'empty-body',
        message: 'Skill document body after frontmatter must not be empty.',
      })
    }
  }

  return {
    ok: errors.length === 0,
    skillCount: skillFiles.length,
    errors,
  }
}
