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

/** Find the largest safe prefix by its serialized UTF-8 size, including escapes. */
export function boundedString(value: string, bytes: number): { value: string; truncated: boolean } {
  if (value.length <= bytes - 2 && jsonBytes(value) <= bytes) {
    return { value: detachSlicedString(value), truncated: false }
  }
  let high = Math.min(value.length, Math.max(0, bytes - 2))
  let low = 0
  while (low < high) {
    const middle = Math.ceil((low + high) / 2)
    if (jsonBytes(value.slice(0, middle)) <= bytes) low = middle
    else high = middle - 1
  }
  // Do not split a surrogate pair at the boundary.
  const end = safeEnd(value, low)
  return { value: detachSlicedString(value.slice(0, end)), truncated: end < value.length }
}
