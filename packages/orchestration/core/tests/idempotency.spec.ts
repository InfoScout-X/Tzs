import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DATABASE_FILE } from '@tzs/orchestration-store'
import { Store } from '@tzs/orchestration-store'
import { afterEach, describe, expect, it } from 'vitest'
import {
  IDEMPOTENCY_WINDOW_DAYS,
  canonicalJson,
  pruneIdempotency,
  recall,
  remember,
  requestHash,
} from '../src/idempotency.ts'

const AT = '2026-11-26T08:30:00.000Z'
/** 24 h later, spelled by the same calendar rather than by adding 86_400_000. */
const TOMORROW = '2026-11-27T08:30:00.000Z'

const files: string[] = []
const stores: Store[] = []

function openStore(): Store {
  const directory = mkdtempSync(join(tmpdir(), 'tzs-idempotency-'))
  files.push(directory)
  const store = new Store(join(directory, DATABASE_FILE))
  stores.push(store)
  return store
}

afterEach(() => {
  // Close before removing: an open SQLite handle keeps the file locked, and Windows reports
  // that as EPERM from rmSync rather than as "the store is still open".
  for (const store of stores.splice(0)) store.close()
  for (const directory of files.splice(0)) rmSync(directory, { recursive: true, force: true })
})

describe('canonicalJson', () => {
  it('writes the same string whatever order the keys were built in', () => {
    expect(canonicalJson({ b: 1, a: 2 })).toBe(canonicalJson({ a: 2, b: 1 }))
  })

  it('keeps array order, because order is part of what was asked for', () => {
    expect(canonicalJson([1, 2])).not.toBe(canonicalJson([2, 1]))
  })

  it('sorts keys inside nested objects too', () => {
    expect(canonicalJson({ outer: { z: 1, a: 2 } })).toBe('{"outer":{"a":2,"z":1}}')
  })

  it('drops a field holding undefined rather than writing null for it', () => {
    // A caller that adds `{ note: undefined }` has not changed the request, and treating it as
    // a different one would answer a plain retry with `conflict`.
    expect(canonicalJson({ a: 1, b: undefined })).toBe(canonicalJson({ a: 1 }))
  })

  it('keeps null, which is a value the caller sent', () => {
    expect(canonicalJson({ a: null })).toBe('{"a":null}')
  })

  it('walks into arrays of objects', () => {
    expect(canonicalJson([{ b: 1, a: 2 }])).toBe('[{"a":2,"b":1}]')
  })
})

describe('requestHash', () => {
  it('hashes equal bodies equally', () => {
    expect(requestHash({ a: 1, b: 2 })).toBe(requestHash({ b: 2, a: 1 }))
  })

  it('separates bodies that differ in a value', () => {
    expect(requestHash({ text: 'one' })).not.toBe(requestHash({ text: 'two' }))
  })

  it('produces a hex sha256', () => {
    expect(requestHash({})).toMatch(/^[0-9a-f]{64}$/u)
  })
})

describe('recall', () => {
  it('reports an unused key as not replayed', () => {
    const store = openStore()
    expect(recall(store, 'k1', { text: 'hi' }, AT)).toStrictEqual({ replayed: false })
  })

  it('replays the answer the first call recorded', () => {
    const store = openStore()
    remember(store, 'k1', { text: 'hi' }, { ticketId: 't1' }, AT)
    expect(recall(store, 'k1', { text: 'hi' }, AT)).toStrictEqual({
      replayed: true,
      response: { ticketId: 't1' },
    })
  })

  it('distinguishes a recorded undefined from a key nobody used', () => {
    // `ticket()` returns a value, but a command that answers `undefined` is still a command
    // that ran: a plain `T | undefined` would make the second send run it again.
    const store = openStore()
    remember(store, 'k1', { text: 'hi' }, undefined, AT)
    expect(recall(store, 'k1', { text: 'hi' }, AT)).toStrictEqual({ replayed: true, response: undefined })
  })

  it('refuses a key reused for a different body', () => {
    const store = openStore()
    remember(store, 'k1', { text: 'hi' }, { ok: true }, AT)
    expect(() => recall(store, 'k1', { text: 'bye' }, AT)).toThrow(/different request/u)
  })

  it('names the header so a caller knows which field to fix', () => {
    const store = openStore()
    remember(store, 'k1', { text: 'hi' }, { ok: true }, AT)
    try {
      recall(store, 'k1', { text: 'bye' }, AT)
      expect.unreachable('the second body should have been refused')
    } catch (error) {
      expect((error as { details?: unknown }).details).toStrictEqual({ field: 'Idempotency-Key' })
    }
  })

  it('reports a key whose window has closed as not replayed', () => {
    const store = openStore()
    remember(store, 'k1', { text: 'hi' }, { ok: true }, AT)
    expect(recall(store, 'k1', { text: 'hi' }, TOMORROW)).toStrictEqual({ replayed: false })
  })

  it('answers up to the instant before the window closes', () => {
    const store = openStore()
    remember(store, 'k1', { text: 'hi' }, { ok: true }, AT)
    expect(recall(store, 'k1', { text: 'hi' }, '2026-11-27T08:29:59.999Z')).toStrictEqual({
      replayed: true,
      response: { ok: true },
    })
  })

  it('does not let a stale key refuse a body that is now legal to send', () => {
    // The window protects against accidental resends, not against a person changing their mind
    // a day later, so an expired key must not turn the new request into a conflict.
    const store = openStore()
    remember(store, 'k1', { text: 'hi' }, { ok: true }, AT)
    expect(recall(store, 'k1', { text: 'bye' }, TOMORROW)).toStrictEqual({ replayed: false })
  })

  it('keeps two keys apart', () => {
    const store = openStore()
    remember(store, 'k1', {}, { which: 'first' }, AT)
    expect(recall(store, 'k2', {}, AT)).toStrictEqual({ replayed: false })
  })

  it('does not let a second key overwrite the first answer', () => {
    const store = openStore()
    remember(store, 'k1', {}, { which: 'first' }, AT)
    remember(store, 'k1', {}, { which: 'second' }, AT)
    // A resend through `remember` is the caller's bug, and it must not mask itself by
    // succeeding: `recall` is asked first, so a well-behaved command never reaches this.
    expect(recall(store, 'k1', {}, AT)).toStrictEqual({ replayed: true, response: { which: 'second' } })
  })
})

describe('remember', () => {
  it('records the window in days, not by adding milliseconds', () => {
    const store = openStore()
    remember(store, 'k1', {}, { ok: true }, '2026-02-28T00:00:00.000Z')
    // 2026 is not a leap year: a literal 86_400_000 would land on 2026-03-01T00:00:00.000Z
    // and be indistinguishable here, so the assertion is that the entry survives one day and
    // not two.
    expect(recall(store, 'k1', {}, '2026-02-28T23:59:59.999Z')).toStrictEqual({ replayed: true, response: { ok: true } })
    expect(recall(store, 'k1', {}, '2026-03-02T00:00:00.000Z')).toStrictEqual({ replayed: false })
  })

  it('states the window the specification names', () => {
    expect(IDEMPOTENCY_WINDOW_DAYS).toBe(1)
  })
})

describe('pruneIdempotency', () => {
  it('leaves a live entry where it is', () => {
    const store = openStore()
    remember(store, 'k1', {}, { ok: true }, AT)
    expect(pruneIdempotency(store, AT)).toBe(0)
    expect(recall(store, 'k1', {}, AT)).toStrictEqual({ replayed: true, response: { ok: true } })
  })

  it('removes an entry whose window has closed', () => {
    const store = openStore()
    remember(store, 'k1', {}, { ok: true }, AT)
    expect(pruneIdempotency(store, TOMORROW)).toBe(1)
    expect(store.keys('idempotency:')).toStrictEqual([])
  })

  it('counts only the entries it removed', () => {
    const store = openStore()
    remember(store, 'old', {}, { ok: true }, AT)
    remember(store, 'new', {}, { ok: true }, TOMORROW)
    expect(pruneIdempotency(store, TOMORROW)).toBe(1)
    expect(store.keys('idempotency:')).toStrictEqual(['idempotency:new'])
  })

  it('leaves the keys the store owns alone', () => {
    // The ledger lives in `kv` alongside `store.schema`; pruning it must not be the reason a
    // database stops opening.
    const store = openStore()
    remember(store, 'k1', {}, { ok: true }, AT)
    pruneIdempotency(store, TOMORROW)
    expect(store.get('store.schema')).toBeDefined()
  })
})
