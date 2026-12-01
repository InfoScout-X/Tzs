import { describe, expect, it } from 'vitest'
import {
  ApiError,
  ERROR_CODES,
  ERROR_TABLE,
  addDays,
  decodeCursor,
  encodeCursor,
  estimateCost,
  formatCost,
  normalizeText,
  resolvePageLimit,
  roundCostDisplay,
  roundCostStorage,
  roundHalfUp,
  toUtcInstant,
  triggerDedupeKey,
  workerSessionId,
} from '@tzs/contracts'

describe('the error table', () => {
  it('maps every code to the status the specification names', () => {
    // The table is the contract clients branch on, so the statuses are pinned by name
    // rather than derived: a silent change to 409 → 400 would break every retry policy.
    expect(ERROR_TABLE['invalid-params'].status).toBe(400)
    expect(ERROR_TABLE['empty-query'].status).toBe(400)
    expect(ERROR_TABLE.unauthorized.status).toBe(401)
    expect(ERROR_TABLE['not-found'].status).toBe(404)
    expect(ERROR_TABLE['ticket-ended'].status).toBe(409)
    expect(ERROR_TABLE.conflict.status).toBe(409)
    expect(ERROR_TABLE['intervention-expired'].status).toBe(410)
    expect(ERROR_TABLE['compat-preflight-failed'].status).toBe(422)
    expect(ERROR_TABLE['content-refused'].status).toBe(422)
    expect(ERROR_TABLE['budget-exceeded'].status).toBe(429)
    expect(ERROR_TABLE['rate-limited'].status).toBe(429)
    expect(ERROR_TABLE['queue-full'].status).toBe(503)
    expect(ERROR_TABLE['provider-unavailable'].status).toBe(502)
    expect(ERROR_TABLE.internal.status).toBe(500)
  })

  it('keeps the queue-full retry delay the specification requires', () => {
    expect(ERROR_TABLE['queue-full'].retry).toEqual({ retryable: true, retryAfterMs: 30_000 })
    // A conflict is retryable but has no fixed delay: the winning writer takes as long as it takes.
    expect(ERROR_TABLE.conflict.retry).toEqual({ retryable: true })
  })

  it('describes every code in non-empty ASCII English', () => {
    for (const code of ERROR_CODES) {
      const { message, status } = ERROR_TABLE[code]
      expect(message.length).toBeGreaterThan(0)
      expect(message).toMatch(/^[\x20-\x7E]+$/u)
      expect(message).not.toMatch(/[\u4E00-\u9FFF]/u)
      expect(status).toBeGreaterThanOrEqual(400)
    }
  })

  it('renders the envelope with the field hint a client needs', () => {
    const error = new ApiError('invalid-params', 'limit must not exceed 200', { field: 'limit' })
    expect(error.status).toBe(400)
    expect(error.envelope('trace-1')).toEqual({
      error: { code: 'invalid-params', message: 'limit must not exceed 200', traceId: 'trace-1', details: { field: 'limit' } },
    })
  })

  it('omits details when there are none instead of sending null', () => {
    // `§7.5`: an absent optional field is absent, not null, so a client never has to
    // distinguish "no hint" from "hint that happens to be null".
    expect(new ApiError('not-found').envelope('t')).toEqual({
      error: { code: 'not-found', message: 'Resource not found or archived', traceId: 't' },
    })
  })
})

describe('timestamps', () => {
  it('normalizes an instant to UTC with milliseconds', () => {
    expect(toUtcInstant('2026-11-26T16:30:00+08:00')).toBe('2026-11-26T08:30:00.000Z')
  })

  it('refuses text that names no zone instead of reinterpreting it', () => {
    // `Date` would read the first as UTC midnight and the second as local time; either
    // way the stored instant is one the caller never named.
    expect(() => toUtcInstant('2026-11-26')).toThrow(/zone designator/u)
    expect(() => toUtcInstant('2026-11-26T08:30:00')).toThrow(/zone designator/u)
    expect(() => toUtcInstant('2026-11-26T08:30:00.000z')).toThrow(/zone designator/u)
    expect(() => toUtcInstant('nonsenseZ')).toThrow(/zone designator/u)
  })

  it('accepts each zone spelling the wire may carry', () => {
    expect(toUtcInstant('2026-11-26T08:30:00Z')).toBe('2026-11-26T08:30:00.000Z')
    expect(toUtcInstant('2026-11-26T08:30Z')).toBe('2026-11-26T08:30:00.000Z')
    expect(toUtcInstant('2026-11-26T16:30:00+08:00')).toBe('2026-11-26T08:30:00.000Z')
    expect(toUtcInstant('2026-11-26T08:30:00.123456Z')).toBe('2026-11-26T08:30:00.123Z')
  })

  it('adds days through the calendar so a leap day survives', () => {
    // `§7.2` forbids the 86_400_000 arithmetic exactly because of cases like this.
    expect(addDays('2028-02-28T00:00:00.000Z', 1)).toBe('2028-02-29T00:00:00.000Z')
    expect(addDays('2026-12-31T23:00:00.000Z', 1)).toBe('2027-01-01T23:00:00.000Z')
    expect(addDays('2026-03-01T00:00:00.000Z', -1)).toBe('2026-02-28T00:00:00.000Z')
  })
})

describe('money and counts', () => {
  it('rounds halves up on the magnitude rather than by binary luck', () => {
    expect(roundHalfUp(1.0000005, 6)).toBe(1.000001)
    expect(roundHalfUp(-1.0000005, 6)).toBe(-1.000001)
    expect(roundHalfUp(0.12345, 4)).toBe(0.1235)
    expect(roundCostStorage(1.0000005)).toBe(1.000001)
    expect(roundCostStorage(0.0000004)).toBe(0)
    expect(roundCostDisplay(0.12345)).toBe(0.1235)
    expect(roundCostDisplay(0.12344)).toBe(0.1234)
  })

  it('preserves the exact unrounded cost for single measurements', () => {
    expect(estimateCost(1, 0.0000004)).toBe(0.0000004)
    expect(estimateCost(3, 0.0000001)).toBe(3 * 0.0000001)
    expect(estimateCost(1, 0.0000015)).toBe(0.0000015)
  })

  it('returns null for an unknown unit price instead of claiming the work was free', () => {
    expect(estimateCost(1_000, null)).toBeNull()
    expect(estimateCost(1_000, 0)).toBe(0)
  })

  it('refuses a token count or cost that cannot be stored safely', () => {
    expect(() => estimateCost(-1, 0.001)).toThrow(/non-negative integer/u)
    expect(() => estimateCost(1.5, 0.001)).toThrow(/non-negative integer/u)
    expect(() => estimateCost(Number.MAX_SAFE_INTEGER + 2, 0.001)).toThrow(/MAX_SAFE_INTEGER/u)
    expect(() => estimateCost(10, -0.001)).toThrow(/non-negative finite/u)
    expect(() => estimateCost(10, Number.POSITIVE_INFINITY)).toThrow(/non-negative finite/u)
    expect(() => estimateCost(10, 1e15)).toThrow(/overflows/u)
  })

  it('formats at display precision and keeps null distinct from zero', () => {
    expect(formatCost(0.123456)).toBe('0.1235')
    expect(formatCost(0)).toBe('0.0000')
    expect(formatCost(null)).toBeNull()
  })
})

describe('cursors', () => {
  it('round-trips a position', () => {
    const cursor = { at: '2026-11-26T08:30:00.000Z', id: 'a b/c' }
    expect(decodeCursor(encodeCursor(cursor))).toEqual(cursor)
  })

  it('rejects a value it did not issue', () => {
    expect(decodeCursor('not-a-cursor')).toBeUndefined()
    expect(decodeCursor('|id')).toBeUndefined()
    expect(decodeCursor('2026-11-26T08:30:00.000Z|')).toBeUndefined()
    expect(decodeCursor('whenever|id')).toBeUndefined()
  })

  it('throws invalid-params instead of URIError on malformed cursor encoding', () => {
    for (const malformed of ['%E0%A4%A', '2026-11-26T08:30:00.000Z|%E0%A4%A']) {
      expect(() => decodeCursor(malformed)).toThrow(ApiError)
      expect(() => decodeCursor(malformed)).toThrow(
        expect.objectContaining({
          code: 'invalid-params',
          message: 'Malformed cursor encoding',
          details: { field: 'cursor' },
        }),
      )
    }
  })
})

describe('text normalization and page limits', () => {
  it('strips BOM, NUL, and non-printable C0/DEL controls while keeping tab, newline, CR, and NFC', () => {
    const raw = '\uFEFFe\u0301\u0000\u0007\u0008\tline1\r\n\u000B\u000C\u001Bline2\u007F'
    expect(normalizeText(raw)).toBe('\u00E9\tline1\r\nline2')
  })

  it('refuses page limits above 200 in English', () => {
    expect(() => resolvePageLimit(201)).toThrow(/limit must not exceed 200/u)
  })
})

describe('identifiers', () => {
  it('derives the trigger deduplication key from the three fields the index uses', () => {
    expect(triggerDedupeKey('local', 'thread-1', 'ext-9')).toBe('local:thread-1:ext-9')
  })

  it('derives the worker session id from the ticket', () => {
    expect(workerSessionId('t-42')).toBe('worker-t-42')
  })
})
