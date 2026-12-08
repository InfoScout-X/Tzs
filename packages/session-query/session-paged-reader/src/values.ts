// 复用形态: F4 | 来源: dsh-synapse-main/session-bodies.js:18 (MIT)
// sync-upstream: no
import { Buffer } from 'node:buffer'
import { PAGED_SESSION_BUDGET } from '@tzs/contracts'

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined
}

export function isSequence(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

export function jsonBytes(value: unknown): number {
  return typeof value === 'string' ? jsonStringBytes(value) : Buffer.byteLength(JSON.stringify(value), 'utf8')
}

// Writes and copies are synchronous. Sized to the largest bounded presentation
// field; an unusually large external caller can still detach losslessly.
let detachScratch: Buffer | undefined
const maxScratchBytes = Math.max(PAGED_SESSION_BUDGET.maxTextBytes, PAGED_SESSION_BUDGET.maxToolFieldBytes) * 2

/** Copy the code units to independent backing storage, even for a V8 slice. */
export function detachSlicedString(value: string): string {
  if (value.length === 0) return value
  const encoding = /[^\x00-\xff]/u.test(value) ? 'utf16le' : 'latin1'
  const bytes = value.length * (encoding === 'latin1' ? 1 : 2)
  if (bytes > maxScratchBytes) return Buffer.from(value, encoding).toString(encoding)
  const scratch = detachScratch ??= Buffer.allocUnsafe(maxScratchBytes)
  return scratch.toString(encoding, 0, scratch.write(value, 0, bytes, encoding))
}

export function copyPreview(value: string): string {
  return detachSlicedString(value.slice(0, safeEnd(value, Math.min(value.length, PAGED_SESSION_BUDGET.previewChars))))
}

function safeEnd(value: string, end: number): number {
  const left = value.charCodeAt(end - 1)
  const right = value.charCodeAt(end)
  return left >= 0xd800 && left <= 0xdbff && right >= 0xdc00 && right <= 0xdfff ? end - 1 : end
}

/** Exact serialized UTF-8 bytes, including quotes and well-formed JSON escaping. */
export function jsonStringBytes(value: string): number {
  return measureQuotedString(value, Infinity).bytes
}

function measureQuotedString(value: string, limit: number): { end: number; bytes: number } {
  const capacity = Number.isNaN(limit) ? 0 : Math.max(0, limit - 2)
  // Native regex scanning is fast for ordinary ASCII journal text. Restrict the
  // scan to the potential prefix; no unused suffix needs a length pass.
  const stop = Math.min(value.length, Math.floor(capacity))
  if (!/[^\x20-\x21\x23-\x5b\x5d-\x7e]/u.test(value.slice(0, stop))) {
    return { end: stop, bytes: stop + 2 }
  }
  let bytes = 0
  let end = 0
  while (end < stop) {
    const char = value.charCodeAt(end)
    let width = 1
    let cost: number
    if (char < 32) cost = char === 8 || char === 9 || char === 10 || char === 12 || char === 13 ? 2 : 6
    else if (char < 128) cost = char === 34 || char === 92 ? 2 : 1
    else if (char < 0x800) cost = 2
    else if (char >= 0xd800 && char <= 0xdfff) {
      const next = value.charCodeAt(end + 1)
      if (char <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) { cost = 4; width = 2 }
      else cost = 6 // Well-formed JSON.stringify escapes an unpaired surrogate.
    } else cost = 3
    if (capacity - bytes < cost) break
    bytes += cost
    end += width
  }
  return { end, bytes: bytes + 2 }
}

/** Find the largest safe prefix by serialized UTF-8 size, including JSON escapes. */
export function boundedString(value: string, limit: number, borrowed = false): {
  value: string; truncated: boolean; bytes: number
} {
  const { end, bytes } = measureQuotedString(value, limit)
  const text = value.slice(0, end)
  return { value: borrowed ? text : detachSlicedString(text), truncated: end < value.length, bytes }
}
