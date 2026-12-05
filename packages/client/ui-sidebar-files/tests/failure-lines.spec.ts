/**
 * The file panel's failure lines: a Host that exports no endpoint reads as a
 * build problem, never as a missing file, and a refused Remote call leaves a
 * line instead of a level stuck on "loading".
 */
import { describe, expect, it } from 'vitest'
import type { RemoteFailure } from '@tzs/api-remotes/client'
import { callFailure, failureLine } from '../src/client/workspace-tree.ts'
import { de, en, es, fr, ja, pt, ru, zh } from '../src/client/locales.ts'

const translate = (messages: Record<string, string>) => ((key: string, params?: { message?: string }) => {
  const line = messages[key] ?? key
  return params?.message === undefined ? line : line.replace('{message}', params.message)
}) as never

const zhLine = failureLine(translate(zh), callFailure(new Error('transport failure for /api/workspaceFiles/list: HTTP 404')) as RemoteFailure)

describe('callFailure', () => {
  it('reads a carrier 404 as the endpoint this Host does not export', () => {
    expect(callFailure(new Error('transport failure for /api/workspaceFiles/list: HTTP 404'))).toMatchObject({
      code: 'gateway/invocation-unavailable',
      details: { endpoint: 'workspaceFiles/list' },
    })
  })

  it('keeps any other rejection a host fault', () => {
    expect(callFailure(new Error('socket closed'))).toMatchObject({ code: 'gateway/internal' })
    expect(callFailure('not an error')).toMatchObject({ code: 'gateway/internal' })
  })
})

describe('failureLine', () => {
  it('distinguishes a missing endpoint from a missing directory', () => {
    expect(zhLine).toBe(zh['error.serviceMissing'])
    expect(zhLine).not.toBe(zh['error.notFound'])
    expect(failureLine(translate(zh), { code: 'workspace-file/not-found', message: 'gone', details: {} } as RemoteFailure)).toBe(zh['error.notFound'])
  })

  it('reports an unclassified failure with its own message', () => {
    const failure = { code: 'gateway/internal', message: 'socket closed', details: {} } as RemoteFailure
    expect(failureLine(translate(en), failure)).toBe('Read failed: socket closed')
  })

  it('names the missing service in every shipped locale', () => {
    for (const messages of [zh, en, ja, es, fr, de, ru, pt]) {
      expect(messages['error.serviceMissing']).toBeTypeOf('string')
      expect(messages['error.serviceMissing']).not.toBe('')
    }
  })
})
