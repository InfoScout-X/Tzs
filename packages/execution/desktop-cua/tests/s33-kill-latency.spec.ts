// reuse-exempt: S33 急停时延回归用例，只调用本包的进程边界，不触碰真实桌面。
import { performance } from 'node:perf_hooks'
import { describe, expect, it } from 'vitest'
import { runDesktopProcess } from '../src/process.ts'

const sleep = (ms: number): Promise<void> => new Promise(resolve => { setTimeout(resolve, ms) })

describe('S33 emergency stop latency', () => {
  it.skipIf(process.platform !== 'win32')('rejects an aborted process call within 100 ms instead of waiting for the child to be reaped', async () => {
    const abort = new AbortController()
    const call = runDesktopProcess({
      executable: 'powershell.exe',
      args: ['-NoProfile', '-NonInteractive', '-Command', 'Start-Sleep 20'],
      signal: abort.signal,
      timeoutMs: 30_000,
    })
    await sleep(500)
    const started = performance.now()
    abort.abort()
    const error = await call.then(() => undefined, (failure: unknown) => failure)
    const elapsed = performance.now() - started
    expect(error).toMatchObject({ reason: 'killed' })
    expect(elapsed).toBeLessThan(100)
  })
})
