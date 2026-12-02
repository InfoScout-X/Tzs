// 复用形态: F5 | 来源: Execution-Engineering/cline-main/sdk/packages/llms/src/providers/vendors/ollama.ts:91
import { ProviderError, record } from './errors.ts'

export async function requestHttp(
  url: string, headers: HeadersInit, body?: unknown, signal?: AbortSignal, headerTimeoutMs?: number,
): Promise<Response> {
  const deadline = new AbortController()
  const timer = headerTimeoutMs === undefined ? undefined : setTimeout(() => deadline.abort(), headerTimeoutMs)
  let response: Response
  try {
    response = await fetch(url, {
      headers,
      ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
      signal: signal === undefined ? deadline.signal : AbortSignal.any([deadline.signal, signal]),
      redirect: 'error',
    })
  } catch (error) {
    throw ProviderError.normalize(error, signal?.aborted ? 'ABORTED' : deadline.signal.aborted ? 'TIMEOUT' : 'TRANSPORT')
  } finally {
    clearTimeout(timer)
  }
  if (!response.ok) {
    let payload: unknown
    try {
      const value = await readProblem(response.body)
      try { payload = JSON.parse(value) as unknown } catch { payload = { message: value } }
    } catch (error) {
      if (signal?.aborted) throw ProviderError.normalize(error, 'ABORTED')
    }
    throw ProviderError.normalize({ status: response.status, headers: response.headers, body: payload })
  }
  return response
}

async function readProblem(body: ReadableStream<Uint8Array> | null): Promise<string> {
  if (body === null) return ''
  const reader = body.getReader()
  const decoder = new TextDecoder()
  const limit = 65_536
  // An error status is already known. Give the body a short window for retry and classification hints.
  const timer = setTimeout(() => { void reader.cancel().catch(() => undefined) }, 100)
  let size = 0
  let value = ''
  try {
    while (size < limit) {
      const next = await reader.read()
      if (next.done) break
      value += decoder.decode(next.value.subarray(0, limit - size), { stream: true })
      size += next.value.byteLength
    }
    return value + decoder.decode()
  } finally {
    clearTimeout(timer)
    await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}

async function* lines(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let pending = ''
  let skipLF = false
  try {
    for (;;) {
      const next = await reader.read().catch((error: unknown) => {
        throw ProviderError.normalize(error, 'TRANSPORT')
      })
      let chunk = next.done ? decoder.decode() : decoder.decode(next.value, { stream: true })
      const lastLine = pending.length
      if (skipLF && chunk.length > 0) {
        if (chunk.startsWith('\n')) chunk = chunk.slice(1)
        skipLF = false
      }
      pending += chunk
      const breaks = /\r\n|[\n\r]/g
      breaks.lastIndex = lastLine
      let start = 0
      for (let match = breaks.exec(pending); match !== null; match = breaks.exec(pending)) {
        yield pending.slice(start, match.index)
        start = breaks.lastIndex
        skipLF = match[0] === '\r' && start === pending.length
      }
      pending = pending.slice(start)
      if (next.done) break
    }
    if (pending !== '') yield pending
  } finally {
    await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}

function parseFrame(data: string): Record<string, unknown> {
  try {
    const frame: unknown = JSON.parse(data)
    if (frame === null || typeof frame !== 'object' || Array.isArray(frame)) throw new Error()
    return record(frame)
  } catch (error) {
    throw ProviderError.normalize(error, 'MALFORMED_RESPONSE')
  }
}

export async function* readFrames(response: Response, sse: boolean): AsyncGenerator<Record<string, unknown>> {
  if (response.body === null) return
  let data: string[] = []
  for await (const line of lines(response.body)) {
    if (!sse) {
      if (line.trim() !== '') yield parseFrame(line)
    } else if (line.startsWith('data:') || line === 'data') {
      data.push(line.slice(5).replace(/^ /, ''))
    } else if (line === '' && data.length > 0) {
      const frame = data.join('\n')
      data = []
      if (frame === '[DONE]') {
        yield { type: 'sse-done' }
        return
      }
      if (frame.trim() !== '') yield parseFrame(frame)
    }
  }
  const tail = data.join('\n')
  if (tail === '[DONE]') yield { type: 'sse-done' }
  else if (tail.trim() !== '') yield parseFrame(tail)
}
