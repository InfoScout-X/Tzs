import { describe, expect, it } from 'vitest'
import {
  ApiError,
  MemorySearchQuery,
  TicketDecideRequest,
  TicketInputRequest,
  TicketListQuery,
  TriggerRequest,
  parseRequest,
  resolveSearchQuery,
} from '@tzs/contracts'

describe('trigger intake', () => {
  it('accepts the request the specification documents', () => {
    const parsed = parseRequest(TriggerRequest, {
      source: 'local',
      thread: 'thread-1',
      externalId: 'ext-1',
      text: '整理这次发布说明',
      sender: { id: 'u1', name: 'Boss' },
    })
    expect(parsed.text).toBe('整理这次发布说明')
    expect(parsed.sender?.name).toBe('Boss')
  })

  it('refuses empty and whitespace-only text and names the field', () => {
    // `§8.1`'s failure example carries `details.field = "text"`, so the hint is part of
    // the contract rather than a nicety.
    for (const blank of ['', '   \t\n ', '\uFEFF\u0000']) {
      expect(() => parseRequest(TriggerRequest, { source: 'local', thread: 't', externalId: 'e', text: blank }))
        .toThrow(expect.objectContaining({ code: 'invalid-params', details: { field: 'text' } }))
    }
  })

  it('refuses an unknown field instead of dropping it silently', () => {
    expect(() =>
      parseRequest(TriggerRequest, { source: 'local', thread: 't', externalId: 'e', text: 'x', extra: 1 }),
    ).toThrow(ApiError)
  })

  it('strips a byte-order mark and normalizes the text', () => {
    const parsed = parseRequest(TriggerRequest, { source: 'local', thread: 't', externalId: 'e', text: '\uFEFFabc' })
    expect(parsed.text).toBe('abc')
  })
})

describe('ticket input', () => {
  it('accepts non-empty text and normalizes it', () => {
    const parsed = parseRequest(TicketInputRequest, { text: '\uFEFFe\u0301\u0000\tok' })
    expect(parsed.text).toBe('\u00E9\tok')
  })

  it('refuses empty and whitespace-only text as invalid-params', () => {
    for (const blank of ['', '   \t\n ', '\uFEFF\u0000']) {
      expect(() => parseRequest(TicketInputRequest, { text: blank }))
        .toThrow(expect.objectContaining({ code: 'invalid-params', details: { field: 'text' } }))
    }
  })
})

describe('ticket listing', () => {
  it('accepts an absent limit and applies no default of its own', () => {
    // The default belongs to the handler; a schema that invented one here would make the
    // "limit was omitted" case indistinguishable from "limit=50".
    expect(parseRequest(TicketListQuery, {}).limit).toBeUndefined()
  })

  it('refuses a limit above the ceiling with the specification wording', () => {
    expect(() => parseRequest(TicketListQuery, { limit: '201' }))
      .toThrow(expect.objectContaining({ details: { field: 'limit' }, message: 'limit must not exceed 200' }))
  })

  it('refuses a non-integer limit', () => {
    expect(() => parseRequest(TicketListQuery, { limit: '2.5' })).toThrow(ApiError)
  })

  it('coerces the query string a real request carries', () => {
    expect(parseRequest(TicketListQuery, { limit: '20' }).limit).toBe(20)
    expect(parseRequest(TicketListQuery, { stage: 'person' }).stage).toBe('person')
  })

  it('refuses a stage that is not in the filter set', () => {
    expect(() => parseRequest(TicketListQuery, { stage: 'queued' })).toThrow(ApiError)
  })
})

describe('ticket decisions', () => {
  it('requires non-empty text for an answer', () => {
    expect(() => parseRequest(TicketDecideRequest, { action: 'answer' }))
      .toThrow(expect.objectContaining({ code: 'invalid-params', details: { field: 'text' } }))
    for (const blank of ['', '   \t\n ', '\uFEFF\u0000']) {
      expect(() => parseRequest(TicketDecideRequest, { action: 'answer', text: blank }))
        .toThrow(expect.objectContaining({ code: 'invalid-params', details: { field: 'text' } }))
    }
  })

  it('accepts an answer with text', () => {
    expect(parseRequest(TicketDecideRequest, { action: 'answer', text: '用方案 B' }).text).toBe('用方案 B')
  })

  it('leaves text optional for the other actions', () => {
    expect(parseRequest(TicketDecideRequest, { action: 'accept' }).text).toBeUndefined()
  })
})

describe('memory search', () => {
  it('answers an empty query with its own code, not invalid-params', () => {
    // The client fixes this by typing something, so telling them "Invalid request parameters" would be wrong.
    expect(() => resolveSearchQuery('')).toThrow(expect.objectContaining({ code: 'empty-query' }))
    expect(() => resolveSearchQuery(undefined)).toThrow(expect.objectContaining({ code: 'empty-query' }))
    expect(() => resolveSearchQuery('   ')).toThrow(expect.objectContaining({ code: 'empty-query' }))
  })

  it('switches to the trigram index at three characters', () => {
    expect(resolveSearchQuery('编排').trigram).toBe(false)
    expect(resolveSearchQuery('编排器').trigram).toBe(true)
    // Counted in code points, so an emoji or a surrogate pair is one character.
    expect(resolveSearchQuery('😀😀').trigram).toBe(false)
    expect(resolveSearchQuery('😀😀😀').trigram).toBe(true)
  })

  it('accepts a query through the schema without validating it twice', () => {
    expect(parseRequest(MemorySearchQuery, { q: '设计' }).q).toBe('设计')
  })
})
