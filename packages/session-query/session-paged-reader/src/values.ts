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
  return Buffer.byteLength(JSON.stringify(value), 'utf8')
}

/** Copy the code units to independent backing storage, even for a V8 slice. */
export function detachSlicedString(value: string): string {
  return Buffer.from(value, 'utf16le').toString('utf16le')
}

export function copyPreview(value: string): string {
  return detachSlicedString(value.slice(0, safeEnd(value, Math.min(value.length, PAGED_SESSION_BUDGET.previewChars))))
}

function safeEnd(value: string, end: number): number {
  const left = value.charCodeAt(end - 1)
  const right = value.charCodeAt(end)
  return left >= 0xd800 && left <= 0xdbff && right >= 0xdc00 && right <= 0xdfff ? end - 1 : end
}

/** Find the largest safe prefix by serialized UTF-8 size, including JSON escapes. */
export function boundedString(value: string, bytes: number, alreadyDetached = false): { value: string; truncated: boolean } {
  const copy = (text: string) => alreadyDetached ? text : detachSlicedString(text)
  if (value.length <= bytes - 2 && jsonBytes(value) <= bytes) return { value: copy(value), truncated: false }
  let remaining = Number.isNaN(bytes) ? 0 : Math.max(0, bytes - 2)
  let end = 0
  while (end < value.length) {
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
    if (remaining < cost) break
    remaining -= cost
    end += width
  }
  return { value: copy(value.slice(0, end)), truncated: end < value.length }
}
