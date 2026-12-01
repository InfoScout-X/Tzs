/**
 * Minimal, strict SemVer 2.0.0 parser and npm-style range evaluator used by the
 * compatibility preflight check without external runtime dependencies.
 * @module @tzs/compat/semver
 */

/** Parsed semantic version components. */
export interface ParsedSemVer {
  readonly major: number
  readonly minor: number
  readonly patch: number
  readonly prerelease: readonly (number | string)[]
}

const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/
const NUMERIC_ID_RE = /^(0|[1-9]\d*)$/
const PARTIAL_RE = /^(?:v|=)?(\d+|x|X|\*)(?:\.(\d+|x|X|\*))?(?:\.(\d+|x|X|\*))?(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/

type ComparatorOp = '=' | '<' | '<=' | '>' | '>='

interface Comparator {
  readonly op: ComparatorOp
  readonly version: ParsedSemVer
}

function parsePrerelease(raw: string | undefined): readonly (number | string)[] | null {
  if (raw === undefined) return []
  const parts = raw.split('.')
  const parsed: (number | string)[] = []
  for (const part of parts) {
    if (part === '') return null
    if (/^\d+$/.test(part)) {
      if (!NUMERIC_ID_RE.test(part)) return null
      parsed.push(Number(part))
    } else {
      parsed.push(part)
    }
  }
  return parsed
}

/**
 * Parse a strict semantic version string (e.g. `0.2.2-rc.5`).
 * @param input - version string to parse.
 * @returns parsed version components, or `null` if invalid.
 */
export function parseSemVer(input: string): ParsedSemVer | null {
  const match = SEMVER_RE.exec(input.trim())
  if (match === null) return null
  const majorStr = match[1]
  const minorStr = match[2]
  const patchStr = match[3]
  if (majorStr === undefined || minorStr === undefined || patchStr === undefined) return null
  const prerelease = parsePrerelease(match[4])
  if (prerelease === null) return null
  return {
    major: Number(majorStr),
    minor: Number(minorStr),
    patch: Number(patchStr),
    prerelease,
  }
}

/**
 * Compare two semantic versions according to SemVer 2.0.0 §11 precedence rules.
 * @param a - left version.
 * @param b - right version.
 * @returns negative if `a < b`, zero if equal, positive if `a > b`.
 */
export function compareSemVer(a: ParsedSemVer, b: ParsedSemVer): number {
  if (a.major !== b.major) return a.major - b.major
  if (a.minor !== b.minor) return a.minor - b.minor
  if (a.patch !== b.patch) return a.patch - b.patch

  const aPre = a.prerelease
  const bPre = b.prerelease
  if (aPre.length === 0 && bPre.length === 0) return 0
  if (aPre.length === 0) return 1
  if (bPre.length === 0) return -1

  const len = Math.min(aPre.length, bPre.length)
  for (let i = 0; i < len; i++) {
    const ai = aPre[i]
    const bi = bPre[i]
    if (ai === undefined || bi === undefined) break
    if (ai === bi) continue
    const aNum = typeof ai === 'number'
    const bNum = typeof bi === 'number'
    if (aNum && bNum) return ai - bi
    if (aNum) return -1
    if (bNum) return 1
    return ai < bi ? -1 : 1
  }
  return aPre.length - bPre.length
}

interface PartialVersion {
  readonly major: number | null
  readonly minor: number | null
  readonly patch: number | null
  readonly prerelease: readonly (number | string)[]
}

function isWildcard(token: string | undefined): boolean {
  return token === undefined || token === '*' || token === 'x' || token === 'X'
}

function parsePartial(raw: string): PartialVersion | null {
  const match = PARTIAL_RE.exec(raw.trim())
  if (match === null) return null
  const majorToken = match[1]
  const minorToken = match[2]
  const patchToken = match[3]
  const preToken = match[4]

  const major = isWildcard(majorToken) ? null : Number(majorToken)
  const minor = isWildcard(minorToken) ? null : Number(minorToken)
  const patch = isWildcard(patchToken) ? null : Number(patchToken)

  if (major !== null && !Number.isSafeInteger(major)) return null
  if (minor !== null && !Number.isSafeInteger(minor)) return null
  if (patch !== null && !Number.isSafeInteger(patch)) return null

  const prerelease = parsePrerelease(preToken)
  if (prerelease === null) return null
  if (prerelease.length > 0 && (major === null || minor === null || patch === null)) return null

  return { major, minor, patch, prerelease }
}

function zeroPrerelease(major: number, minor: number, patch: number): ParsedSemVer {
  return { major, minor, patch, prerelease: [0] }
}

function expandToken(token: string): readonly Comparator[] | null {
  if (token === '' || token.startsWith('workspace:')) return null

  if (token === '*' || token === 'x' || token === 'X') {
    return [{ op: '>=', version: zeroPrerelease(0, 0, 0) }]
  }

  // Caret range: ^major.minor.patch
  if (token.startsWith('^')) {
    const p = parsePartial(token.slice(1))
    if (p === null || p.major === null) return null
    const min: ParsedSemVer = {
      major: p.major,
      minor: p.minor ?? 0,
      patch: p.patch ?? 0,
      prerelease: p.prerelease,
    }
    let upper: ParsedSemVer
    if (p.major > 0) {
      upper = zeroPrerelease(p.major + 1, 0, 0)
    } else if (p.minor === null) {
      upper = zeroPrerelease(1, 0, 0)
    } else if (p.minor > 0) {
      upper = zeroPrerelease(0, p.minor + 1, 0)
    } else if (p.patch === null) {
      upper = zeroPrerelease(0, 1, 0)
    } else {
      upper = zeroPrerelease(0, 0, p.patch + 1)
    }
    return [
      { op: '>=', version: min },
      { op: '<', version: upper },
    ]
  }

  // Tilde range: ~major.minor.patch
  if (token.startsWith('~')) {
    const p = parsePartial(token.slice(1))
    if (p === null || p.major === null) return null
    const min: ParsedSemVer = {
      major: p.major,
      minor: p.minor ?? 0,
      patch: p.patch ?? 0,
      prerelease: p.prerelease,
    }
    const upper =
      p.minor === null
        ? zeroPrerelease(p.major + 1, 0, 0)
        : zeroPrerelease(p.major, p.minor + 1, 0)
    return [
      { op: '>=', version: min },
      { op: '<', version: upper },
    ]
  }

  // Explicit comparison operators: >=, <=, >, <, =
  const opMatch = /^(>=|<=|>|<|=)(.+)$/.exec(token)
  if (opMatch !== null) {
    const op = opMatch[1] as ComparatorOp
    const rest = opMatch[2]
    if (rest === undefined) return null
    const p = parsePartial(rest)
    if (p === null || p.major === null) return null

    if (p.minor === null) {
      if (op === '>') return [{ op: '>=', version: zeroPrerelease(p.major + 1, 0, 0) }]
      if (op === '<=') return [{ op: '<', version: zeroPrerelease(p.major + 1, 0, 0) }]
      if (op === '<') return [{ op: '<', version: zeroPrerelease(p.major, 0, 0) }]
      if (op === '>=') return [{ op: '>=', version: { major: p.major, minor: 0, patch: 0, prerelease: [] } }]
      return [
        { op: '>=', version: zeroPrerelease(p.major, 0, 0) },
        { op: '<', version: zeroPrerelease(p.major + 1, 0, 0) },
      ]
    }
    if (p.patch === null) {
      if (op === '>') return [{ op: '>=', version: zeroPrerelease(p.major, p.minor + 1, 0) }]
      if (op === '<=') return [{ op: '<', version: zeroPrerelease(p.major, p.minor + 1, 0) }]
      if (op === '<') return [{ op: '<', version: zeroPrerelease(p.major, p.minor, 0) }]
      if (op === '>=') return [{ op: '>=', version: { major: p.major, minor: p.minor, patch: 0, prerelease: [] } }]
      return [
        { op: '>=', version: zeroPrerelease(p.major, p.minor, 0) },
        { op: '<', version: zeroPrerelease(p.major, p.minor + 1, 0) },
      ]
    }

    return [
      {
        op,
        version: {
          major: p.major,
          minor: p.minor,
          patch: p.patch,
          prerelease: p.prerelease,
        },
      },
    ]
  }

  // Exact or wildcard partial version without operator
  const p = parsePartial(token)
  if (p === null) return null
  if (p.major === null) {
    return [{ op: '>=', version: zeroPrerelease(0, 0, 0) }]
  }
  if (p.minor === null) {
    return [
      { op: '>=', version: zeroPrerelease(p.major, 0, 0) },
      { op: '<', version: zeroPrerelease(p.major + 1, 0, 0) },
    ]
  }
  if (p.patch === null) {
    return [
      { op: '>=', version: zeroPrerelease(p.major, p.minor, 0) },
      { op: '<', version: zeroPrerelease(p.major, p.minor + 1, 0) },
    ]
  }
  return [
    {
      op: '=',
      version: {
        major: p.major,
        minor: p.minor,
        patch: p.patch,
        prerelease: p.prerelease,
      },
    },
  ]
}

function parseComparatorSet(clause: string): readonly Comparator[] | null {
  const trimmed = clause.trim()
  if (trimmed === '') return null

  // Hyphen range: `a - b`
  const hyphenParts = trimmed.split(/\s+-\s+/)
  if (hyphenParts.length === 2) {
    const leftRaw = hyphenParts[0]
    const rightRaw = hyphenParts[1]
    if (leftRaw === undefined || rightRaw === undefined) return null
    const left = parsePartial(leftRaw)
    const right = parsePartial(rightRaw)
    if (left === null || left.major === null || right === null || right.major === null) return null
    const lowerComp: Comparator = {
      op: '>=',
      version: {
        major: left.major,
        minor: left.minor ?? 0,
        patch: left.patch ?? 0,
        prerelease: left.prerelease,
      },
    }
    let upperComp: Comparator
    if (right.minor === null) {
      upperComp = { op: '<', version: zeroPrerelease(right.major + 1, 0, 0) }
    } else if (right.patch === null) {
      upperComp = { op: '<', version: zeroPrerelease(right.major, right.minor + 1, 0) }
    } else {
      upperComp = {
        op: '<=',
        version: {
          major: right.major,
          minor: right.minor,
          patch: right.patch,
          prerelease: right.prerelease,
        },
      }
    }
    return [lowerComp, upperComp]
  }
  if (hyphenParts.length > 2) return null

  // Normalize spaces after operators like `>= 0.2.0` -> `>=0.2.0`
  const normalized = trimmed.replace(/(>=|<=|>|<|=|\^|~)\s+/g, '$1')
  const tokens = normalized.split(/\s+/)
  const comparators: Comparator[] = []
  for (const token of tokens) {
    const expanded = expandToken(token)
    if (expanded === null) return null
    comparators.push(...expanded)
  }
  return comparators.length > 0 ? comparators : null
}

function parseRange(range: string): readonly (readonly Comparator[])[] | null {
  const trimmed = range.trim()
  if (trimmed === '') return null
  const clauses = trimmed.split('||')
  const sets: (readonly Comparator[])[] = []
  for (const clause of clauses) {
    const parsed = parseComparatorSet(clause)
    if (parsed === null) return null
    sets.push(parsed)
  }
  return sets
}

function matchesComparator(version: ParsedSemVer, comparator: Comparator): boolean {
  const cmp = compareSemVer(version, comparator.version)
  switch (comparator.op) {
    case '=':
      return cmp === 0
    case '>':
      return cmp > 0
    case '>=':
      return cmp >= 0
    case '<':
      return cmp < 0
    case '<=':
      return cmp <= 0
  }
}

/**
 * Validate whether a string is a syntactically valid SemVer range.
 * Empty strings and `workspace:` ranges are rejected.
 * @param range - SemVer range expression to validate.
 * @returns `true` if the range can be evaluated.
 */
export function isValidSemVerRange(range: string): boolean {
  return parseRange(range) !== null
}

/**
 * Test whether a concrete semantic version satisfies an npm-style SemVer range.
 * Prerelease versions participate in comparisons by default (matching Tzs `app-boot` policy).
 * @param version - concrete version string (e.g. `0.2.2-rc.5`).
 * @param range - SemVer range expression (e.g. `^0.2.0`, `>=0.2.2-rc.5 <0.3.0`).
 * @returns `true` when both inputs are valid and `version` satisfies at least one `||` clause.
 */
export function satisfiesSemVer(version: string, range: string): boolean {
  const parsedVersion = parseSemVer(version)
  if (parsedVersion === null) return false
  const sets = parseRange(range)
  if (sets === null) return false
  return sets.some((set) => set.every((comp) => matchesComparator(parsedVersion, comp)))
}
