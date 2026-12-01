/**
 * Internal credential-redaction helpers layered on top of `@tzs/outbound-guard`
 * so both string values and credential-named object properties are scrubbed before
 * reaching audit logs, trace outputs, or retention archives (`§7.8`, T7).
 * @module @tzs/telemetry/sanitize
 */

import { REDACTION_PLACEHOLDER, redactSecrets, redactUnknown } from '@tzs/outbound-guard'

/** Object property names whose raw values always hold credentials or secrets. */
const SENSITIVE_KEY_PATTERNS: readonly RegExp[] = [
  /^(?:proxy-)?authorization$/iu,
  /^(?:x-)?api[_-]?key$/iu,
  /^(?:access|refresh|auth|session)[_-]?token$/iu,
  /^(?:client|secret|private)[_-]?(?:secret|key)$/iu,
  /^pass(?:word|wd)$/iu,
]

const AUTH_SCHEME_PREFIX = /^(bearer|basic|token|digest)\s+(.+)$/iu

function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY_PATTERNS.some(pattern => pattern.test(key))
}

function redactSensitivePropertyValue(key: string, value: unknown): {
  readonly value: unknown
  readonly redacted: boolean
} {
  if (typeof value !== 'string') {
    if (value === null || value === undefined) {
      return { value, redacted: false }
    }
    return { value: REDACTION_PLACEHOLDER, redacted: true }
  }
  if (value === '' || value === REDACTION_PLACEHOLDER) {
    return { value, redacted: false }
  }
  if (/^(?:proxy-)?authorization$/iu.test(key)) {
    const schemeMatch = AUTH_SCHEME_PREFIX.exec(value)
    if (schemeMatch !== null) {
      const scheme = schemeMatch[1] ?? ''
      const token = schemeMatch[2] ?? ''
      if (token === REDACTION_PLACEHOLDER) {
        return { value, redacted: false }
      }
      return { value: `${scheme} ${REDACTION_PLACEHOLDER}`, redacted: true }
    }
  }
  return { value: REDACTION_PLACEHOLDER, redacted: true }
}

/**
 * Recursively redact secrets in strings and credential-named properties without
 * mutating the input, safely handling circular references.
 * @param input - Arbitrary value to sanitize.
 * @returns Sanitized clone and whether any redaction occurred.
 */
export function redactPayload(input: unknown): {
  readonly value: unknown
  readonly redacted: boolean
} {
  const base = redactUnknown(input)
  let redacted = base.redacted
  const seen = new WeakMap<object, unknown>()

  function walk(node: unknown): unknown {
    if (typeof node !== 'object' || node === null) {
      return node
    }
    const existing = seen.get(node)
    if (existing !== undefined) {
      return existing
    }
    if (Array.isArray(node)) {
      const copy: unknown[] = []
      seen.set(node, copy)
      for (const item of node) {
        copy.push(walk(item))
      }
      return copy
    }
    const copy: Record<string, unknown> = {}
    seen.set(node, copy)
    for (const [key, val] of Object.entries(node)) {
      if (isSensitiveKey(key)) {
        const scrubbed = redactSensitivePropertyValue(key, val)
        if (scrubbed.redacted) {
          redacted = true
        }
        copy[key] = scrubbed.value
      } else {
        copy[key] = walk(val)
      }
    }
    return copy
  }

  return {
    value: walk(base.value),
    redacted,
  }
}

/**
 * Serialize a value to JSON safely even when circular references exist, and run
 * {@link redactSecrets} over the serialized text as a final defense-in-depth pass.
 * @param value - Value to serialize.
 * @returns Redacted JSON string and whether the string pass redacted anything further.
 */
export function stringifyRedactedJson(value: unknown): {
  readonly json: string
  readonly redacted: boolean
} {
  const ancestors: object[] = []
  const raw = JSON.stringify(value, function replacer(_key, current: unknown): unknown {
    if (typeof current === 'bigint') {
      return current.toString()
    }
    if (typeof current !== 'object' || current === null) {
      return current
    }
    while (ancestors.length > 0 && ancestors.at(-1) !== this) {
      ancestors.pop()
    }
    if (ancestors.includes(current)) {
      return '[Circular]'
    }
    ancestors.push(current)
    return current
  })
  const clean = redactSecrets(raw)
  return {
    json: clean,
    redacted: clean !== raw,
  }
}
