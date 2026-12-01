/**
 * Single-writer in-memory HealthBoard tests (`§4`, `§6`, `§8.11`, `§12.4`).
 */
import { describe, expect, it } from 'vitest'
import { HealthBoard, sanitizeHealthDetail } from '../src/health.ts'

const START = Date.parse('2026-11-26T08:30:00.000Z')

describe('HealthBoard', () => {
  it('starts healthy with no checks registered', () => {
    const board = new HealthBoard({ now: () => START })
    expect(board.status()).toBe('ok')
    expect(board.checks()).toStrictEqual([])
    expect(board.get('github')).toBeUndefined()
  })

  it('records, overwrites, and clears named checks with UTC timestamps', () => {
    let now = START
    const board = new HealthBoard({ now: () => now })

    const first = board.report('github', 'degraded', 'gh CLI is not installed')
    expect(first).toStrictEqual({
      name: 'github',
      status: 'degraded',
      detail: 'gh CLI is not installed',
      at: '2026-11-26T08:30:00.000Z',
    })
    expect(board.status()).toBe('degraded')
    expect(board.get('github')).toStrictEqual(first)

    now = START + 60_000
    const recovered = board.report('github', 'ok')
    expect(recovered).toStrictEqual({
      name: 'github',
      status: 'ok',
      at: '2026-11-26T08:31:00.000Z',
    })
    expect(board.status()).toBe('ok')
    expect(board.checks()).toHaveLength(1)

    expect(board.clear('github')).toBe(true)
    expect(board.clear('github')).toBe(false)
    expect(board.checks()).toStrictEqual([])
  })

  it('normalizes explicit timestamps with offsets to UTC', () => {
    const board = new HealthBoard({ now: () => START })
    const entry = board.report('feishu', 'down', 'Socket disconnected', '2026-11-26T16:30:00+08:00')
    expect(entry.at).toBe('2026-11-26T08:30:00.000Z')
    expect(board.status()).toBe('degraded')
  })

  it('reports degraded when any check is degraded or down', () => {
    const board = new HealthBoard({ now: () => START })
    board.report('github', 'ok')
    board.report('feishu', 'ok')
    expect(board.status()).toBe('ok')

    board.report('mcp', 'down', 'Server exited unexpectedly')
    expect(board.status()).toBe('degraded')

    board.clear('mcp')
    expect(board.status()).toBe('ok')
  })

  it('scrubs credentials from health detail templates before storing', () => {
    const board = new HealthBoard({ now: () => START })
    const entry = board.report(
      'github',
      'degraded',
      'Auth failed with Bearer secret_abc123, ghp_1234567890abcdef, sk-proj_9876543210, api_key=topsecret',
    )
    expect(entry.detail).not.toContain('secret_abc123')
    expect(entry.detail).not.toContain('ghp_1234567890abcdef')
    expect(entry.detail).not.toContain('sk-proj_9876543210')
    expect(entry.detail).not.toContain('topsecret')
    expect(entry.detail).toContain('[REDACTED]')
    expect(sanitizeHealthDetail('Normal English diagnostic message')).toBe('Normal English diagnostic message')
  })

  it('returns an immutable snapshot array from checks()', () => {
    const board = new HealthBoard({ now: () => START })
    board.report('github', 'ok')
    const snapshot = board.checks()
    snapshot.pop()
    expect(board.checks()).toHaveLength(1)
  })

  it('refuses empty names and invalid statuses', () => {
    const board = new HealthBoard({ now: () => START })
    expect(() => board.report('   ', 'ok')).toThrow(/must not be empty/u)
    expect(() => board.report('github', 'broken' as 'ok')).toThrow(/Invalid health check status/u)
  })
})
