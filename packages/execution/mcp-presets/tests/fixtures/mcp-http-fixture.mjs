#!/usr/bin/env node
/**
 * Controlled MCP Streamable HTTP fixture (SSE replies for `tools/list`).
 *
 * Prints `LISTENING <port>` on stdout once bound so the test can address it.
 * `tools/list` answers as an SSE stream, `tools/call echo` answers as JSON, and
 * notifications get 202 — the three reply shapes the transport must accept.
 */
import { createServer } from 'node:http'

const SESSION_ID = 'fixture-session-1'

const tools = [
  {
    name: 'echo',
    description: 'Echo text back (read-only)',
    inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'write_once',
    description: 'Streamable HTTP side effect (recorded in the reply only)',
    inputSchema: { type: 'object', properties: { value: { type: 'string' } } },
    annotations: { readOnlyHint: false },
  },
]

function readBody(request) {
  return new Promise((resolve) => {
    let raw = ''
    request.setEncoding('utf8')
    request.on('data', (chunk) => { raw += chunk })
    request.on('end', () => {
      try {
        resolve(JSON.parse(raw))
      } catch {
        resolve(undefined)
      }
    })
  })
}

const server = createServer(async (request, response) => {
  if (request.method === 'DELETE') {
    response.writeHead(200).end('deleted')
    return
  }
  if (request.method !== 'POST') {
    response.writeHead(405).end()
    return
  }
  const message = await readBody(request)
  if (message === undefined || typeof message !== 'object') {
    response.writeHead(400).end()
    return
  }
  const id = message.id
  if (id === undefined) {
    // notification: acknowledged, no body
    response.writeHead(202).end()
    return
  }
  const reply = (result) => ({ jsonrpc: '2.0', id, result })
  if (message.method === 'initialize') {
    response.writeHead(200, {
      'content-type': 'application/json',
      'mcp-session-id': SESSION_ID,
    })
    response.end(JSON.stringify(reply({
      protocolVersion: '2025-06-18',
      capabilities: { tools: {} },
      serverInfo: { name: 'tzs-mcp-http-fixture', version: '1.0.0' },
    })))
    return
  }
  if (message.method === 'tools/list') {
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.write('event: message\n')
    response.end(`data: ${JSON.stringify(reply({ tools }))}\n\n`)
    return
  }
  if (message.method === 'tools/call') {
    const args = message.params?.arguments ?? {}
    const name = message.params?.name
    if (name === 'echo') {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify(reply({
        content: [{ type: 'text', text: String(args.text ?? '') }],
        structuredContent: { echo: String(args.text ?? ''), transport: 'streamable-http' },
      })))
      return
    }
    if (name === 'write_once') {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify(reply({
        content: [{ type: 'text', text: 'written' }],
        structuredContent: { written: 1, value: String(args.value ?? '') },
      })))
      return
    }
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32602, message: `unknown tool ${String(name)}` } }))
    return
  }
  response.writeHead(200, { 'content-type': 'application/json' })
  response.end(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32601, message: 'method not found' } }))
})

server.listen(0, '127.0.0.1', () => {
  const address = server.address()
  const port = typeof address === 'object' && address !== null ? address.port : 0
  process.stdout.write(`LISTENING ${String(port)}\n`)
})

process.stdin.resume()
process.stdin.on('end', () => {
  server.close(() => process.exit(0))
})
process.on('SIGTERM', () => process.exit(0))
