import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { startHost, type McpConnectResultView, type McpServerConfigView, type RunningHost } from '@tzs/api'
import { AgentRunStore } from '@tzs/worker-runtime'
import { createDesktopWorkbench } from '../src/workbench.ts'

const FIXTURE = fileURLToPath(new URL('../../../packages/execution/mcp-presets/tests/fixtures/mcp-stdio-fixture.mjs', import.meta.url))

interface Harness {
  readonly host: RunningHost
  readonly stateDir: string
  readonly tmpDir: string
  readonly ledger: string
  readonly workbench: ReturnType<typeof createDesktopWorkbench>
  readonly cleanup: () => Promise<void>
  ledgerLines(): number
}

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.()
})

async function harness(): Promise<Harness> {
  const tmpDir = mkdtempSync(join(tmpdir(), 'tzs-a09-mcp-'))
  const stateDir = join(tmpDir, 'state')
  const spillDir = join(tmpDir, 'spill')
  const ledger = join(tmpDir, 'writes.log')
  mkdirSync(stateDir, { recursive: true })
  mkdirSync(spillDir, { recursive: true })
  const runStore = new AgentRunStore(join(stateDir, 'agent-runs.sqlite'))
  const workbench = createDesktopWorkbench({ stateDir, runStore })
  const host = await startHost({
    stateDirectory: stateDir,
    spillDirectory: spillDir,
    workbench,
    listen: { port: 0 },
  })
  const cleanup = async (): Promise<void> => {
    await workbench.closeMcpLifecycle()
    await host.shutdown()
    runStore.close()
    rmSync(tmpDir, { recursive: true, force: true })
  }
  cleanups.push(cleanup)
  return {
    host,
    stateDir,
    tmpDir,
    ledger,
    workbench,
    cleanup,
    ledgerLines() {
      if (!existsSync(ledger)) return 0
      return readFileSync(ledger, 'utf8').split('\n').filter((line) => line.trim() !== '').length
    },
  }
}

async function api<T>(
  host: RunningHost,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; data: T }> {
  const response = await fetch(`${host.ready.origin}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${host.ready.token}`,
      'x-tzs-request': '1',
      ...body === undefined ? {} : { 'content-type': 'application/json' },
    },
    ...body === undefined ? {} : { body: JSON.stringify(body) },
  })
  const text = await response.text()
  return { status: response.status, data: (text.length > 0 ? JSON.parse(text) : {}) as T }
}

interface ErrorEnvelope {
  readonly error?: { readonly code?: string; readonly details?: { readonly code?: string } }
}

describe('S35 A09 MCP lifecycle over the Host HTTP API', () => {
  it('walks configuration → connect → tools/list → call → disconnect on a controlled stdio server', async () => {
    const h = await harness()

    // A written configuration is not a connection.
    const created = await api<McpServerConfigView>(h.host, 'PUT', '/api/v1/mcp/servers/a09-fixture/config', {
      transport: 'stdio',
      command: process.execPath,
      args: [FIXTURE],
      envRefs: { MCP_FIXTURE_STATE: 'a09-fixture-ledger' },
    })
    expect(created.status).toBe(200)
    expect(created.data.state).toBe('disconnected')
    expect(created.data.revision).toBe(1)
    expect(created.data.envRefs).toEqual({ MCP_FIXTURE_STATE: 'a09-fixture-ledger' })
    expect(JSON.stringify(created.data)).not.toContain(h.ledger)

    const listed = await api<{ items: McpServerConfigView[] }>(h.host, 'GET', '/api/v1/mcp/servers')
    expect(listed.status).toBe(200)
    expect(listed.data.items[0]?.state).toBe('disconnected')
    expect(listed.data.items[0]?.toolCount).toBe(0)

    process.env['a09-fixture-ledger'] = h.ledger
    const connectBody = { clientRequestId: 'connect-1', configHash: listed.data.items[0]?.configHash }
    const connected = await api<McpConnectResultView>(h.host, 'POST', '/api/v1/mcp/servers/a09-fixture/connect', connectBody)
    expect(connected.status).toBe(200)
    expect(connected.data.state).toBe('connected')
    expect(connected.data.tools.map((tool) => tool.qualifiedName)).toEqual([
      'a09-fixture/echo',
      'a09-fixture/write_once',
      'a09-fixture/slow_echo',
      'a09-fixture/slow_write',
    ])

    // Same idempotency key while connected returns the same generation and starts no second process.
    const again = await api<McpConnectResultView>(h.host, 'POST', '/api/v1/mcp/servers/a09-fixture/connect', connectBody)
    expect(again.status).toBe(200)
    expect(again.data.generation).toBe(connected.data.generation)

    const tools = await api<{ generation: number; tools: readonly { name: string }[] }>(h.host, 'GET', '/api/v1/mcp/servers/a09-fixture/tools')
    expect(tools.status).toBe(200)
    expect(tools.data.tools).toHaveLength(4)

    const echo = await api<{ status: string; structuredContent?: unknown }>(h.host, 'POST', '/api/v1/mcp/servers/a09-fixture/tools/echo/call', {
      clientRequestId: 'echo-1',
      args: { text: 'hello' },
      generation: connected.data.generation,
    })
    expect(echo.status).toBe(200)
    expect(echo.data.status).toBe('succeeded')
    expect(echo.data.structuredContent).toEqual({ echo: 'hello' })

    // A side-effecting tool is refused without tool-level confirmation and nothing runs.
    const denied = await api<ErrorEnvelope>(h.host, 'POST', '/api/v1/mcp/servers/a09-fixture/tools/write_once/call', {
      clientRequestId: 'write-denied',
      args: { value: 'x' },
      generation: connected.data.generation,
    })
    expect(denied.status).toBe(403)
    expect(denied.data.error?.code).toBe('sandbox-denied')
    expect(denied.data.error?.details?.code).toBe('MCP_APPROVAL_REQUIRED')
    expect(h.ledgerLines()).toBe(0)

    const written = await api<{ status: string; idempotentReplay: boolean }>(h.host, 'POST', '/api/v1/mcp/servers/a09-fixture/tools/write_once/call', {
      clientRequestId: 'write-1',
      args: { value: 'once' },
      confirm: true,
      generation: connected.data.generation,
    })
    expect(written.status).toBe(200)
    expect(written.data.status).toBe('succeeded')
    expect(h.ledgerLines()).toBe(1)

    // Replaying the same key returns the recorded outcome instead of a second write.
    const replay = await api<{ idempotentReplay: boolean; callId: string }>(h.host, 'POST', '/api/v1/mcp/servers/a09-fixture/tools/write_once/call', {
      clientRequestId: 'write-1',
      args: { value: 'once' },
      confirm: true,
      generation: connected.data.generation,
    })
    expect(replay.status).toBe(200)
    expect(replay.data.idempotentReplay).toBe(true)
    expect(h.ledgerLines()).toBe(1)

    // A timed-out side effect is reported as unknown, and nothing is retried by the Host.
    const timedOut = await api<{ status: string; errorCode?: string }>(h.host, 'POST', '/api/v1/mcp/servers/a09-fixture/tools/slow_write/call', {
      clientRequestId: 'slow-1',
      args: { value: 'late', delayMs: 900 },
      confirm: true,
      timeoutMs: 200,
      generation: connected.data.generation,
    })
    expect(timedOut.status).toBe(200)
    expect(timedOut.data.status).toBe('unknown')
    expect(timedOut.data.errorCode).toBe('MCP_CALL_TIMEOUT')
    expect(h.ledgerLines()).toBe(1)

    const diagnostics = await api<{ state: string; generation: number }>(h.host, 'GET', '/api/v1/mcp/servers/a09-fixture/diagnostics')
    expect(diagnostics.status).toBe(200)
    expect(diagnostics.data.generation).toBe(connected.data.generation)

    // Rewriting the configuration retires the live generation.
    const reconfigured = await api<McpServerConfigView>(h.host, 'PUT', '/api/v1/mcp/servers/a09-fixture/config', {
      transport: 'stdio',
      command: process.execPath,
      args: [FIXTURE, '--rev2'],
      envRefs: { MCP_FIXTURE_STATE: 'a09-fixture-ledger' },
    })
    expect(reconfigured.status).toBe(200)
    expect(reconfigured.data.revision).toBe(2)
    expect(reconfigured.data.state).toBe('disconnected')

    const stale = await api<ErrorEnvelope>(h.host, 'POST', '/api/v1/mcp/servers/a09-fixture/tools/echo/call', {
      clientRequestId: 'stale-echo',
      args: { text: 'x' },
      generation: connected.data.generation,
    })
    expect(stale.status).toBe(409)
    expect(stale.data.error?.details?.code).toBe('MCP_NOT_CONNECTED')

    await api(h.host, 'DELETE', '/api/v1/mcp/servers/a09-fixture')
    const gone = await api<ErrorEnvelope>(h.host, 'POST', '/api/v1/mcp/servers/a09-fixture/connect', { clientRequestId: 'connect-3' })
    expect(gone.status).toBe(404)
    expect(gone.data.error?.details?.code).toBe('MCP_NOT_CONFIGURED')
    delete process.env['a09-fixture-ledger']
  })

  it('disconnects with in-flight work and reports unknown outcomes, and refuses calls afterwards', async () => {
    const h = await harness()
    process.env['a09-fixture-ledger'] = h.ledger
    await api(h.host, 'PUT', '/api/v1/mcp/servers/a09-slow/config', {
      transport: 'stdio',
      command: process.execPath,
      args: [FIXTURE],
      envRefs: { MCP_FIXTURE_STATE: 'a09-fixture-ledger' },
      enabled: true,
    })
    const connected = await api<McpConnectResultView>(h.host, 'POST', '/api/v1/mcp/servers/a09-slow/connect', { clientRequestId: 'connect-1' })
    expect(connected.status).toBe(200)

    // Longer than the 10 s drain budget, so disconnect must report it as unknown.
    const inFlight = api<{ status: string }>(h.host, 'POST', '/api/v1/mcp/servers/a09-slow/tools/slow_write/call', {
      clientRequestId: 'inflight-1',
      args: { value: 'inflight', delayMs: 15_000 },
      confirm: true,
      timeoutMs: 25_000,
      generation: connected.data.generation,
    })
    await new Promise((resolve) => setTimeout(resolve, 200))

    const stopped = await api<{ state: string; stoppedCalls: readonly { status: string }[]; closeConfirmed: boolean }>(
      h.host,
      'POST',
      '/api/v1/mcp/servers/a09-slow/disconnect',
      { reason: 'test' },
    )
    expect(stopped.status).toBe(200)
    expect(stopped.data.state).toBe('disconnected')
    expect(stopped.data.stoppedCalls).toHaveLength(1)
    expect(stopped.data.stoppedCalls[0]?.status).toBe('unknown')
    expect(stopped.data.closeConfirmed).toBe(true)

    const afterDisconnect = await api<ErrorEnvelope>(h.host, 'GET', '/api/v1/mcp/servers/a09-slow/tools')
    expect(afterDisconnect.status).toBe(409)
    expect(afterDisconnect.data.error?.details?.code).toBe('MCP_NOT_CONNECTED')

    const settled = await inFlight
    expect(settled.data.status).toBe('unknown')
    delete process.env['a09-fixture-ledger']
  }, 40_000)

  it('answers a startup failure with a retryable upstream error and keeps the entry for retry', async () => {
    const h = await harness()
    await api(h.host, 'PUT', '/api/v1/mcp/servers/a09-broken/config', {
      transport: 'stdio',
      command: process.execPath,
      args: ['-e', 'process.exit(5)'],
    })
    const failed = await api<ErrorEnvelope>(h.host, 'POST', '/api/v1/mcp/servers/a09-broken/connect', { clientRequestId: 'connect-1' })
    expect(failed.status).toBe(502)
    expect(failed.data.error?.details?.code).toBe('MCP_UNAVAILABLE')

    const listed = await api<{ items: McpServerConfigView[] }>(h.host, 'GET', '/api/v1/mcp/servers')
    expect(listed.data.items[0]?.state).toBe('error')
    expect(listed.data.items[0]?.lastError?.code).toBe('MCP_UNAVAILABLE')

    const unknown = await api<ErrorEnvelope>(h.host, 'GET', '/api/v1/mcp/servers/never-configured/diagnostics')
    expect(unknown.status).toBe(404)
    expect(unknown.data.error?.details?.code).toBe('MCP_NOT_CONFIGURED')
  })
})
