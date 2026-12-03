// reuse-exempt: Opt-in M22 measurement reads native local Ollama counters, not fixture-generated usage.
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { expect } from 'vitest'

const origin = 'http://127.0.0.1:11434'
interface Generation {
  readonly response: string
  readonly prompt_eval_count: number
  readonly prompt_eval_cached_count?: number
  readonly eval_count: number
}

export function createLocalM22Probe(model: string) {
  const runId = randomUUID()
  async function generate(prompt: string): Promise<Generation> {
    const response = await fetch(origin + '/api/generate', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model, prompt, raw: true, stream: false, keep_alive: '10m',
        options: { seed: 42, temperature: 0, num_ctx: 4096, num_predict: 1 } }),
      redirect: 'error',
      signal: AbortSignal.timeout(40_000),
    })
    if (!response.ok) throw new Error('Local Ollama inference failed: HTTP ' + response.status)
    return await response.json() as Generation
  }
  const prompt = (arm: 'A' | 'B', suffix: 'warm' | 'resume') =>
    arm + ' Experiment ' + runId + '\n' +
    Array.from({ length: 100 }, (_, n) => 'Record ' + n + ': the red fox crossed the small wooden bridge at noon.\n').join('') +
    'Final probe (' + suffix + '): reply yes.'
  const tokens = (response: Generation) => {
    const cached = response.prompt_eval_cached_count
    if (cached === undefined) throw new Error('Local Ollama did not expose prompt_eval_cached_count')
    expect(cached).toBeGreaterThanOrEqual(0)
    expect(cached).toBeLessThanOrEqual(response.prompt_eval_count)
    return { input: response.prompt_eval_count, cached, evaluated: response.prompt_eval_count - cached, output: response.eval_count }
  }
  async function measure(intervention: () => Promise<void>, hostCalls: () => number): Promise<void> {
    const version = await (await fetch(origin + '/api/version', { redirect: 'error', signal: AbortSignal.timeout(5000) })).json() as { version: string }
    const warmB = tokens(await generate(prompt('B', 'warm')))
    const before = hostCalls()
    const started = performance.now()
    await intervention()
    const idleMs = Math.round(performance.now() - started)
    const calls = hostCalls() - before
    expect(calls).toBe(0)
    const resumeB = tokens(await generate(prompt('B', 'resume')))
    const warmA = tokens(await generate(prompt('A', 'warm')))
    await delay(idleMs)
    const resumeA = tokens(await generate(prompt('A', 'resume')))
    console.info('S34 M22 local KV ' + JSON.stringify({ model, version: version.version, idleMs, warmA, warmB, resumeA, resumeB, calls }))
    expect(warmA.cached).toBeLessThan(64)
    expect(warmB.cached).toBeLessThan(64)
    expect(resumeA.input).toBe(resumeB.input)
    expect(resumeA.cached).toBeGreaterThan(1000)
    expect(resumeB.cached).toBe(resumeA.cached)
    expect(resumeB.evaluated).toBe(resumeA.evaluated)
  }
  return { generate, measure }
}
