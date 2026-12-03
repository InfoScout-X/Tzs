/**
 * Two-stage diagnostic redaction: proactive sanitize, then an independent leak gate.
 *
 * Stage 1 rewrites every text payload through `@tzs/outbound-guard` and generalizes
 * OS-user paths. Stage 2 re-scans the finished bytes with its own rule table, so a
 * hole in stage 1 still cannot ship a secret. A stage-2 hit aborts the bundle.
 *
 * 复用形态: F2 | 来源: packages/platform/outbound-guard/src/redact.ts:89
 */

import { V03_ERROR_CODES } from '@tzs/contracts'
import { TzsError } from '@tzs/error'
import { REDACTION_PLACEHOLDER, containsSecrets, redactSecrets, redactUnknown } from '@tzs/outbound-guard'

/** What replaces a generalized OS-home path. */
export const USER_HOME_PLACEHOLDER = '<USER_HOME>'

/** What replaces a generalized OS user name. */
export const USER_NAME_PLACEHOLDER = '<USER>'

/**
 * Shannon bits per character above which a token is treated as key material.
 *
 * Random key material measures ~4.8-5.0. Model ids and PascalCase class names
 * measure ~3.8-4.1, which is why 4.0 produced false breaches on ordinary
 * diagnostics such as a `...-Coder-...-Instruct` model id.
 */
const ENTROPY_THRESHOLD = 4.5

/**
 * Candidate token shape for the entropy pass.
 *
 * `.` and `/` are excluded so paths and file names never read as key material;
 * a real base64 secret that contains them still trips on its remaining runs.
 */
const ENTROPY_CANDIDATE = /[A-Za-z0-9+_=-]{20,}/gu

/** Pure hex of any length is a digest in this codebase, never a vendor key. */
const HEX_ONLY = /^[0-9a-f]+$/iu

/** One detectable credential family. */
interface SecretFamily {
  /** Stable name reported in the breach error; never contains a matched value. */
  readonly id: string
  readonly pattern: RegExp
  /** Words that must appear before the rule is worth running. */
  readonly hints: readonly string[]
}

/**
 * Stage-2 families. Each pattern is anchored on a vendor-issued prefix or an
 * assignment form, so ordinary prose and hashes stay below the noise floor.
 *
 * `openai-key` drops the leading word boundary on purpose: a tail-truncated log
 * can start mid-token, gluing `sk-…` onto the preceding run. The uppercase
 * lookahead keeps ordinary hyphenated prose (`disk-usage-report`) out.
 */
const SECRET_FAMILIES: readonly SecretFamily[] = [
  { id: 'openai-key', pattern: /sk-(?=[A-Za-z0-9_-]*[A-Z])[A-Za-z0-9_-]{16,}/gu, hints: ['sk-'] },
  // Lowercase-only key bodies carry no uppercase letter, so the mixed-case rule
  // above never fires. The digit requirement keeps hyphenated prose out: `sk-`
  // inside `disk-usage-report` is followed by a letter-only run and stops at 5.
  { id: 'openai-lowercase-key', pattern: /sk-(?=[a-z0-9]*[0-9])[a-z0-9]{20,}/gu, hints: ['sk-'] },
  { id: 'project-key', pattern: /\bsk-proj-[A-Za-z0-9_-]{16,}/gu, hints: ['sk-proj-'] },
  { id: 'scoped-key', pattern: /\bsk-ant-[A-Za-z0-9_-]{16,}/gu, hints: ['sk-ant-'] },
  { id: 'github-token', pattern: /\bgh[pousr]_[A-Za-z0-9]{20,}/gu, hints: ['gh'] },
  { id: 'github-fine-grained', pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}/gu, hints: ['github_pat_'] },
  { id: 'gitlab-token', pattern: /\bglpat-[A-Za-z0-9_-]{16,}/gu, hints: ['glpat-'] },
  { id: 'aws-access-key', pattern: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/gu, hints: ['AKIA', 'ASIA'] },
  { id: 'aws-secret-assignment', pattern: /\baws_secret_access_key\s*[=:]\s*\S{20,}/giu, hints: ['aws_secret'] },
  { id: 'google-api-key', pattern: /\bAIza[A-Za-z0-9_-]{35}\b/gu, hints: ['AIza'] },
  { id: 'slack-token', pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}/gu, hints: ['xox'] },
  { id: 'stripe-key', pattern: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}/gu, hints: ['_live_', '_test_'] },
  { id: 'webhook-secret', pattern: /\bwhsec_[A-Za-z0-9+/=]{16,}/gu, hints: ['whsec_'] },
  { id: 'npm-token', pattern: /\bnpm_[A-Za-z0-9]{30,}/gu, hints: ['npm_'] },
  { id: 'huggingface-token', pattern: /\bhf_[A-Za-z0-9]{20,}/gu, hints: ['hf_'] },
  { id: 'alibaba-access-key', pattern: /\bLTAI[A-Za-z0-9]{12,20}\b/gu, hints: ['LTAI'] },
  {
    id: 'private-key-block',
    pattern: /-----BEGIN (?:[A-Z0-9]+ )?PRIVATE KEY-----[\s\S]{0,8192}?-----END (?:[A-Z0-9]+ )?PRIVATE KEY-----/gu,
    hints: ['PRIVATE KEY'],
  },
  { id: 'private-key-header', pattern: /-----BEGIN (?:[A-Z0-9]+ )?PRIVATE KEY-----/gu, hints: ['PRIVATE KEY'] },
  { id: 'jwt', pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/gu, hints: ['eyJ'] },
  { id: 'bearer-token', pattern: /\bBearer\s+[A-Za-z0-9._~+/-]{16,}=*/giu, hints: ['Bearer'] },
  {
    id: 'assigned-secret',
    pattern:
      /\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|tenant[_-]?access[_-]?token|bot[_-]?token|verification[_-]?token|app[_-]?secret|encrypt[_-]?key|client[_-]?secret|secret[_-]?key|private[_-]?key|password|passwd)\s*[=:]\s*\S{12,}/giu,
    hints: ['key', 'token', 'secret', 'password', 'passwd', 'private'],
  },
]

/** The gate refused to ship bytes; details never carry the matched value. */
export class DoctorRedactionBreachError extends TzsError {
  constructor(message: string) {
    super(message, V03_ERROR_CODES.E28)
  }
}

/** Options for stage-1 sanitization. */
export interface SanitizeOptions {
  /** Operating-system home directory to generalize. */
  readonly homeDir?: string | undefined
  /** Operating-system user name to generalize. */
  readonly userName?: string | undefined
  /** Test seam: runs after stage 1 so a leak can be forced through to stage 2. */
  readonly afterSanitize?: ((text: string) => string) | undefined
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

function pathForms(homeDir: string): readonly string[] {
  const trimmed = homeDir.replace(/[\\/]+$/u, '')
  if (trimmed.length === 0) return []
  const forms = new Set<string>([trimmed])
  // Windows paths appear both native and forward-slashed once logged.
  forms.add(trimmed.replace(/\\/gu, '/'))
  forms.add(trimmed.replace(/\//gu, '\\'))
  return [...forms].filter((form) => form.length > 1)
}

function generalizeIdentity(text: string, options: SanitizeOptions): string {
  let output = text
  for (const form of pathForms(options.homeDir ?? '')) {
    output = output.replace(new RegExp(escapeRegExp(form), 'gu'), USER_HOME_PLACEHOLDER)
  }
  const userName = options.userName?.trim()
  // A one- or two-character name would rewrite unrelated words; skip those.
  if (userName !== undefined && userName.length >= 3) {
    output = output.replace(new RegExp(`\\b${escapeRegExp(userName)}\\b`, 'gu'), USER_NAME_PLACEHOLDER)
  }
  return output
}

/**
 * Stage-1 backstop for vendor shapes the shared redactor does not know.
 *
 * Without this, a gitlab, huggingface, stripe, or alibaba key in a log would
 * reach the stage-2 gate and abort every bundle — a permanently broken doctor.
 */
function scrubFamilies(text: string): string {
  let output = text
  const lowered = text.toLowerCase()
  for (const family of SECRET_FAMILIES) {
    if (!family.hints.some((hint) => lowered.includes(hint.toLowerCase()))) continue
    family.pattern.lastIndex = 0
    output = output.replace(family.pattern, REDACTION_PLACEHOLDER)
  }
  return output
}

/** Stage 1: rewrite one text payload into a shareable form. */
export function sanitizeDiagnosticPayload(text: string, options: SanitizeOptions = {}): string {
  const redacted = scrubFamilies(redactSecrets(generalizeIdentity(text, options)))
  return options.afterSanitize === undefined ? redacted : options.afterSanitize(redacted)
}

/**
 * Stage 1 for structured payloads: every string leaf is sanitized, keys are kept.
 *
 * `redactUnknown` runs first so shape-level rules and cycle breaking apply before
 * the walk touches individual strings.
 */
export function sanitizeDiagnosticJson<T>(value: T, options: SanitizeOptions = {}): T {
  const { value: structureSafe } = redactUnknown(value)
  return walk(structureSafe, options) as T
}

function walk(value: unknown, options: SanitizeOptions): unknown {
  if (typeof value === 'string') return sanitizeDiagnosticPayload(value, options)
  if (Array.isArray(value)) return value.map((item) => walk(item, options))
  if (typeof value !== 'object' || value === null) return value
  const output: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(value)) {
    output[sanitizeDiagnosticPayload(key, options)] = walk(item, options)
  }
  return output
}

/** Shannon entropy in bits per character. */
export function shannonEntropy(value: string): number {
  const counts = new Map<string, number>()
  for (const character of value) {
    counts.set(character, (counts.get(character) ?? 0) + 1)
  }
  let entropy = 0
  for (const count of counts.values()) {
    const probability = count / value.length
    entropy -= probability * Math.log2(probability)
  }
  return entropy
}

/** One stage-2 finding: the family name only, never the matched span. */
export interface SecretFinding {
  readonly family: string
  /** Index of the match, so a caller can point at a line without echoing it. */
  readonly index: number
}

function isKeyish(text: string, index: number, token: string): boolean {
  // A run of one repeated character (fillers, separators) carries no secret.
  if (new Set(token).size <= 6) return false
  // A pure hex digest is a checksum, not vendor key material.
  if (HEX_ONLY.test(token)) return false
  // A path's middle segment is a generated name (temp dirs carry random
  // suffixes). A token at the end of a path stays in scope, so a credential
  // appended to a URL still trips.
  const isSeparator = (character: string | undefined): boolean => character === '/' || character === '\\'
  return !(isSeparator(text[index - 1]) && isSeparator(text[index + token.length]))
}

/**
 * Stage 2: gitleaks-style three-pass scan.
 *
 * Keyword prefilter keeps the regex pass cheap, the prefix/multi-format table
 * covers vendor shapes, and the entropy pass catches whatever escapes both.
 */
export function findSecretLeaks(text: string, options: { readonly includeEntropy?: boolean } = {}): readonly SecretFinding[] {
  const findings: SecretFinding[] = []
  const seen = new Set<string>()
  const lowered = text.toLowerCase()

  for (const family of SECRET_FAMILIES) {
    if (!family.hints.some((hint) => lowered.includes(hint.toLowerCase()))) continue
    family.pattern.lastIndex = 0
    for (const match of text.matchAll(family.pattern)) {
      if (match.index === undefined) continue
      const key = `${family.id}:${String(match.index)}`
      if (seen.has(key)) continue
      seen.add(key)
      findings.push({ family: family.id, index: match.index })
    }
  }

  if (options.includeEntropy !== false) {
    for (const match of text.matchAll(ENTROPY_CANDIDATE)) {
      const token = match[0]
      if (match.index === undefined || !isKeyish(text, match.index, token)) continue
      if (shannonEntropy(token) < ENTROPY_THRESHOLD) continue
      const key = `high-entropy:${String(match.index)}`
      if (seen.has(key)) continue
      seen.add(key)
      findings.push({ family: 'high-entropy', index: match.index })
    }
  }

  return findings.sort((left, right) => left.index - right.index)
}

/**
 * Fail-closed gate: throw `E28` when any byte still looks like key material.
 *
 * The message names the family and the payload label only; the matched span is
 * never included, so the error itself is safe to log.
 */
export function assertZeroSecretLeak(payloads: Iterable<readonly [string, string]>): void {
  for (const [label, text] of payloads) {
    const findings = findSecretLeaks(text)
    if (findings.length === 0) continue
    const families = [...new Set(findings.map((finding) => finding.family))].join(', ')
    throw new DoctorRedactionBreachError(
      `diagnostic bundle aborted: ${String(findings.length)} suspected secret(s) in ${label} (${families})`,
    )
  }
}

/** True when a payload still trips either stage; handy for callers and tests. */
export function containsUnredactedSecret(text: string): boolean {
  return containsSecrets(text) || findSecretLeaks(text).length > 0
}
