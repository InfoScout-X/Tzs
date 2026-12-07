/**
 * 复用形态: F1 | 来源: ./capabilities.client.spec.ts 的替身结构（一行 payload + 一次读 + 断言解析结果）
 *
 * The Host health board read behind the System & diagnostics section: a
 * malformed, empty or unreachable board must read as absent, never as "all ok".
 */

import { describe, expect, it } from 'vitest'
import { HOST_HEALTH_PATH, parseHostHealth, readHostHealth } from '../src/client/health.ts'

/** A board with the checks given. */
const board = (checks: unknown): unknown => ({ status: 'ok', checks })

/** A fetch stand-in answering one body with one status. */
function answering(status: number, body: unknown): typeof fetch {
  return async () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

describe('parseHostHealth', () => {
  it('keeps every check in order and reports the worst verdict', () => {
    const parsed = parseHostHealth(board([
      { name: 'store', status: 'ok' },
      { name: 'capabilities', status: 'degraded', detail: 'missingRequired: agentPresets.list' },
      { name: 'watchdog', status: 'down' },
    ]), 7)
    expect(parsed?.status).toBe('down')
    expect(parsed?.checks.map(check => check.name)).toEqual(['store', 'capabilities', 'watchdog'])
    expect(parsed?.checks[1]).toEqual({ name: 'capabilities', status: 'degraded', detail: 'missingRequired: agentPresets.list' })
    expect(parsed?.receivedAt).toBe(7)
  })

  it('treats an empty board as unreadable rather than healthy', () => {
    expect(parseHostHealth(board([]), 1)).toBeUndefined()
  })

  it('treats a malformed board as unreadable', () => {
    expect(parseHostHealth({ status: 'ok' }, 1)).toBeUndefined()
    expect(parseHostHealth(undefined, 1)).toBeUndefined()
  })

  it('drops rows it cannot read and keeps the rest', () => {
    const parsed = parseHostHealth(board([
      { name: 'store' },
      { status: 'ok' },
      { name: 'effects', status: 'degraded' },
    ]), 2)
    expect(parsed?.checks).toEqual([{ name: 'effects', status: 'degraded' }])
    expect(parsed?.status).toBe('degraded')
  })
})

describe('readHostHealth', () => {
  it('reads the board through the given carrier and stamps the page clock', async () => {
    const seen: string[] = []
    const doFetch = async (input: string) => {
      seen.push(input)
      return new Response(JSON.stringify(board([{ name: 'store', status: 'ok' }])), { status: 200 })
    }
    const parsed = await readHostHealth(doFetch, { now: () => 42 })
    expect(seen).toEqual([HOST_HEALTH_PATH])
    expect(parsed?.status).toBe('ok')
    expect(parsed?.receivedAt).toBe(42)
  })

  it('returns undefined for a non-2xx answer and for a throwing carrier', async () => {
    expect(await readHostHealth(answering(404, { checks: [] }))).toBeUndefined()
    expect(await readHostHealth(async () => { throw new Error('offline') })).toBeUndefined()
  })
})
