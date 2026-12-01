/**
 * Unit tests for `@tzs/atomic-write`: atomic file replacement, temp cleanup on failure,
 * cross-process writer locks (`withFileLock`), stale exited PID lock takeover,
 * lock timeout (`FileLockError`), and `AbortSignal` cancellation.
 * @module @tzs/atomic-write/tests
 */

import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { FileLockError, withFileLock, writeFileAtomic } from '../src/index.ts'

const scratchDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'tzs-atomic-write-'))
  scratchDirs.push(dir)
  return dir
}

afterEach(async () => {
  for (const dir of scratchDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

describe('@tzs/atomic-write', () => {
  it('writes and atomically replaces files with zero leftover temp siblings', async () => {
    const dir = await makeTempDir()
    const target = join(dir, 'nested', 'state.json')

    await writeFileAtomic(target, '{"v":1}\n', { mode: 0o600, dirMode: 0o700 })
    expect(await readFile(target, 'utf8')).toBe('{"v":1}\n')
    if (process.platform !== 'win32') {
      const info = await stat(target)
      expect(info.mode & 0o777).toBe(0o600)
    }

    await writeFileAtomic(target, '{"v":2}\n', { mode: 0o600 })
    expect(await readFile(target, 'utf8')).toBe('{"v":2}\n')

    const siblings = await readdir(join(dir, 'nested'))
    expect(siblings).toEqual(['state.json'])
  })

  it('serializes concurrent read-modify-write cycles via withFileLock without lost updates', async () => {
    const dir = await makeTempDir()
    const target = join(dir, 'counter.txt')
    await writeFileAtomic(target, '0', { mode: 0o600 })

    const increments = Array.from({ length: 6 }, () =>
      withFileLock(
        target,
        async () => {
          const current = Number(await readFile(target, 'utf8'))
          await new Promise(resolve => setTimeout(resolve, 10))
          await writeFileAtomic(target, String(current + 1), { mode: 0o600 })
        },
        { waitMs: 5_000 },
      ),
    )

    await Promise.all(increments)
    expect(await readFile(target, 'utf8')).toBe('6')
    const siblings = await readdir(dir)
    expect(siblings).toEqual(['counter.txt'])
  })

  it('takes over a stale lock left behind by a dead PID', async () => {
    const dir = await makeTempDir()
    const target = join(dir, 'stale.json')
    const lockPath = `${target}.lock`
    // Use an extremely high PID unlikely to exist (verified dead via ESRCH on host).
    await writeFile(lockPath, '2147483000\n', { mode: 0o600 })

    const result = await withFileLock(target, async () => 'acquired', { waitMs: 2_000 })
    expect(result).toBe('acquired')
    expect(await readdir(dir)).toEqual([])
  })

  it('throws FileLockError on timeout and honors AbortSignal when contended by a live holder', async () => {
    const dir = await makeTempDir()
    const target = join(dir, 'contended.json')
    const lockPath = `${target}.lock`
    // Live PID (this process) keeps the lock active so takeover is refused.
    await writeFile(lockPath, `${String(process.pid)}\n`, { mode: 0o600 })

    await expect(
      withFileLock(target, async () => 'never', { waitMs: 80 }),
    ).rejects.toBeInstanceOf(FileLockError)

    const controller = new AbortController()
    controller.abort(new Error('abort-wait'))
    await expect(
      withFileLock(target, async () => 'never', { signal: controller.signal, waitMs: 5_000 }),
    ).rejects.toThrow(/abort-wait/)
  })
})
