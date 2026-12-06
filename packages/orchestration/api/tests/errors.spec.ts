/**
 * The `§8.0` error matrix, code by code.
 *
 * `§12.4` item 2 asks that every code in the table be reproducible one at a time. Most of
 * them cannot be provoked through a route yet — nothing on this build produces a
 * `provider-unavailable`, and pretending otherwise would mean inventing a failure the
 * product does not have. What the transport owns is narrower and fully testable: for every
 * code in the closed list, the status, the envelope, the field hints and the retry advice
 * come out the way the table says. This file pins that, so a route that starts producing one
 * of the remaining codes finds the rendering already proven.
 */
import type { ServerResponse } from 'node:http'
import { describe, expect, it } from 'vitest'
import { ApiError, ERROR_CODES, ERROR_TABLE, type ErrorCode } from '@tzs/contracts'
import { writeFailure } from '../src/index.ts'

interface Captured {
  readonly status: number
  readonly headers: Readonly<Record<string, string>>
  readonly body: Record<string, unknown>
}

/** Stand in for the response object: `writeFailure` only writes a head and a body. */
function capture(): { response: ServerResponse; result: () => Captured } {
  let status = 0
  let headers: Record<string, string> = {}
  let payload = ''
  const response = {
    writeHead(code: number, given: Record<string, string> = {}): void {
      status = code
      headers = given
    },
    end(body?: string): void {
      payload = body ?? ''
    },
  } as unknown as ServerResponse
  return {
    response,
    result: () => ({
      status,
      headers,
      body: JSON.parse(payload) as Record<string, unknown>,
    }),
  }
}

function render(error: unknown, traceId = 'trace-1'): Captured {
  const sink = capture()
  writeFailure(sink.response, error, traceId)
  return sink.result()
}

describe('every code in the closed list renders', () => {
  it('answers each code with the status the table names', () => {
    for (const code of ERROR_CODES) {
      const rendered = render(new ApiError(code))
      expect(rendered.status, code).toBe(ERROR_TABLE[code].status)
      const error = rendered.body['error'] as Record<string, unknown>
      expect(error['code'], code).toBe(code)
    }
  })

  it('sends the table message rather than an empty one', () => {
    for (const code of ERROR_CODES) {
      const error = render(new ApiError(code)).body['error'] as Record<string, unknown>
      expect(error['message'], code).toBe(ERROR_TABLE[code].message)
      expect((error['message'] as string).length, code).toBeGreaterThan(0)
    }
  })

  it('stamps the trace of the request that failed', () => {
    for (const code of ERROR_CODES) {
      const error = render(new ApiError(code), `trace-${code}`).body['error'] as Record<string, unknown>
      expect(error['traceId'], code).toBe(`trace-${code}`)
    }
  })

  it('omits details rather than sending null', () => {
    const error = render(new ApiError('not-found')).body['error'] as Record<string, unknown>
    // A `details: null` would make every client check for two absences; the key simply is not
    // there when there is nothing to say.
    expect(Object.hasOwn(error, 'details')).toBe(false)
  })

  it('carries the field hint when the code has one', () => {
    const error = render(new ApiError('invalid-params', 'limit must not exceed 200', { field: 'limit' })).body[
      'error'
    ] as Record<string, unknown>
    expect(error['details']).toStrictEqual({ field: 'limit' })
  })
})

describe('retry advice', () => {
  it('sets retry-after exactly for the codes whose delay is fixed', () => {
    for (const code of ERROR_CODES) {
      const advice = ERROR_TABLE[code].retry
      const rendered = render(new ApiError(code))
      const header = rendered.headers['retry-after']
      // `retryAfterMs` is optional on the retryable arm only, so the presence test is what
      // narrows it: a code that is retryable without a delay has no header to send.
      if (advice.retryable && 'retryAfterMs' in advice) {
        expect(header, code).toBe(String(Math.ceil(advice.retryAfterMs / 1000)))
      } else {
        // A retry-after on a code the table does not time would be an invitation to hammer a
        // failure whose cause nothing is fixing.
        expect(header, code).toBeUndefined()
      }
    }
  })

  it('sends thirty seconds for a full queue, because the specification says so', () => {
    expect(render(new ApiError('queue-full')).headers['retry-after']).toBe('30')
  })

  it('sends no delay for conflict, which is retryable but untimed', () => {
    const header = render(new ApiError('conflict')).headers['retry-after']
    expect(header).toBeUndefined()
  })

  it('forwards the upstream Retry-After an UPSTREAM_RATE_LIMITED carried in details', () => {
    const rendered = render(new ApiError('UPSTREAM_RATE_LIMITED', undefined, { retryAfterMs: 12_000 }))
    expect(rendered.status).toBe(429)
    expect(rendered.headers['retry-after']).toBe('12')
    expect((rendered.body['error'] as Record<string, unknown>)['details']).toStrictEqual({ retryAfterMs: 12_000 })
  })

  it('keeps 401, 429, integrity refusal and local save failure as four different answers', () => {
    expect(render(new ApiError('UPSTREAM_AUTH_FAILED')).status).toBe(401)
    const limited = render(new ApiError('UPSTREAM_RATE_LIMITED', undefined, { retryAfterMs: 4_000 }))
    expect(limited.status).toBe(429)
    expect(limited.headers['retry-after']).toBe('4')
    expect(render(new ApiError('PLUGIN_INTEGRITY_MISMATCH')).status).toBe(422)
    // A settings write the Host refused is not an upstream problem: a 4xx, no retry advice.
    const localSave = render(new ApiError('invalid-params', 'settings could not be saved'))
    expect(localSave.status).toBe(400)
    expect(localSave.headers['retry-after']).toBeUndefined()
  })
})

describe('failures that are not ApiError', () => {
  it('reports an unknown throw as internal without repeating its message', () => {
    const secret = 'connect ECONNREFUSED 10.0.0.7:5432'
    const rendered = render(new Error(secret))
    expect(rendered.status).toBe(500)
    const error = rendered.body['error'] as Record<string, unknown>
    // A driver message on the wire names hosts, ports and sometimes credentials; the envelope
    // says `internal` and the trace id is what connects it to the real cause.
    expect(error['code']).toBe('internal')
    expect(error['message']).toBe(ERROR_TABLE.internal.message)
    expect(JSON.stringify(rendered.body)).not.toContain('10.0.0.7')
  })

  it('keeps the cause chain for the log without putting it on the wire', () => {
    const cause = new Error('inner')
    const failure = new ApiError('internal', undefined, undefined, { cause })
    expect(failure.cause).toBe(cause)
    expect(JSON.stringify(render(failure).body)).not.toContain('inner')
  })

  it('survives a thrown non-error, which is what a rejected promise often carries', () => {
    const rendered = render('something went wrong')
    expect(rendered.status).toBe(500)
    expect((rendered.body['error'] as Record<string, unknown>)['code']).toBe('internal')
  })
})

/**
 * The codes a caller can reach this build through. The rest of the table is rendered above
 * but not provoked: no route produces them yet.
 */
const REACHABLE: readonly ErrorCode[] = [
  'unauthorized',
  'invalid-params',
  'empty-query',
  'not-found',
  'ticket-ended',
  'TICKET_ACCEPTANCE_NOT_READY',
  'not-terminal',
  'stale-revision',
  'lease-epoch-mismatch',
  'conflict',
  'compaction-unavailable',
  'intervention-expired',
  'queue-full',
  'rate-limited',
  'watchdog-action-failed',
  // §6.1 bundle routes: `DELETE` of an unselected name and any failed transaction.
  'bundle-not-found',
  'bundle-install-failed',
  // §6.1: a named patch that is absent or escapes the profile.
  'bundle-patch-missing',
  // §14.2/G1 `GET /capabilities`: the route exists, but this composition wires no report.
  'capability-report-unavailable',
  // A04 plugin load integrity gate and A12 upstream 401/429 classification.
  'PLUGIN_INTEGRITY_MISMATCH',
  'UPSTREAM_AUTH_FAILED',
  'UPSTREAM_RATE_LIMITED',
  'internal',
]

describe('what this build can and cannot provoke', () => {
  it('names the reachable codes as a subset of the closed list', () => {
    for (const code of REACHABLE) expect(ERROR_CODES).toContain(code)
  })

  it('leaves the unreachable ones rendering correctly for the day a route produces them', () => {
    const unreachable = ERROR_CODES.filter(code => !REACHABLE.includes(code))
    // Enumerated rather than merely counted: the day one of these gains a route, the list
    // here has to be edited on purpose instead of drifting.
    expect(unreachable.toSorted()).toStrictEqual(
      [
        'approval-timeout',
        'browser-driver-unavailable',
        'budget-exceeded',
        'bundle-management-unavailable',
        'compat-preflight-failed',
        'content-refused',
        'empty-response',
        'lsp-server-unavailable',
        'MODEL_ROUTE_INVALID',
        'plugin-host-load-failed',
        'provider-rate-limited',
        'provider-unavailable',
        'sandbox-denied',
      ].toSorted(),
    )
    for (const code of unreachable) {
      expect(render(new ApiError(code)).status, code).toBe(ERROR_TABLE[code].status)
    }
  })
})
