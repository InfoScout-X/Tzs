// reuse-exempt: Binds the Host credential and routing services to real loopback provider streams.
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { V03_ERROR_CODES } from '@tzs/contracts'
import { credentialRef } from '@tzs/credentials'
import { resolveOsSealBackend } from '@tzs/credentials-os-seal'
import type { LlmRequest } from '@tzs/llm'
import { createLmStudioProvider, createMessagesProvider, createOllamaProvider, createOpenAICompatibleProvider } from '@tzs/llm-providers'
import { startLoopbackServer } from '../../../packages/platform/updater/tests/helpers.ts'
import { startDesktopLlmRuntime } from '../src/llm-runtime.ts'

async function workspace() {
  const dir = await mkdtemp(join(tmpdir(), 'tzs-v03-byok-'))
  onTestFinished(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }))
  return dir
}

const request: LlmRequest = { model: 'fixture', messages: [{ role: 'user', content: 'Read the note' }] }

function sse(frames: readonly unknown[]) {
  return frames.map(frame => 'data: ' + JSON.stringify(frame) + '\n\n').join('')
}

const messageStart = { type: 'message_start', message: { usage: { input_tokens: 4, output_tokens: 0 } } }
const messageStop = [
  { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } },
  { type: 'message_stop' },
]
function messages(text: string) {
  return sse([messageStart, { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } }, ...messageStop])
}

it('L: migrates and writes credentials, then starts a new BYOK runtime with the restored key', async () => {
  const dir = await workspace()
  const sealer = await resolveOsSealBackend()
  const available = await sealer.isAvailable()
  const key = credentialRef('ANTHROPIC_API_KEY')
  const legacy = 'legacy-messages-test-key'
  const replacement = 'rotated-messages-test-key'
  const credentialPath = join(dir, 'llm', '.credentials.yaml')
  await mkdir(join(dir, 'llm'))
  await writeFile(credentialPath, key + ': ' + legacy + '\n', { mode: 0o600, flag: 'wx' })
  const seen: (string | string[] | undefined)[] = []
  const server = await startLoopbackServer((req, res) => {
    seen.push(req.headers['x-api-key'])
    req.resume()
    res.writeHead(200, { 'content-type': 'text/event-stream' }).end(messages('credential accepted'))
  })
  onTestFinished(() => server.close())
  vi.stubEnv('ANTHROPIC_API_KEY', undefined)
  vi.stubEnv('TZS_MESSAGES_BASE_URL', server.origin)
  vi.stubEnv('TZS_MESSAGES_MODEL', request.model)
  onTestFinished(() => { vi.unstubAllEnvs() })

  if (!available) {
    const strict = await startDesktopLlmRuntime({ stateDir: dir, sealer, sealPolicyMode: 'strict' })
    try {
      await expect(strict.ctx.credentials.set(key, replacement)).rejects.toMatchObject({ code: V03_ERROR_CODES.E18 })
      expect(await readFile(credentialPath, 'utf8')).toContain(legacy)
      expect(await readFile(credentialPath, 'utf8')).not.toContain(replacement)
    } finally {
      await strict.dispose()
    }
  }

  const warn = vi.fn()
  const options = {
    stateDir: dir, sealer, sealPolicyMode: available ? 'strict' as const : 'warn-plaintext' as const, onSealWarning: warn,
  }
  const runtime = await startDesktopLlmRuntime(options)
  try {
    expect(runtime.byok.sealing?.()).toMatchObject({ available, degraded: !available })
    expect(warn).toHaveBeenCalledTimes(available ? 0 : 1)
    expect(await runtime.ctx.credentials.resolve(key)).toMatchObject({ value: legacy })
    const migrated = await readFile(credentialPath, 'utf8')
    if (available) {
      expect(migrated).toContain('tzs-sealed:')
      expect(migrated).not.toContain(legacy)
    }
    await runtime.ctx.credentials.set(key, replacement)
    const written = await readFile(credentialPath, 'utf8')
    if (available) {
      expect(written).toContain('tzs-sealed:')
      expect(written).not.toContain(replacement)
    }
  } finally {
    await runtime.dispose()
  }
  const restarted = await startDesktopLlmRuntime(options)
  onTestFinished(() => restarted.dispose())
  const providerId = createMessagesProvider({ baseUrl: server.origin, apiKey: replacement, models: [] }).id
  const provider = restarted.llm.getProvider(providerId)
  expect(provider).toBeDefined()
  await expect(provider!.complete(request)).resolves.toMatchObject({ text: 'credential accepted' })
  expect(seen).toEqual([replacement])
})

it.each(['rate limit', 'empty', 'automatic', 'partial', 'incompatible'] as const)(
  'M: routes %s across real streaming adapters', async mode => {
    const dir = await workspace()
    const attempted: string[] = []
    const server = await startLoopbackServer((req, res) => {
      const path = req.url ?? ''
      attempted.push(path)
      req.resume()
      if (path === '/primary/chat/completions' && mode !== 'empty' && mode !== 'partial') {
        res.writeHead(429, { 'retry-after': '2' }).end()
      } else if (path === '/primary/chat/completions' && mode === 'partial') {
        res.writeHead(200, { 'content-type': 'text/event-stream' }).end(sse([
          { choices: [{ delta: { content: 'primary prefix' } }] },
        ]))
      } else if (path === '/primary/chat/completions') {
        res.writeHead(200, { 'content-type': 'text/event-stream' }).end(sse([{ choices: [{ delta: {}, finish_reason: 'stop' }] }]))
      } else {
        res.writeHead(200, { 'content-type': 'text/event-stream' }).end(messages('fallback answer'))
      }
    })
    onTestFinished(() => server.close())
    const adapters = [
      createOpenAICompatibleProvider({ id: 'primary', baseUrl: server.origin + '/primary', models: [{ id: request.model, tools: true }] }),
      createMessagesProvider({ id: 'backup', baseUrl: server.origin, models: [{ id: request.model, tools: mode !== 'incompatible' }] }),
    ]
    const runtime = await startDesktopLlmRuntime({ stateDir: dir, byokAdapters: adapters, onSealWarning: () => {} })
    onTestFinished(() => runtime.dispose())
    expect(runtime.byok.settings().autoFailoverEnabled).toBe(false)
    const auto = mode === 'automatic' || mode === 'partial' || mode === 'incompatible'
    await runtime.byok.configure({ autoFailoverEnabled: auto, failoverChain: adapters.map(({ id }) => ({ provider: id, modelId: request.model })) })
    const emitted: string[] = []
    const routed = runtime.llm.getProvider('primary')!
    const consume = async () => {
      for await (const chunk of routed.stream!({
        ...request, metadata: { sessionId: 'fixture-session' }, tools: [{ name: 'fixture_read', parameters: { type: 'object' } }],
      })) {
        if (chunk.type === 'text-delta') emitted.push(chunk.text)
      }
    }
    if (mode === 'automatic') {
      await consume()
      expect(emitted).toEqual(['fallback answer'])
      expect(attempted).toEqual(['/primary/chat/completions', '/messages'])
      return
    }
    if (mode === 'incompatible') {
      await expect(consume()).rejects.toMatchObject({ code: V03_ERROR_CODES.E21 })
    } else if (mode === 'partial') {
      await expect(consume()).rejects.toMatchObject({ code: 'STREAM_CLOSED' })
      expect(emitted).toEqual(['primary prefix'])
    } else {
      const code = mode === 'empty' ? 'EMPTY_RESPONSE' : 'RATE_LIMIT'
      const manualCandidates = [{ providerId: 'backup', modelId: request.model }]
      await expect(consume()).rejects.toMatchObject({ code, manualCandidates })
      expect(runtime.byok.takeFailure('fixture-session')).toMatchObject({ code, manualCandidates })
      await expect(consume()).rejects.toMatchObject({ code: V03_ERROR_CODES.E20, manualCandidates })
      expect(emitted).toEqual([])
    }
    expect(attempted).toEqual(['/primary/chat/completions'])
  },
)

it('M: uses the Responses, Ollama and LM Studio wire formats through Host model registration', async () => {
  const dir = await workspace()
  const server = await startLoopbackServer((req, res) => {
    req.resume()
    if (req.url === '/api/chat') {
      res.end(JSON.stringify({ message: { content: 'ollama' }, done: true, prompt_eval_count: 2, eval_count: 1 }) + '\n')
      return
    }
    const frames = req.url === '/responses' ? [
      { type: 'response.output_text.delta', delta: 'responses' },
      { type: 'response.completed', response: { usage: { input_tokens: 2, output_tokens: 1 } } },
    ] : [
      { choices: [{ delta: { content: 'studio' }, finish_reason: 'stop' }], usage: { prompt_tokens: 2, completion_tokens: 1 } },
    ]
    res.writeHead(200, { 'content-type': 'text/event-stream' }).end(sse(frames))
  })
  onTestFinished(() => server.close())
  const base = { baseUrl: server.origin, models: [{ id: request.model }] }
  const adapters = [
    createOpenAICompatibleProvider({ ...base, id: 'responses', protocol: 'openai-responses' }),
    createOllamaProvider(base),
    createLmStudioProvider(base),
  ]
  const runtime = await startDesktopLlmRuntime({ stateDir: dir, byokAdapters: adapters, onSealWarning: () => {} })
  onTestFinished(() => runtime.dispose())
  for (const [id, expected] of [['responses', 'responses'], ['ollama', 'ollama'], ['lm-studio', 'studio']] as const) {
    await expect(runtime.llm.getProvider(id)!.complete(request)).resolves.toMatchObject({ text: expected })
  }
  expect(server.requests).toEqual(['/responses', '/api/chat', '/v1/chat/completions'])
})
