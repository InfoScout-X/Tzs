import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { afterEach, describe, expect, it } from 'vitest'
import {
  McpLifecycle,
  McpLifecycleError,
  mcpConfigHash,
  type McpConnectorConfig,
} from '../src/index.ts'

const FIXTURE = join(import.meta.dirname, 'fixtures', 'mcp-stdio-fixture.mjs')
const HTTP_FIXTURE = join(import.meta.dirname, 'fixtures', 'mcp-http-fixture.mjs')

const cleanups: Array<() => Promise<void> | void> = []
const tempDirs: string[] = []

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tzs-mcp-lifecycle-'))
  tempDirs.push(dir)
  return dir
}

interface Harness {
  readonly lifecycle: McpLifecycle
  readonly configs: Map<string, McpConnectorConfig>
  readonly ledger: string
  readonly starts: string
  readonly events: Array<Readonly<Record<string, unknown>>>
  put(config: McpConnectorConfig): void
  ledgerLines(): number
  startLines(): number
}

function harness(options?: { readonly drainTimeoutMs?: number }): Harness {
  const dir = tempDir()
  const ledger = join(dir, 'writes.log')
  const starts = join(dir, 'starts.log')
  const configs = new Map<string, McpConnectorConfig>()
  const events: Array<Readonly<Record<string, unknown>>> = []
  const lifecycle = new McpLifecycle({
    listConfigs: () => [...configs.values()],
    startupTimeoutMs: 5_000,
    closeTimeoutMs: 2_000,
    ...options === undefined ? {} : { drainTimeoutMs: options.drainTimeoutMs },
    log: (event) => events.push(event),
  })
  cleanups.push(async () => { await lifecycle.closeAll() })
  const lines = (path: string): number => {
    if (!existsSync(path)) return 0
    return readFileSync(path, 'utf8').split('\n').filter((line) => line.trim() !== '').length
  }
  return {
    lifecycle,
    configs,
    ledger,
    starts,
    events,
    put(config) { configs.set(config.serverId, config) },
    ledgerLines() { return lines(ledger) },
    startLines() { return lines(starts) },
  }
}

function stdioConfig(serverId: string, ledger: string, overrides?: Partial<McpConnectorConfig>): McpConnectorConfig {
  return {
    serverId,
    transport: 'stdio',
    command: process.execPath,
    args: [FIXTURE],
    env: { MCP_FIXTURE_STATE: ledger },
    enabled: true,
    revision: 1,
    ...overrides,
  }
}

async function startHttpFixture(): Promise<{ readonly url: string; readonly close: () => void }> {
  const child = spawn(process.execPath, [HTTP_FIXTURE], { stdio: ['pipe', 'pipe', 'pipe'] })
  const url = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('http fixture did not start')), 10_000)
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      const match = /LISTENING (\d+)/u.exec(chunk)
      if (match === null) return
      clearTimeout(timer)
      resolve(`http://127.0.0.1:${String(match[1])}/mcp`)
    })
    child.on('error', reject)
  })
  return {
    url,
    close: () => {
      child.stdin.end()
      child.kill('SIGTERM')
    },
  }
}

describe('McpLifecycle over a controlled stdio server', () => {
  it('connects, lists every tool page, and reports catalog state without connecting', async () => {
    const h = harness()
    h.put(stdioConfig('fixture', h.ledger))
    expect(h.lifecycle.list()).toEqual([
      expect.objectContaining({ serverId: 'fixture', state: 'disconnected', configured: true, toolCount: 0 }),
    ])

    const result = await h.lifecycle.connect('fixture', { clientRequestId: 'req-1' })
    expect(result.state).toBe('connected')
    expect(result.serverInfo?.name).toBe('tzs-mcp-fixture')
    expect(result.tools.map((tool) => tool.qualifiedName)).toEqual([
      'fixture/echo',
      'fixture/write_once',
      'fixture/slow_echo',
      'fixture/slow_write',
    ])
    expect(result.tools.find((tool) => tool.name === 'write_once')?.readOnly).toBe(false)

    const listed = await h.lifecycle.listTools('fixture')
    expect(listed.generation).toBe(result.generation)
    expect(h.lifecycle.list()[0]?.state).toBe('connected')
    expect(h.ledgerLines()).toBe(0)
  })

  it('starts exactly one process for concurrent connect requests with the same key', async () => {
    const h = harness()
    h.put(stdioConfig('fixture', h.ledger, {
      env: { MCP_FIXTURE_STATE: h.ledger, MCP_FIXTURE_START_STATE: h.starts },
    }))
    const [a, b] = await Promise.all([
      h.lifecycle.connect('fixture', { clientRequestId: 'same-connect' }),
      h.lifecycle.connect('fixture', { clientRequestId: 'same-connect' }),
    ])
    expect(a.generation).toBe(b.generation)
    expect(h.startLines()).toBe(1)
  })

  it('refuses a server that lists the same tool name twice instead of overwriting it', async () => {
    const h = harness()
    h.put(stdioConfig('duplicate', h.ledger, { args: [FIXTURE, '--duplicate-tools'] }))
    await expect(h.lifecycle.connect('duplicate', { clientRequestId: 'req-1' }))
      .rejects.toMatchObject({ code: 'MCP_TOOL_CONFLICT' })
    const view = h.lifecycle.list()[0]
    expect(view?.state).toBe('error')
    expect(view?.lastError?.code).toBe('MCP_TOOL_CONFLICT')
  })

  it('refuses a side-effecting tool without confirmation and records no side effect', async () => {
    const h = harness()
    h.put(stdioConfig('fixture', h.ledger))
    const connected = await h.lifecycle.connect('fixture', { clientRequestId: 'req-1' })

    await expect(h.lifecycle.callTool('fixture', 'write_once', { value: 'a' }, {
      clientRequestId: 'call-denied',
      generation: connected.generation,
    })).rejects.toMatchObject({ code: 'MCP_APPROVAL_REQUIRED' })
    expect(h.ledgerLines()).toBe(0)

    const allowed = await h.lifecycle.callTool('fixture', 'write_once', { value: 'a' }, {
      clientRequestId: 'call-allowed',
      generation: connected.generation,
      confirmed: true,
    })
    expect(allowed.status).toBe('succeeded')
    expect(h.ledgerLines()).toBe(1)
  })

  it('replays the recorded outcome for the same idempotency key and starts no second write', async () => {
    const h = harness()
    h.put(stdioConfig('fixture', h.ledger))
    const connected = await h.lifecycle.connect('fixture', { clientRequestId: 'req-1' })
    const first = await h.lifecycle.callTool('fixture', 'write_once', { value: 'once' }, {
      clientRequestId: 'same-key', generation: connected.generation, confirmed: true,
    })
    expect(first.idempotentReplay).toBe(false)
    const replay = await h.lifecycle.callTool('fixture', 'write_once', { value: 'once' }, {
      clientRequestId: 'same-key', generation: connected.generation, confirmed: true,
    })
    expect(replay.idempotentReplay).toBe(true)
    expect(replay.callId).toBe(first.callId)
    expect(h.ledgerLines()).toBe(1)

    await expect(h.lifecycle.callTool('fixture', 'write_once', { value: 'different' }, {
      clientRequestId: 'same-key', generation: connected.generation, confirmed: true,
    })).rejects.toMatchObject({ code: 'MCP_IDEMPOTENCY_CONFLICT' })
    expect(h.ledgerLines()).toBe(1)
  })

  it('coalesces concurrent approved requests by idempotency key before dispatching', async () => {
    const h = harness()
    h.put(stdioConfig('fixture', h.ledger))
    const connected = await h.lifecycle.connect('fixture', { clientRequestId: 'req-1' })
    const args = { value: 'only-once', delayMs: 80 }
    const opts = { clientRequestId: 'pending-key', generation: connected.generation, confirmed: true }
    const first = h.lifecycle.callTool('fixture', 'slow_write', args, opts)
    const duplicates = Array.from({ length: 7 }, () => h.lifecycle.callTool('fixture', 'slow_write', args, opts))
    const results = await Promise.all([
      first,
      ...duplicates,
      expect(h.lifecycle.callTool('fixture', 'slow_write', { ...args, value: 'different' }, opts))
        .rejects.toMatchObject({ code: 'MCP_IDEMPOTENCY_CONFLICT' }).then(() => undefined),
      expect(h.lifecycle.callTool('fixture', 'slow_write', args, { ...opts, confirmed: false }))
        .rejects.toMatchObject({ code: 'MCP_APPROVAL_REQUIRED' }).then(() => undefined),
    ])
    const original = results[0]
    expect(original).toMatchObject({ status: 'succeeded', idempotentReplay: false })
    for (const duplicate of results.slice(1, 8)) {
      expect(duplicate).toMatchObject({ callId: original?.callId, idempotentReplay: true })
    }
    const replay = await h.lifecycle.callTool('fixture', 'slow_write', args, opts)
    expect(replay).toMatchObject({ callId: original?.callId, idempotentReplay: true })
    expect(h.ledgerLines()).toBe(1)
  })

  it('reports a timed-out side effect as unknown, without retrying it', async () => {
    const h = harness()
    h.put(stdioConfig('fixture', h.ledger))
    const connected = await h.lifecycle.connect('fixture', { clientRequestId: 'req-1' })

    const result = await h.lifecycle.callTool('fixture', 'slow_write', { value: 'late', delayMs: 900 }, {
      clientRequestId: 'slow-key', generation: connected.generation, confirmed: true, timeoutMs: 250,
    })
    expect(result.status).toBe('unknown')
    expect(result.errorCode).toBe('MCP_CALL_TIMEOUT')
    // The client did not re-send: the ledger is still empty at the moment the caller gave up.
    expect(h.ledgerLines()).toBe(0)

    const replay = await h.lifecycle.callTool('fixture', 'slow_write', { value: 'late', delayMs: 900 }, {
      clientRequestId: 'slow-key', generation: connected.generation, confirmed: true, timeoutMs: 250,
    })
    expect(replay.status).toBe('unknown')
    expect(replay.idempotentReplay).toBe(true)

    await new Promise((resolve) => setTimeout(resolve, 1_200))
    // Exactly one delayed write landed: the server executed the original call once.
    expect(h.ledgerLines()).toBe(1)
  })

  it('invalidates old tool handles after the configuration changes', async () => {
    const h = harness()
    h.put(stdioConfig('fixture', h.ledger))
    const first = await h.lifecycle.connect('fixture', { clientRequestId: 'req-1' })

    await h.lifecycle.retire('fixture', 'config revision 2')
    expect(h.lifecycle.list()[0]?.state).toBe('disconnected')
    await expect(h.lifecycle.listTools('fixture')).rejects.toMatchObject({ code: 'MCP_NOT_CONNECTED' })

    h.put(stdioConfig('fixture', h.ledger, { revision: 2, args: [FIXTURE, '--marker'] }))
    const next = await h.lifecycle.connect('fixture', { clientRequestId: 'req-2' })
    expect(next.generation).toBe(first.generation + 2)

    await expect(h.lifecycle.callTool('fixture', 'echo', { text: 'x' }, {
      clientRequestId: 'stale-call', generation: first.generation,
    })).rejects.toMatchObject({ code: 'MCP_STALE_HANDLE' })

    // A caller holding the hash of the superseded configuration is refused instead of silently re-pointed.
    await expect(h.lifecycle.connect('fixture', {
      clientRequestId: 'req-3',
      configHash: mcpConfigHash(stdioConfig('fixture', h.ledger)),
    })).rejects.toMatchObject({ code: 'MCP_CONFIG_CONFLICT' })
  })

  it('disconnects with an in-flight side effect and reports it as unknown, not cancelled', async () => {
    const h = harness({ drainTimeoutMs: 150 })
    h.put(stdioConfig('fixture', h.ledger))
    const connected = await h.lifecycle.connect('fixture', { clientRequestId: 'req-1' })

    const pending = h.lifecycle.callTool('fixture', 'slow_write', { value: 'inflight', delayMs: 800 }, {
      clientRequestId: 'inflight', generation: connected.generation, confirmed: true, timeoutMs: 5_000,
    })
    await new Promise((resolve) => setTimeout(resolve, 50))
    const stopped = await h.lifecycle.disconnect('fixture', { reason: 'test' })

    expect(stopped.state).toBe('disconnected')
    expect(stopped.stoppedCalls).toHaveLength(1)
    expect(stopped.stoppedCalls[0]?.status).toBe('unknown')
    expect(stopped.closeConfirmed).toBe(true)

    const settled = await pending
    expect(settled.status).toBe('unknown')
    // Disconnect never claims the side effect was rolled back.
    expect(h.lifecycle.list()[0]?.state).toBe('disconnected')
  })

  it('keeps same-named tools on two servers apart by namespace', async () => {
    const h = harness()
    h.put(stdioConfig('alpha', h.ledger))
    h.put(stdioConfig('beta', h.ledger))
    const alpha = await h.lifecycle.connect('alpha', { clientRequestId: 'req-a' })
    const beta = await h.lifecycle.connect('beta', { clientRequestId: 'req-b' })
    expect(alpha.tools[0]?.qualifiedName).toBe('alpha/echo')
    expect(beta.tools[0]?.qualifiedName).toBe('beta/echo')

    const echoed = await h.lifecycle.callTool('beta', 'echo', { text: 'from-beta' }, {
      clientRequestId: 'call-beta', generation: beta.generation,
    })
    expect(echoed.qualifiedName).toBe('beta/echo')
    expect(echoed.structuredContent).toEqual({ echo: 'from-beta' })
  })

  it('reports a startup failure as error state and allows a corrected retry', async () => {
    const h = harness()
    h.put(stdioConfig('broken', h.ledger, { command: process.execPath, args: ['-e', 'process.exit(3)'] }))
    await expect(h.lifecycle.connect('broken', { clientRequestId: 'req-1' })).rejects.toMatchObject({ code: 'MCP_UNAVAILABLE' })
    const view = h.lifecycle.list()[0]
    expect(view?.state).toBe('error')
    expect(view?.lastError?.code).toBe('MCP_UNAVAILABLE')

    h.put(stdioConfig('broken', h.ledger, { revision: 2 }))
    const retried = await h.lifecycle.connect('broken', { clientRequestId: 'req-2' })
    expect(retried.state).toBe('connected')
  })

  it('refuses a disabled entry and an unknown server', async () => {
    const h = harness()
    h.put(stdioConfig('off', h.ledger, { enabled: false }))
    expect(h.lifecycle.list()[0]?.state).toBe('disabled')
    await expect(h.lifecycle.connect('off', { clientRequestId: 'req-1' }))
      .rejects.toBeInstanceOf(McpLifecycleError)
    await expect(h.lifecycle.connect('missing', { clientRequestId: 'req-2' }))
      .rejects.toMatchObject({ code: 'MCP_NOT_CONFIGURED' })
  })

  it('never echoes a resolved credential in views or diagnostics', async () => {
    const h = harness()
    const secret = 'sk-fixture-secret-value'
    h.put({
      serverId: 'fixture',
      transport: 'stdio',
      command: process.execPath,
      args: [FIXTURE],
      envRefs: { MCP_FIXTURE_STATE: 'fixture-ledger', FIXTURE_TOKEN: 'fixture-token' },
      enabled: true,
      revision: 1,
    })
    const lifecycle = new McpLifecycle({
      listConfigs: () => [...h.configs.values()],
      resolveSecret: (key) => (key === 'fixture-ledger' ? h.ledger : secret),
      log: () => undefined,
    })
    cleanups.push(async () => { await lifecycle.closeAll() })
    const connected = await lifecycle.connect('fixture', { clientRequestId: 'req-1' })
    expect(connected.state).toBe('connected')
    const serialized = JSON.stringify({ list: lifecycle.list(), diagnostics: lifecycle.diagnostics('fixture') })
    expect(serialized).not.toContain(h.ledger)
    expect(serialized).not.toContain(secret)
  })
})

describe('McpLifecycle over a controlled Streamable HTTP server', () => {
  it('connects through SSE replies, lists tools, and calls read-only tools', async () => {
    const h = harness()
    const fixture = await startHttpFixture()
    cleanups.push(fixture.close)
    h.put({
      serverId: 'remote-fixture',
      transport: 'streamable-http',
      url: fixture.url,
      enabled: true,
      revision: 1,
    })
    const connected = await h.lifecycle.connect('remote-fixture', { clientRequestId: 'req-1' })
    expect(connected.state).toBe('connected')
    expect(connected.tools.map((tool) => tool.name)).toEqual(['echo', 'write_once'])

    const echoed = await h.lifecycle.callTool('remote-fixture', 'echo', { text: 'hi' }, {
      clientRequestId: 'call-1', generation: connected.generation,
    })
    expect(echoed.status).toBe('succeeded')
    expect(echoed.structuredContent).toEqual({ echo: 'hi', transport: 'streamable-http' })

    const stopped = await h.lifecycle.disconnect('remote-fixture', { reason: 'test done' })
    expect(stopped.state).toBe('disconnected')
    expect(stopped.closeConfirmed).toBe(true)
  })
})
