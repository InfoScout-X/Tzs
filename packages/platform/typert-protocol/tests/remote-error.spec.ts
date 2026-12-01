import { describe, expect, it } from 'vitest'
import { TzsError } from '@tzs/error'
import { RemoteError, remoteErrorOf } from '@tzs/typert-protocol'

describe('RemoteError', () => {
  it('is a TzsError that keeps its Remote code, details, and cause', () => {
    const cause = new Error('backend closed')
    const error = new RemoteError('gateway/bad-request', 'name is required', { issues: [{ path: ['name'] }] }, { cause })

    expect(error).toBeInstanceOf(TzsError)
    expect(error).toMatchObject({
      name: 'RemoteError',
      code: 'gateway/bad-request',
      message: 'name is required',
      details: { issues: [{ path: ['name'] }] },
      cause,
    })
    expect(remoteErrorOf(error)).toBe(error)
  })
})
