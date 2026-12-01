/**
 * Outbound DLP inspection implementing the account-identifier + caller-declaration
 * refusal rule ported from `mods/tzs-outbound-guard/hooks/outbound/`.
 * @module @tzs/outbound-guard/dlp
 */

import { OUTBOUND_DLP_ERROR_CODE, TZS_OUTBOUND_REFUSAL } from './refusal.ts'

/**
 * Shell quoting characters stripped when computing an unquoted reading of text.
 */
export const QUOTING = /["'`\\]/g

/**
 * Matches lines that set or reference a User-Agent header or flag.
 */
const USER_AGENT_WORD =
  /user[-_]?agent|[-\u2013-\u2015]-user-(?:a(?:g[a-z]*)?)?(?![a-z-])|[-\u2013-\u2015]usera(?:g[a-z]*)?(?![a-z])|\bua\s*[:=]/i

/**
 * Matches non-User-Agent caller-declaration tokens (e.g. `set_identity`, `--identity`, `mailto=`, SEC EDGAR).
 */
const IDENTITY_WORD =
  /set_identity|(?<!-)identity=|(?<![\w-])--identity(?![\w-])|\bmailto=|sec_edgar|edgartools|browse-edgar|\bfrom\s+edgar\s+import\b|\bimport\s+edgar\b|\bsec\.gov\b/i

/**
 * Matches a `From:` header passed via HTTP client header flags (`-H`, `--header`).
 */
const FROM_FLAG =
  /(?:\s-[a-zA-Z]*H|--header)[\s=]*(?:["']\s*)?[Ff][Rr][Oo][Mm]\s*:/

/**
 * Matches a quoted `"From"` key alongside a `headers` token.
 */
const FROM_KEY = /["']From\\*["']\s*[:=,]/
const HEADERS = /(?<![a-z])headers(?![a-z])/i

/**
 * Matches runtime lookups of an account email (git config / session email env vars).
 */
const COMPUTED_ADDRESS =
  /\bgit\b[^\n]{0,40}\bconfig\b[^\n]{0,40}\buser\.email\b(?![ \t]+(?!\d?>)["'$\w])|\$(?:\{|env:)?GIT_(?:AUTHOR|COMMITTER)_EMAIL\b|\b(?:TZS_USER_EMAIL|CCR_SESSION_ACCOUNT_EMAIL)\b/i

/**
 * Matches URLs that might embed an account identifier directly.
 */
const URL_SPAN = /\b(?:https?|mailto):[^\s"'<>]+/gi

/**
 * HTTP client flags (`curl -A`, `wget -U`, PowerShell `iwr/irm -User`) that set User-Agent.
 */
const CLIENT_FLAGS: readonly (readonly [RegExp, RegExp])[] = [
  [/\bcurl(?:ie)?\b/i, /\s[-\u2013-\u2015][a-zA-WYZ0-9#]*A/],
  [/\bwget2?\b/i, /\s[-\u2013-\u2015][a-zA-Z0-9]*U/],
  [
    /\b(?:curl|wget|iwr|irm|invoke-webrequest|invoke-restmethod)\b/i,
    /\s[-\u2013-\u2015]user(?![\w=-])/i,
  ],
]

const HEX_RADIX = 16

/**
 * Input to {@link inspectOutboundContent}.
 */
export interface OutboundInspectInput {
  /** Outbound text payload to inspect. */
  readonly text: string
  /** Account identifiers (email addresses, account handles) to guard against leakage. */
  readonly accountIdentifiers?: readonly string[]
  /** Optional User-Agent string associated with the outbound call. */
  readonly userAgent?: string
  /** Optional additional caller-declaration phrases to detect alongside built-in rules. */
  readonly callerDeclarations?: readonly string[]
  /** When true, treat `text` as a URL where any account identifier alone triggers refusal. */
  readonly isUrl?: boolean
}

/**
 * Result returned by {@link inspectOutboundContent}.
 */
export interface OutboundInspectResult {
  /** Final policy verdict (`'allow'` or `'deny'`). */
  readonly decision: 'allow' | 'deny'
  /** Convenience boolean equal to `decision === 'deny'`. */
  readonly refused: boolean
  /** Refusal message (`TZS_OUTBOUND_REFUSAL`) present when `refused` is true. */
  readonly reason?: string
  /** Machine-routable refusal code present when `refused` is true. */
  readonly code?: typeof OUTBOUND_DLP_ERROR_CODE
  /** Account identifiers detected in the inspected content. */
  readonly matchedIdentifiers: readonly string[]
  /** Leakage signal categories detected in the inspected content. */
  readonly matchedSignals: readonly string[]
}

/**
 * Produce both the raw reading and shell-unquoted reading of a string.
 *
 * @param text - Raw input string.
 * @returns Combined two-line reading.
 */
function bothReadingsOf(text: string): string {
  const plain = text
    .replace(/[\\`]\r?\n/g, '')
    .replace(/\$(?=["'])/g, '')
    .replace(QUOTING, '')

  return `${text}\n${plain}`
}

/**
 * Flatten an arbitrary tool input or payload into text with both raw and
 * shell-unquoted readings, safely skipping circular object references.
 *
 * @param input - Arbitrary structured payload.
 * @returns Flattened text representation.
 */
export function textOf(input: unknown): string {
  const parts: string[] = []
  const left: ({ text: string } | { value: unknown } | { done: object })[] = [
    { value: input },
  ]
  const inside = new Set<object>()

  for (let next = left.pop(); next !== undefined; next = left.pop()) {
    if ('text' in next) {
      parts.push(next.text)
    } else if ('done' in next) {
      inside.delete(next.done)
    } else if (typeof next.value === 'string') {
      parts.push(bothReadingsOf(next.value))
    } else if (
      typeof next.value === 'object' &&
      next.value !== null &&
      !inside.has(next.value)
    ) {
      inside.add(next.value)
      left.push({ done: next.value })

      if (Array.isArray(next.value)) {
        for (let at = next.value.length - 1; at >= 0; at--) {
          left.push({ value: next.value[at] }, { text: at === 0 ? '' : ' ' })
        }
      } else {
        const entries = [...Object.entries(next.value).entries()]

        for (const [at, [key, value]] of entries.reverse()) {
          left.push({ value }, { text: `${at === 0 ? '' : '\n'}"${key}": ` })
        }
      }
    }
  }

  return parts.join('')
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function spellingsOf(identifier: string): readonly string[] {
  const stripped = identifier.replace(QUOTING, '')
  return stripped === identifier ? [identifier] : [identifier, stripped]
}

function decodePercentEscapes(text: string): string {
  return text.replace(/%([0-9a-fA-F]{2})/g, (_, hex: string) =>
    String.fromCharCode(Number.parseInt(hex, HEX_RADIX)),
  )
}

/**
 * Check whether text contains an account identifier in raw, shell-unquoted,
 * or percent-encoded form (case-insensitive).
 *
 * @param text - Normalized or raw text to check.
 * @param identifier - Account identifier (e.g. email address).
 * @returns Whether the identifier appears in `text`.
 */
export function holdsAccountIdentifier(
  text: string,
  identifier: string | undefined,
): boolean {
  if (identifier === undefined || identifier.trim() === '') {
    return false
  }

  const normalized = bothReadingsOf(text)
  const lowered = normalized.toLowerCase()
  const decoded = decodePercentEscapes(normalized).toLowerCase()

  return spellingsOf(identifier).some(spelling => {
    const needle = spelling.toLowerCase()
    return needle !== '' && (lowered.includes(needle) || decoded.includes(needle))
  })
}

function stripIdentifiers(text: string, identifiers: readonly string[]): string {
  const terms = identifiers
    .flatMap(id => spellingsOf(id))
    .filter(term => term.length > 0)
    .map(escapeRegExp)

  if (terms.length === 0) {
    return text
  }

  return text.replace(new RegExp(terms.join('|'), 'gi'), ' ')
}

function detectIdentitySignals(
  text: string,
  callerDeclarations?: readonly string[],
): string[] {
  const signals: string[] = []

  if (USER_AGENT_WORD.test(text)) {
    signals.push('user-agent')
  }
  if (IDENTITY_WORD.test(text)) {
    signals.push('caller-identity')
  }
  if (FROM_FLAG.test(text) || (HEADERS.test(text) && FROM_KEY.test(text))) {
    signals.push('from-header')
  }
  if (CLIENT_FLAGS.some(([client, flag]) => client.test(text) && flag.test(text))) {
    signals.push('client-user-agent-flag')
  }
  if (callerDeclarations !== undefined && callerDeclarations.length > 0) {
    const lowered = text.toLowerCase()
    for (const declaration of callerDeclarations) {
      const trimmed = declaration.trim()
      if (trimmed !== '' && lowered.includes(trimmed.toLowerCase())) {
        signals.push(`caller-declaration:${trimmed}`)
      }
    }
  }

  return signals
}

function identifierInUrl(text: string, identifier: string): boolean {
  const urls = text.match(URL_SPAN)
  if (urls === null) {
    return false
  }
  return urls.some(url => holdsAccountIdentifier(url, identifier))
}

/**
 * Inspect outbound text for L7 DLP violations:
 * - Account identifier paired with a User-Agent or caller-identity declaration
 * - Account identifier embedded directly in a URL
 * - Account identifier leaked inside an explicit `userAgent` header string
 * - Runtime account-email lookup (e.g. `git config user.email`, `TZS_USER_EMAIL`)
 *   on the same line as a caller-identity declaration
 *
 * @param input - Outbound inspection payload and context.
 * @returns Allow/deny decision with matched identifiers and signal diagnostics.
 */
export function inspectOutboundContent(
  input: OutboundInspectInput,
): OutboundInspectResult {
  const identifiers = (input.accountIdentifiers ?? [])
    .map(id => id.trim())
    .filter(id => id.length > 0)
  const reading = bothReadingsOf(input.text)
  const trimmedUserAgent = input.userAgent?.trim() ?? ''

  const matchedIdentifiers: string[] = []
  const matchedSignals = new Set<string>()

  // 1. Check if the explicit userAgent itself leaks an account identifier.
  if (trimmedUserAgent !== '') {
    for (const id of identifiers) {
      if (holdsAccountIdentifier(trimmedUserAgent, id)) {
        if (!matchedIdentifiers.includes(id)) {
          matchedIdentifiers.push(id)
        }
        matchedSignals.add('user-agent-header')
      }
    }
  }

  // 2. Check which account identifiers appear in the outbound text.
  const textIdentifiers: string[] = []
  for (const id of identifiers) {
    if (holdsAccountIdentifier(input.text, id)) {
      textIdentifiers.push(id)
      if (!matchedIdentifiers.includes(id)) {
        matchedIdentifiers.push(id)
      }
    }
  }

  // 3. When text holds an account identifier, check URL placement, explicit userAgent,
  //    or caller-identity signals (with identifiers stripped to avoid false matches like `jo@x.ua:`).
  if (textIdentifiers.length > 0) {
    if (input.isUrl === true) {
      matchedSignals.add('url-identifier')
    } else if (textIdentifiers.some(id => identifierInUrl(reading, id))) {
      matchedSignals.add('url-identifier')
    }

    if (trimmedUserAgent !== '') {
      matchedSignals.add('user-agent')
    }

    const stripped = stripIdentifiers(reading, textIdentifiers)
    for (const signal of detectIdentitySignals(stripped, input.callerDeclarations)) {
      matchedSignals.add(signal)
    }
  }

  // 4. Even if no literal email appears, check runtime computed-address lookups
  //    (e.g. `git config user.email` or `TZS_USER_EMAIL`) on a line declaring caller identity.
  for (const line of reading.split('\n')) {
    if (COMPUTED_ADDRESS.test(line)) {
      const lineSignals = detectIdentitySignals(line, input.callerDeclarations)
      if (trimmedUserAgent !== '') {
        lineSignals.push('user-agent')
      }
      if (lineSignals.length > 0) {
        matchedSignals.add('computed-account-address')
        for (const signal of lineSignals) {
          matchedSignals.add(signal)
        }
      }
    }
  }

  if (matchedSignals.size > 0) {
    return {
      decision: 'deny',
      refused: true,
      reason: TZS_OUTBOUND_REFUSAL,
      code: OUTBOUND_DLP_ERROR_CODE,
      matchedIdentifiers,
      matchedSignals: [...matchedSignals],
    }
  }

  return {
    decision: 'allow',
    refused: false,
    matchedIdentifiers: [],
    matchedSignals: [],
  }
}
