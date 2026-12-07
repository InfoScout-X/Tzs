// 复用形态: F2 | 来源: packages/mcp/mcp-client/src/connection.ts:29
/**
 * 复用形态: F2 | 来源: packages/mcp/mcp-client/src/connection.ts:29
 *
 * Minimal, dependency-free MCP (JSON-RPC 2.0) transport for the desktop Host's
 * MCP lifecycle. `@tzs/mcp-client` owns the Cordis-integrated bridge; this module
 * is the plain-Node counterpart the Host can drive per connection generation:
 * one child process over stdio or one Streamable HTTP endpoint, no session reuse,
 * no automatic reconnect (the lifecycle decides whether to retry).
 *
 * @module @tzs/mcp-presets/transport
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'

/** Protocol revision this client announces in `initialize`. */
export const MCP_PROTOCOL_VERSION = '2025-06-18'

/** Cap on retained child stderr used only for human diagnostics. */
const STDERR_TAIL_BYTES = 4_096

/** Transport failure classes the lifecycle maps onto stable API codes. */
export type McpTransportFailure =
  | 'MCP_RPC_ERROR'
  | 'MCP_PROTOCOL_ERROR'
  | 'MCP_PROCESS_EXITED'
  | 'MCP_CALL_TIMEOUT'

/** A transport-level failure; `rpcCode` is the server's JSON-RPC error code when it answered. */
export class McpTransportError extends Error {
  constructor(
    readonly code: McpTransportFailure,
    message: string,
    readonly rpcCode?: number,
  ) {
    super(message)
    this.name = 'McpTransportError'
  }
}

/** Outcome of closing one transport generation. */
export interface McpTransportCloseResult {
  /** True only when the peer is provably gone (child exited / HTTP session deleted). */
  readonly closeConfirmed: boolean
  /** Present when cleanup did not finish cleanly. */
  readonly cleanupError?: string
}

/** One MCP session: requests are correlated per call, closing is explicit. */
export interface McpTransport {
  /** Send one JSON-RPC request and resolve with its `result`. */
  request(method: string, params: Readonly<Record<string, unknown>>, timeoutMs: number): Promise<unknown>
  /** Send one JSON-RPC notification (no response expected). */
  notify(method: string, params?: Readonly<Record<string, unknown>>): Promise<void>
  /** Close the session; never claims closure it did not observe. */
  close(graceMs: number): Promise<McpTransportCloseResult>
  /** Child stderr tail or HTTP diagnostics, already length-limited. */
  diagnostics(): string
}

interface PendingRequest {
  readonly resolve: (value: unknown) => void
  readonly reject: (error: Error) => void
  readonly timer: NodeJS.Timeout
}

interface RpcMessage {
  readonly id?: number | string | null
  readonly method?: string
  readonly result?: unknown
  readonly error?: { readonly code?: number; readonly message?: string }
}

function toRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function failureText(raw: unknown): string {
  if (typeof raw === 'string') return raw.length > 500 ? `${raw.slice(0, 500)}…` : raw
  try {
    return JSON.stringify(raw).slice(0, 500)
  } catch {
    return String(raw)
  }
}

/* ---------------------------------- stdio ---------------------------------- */

/** Options for {@link createStdioTransport}. */
export interface StdioTransportOptions {
  readonly command: string
  readonly args: readonly string[]
  readonly cwd?: string
  readonly env: Readonly<Record<string, string>>
}

class StdioTransport implements McpTransport {
  private readonly child: ChildProcessWithoutNullStreams
  private readonly pending = new Map<number, PendingRequest>()
  private buffer = ''
  private nextId = 1
  private exited = false
  private stderrTail = ''
  private readError: string | undefined

  constructor(options: StdioTransportOptions) {
    this.child = spawn(options.command, [...options.args], {
      cwd: options.cwd === undefined || options.cwd === '' ? undefined : options.cwd,
      env: { ...process.env, ...options.env },
      stdio: 'pipe',
      windowsHide: true,
      shell: false,
    })
    this.child.stdout.setEncoding('utf8')
    this.child.stdout.on('data', (chunk: string) => this.consume(chunk))
    this.child.stderr.setEncoding('utf8')
    this.child.stderr.on('data', (chunk: string) => {
      this.stderrTail = `${this.stderrTail}${chunk}`.slice(-STDERR_TAIL_BYTES)
    })
    this.child.on('exit', (code, signal) => {
      this.exited = true
      for (const [id, request] of this.pending) {
        clearTimeout(request.timer)
        this.pending.delete(id)
        request.reject(new McpTransportError(
          'MCP_PROCESS_EXITED',
          `MCP server process exited (code ${String(code)}, signal ${String(signal)}) before answering`,
        ))
      }
    })
    this.child.on('error', (error: Error) => {
      this.readError = error.message
    })
  }

  private consume(chunk: string): void {
    this.buffer += chunk
    let newline = this.buffer.indexOf('\n')
    while (newline >= 0) {
      const line = this.buffer.slice(0, newline).trim()
      this.buffer = this.buffer.slice(newline + 1)
      if (line !== '') this.accept(line)
      newline = this.buffer.indexOf('\n')
    }
  }

  private accept(line: string): void {
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      // Not a JSON-RPC frame: keep it as diagnostics only; framing errors surface as timeouts.
      this.stderrTail = `${this.stderrTail}\n[non-json stdout] ${line}`.slice(-STDERR_TAIL_BYTES)
      return
    }
    const message = toRecord(parsed) as RpcMessage | undefined
    if (message === undefined) return
    // Server-initiated notifications (logging, progress) are ignored by design: this
    // client only correlates request ids it sent.
    if (message.id === undefined || message.id === null) return
    const id = typeof message.id === 'number' ? message.id : Number(message.id)
    const request = this.pending.get(id)
    if (request === undefined) return
    clearTimeout(request.timer)
    this.pending.delete(id)
    if (message.error !== undefined) {
      request.reject(new McpTransportError(
        'MCP_RPC_ERROR',
        message.error.message ?? 'MCP server returned an error',
        message.error.code,
      ))
      return
    }
    request.resolve(message.result)
  }

  request(method: string, params: Readonly<Record<string, unknown>>, timeoutMs: number): Promise<unknown> {
    if (this.exited) {
      return Promise.reject(new McpTransportError('MCP_PROCESS_EXITED', 'MCP server process is not running'))
    }
    const id = this.nextId++
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new McpTransportError('MCP_CALL_TIMEOUT', `MCP request ${method} timed out after ${String(timeoutMs)}ms`))
      }, timeoutMs)
      timer.unref()
      this.pending.set(id, { resolve, reject, timer })
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    })
  }

  notify(method: string, params?: Readonly<Record<string, unknown>>): Promise<void> {
    if (this.exited) {
      return Promise.reject(new McpTransportError('MCP_PROCESS_EXITED', 'MCP server process is not running'))
    }
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, ...params === undefined ? {} : { params } })}\n`)
    return Promise.resolve()
  }

  diagnostics(): string {
    return this.readError === undefined ? this.stderrTail : `${this.stderrTail}\n[spawn error] ${this.readError}`
  }

  async close(graceMs: number): Promise<McpTransportCloseResult> {
    for (const [id, request] of this.pending) {
      clearTimeout(request.timer)
      this.pending.delete(id)
      request.reject(new McpTransportError('MCP_PROCESS_EXITED', 'MCP session closed before the request answered'))
    }
    if (this.exited) return { closeConfirmed: true }
    this.child.stdin.end()
    const exited = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), graceMs)
      timer.unref()
      this.child.once('exit', () => {
        clearTimeout(timer)
        resolve(true)
      })
    })
    if (exited) return { closeConfirmed: true }
    this.child.kill('SIGTERM')
    const signalled = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), graceMs)
      timer.unref()
      this.child.once('exit', () => {
        clearTimeout(timer)
        resolve(true)
      })
    })
    if (signalled) return { closeConfirmed: true }
    this.child.kill('SIGKILL')
    return {
      closeConfirmed: false,
      cleanupError: `MCP server process survived SIGTERM+SIGKILL within ${String(graceMs)}ms`,
    }
  }
}

/** Start one stdio MCP server. */
export function createStdioTransport(options: StdioTransportOptions): McpTransport {
  return new StdioTransport(options)
}

/* ----------------------------- Streamable HTTP ----------------------------- */

/** Options for {@link createHttpTransport}. */
export interface HttpTransportOptions {
  readonly url: string
  readonly headers: Readonly<Record<string, string>>
  /** Called with the `Mcp-Session-Id` the server assigned at initialize. */
  readonly onSessionId?: (sessionId: string) => void
}

function parseSseEvents(text: string): unknown[] {
  const messages: unknown[] = []
  for (const block of text.split(/\r?\n\r?\n/u)) {
    const data = block
      .split(/\r?\n/u)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).replace(/^ /u, ''))
      .join('\n')
    if (data === '') continue
    try {
      messages.push(JSON.parse(data))
    } catch {
      // Malformed SSE payload: ignore, the awaited response id never arrives.
    }
  }
  return messages
}

class HttpTransport implements McpTransport {
  private sessionId: string | undefined
  private lastDiagnostic = ''
  private nextId = 1

  constructor(private readonly options: HttpTransportOptions) {}

  diagnostics(): string {
    return this.lastDiagnostic
  }

  private headers(extra: Readonly<Record<string, string>>): Record<string, string> {
    return {
      ...this.options.headers,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': MCP_PROTOCOL_VERSION,
      ...this.sessionId === undefined ? {} : { 'mcp-session-id': this.sessionId },
      ...extra,
    }
  }

  async request(method: string, params: Readonly<Record<string, unknown>>, timeoutMs: number): Promise<unknown> {
    const id = this.nextId++
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    timer.unref()
    try {
      const response = await fetch(this.options.url, {
        method: 'POST',
        headers: this.headers({}),
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
        signal: controller.signal,
      })
      const assigned = response.headers.get('mcp-session-id')
      if (assigned !== null && this.sessionId === undefined) {
        this.sessionId = assigned
        this.options.onSessionId?.(assigned)
      }
      if (!response.ok) {
        this.lastDiagnostic = `HTTP ${String(response.status)} for ${method}`
        throw new McpTransportError('MCP_PROTOCOL_ERROR', `MCP endpoint answered HTTP ${String(response.status)}`)
      }
      const contentType = response.headers.get('content-type') ?? ''
      if (contentType.includes('text/event-stream')) {
        const text = await response.text()
        for (const message of parseSseEvents(text)) {
          const frame = toRecord(message) as RpcMessage | undefined
          if (frame?.id !== id) continue
          if (frame.error !== undefined) {
            throw new McpTransportError('MCP_RPC_ERROR', frame.error.message ?? 'MCP server returned an error', frame.error.code)
          }
          return frame.result
        }
        throw new McpTransportError('MCP_PROTOCOL_ERROR', `MCP endpoint stream ended without a reply to ${method}`)
      }
      const body = await response.json() as unknown
      const frame = toRecord(body) as RpcMessage | undefined
      if (frame?.error !== undefined) {
        throw new McpTransportError('MCP_RPC_ERROR', frame.error.message ?? 'MCP server returned an error', frame.error.code)
      }
      return frame?.result
    } catch (error: unknown) {
      if (error instanceof McpTransportError) throw error
      if (error instanceof Error && error.name === 'AbortError') {
        throw new McpTransportError('MCP_CALL_TIMEOUT', `MCP request ${method} timed out after ${String(timeoutMs)}ms`)
      }
      throw new McpTransportError(
        'MCP_PROTOCOL_ERROR',
        error instanceof Error ? error.message : String(error),
      )
    } finally {
      clearTimeout(timer)
    }
  }

  async notify(method: string, params?: Readonly<Record<string, unknown>>): Promise<void> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 5_000)
    timer.unref()
    try {
      const response = await fetch(this.options.url, {
        method: 'POST',
        headers: this.headers({}),
        body: JSON.stringify({ jsonrpc: '2.0', method, ...params === undefined ? {} : { params } }),
        signal: controller.signal,
      })
      if (!response.ok && response.status !== 202) {
        throw new McpTransportError('MCP_PROTOCOL_ERROR', `MCP endpoint answered HTTP ${String(response.status)}`)
      }
    } finally {
      clearTimeout(timer)
    }
  }

  /** shortcut: only session DELETE is attempted; a server without session support has nothing to close. */
  async close(graceMs: number): Promise<McpTransportCloseResult> {
    if (this.sessionId === undefined) return { closeConfirmed: true }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), graceMs)
    timer.unref()
    try {
      const response = await fetch(this.options.url, {
        method: 'DELETE',
        headers: this.headers({}),
        signal: controller.signal,
      })
      // 405 is the spec's "server does not allow client termination": the session ends with the connection.
      if (response.ok || response.status === 405 || response.status === 404) return { closeConfirmed: true }
      return {
        closeConfirmed: false,
        cleanupError: `session DELETE answered HTTP ${String(response.status)}`,
      }
    } catch (error: unknown) {
      return {
        closeConfirmed: false,
        cleanupError: error instanceof Error ? error.message : failureText(error),
      }
    } finally {
      clearTimeout(timer)
    }
  }
}

/** Open one Streamable HTTP MCP endpoint. */
export function createHttpTransport(options: HttpTransportOptions): McpTransport {
  return new HttpTransport(options)
}
