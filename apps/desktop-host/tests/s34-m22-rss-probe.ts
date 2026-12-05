// reuse-exempt: Manual S34 M22 Host RSS probe against an isolated SQLite fixture; not shipped product code.
// S34 M22 RSS probe: drives the built Host over HTTP against an isolated SQLite fixture.
// Not part of the default suite; run manually with the built artifacts.
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { randomBytes } from 'node:crypto'
import { Context } from '@tzs/cordis'
import { createUserMessage } from '@tzs/llm/message'
import { SESSION_FORMAT_VERSION, SessionId, SessionSeq, type SessionEvent } from '@tzs/session'
import * as sqlitePersistence from '@tzs/session-persistence-sqlite'
import { launchSecretArgument } from '@tzs/desktop-ipc'
import { createMessagesProvider } from '@tzs/llm-providers'
import { startLoopbackServer } from '../../../packages/platform/updater/tests/helpers.ts'

const root = resolve(import.meta.dirname, '../../..')
const hostEntry = join(root, 'apps/desktop-host/lib/index.js')
const MiB = 1024 * 1024

function sendMessages(res: import('node:http').ServerResponse, frames: readonly unknown[]) {
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  for (const frame of [
    { type: 'message_start', message: { usage: { input_tokens: 4, output_tokens: 0 } } },
    ...frames,
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 4 } },
    { type: 'message_stop' },
  ]) res.write('data: ' + JSON.stringify(frame) + '\n\n')
  res.end()
}
const textFrame = (text: string) => ({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } })

async function startHost(state: string) {
  const secret = randomBytes(24).toString('hex')
  const child = spawn(process.execPath, [hostEntry, '--state-dir', state, '--port', '0', launchSecretArgument(secret)], {
    cwd: root, env: process.env, stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  })
  const exit = once(child, 'exit')
  let stderr = ''
  child.stderr?.setEncoding('utf8').on('data', chunk => { stderr += String(chunk) })
  const ready = Promise.withResolvers<{ url: string; token: string }>()
  child.on('message', (message: { type: string; url: string; token: string }) => {
    if (message.type === 'starting') child.send({ type: 'secret', secret })
    if (message.type === 'url') ready.resolve(message)
  })
  void exit.then(([code]) => ready.reject(new Error('Host exited ' + String(code) + '\n' + stderr)))
  const { url, token } = await ready.promise
  const call = (path: string, method = 'GET', data?: unknown) => fetch(url + '/api/v1' + path, {
    method,
    headers: { 'x-tzs-request': '1', authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    ...(data === undefined ? {} : { body: JSON.stringify(data) }),
  })
  const stop = async () => {
    if (child.connected) child.send({ type: 'shutdown' }, error => { if (error && child.exitCode === null) child.kill() })
    const timer = setTimeout(() => { child.kill() }, 5000)
    try { await exit } finally { clearTimeout(timer) }
  }
  return { call, stop, child, stderr: () => stderr }
}

function rssSampler(pid: number) {
  const ps = spawn('powershell', ['-NoProfile', '-Command',
    `while($true){ try { (Get-Process -Id ${pid}).WorkingSet64 } catch { break }; Start-Sleep -Milliseconds 50 }`],
  { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true })
  const samples: number[] = []
  ps.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    for (const line of chunk.split(/\r?\n/)) if (/^\d+$/u.test(line.trim())) samples.push(Number(line.trim()))
  })
  return { samples, stop: () => { ps.kill() } }
}

async function main() {
  const dir = await mkdtemp(join(tmpdir(), 'tzs-a13-rss-'))
  const state = join(dir, 'state')
  const workspace = join(dir, 'workspace')
  await Promise.all([mkdir(state), mkdir(workspace)])
  const provider = await startLoopbackServer((_request, response) => sendMessages(response, [textFrame('fixture')]))
  const env = {
    TZS_MESSAGES_BASE_URL: provider.origin, TZS_MESSAGES_MODEL: 'fixture',
    TZS_MESSAGES_CONTEXT_WINDOW: '262144', ANTHROPIC_API_KEY: 'loopback-fixture-key',
  }
  const previous = { ...process.env }
  Object.assign(process.env, env)
  let host = await startHost(state)
  let sessionId = ''
  try {
    const response = await host.call('/sessions', 'POST', {
      workspaceDir: workspace, modelId: 'fixture',
      provider: createMessagesProvider({ baseUrl: provider.origin, apiKey: 'loopback-fixture-key', models: [] }).id,
    })
    sessionId = String(((await response.json()) as { sessionId: string }).sessionId)
    await host.call('/sessions/' + sessionId + '/messages', 'POST', { text: 'M22 RSS setup' })
    const id = SessionId(sessionId)
    for (let n = 0; n < 120; n++) {
      const detail = await (await host.call('/sessions/' + id)).json() as { turnState: string }
      if (detail.turnState === 'idle') break
      await new Promise(done => setTimeout(done, 250))
    }
    await host.stop()
    const ctx = new Context()
    try {
      await ctx.plugin(sqlitePersistence, { root: join(state, 'sessions'), compression: 'none', frameEvents: 16 })
      const id = SessionId(sessionId)
      const stored = await ctx.sessionPersistence.stat(id)
      const firstSeq = stored?.eventCount ?? 0
      await using handle = stored === undefined ? await ctx.sessionPersistence.create({
        id, version: SESSION_FORMAT_VERSION, createdAt: Date.now(), cwd: workspace,
        isSeeded: false, delegationDepth: 0, ownerKind: 'direct',
      }) : await ctx.sessionPersistence.open(id, 'write')
      const time = Date.now()
      let eventBytes = 0
      for (let start = 0; start < 1000; start += 16) {
        const rows: SessionEvent[] = []
        for (let n = start; n < Math.min(1000, start + 16); n++) {
          const seq = SessionSeq(firstSeq + n)
          const marker = 'M22 record ' + n + ':'
          const size = n === 0 ? 2 * MiB - 4096 : n <= 49 ? MiB : 1024
          const row = { type: 'user/message', seq, time: time + n, surfaceOp: 'append',
            data: createUserMessage({ content: [{ type: 'text', text: marker + 'X'.repeat(size - marker.length) }], source: { kind: 'user' } }),
          } as const
          eventBytes += Buffer.byteLength(JSON.stringify(row))
          rows.push(row)
        }
        await handle.append(rows)
      }
      await handle.flush()
      host = await startHost(state)
      await new Promise(done => setTimeout(done, 1500))
      const sampler = rssSampler(host.child.pid!)
      const baseline = await new Promise<number>(done => {
        const timer = setInterval(() => { if (sampler.samples.length > 0) { clearInterval(timer); done(sampler.samples.at(-1)!) } }, 30)
      })
      const route = '/sessions/' + sessionId
      let maxIndexBytes = 0, maxPageBytes = 0
      const traverse = async (kind: 'index' | 'full') => {
        let cursor: string | null = null
        const seen: number[] = []
        do {
          const params = new URLSearchParams({ limit: kind === 'index' ? '100' : '20' })
          if (cursor !== null) params.set('cursor', cursor)
          const response = await host.call(route + (kind === 'index' ? '/index?' : '/pages?') + params)
          const body = await response.text()
          if (response.status !== 200) throw new Error('HTTP ' + response.status + ': ' + body.slice(0, 300))
          const bytes = Buffer.byteLength(body)
          if (kind === 'index') maxIndexBytes = Math.max(maxIndexBytes, bytes)
          else maxPageBytes = Math.max(maxPageBytes, bytes)
          const page = JSON.parse(body) as { items: { seq: number }[]; nextCursor: string | null }
          for (const item of page.items) if (item.seq >= firstSeq) seen.push(item.seq)
          cursor = page.nextCursor
        } while (cursor !== null)
        if (seen.length !== 1000 || seen[0] !== firstSeq || seen.at(-1) !== firstSeq + 999) {
          throw new Error(kind + ' cursor mismatch: ' + seen.length + ' first=' + seen[0] + ' last=' + seen.at(-1))
        }
      }
      const phase = async <T>(name: string, run: () => Promise<T>) => {
        const mark = sampler.samples.length
        const started = performance.now()
        const value = await run()
        const elapsed = performance.now() - started
        await new Promise(done => setTimeout(done, 1500))
        const sampled = sampler.samples.slice(mark)
        return { value, name, elapsed, peak: Math.max(...sampled, baseline), end: sampler.samples.at(-1) ?? baseline }
      }
      const index1 = await phase('index1', () => traverse('index'))
      const full = await phase('full', () => traverse('full'))
      const index2 = await phase('index2', () => traverse('index'))
      sampler.stop()
      const peak = Math.max(...sampler.samples, baseline)
      console.log(JSON.stringify({
        eventBytes, firstSeq, baselineRss: baseline, peakRss: peak, rssDeltaBytes: peak - baseline,
        samples: sampler.samples.length, indexMs: Number(index1.elapsed.toFixed(1)), maxIndexBytes, maxPageBytes,
        phases: [index1, full, index2].map(p => ({
          name: p.name, ms: Number(p.elapsed.toFixed(1)), peak: p.peak, end: p.end, peakDelta: p.peak - baseline,
        })),
      }))
    } finally {
      await ctx.fiber.dispose()
    }
  } finally {
    Object.assign(process.env, previous)
    await host.stop()
    provider.close()
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 })
  }
}

await main()
