import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { EffectRecord, RecordError, TicketRecord, selectMany, selectOne, valueColumn } from '@tzs/contracts'
import { DATABASE_FILE, Store } from '@tzs/orchestration-store'

const scratch: string[] = []

function openStore(): Store {
  const directory = mkdtempSync(join(tmpdir(), 'tzs-boundary-'))
  scratch.push(directory)
  return new Store(join(directory, DATABASE_FILE))
}

afterEach(() => {
  for (const directory of scratch.splice(0)) rmSync(directory, { recursive: true, force: true })
})

const ticket = {
  id: '4f9c1f2a-1c8e-4f5b-9f1a-2d3c4b5a6e70',
  title: '整理发布说明',
  decisionId: '0f8e7d6c-5b4a-4392-8172-6f5e4d3c2b1a',
  mandate: {
    strength: 'explicit',
    policyVersion: 'p1',
    basis: { via: 'addressed', addressed: 'mention' },
    actor: { source: 'local', id: 'u1' },
    scope: 'personal',
  },
  channels: [{ source: 'local', thread: 'thread-1', address: { id: 'c1' } }],
  origin: { triggerId: '6a5b4c3d-2e1f-4a9b-8c7d-6e5f4a3b2c10', triggerIds: [] },
  createdAt: '2026-11-26T08:30:00.000Z',
  updatedAt: '2026-11-26T08:30:00.000Z',
  revision: 1,
  assignments: [],
}

function insertTicket(store: Store, id: string, value: unknown): void {
  store.run(
    'INSERT INTO ticket (id, ended, revision, created_at, updated_at, value) VALUES (?, 0, 1, ?, ?, ?)',
    id,
    '2026-11-26T08:30:00.000Z',
    '2026-11-26T08:30:00.000Z',
    JSON.stringify(value),
  )
}

describe('reading a row', () => {
  it('returns the validated record', () => {
    const store = openStore()
    try {
      insertTicket(store, ticket.id, ticket)
      const read = selectOne(store, TicketRecord, 'ticket', 'SELECT value FROM ticket WHERE id = ?', ticket.id)
      expect(read?.title).toBe('整理发布说明')
    } finally {
      store.close()
    }
  })

  it('reports a row that no longer matches its schema', () => {
    // A row written before a field became required is exactly the case this boundary exists
    // for: without it the reader would get an object with a missing field and fail later.
    const store = openStore()
    try {
      const { revision: _dropped, ...stale } = ticket
      insertTicket(store, ticket.id, stale)
      expect(() => selectOne(store, TicketRecord, 'ticket', 'SELECT value FROM ticket WHERE id = ?', ticket.id))
        .toThrow(RecordError)
    } finally {
      store.close()
    }
  })

  it('names the table so an operator knows which row is bad', () => {
    const store = openStore()
    try {
      insertTicket(store, ticket.id, { ...ticket, id: 'not-a-uuid' })
      expect(() => selectOne(store, TicketRecord, 'ticket', 'SELECT value FROM ticket WHERE id = ?', ticket.id))
        .toThrow(/Stored ticket row/u)
    } finally {
      store.close()
    }
  })

  it('returns undefined when no row matched', () => {
    const store = openStore()
    try {
      expect(selectOne(store, TicketRecord, 'ticket', 'SELECT value FROM ticket WHERE id = ?', 'absent')).toBeUndefined()
    } finally {
      store.close()
    }
  })

  it('validates every row of a page', () => {
    const store = openStore()
    try {
      insertTicket(store, ticket.id, ticket)
      insertTicket(store, '1b2c3d4e-5f60-4a7b-8c9d-0e1f2a3b4c5d', { ...ticket, id: '1b2c3d4e-5f60-4a7b-8c9d-0e1f2a3b4c5d' })
      const rows = selectMany(store, TicketRecord, 'ticket', 'SELECT value FROM ticket ORDER BY id')
      expect(rows).toHaveLength(2)
    } finally {
      store.close()
    }
  })
})

describe('writing a row', () => {
  it('renders a valid record for the value column', () => {
    expect(JSON.parse(valueColumn(EffectRecord, 'effect', {
      kind: 'launch',
      key: 'launch/1',
      seq: 1,
      state: 'pending',
      attempts: 0,
      due: 0,
      since: '2026-11-26T08:30:00.000Z',
      error: '',
      payload: {},
    })).key).toBe('launch/1')
  })

  it('refuses to store an invalid record at the write that caused it', () => {
    // Catching this at the write keeps the causing code on the stack, which a later read
    // cannot do.
    expect(() => valueColumn(EffectRecord, 'effect', { kind: 'notify' })).toThrow(RecordError)
  })

  it('normalizes text once, at the boundary, rather than at every reader', () => {
    const stored = JSON.parse(valueColumn(TicketRecord, 'ticket', { ...ticket, title: 'e\u0301tude' }))
    expect(stored.title).toBe('\u00e9tude')
  })
})
