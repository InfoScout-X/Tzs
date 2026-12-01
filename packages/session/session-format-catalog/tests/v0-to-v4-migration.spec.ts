import { describe, expect, it } from 'vitest'
import { createSessionFormatCatalogWithChildren, sessionFormatCatalog } from '@tzs/session-format-catalog'
import {
  releasedV4SessionFormatCodec,
  assertReleasedV4Header,
} from '@tzs/session-format-v3-to-v4'
import { resolveSessionOwnerKind } from '@tzs/session'

describe('Slice S2: Session Format v0 -> v4 Migration & ownerKind', () => {
  it('migrates a historical v0 header + event log through v0->v1->v2->v3->v4 cleanly', () => {
    const legacyHeader = {
      type: 'session',
      version: 0,
      id: 'sess-legacy-v0',
      createdAt: 1700000000000,
      delegationDepth: 0,
    }
    const headerRead = sessionFormatCatalog.readHeader(legacyHeader)
    expect(headerRead.status).toBe('migration-required')
    if (headerRead.status === 'migration-required') {
      expect(headerRead.storedVersion).toBe(0)
      expect(headerRead.targetVersion).toBe(4)
      expect(headerRead.header.version).toBe(4)
      expect(headerRead.header.id).toBe('sess-legacy-v0')
      expect(resolveSessionOwnerKind(headerRead.header as { ownerKind?: 'direct' })).toBe('direct')
    }

    const v0Rows = [
      {
        type: 'turn/start',
        seq: 0,
        time: 1700000000001,
        data: { turn: 1 },
      },
      {
        type: 'step/start',
        seq: 1,
        time: 1700000000002,
        data: { turn: 1, step: 1 },
      },
      {
        type: 'request/header',
        seq: 2,
        time: 1700000000003,
        data: {
          header: {
            config: { provider: 'workbuddy', model: 'hy4flash' },
            system: 'Legacy system prompt',
          },
          reason: 'initial',
        },
      },
      {
        type: 'user/message',
        seq: 3,
        time: 1700000000004,
        surfaceOp: 'append',
        data: {
          role: 'user',
          id: 'msg-v0-1',
          content: [{ type: 'text', text: 'Legacy prompt text' }],
          source: { kind: 'user' },
        },
      },
      {
        type: 'step/end',
        seq: 4,
        time: 1700000000005,
        data: { turn: 1, step: 1 },
      },
      {
        type: 'turn/end',
        seq: 5,
        time: 1700000000006,
        data: { turn: 1, reason: { kind: 'completed' } },
      },
    ]

    const catalog = createSessionFormatCatalogWithChildren([])
    const restore = catalog.createRestore(legacyHeader, {
      recovery: 'strict',
      validation: 'transformed',
    })
    for (const row of v0Rows) {
      restore.decodeRow(row)
    }
    const artifact = restore.finish()
    expect(artifact.header.version).toBe(4)
    expect(artifact.events.some(e => e.type === 'system/message')).toBe(true)
    expect(artifact.events.some(e => e.type === 'user/message')).toBe(true)
  })

  it('admits valid ownerKind values on v4 headers, defaults omitted to direct, and rejects invalid ownerKind', () => {
    for (const ownerKind of ['direct', 'superagent-router', 'superagent-worker'] as const) {
      const encoded = releasedV4SessionFormatCodec.encodeHeader(
        {
          version: 4,
          id: `sess-${ownerKind}`,
          createdAt: 1700000000000,
          isSeeded: false,
          delegationDepth: 0,
          ownerKind,
        },
        0,
      )
      expect(encoded['ownerKind']).toBe(ownerKind)
      const decoded = releasedV4SessionFormatCodec.decodeHeader(encoded)
      expect(decoded['ownerKind']).toBe(ownerKind)
      assertReleasedV4Header(decoded)
    }

    const omittedHeader = {
      version: 4,
      id: 'sess-no-owner',
      createdAt: 1700000000000,
      isSeeded: false,
      delegationDepth: 0,
    }
    assertReleasedV4Header(omittedHeader)
    expect(resolveSessionOwnerKind(omittedHeader as { ownerKind?: 'direct' })).toBe('direct')

    expect(() =>
      assertReleasedV4Header({
        version: 4,
        id: 'sess-bad-owner',
        createdAt: 1700000000000,
        isSeeded: false,
        delegationDepth: 0,
        ownerKind: 'rogue-mode',
      }),
    ).toThrow(/ownerKind/)
  })
})
