/**
 * SIG-style credential and secret redaction for logs, domain events, and
 * outbound text (spec §7.8 & 10 §5).
 * @module @tzs/outbound-guard/redact
 */

/**
 * Canonical placeholder replacing redacted secrets.
 */
export const REDACTION_PLACEHOLDER = '[REDACTED]' as const

interface RedactionRule {
  readonly pattern: RegExp
  readonly replace: (match: string, ...args: string[]) => string
}

const REDACTION_RULES: readonly RedactionRule[] = [
  // PEM private key blocks
  {
    pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replace: () => REDACTION_PLACEHOLDER,
  },
  // Authorization / Proxy-Authorization headers (Bearer, Basic, Token, Digest, or raw value)
  {
    pattern:
      /(\b(?:proxy-)?authorization\s*:\s*)(?:(bearer|basic|token|digest)\s+)?([^\r\n"',;]+)/gi,
    replace: (_match, prefix, scheme) =>
      scheme !== undefined && scheme !== ''
        ? `${prefix}${scheme} ${REDACTION_PLACEHOLDER}`
        : `${prefix}${REDACTION_PLACEHOLDER}`,
  },
  // JSON / object-quoted Authorization headers (e.g. {"Authorization": "Bearer ..."} or {"authorization": "raw"})
  {
    pattern:
      /(["'](?:proxy-)?authorization["']\s*:\s*)(["'])(?:(bearer|basic|token|digest)\s+)?([^\r\n"']+)(\2)/gi,
    replace: (_match, prefix, quote, scheme, value) => {
      const schemePrefix = scheme !== undefined && scheme !== '' ? `${scheme} ` : ''
      if (value === REDACTION_PLACEHOLDER) {
        return `${prefix}${quote}${schemePrefix}${value}${quote}`
      }
      return `${prefix}${quote}${schemePrefix}${REDACTION_PLACEHOLDER}${quote}`
    },
  },
  // Standalone Bearer / Basic credentials outside an explicit Authorization header
  // Skip pure lowercase words (e.g. "Basic authentication", "Bearer credentials") to avoid mangling prose.
  {
    pattern: /(\b(?:Bearer|Basic)\s+)([A-Za-z0-9._~+/=-]{8,})/g,
    replace: (match, scheme, token) =>
      token !== undefined && /^[a-z]+$/.test(token)
        ? match
        : `${scheme}${REDACTION_PLACEHOLDER}`,
  },
  // URL embedded credentials: scheme://user:pass@host
  {
    pattern: /(\b[a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+:[^/\s@]+)(@)/gi,
    replace: (_match, scheme, _creds, at) => `${scheme}${REDACTION_PLACEHOLDER}${at}`,
  },
  // JSON / header / query / env secret assignments
  {
    pattern:
      /((?:["']?)(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|session[_-]?token|client[_-]?secret|secret[_-]?key|private[_-]?key|x-api-key|password|passwd)(?:["']?)\s*[:=]\s*)(["']?)(\[REDACTED\]|[^\s"'&,;}\])]+)(\2)/gi,
    replace: (_match, prefix, quote, value) => {
      if (value === REDACTION_PLACEHOLDER) {
        return `${prefix}${quote}${value}${quote}`
      }
      return `${prefix}${quote}${REDACTION_PLACEHOLDER}${quote}`
    },
  },
  // JWT tokens (header.payload.signature)
  {
    pattern: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
    replace: () => REDACTION_PLACEHOLDER,
  },
  // Provider API keys and personal access tokens
  {
    pattern:
      /\b(?:sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}|npm_[A-Za-z0-9]{20,})\b/g,
    replace: () => REDACTION_PLACEHOLDER,
  },
]

/**
 * Redact credentials, Bearer/Basic authorization headers, API keys, and tokens
 * from text so secrets never leak into logs, domain events, or outbound messages.
 *
 * @param text - Raw text to sanitize.
 * @returns Sanitized text with sensitive values replaced by `[REDACTED]`.
 */
export function redactSecrets(text: string): string {
  if (text === '') {
    return text
  }

  let sanitized = text
  for (const rule of REDACTION_RULES) {
    sanitized = sanitized.replace(rule.pattern, (...args) => {
      const match = String(args[0])
      const captures = args
        .slice(1, -2)
        .map(part => (typeof part === 'string' ? part : ''))
      return rule.replace(match, ...captures)
    })
  }
  return sanitized
}

/**
 * Determine whether a string contains any secret pattern matched by {@link redactSecrets}.
 *
 * @param text - Raw text to inspect.
 * @returns `true` if `redactSecrets(text)` alters `text`.
 */
export function containsSecrets(text: string): boolean {
  return redactSecrets(text) !== text
}

/**
 * Recursively redact secrets inside arbitrary JSON-like structures (objects,
 * arrays, strings) without mutating the input, safely handling circular graphs.
 *
 * @param value - Value to sanitize.
 * @returns Sanitized copy and a flag indicating whether any secret was redacted.
 */
export function redactUnknown(value: unknown): {
  readonly value: unknown
  readonly redacted: boolean
} {
  const seen = new WeakMap<object, unknown>()
  let redacted = false

  function walk(node: unknown): unknown {
    if (typeof node === 'string') {
      const next = redactSecrets(node)
      if (next !== node) {
        redacted = true
      }
      return next
    }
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
      copy[key] = walk(val)
    }
    return copy
  }

  return {
    value: walk(value),
    redacted,
  }
}
