// 复用形态: F5 | 来源: feasibility-study/35-windows-acceptance-remediation-plan.md:452-454（仅取错误码语义，代码全新）
import { describe, expect, it } from 'vitest'
import { classifyPluginFailure, parseRetryAfter } from '../src/client/failure-taxonomy.ts'

describe('A04 failure taxonomy', () => {
  it('keeps a local settings save failure apart from upstream and integrity failures', () => {
    expect(classifyPluginFailure({ operation: 'settings-save', status: 500, message: 'settings.yaml is busy' })).toMatchObject({
      code: 'PLUGIN_LOCAL_SAVE_FAILED',
      retryable: false,
      message: 'settings.yaml is busy',
    })
    expect(classifyPluginFailure({ operation: 'settings-save', code: 'stale-revision' }).code).toBe('PLUGIN_LOCAL_SAVE_FAILED')
  })

  it('classifies an integrity refusal from its code', () => {
    const failure = classifyPluginFailure({ code: 'PLUGIN_INTEGRITY_MISMATCH', status: 422 })
    expect(failure).toMatchObject({ code: 'PLUGIN_INTEGRITY_MISMATCH', retryable: false })
  })

  it('classifies an upstream 401 without retrying', () => {
    expect(classifyPluginFailure({ status: 401 })).toMatchObject({ code: 'UPSTREAM_AUTH_FAILED', retryable: false })
  })

  it('retries a 429 only by its Retry-After, never by a default delay', () => {
    expect(classifyPluginFailure({ status: 429 })).toMatchObject({ code: 'UPSTREAM_RATE_LIMITED', retryable: false })
    expect(classifyPluginFailure({ status: 429, retryAfter: '7' })).toMatchObject({
      code: 'UPSTREAM_RATE_LIMITED',
      retryAfterMs: 7000,
      retryable: true,
    })
    expect(classifyPluginFailure({
      status: 429,
      retryAfter: 'Fri, 05 Dec 2026 10:00:07 GMT',
      now: Date.parse('Fri, 05 Dec 2026 10:00:00 GMT'),
    })).toMatchObject({ retryAfterMs: 7000, retryable: true })
    expect(classifyPluginFailure({ status: 429, retryAfter: 'Fri, 05 Dec 2026 09:59:00 GMT', now: Date.parse('Fri, 05 Dec 2026 10:00:00 GMT') }))
      .toMatchObject({ retryable: false })
  })

  it('uses a delay the Host already parsed from the upstream response', () => {
    expect(classifyPluginFailure({ code: 'UPSTREAM_RATE_LIMITED', retryAfterMs: 12_000 })).toMatchObject({
      code: 'UPSTREAM_RATE_LIMITED',
      retryAfterMs: 12_000,
      retryable: true,
    })
  })

  it('parses only usable Retry-After values', () => {
    expect(parseRetryAfter(null)).toBeUndefined()
    expect(parseRetryAfter('')).toBeUndefined()
    expect(parseRetryAfter('soon')).toBeUndefined()
    expect(parseRetryAfter('0')).toBe(0)
    expect(parseRetryAfter(' 12 ')).toBe(12_000)
  })
})
