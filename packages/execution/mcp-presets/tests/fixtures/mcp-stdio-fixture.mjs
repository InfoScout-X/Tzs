#!/usr/bin/env node
/**
 * Controlled MCP stdio fixture for the desktop Host lifecycle tests.
 *
 * Tools: `echo` (read-only), `write_once` (side effect), `slow_echo`, `slow_write`
 * (side effects after a delay, used to prove timeouts are not retried).
 * Every write appends one JSON line to `MCP_FIXTURE_STATE` so the test can count
 * real side effects instead of trusting the client.
 */
import { appendFileSync } from 'node:fs'

const ledgerPath = process.env.MCP_FIXTURE_STATE ?? ''
const startPath = process.env.MCP_FIXTURE_START_STATE ?? ''
const duplicateTools = process.argv.includes('--duplicate-tools')

// One line per real process start: proves a repeated connect did not spawn a second server.
if (startPath !== '') appendFileSync(startPath, `${JSON.stringify({ pid: process.pid, at: Date.now() })}\n`)

const tools = [
  {
    name: 'echo',
    description: 'Echo text back (read-only)',
    inputSchema: { type: 'object', properties: { text: { type: 'string' } }, additionalProperties: true },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'write_once',
    description: 'Append one line to the fixture ledger (side effect)',
    inputSchema: { type: 'object', properties: { value: { type: 'string' } }, additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: true },
  },
  {
    name: 'slow_echo',
    description: 'Echo after a delay (read-only)',
    inputSchema: { type: 'object', properties: { text: { type: 'string' }, delayMs: { type: 'number' } }, additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'slow_write',
    description: 'Append to the ledger after a delay',
    inputSchema: { type: 'object', properties: { value: { type: 'string' }, delayMs: { type: 'number' } }, additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: true },
  },
]

function record(entry) {
  if (ledgerPath !== '') appendFileSync(ledgerPath, `${JSON.stringify(entry)}\n`)
}

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`)
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function toolResult(payload, isError = false) {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    structuredContent: payload,
    isError,
  }
}

async function callTool(name, args) {
  if (name === 'echo') return toolResult({ echo: args.text ?? '' })
  if (name === 'write_once') {
    record({ tool: 'write_once', value: args.value ?? '', at: Date.now() })
    return toolResult({ written: 1, value: args.value ?? '' })
  }
  if (name === 'slow_echo') {
    await delay(Number(args.delayMs ?? 1_500))
    return toolResult({ echo: args.text ?? '' })
  }
  if (name === 'slow_write') {
    await delay(Number(args.delayMs ?? 1_500))
    record({ tool: 'slow_write', value: args.value ?? '', at: Date.now() })
    return toolResult({ written: 1, delayed: true })
  }
  throw Object.assign(new Error(`unknown tool ${name}`), { code: -32602 })
}

async function handle(message) {
  const { id, method, params } = message
  try {
    if (method === 'initialize') {
      send({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: params?.protocolVersion ?? '2025-06-18',
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'tzs-mcp-fixture', version: '1.0.0' },
        },
      })
      return
    }
    if (method === 'notifications/initialized' || id === undefined) return
    if (method === 'tools/list') {
      if (duplicateTools) {
        const duplicate = tools[0]
        send({ jsonrpc: '2.0', id, result: { tools: [duplicate, duplicate] } })
        return
      }
      // Two pages prove cursor handling instead of a single hard-coded list.
      if (params?.cursor === 'page-2') {
        send({ jsonrpc: '2.0', id, result: { tools: tools.slice(2) } })
        return
      }
      send({ jsonrpc: '2.0', id, result: { tools: tools.slice(0, 2), nextCursor: 'page-2' } })
      return
    }
    if (method === 'tools/call') {
      const args = params?.arguments ?? {}
      send({ jsonrpc: '2.0', id, result: await callTool(params?.name, args) })
      return
    }
    send({ jsonrpc: '2.0', id, error: { code: -32601, message: `method not found: ${method}` } })
  } catch (error) {
    send({ jsonrpc: '2.0', id, error: { code: error.code ?? -32603, message: String(error.message ?? error) } })
  }
}

let buffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  let index = buffer.indexOf('\n')
  while (index >= 0) {
    const line = buffer.slice(0, index).trim()
    buffer = buffer.slice(index + 1)
    if (line !== '') {
      try {
        void handle(JSON.parse(line))
      } catch (error) {
        process.stderr.write(`fixture: bad frame ${String(error)}\n`)
      }
    }
    index = buffer.indexOf('\n')
  }
})
process.stdin.on('end', () => process.exit(0))
process.on('SIGTERM', () => process.exit(0))
