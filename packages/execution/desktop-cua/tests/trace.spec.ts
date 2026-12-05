// reuse-exempt: verifies a bounded payload-free trace in an isolated local temp directory.
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { createCuaTrace } from '../src/trace.ts'

it('writes only sterile monotonic events and stops at an explicit overflow marker', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tzs-cua-trace-'))
  try {
    expect(createCuaTrace('not-absolute', 'host')).toBeUndefined()
    const trace = createCuaTrace(dir, 'host')!
    const counts = { active: 1, queued: 2, dispatched: 0, settled: 0, cancelled: 0, token: 'private' }
    for (let i = 0; i < 600; i++) trace('enqueued', counts)
    const capture = () => readFile(join(dir, 'host.jsonl'), 'utf8').catch(() => '')
    await expect.poll(capture).toContain('"event":"overflow"')
    const raw = await capture()
    expect(raw).not.toContain('private')
    const events = raw.trimEnd().split('\n').map(line => JSON.parse(line) as { event: string; monotonicNs: string })
    expect(events).toHaveLength(513)
    expect(events[0]).toMatchObject({ event: 'enqueued', active: 1, queued: 2 })
    expect(events.at(-1)).toMatchObject({ event: 'overflow', sequence: 513 })
    expect(BigInt(events.at(-1)!.monotonicNs)).toBeGreaterThanOrEqual(BigInt(events[0]!.monotonicNs))
  } finally { await rm(dir, { recursive: true, force: true }) }
})

it('does not overwrite an existing trace path', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tzs-cua-trace-'))
  try {
    const path = join(dir, 'shell.jsonl')
    await writeFile(path, 'existing')
    expect(() => createCuaTrace(dir, 'shell')?.('esc-callback')).not.toThrow()
    // The writer must drop a colliding trace without touching the previous file.
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(await readFile(path, 'utf8')).toBe('existing')
  } finally { await rm(dir, { recursive: true, force: true }) }
})
