/**
 * 复用形态: F5 | 来源: packages/platform/desktop-ipc:src/residency.ts:58-78
 * Verify the shared backoff contract and the renderer-specific recovery decisions.
 */
import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import {
  buildCrashEventRecord,
  CrashBudgetTracker,
  createHostChannel,
  decideGpuFallback,
  decideRendererRecovery,
  formatExitCodeHex,
  renderSafeModeHtml,
} from '../src/crash-recovery.ts'

describe('desktop crash recovery', () => {
  it.each([
    [2, '0x00000002'],
    [-1073741819, '0xC0000005'],
    [0, '0x00000000'],
    [NaN, 'unknown'],
    [Infinity, 'unknown'],
  ])('formats exit code %s as %s', (code, expected) => {
    expect(formatExitCodeHex(code)).toBe(expected)
  })

  it('backs off three times and opens the circuit until the window slides or the renderer stabilizes', () => {
    const budget = new CrashBudgetTracker()
    expect([0, 100, 200].map(now => budget.take(now))).toEqual([0, 1_000, 2_000])
    expect(budget.take(300)).toBeNull()
    expect(budget.take(60_199, 200)).toBeNull()
    expect(budget.take(60_200, 200)).toBe(0)
    expect(budget.take(360_200)).toBe(0)
  })

  it('waits for Host without spending a renderer attempt and ignores normal exits', () => {
    const budget = new CrashBudgetTracker()
    const input = { budget, now: 123, hostHealthy: true }
    expect(decideRendererRecovery({ ...input, reason: 'clean-exit' })).toEqual({ action: 'ignore' })
    expect(decideRendererRecovery({ ...input, reason: 'killed' })).toEqual({ action: 'ignore' })
    expect(decideRendererRecovery({ ...input, reason: 'crashed', hostHealthy: false })).toEqual({ action: 'wait-for-host' })
    expect(decideRendererRecovery({ ...input, reason: 'oom' })).toEqual({ action: 'recreate-window', delayMs: 0 })
    expect(decideRendererRecovery({ ...input, reason: 'crashed' })).toEqual({ action: 'recreate-window', delayMs: 1_000 })
    expect(decideRendererRecovery({ ...input, reason: 'launch-failed' })).toEqual({ action: 'recreate-window', delayMs: 2_000 })
    expect(decideRendererRecovery({ ...input, reason: 'crashed' })).toEqual({ action: 'show-safe-mode' })
  })

  it('resets the GPU count after the time window', () => {
    expect(decideGpuFallback([100], 100)).toBe(false)
    expect(decideGpuFallback([100, 300], 300)).toBe(true)
    expect(decideGpuFallback([100, 300_200], 300_200)).toBe(false)
  })

  it('records only allowlisted fields and route families', () => {
    const record = buildCrashEventRecord({
      now: 0, kind: 'renderer', reason: 'Bearer private-token', processType: 'Renderer',
      route: '/tickets/private-input?token=private-token&secret=private-secret#private-prompt',
      exitCode: -1073741819, pid: 42, attempt: 1, hostHealthy: true, action: 'recreate-window',
      ...{ prompt: 'private-prompt', apiKey: 'private-api-key' },
    })
    expect(record).toEqual({
      timestamp: '1970-01-01T00:00:00.000Z', kind: 'renderer', reason: 'unknown',
      exitCode: -1073741819, exitCodeHex: '0xC0000005', processType: 'Renderer',
      pid: 42, route: '/tickets', attempt: 1, hostHealthy: true, action: 'recreate-window',
    })
    expect(JSON.stringify(record)).not.toMatch(/Bearer|private-|secret|prompt|apiKey/)
  })

  it('escapes recovery text and only exposes the actions for the failure domain', () => {
    const malicious = '<script>alert("x")</script>&'
    const html = renderSafeModeHtml({ reason: malicious, exitCodeHex: '0xC0000005' })
    expect(html).not.toContain(malicious)
    expect(html).toContain('&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;&amp;')
    expect(html).toContain('0xC0000005')
    for (const action of ['reopen', 'disable-gpu', 'diagnostics']) {
      expect(html).toContain(`data-recovery-action="${action}"`)
    }
    const hostHtml = renderSafeModeHtml({ reason: 'gave-up', exitCodeHex: 'unknown' }, 'host', true)
    expect(hostHtml).toContain('<body data-ds-dark-theme>')
    expect(hostHtml).toContain('class="recovery-actions"')
    expect(hostHtml).toContain('class="primary" data-recovery-action="retry-host"')
    expect(hostHtml).toContain('data-recovery-action="retry-host"')
    expect(hostHtml).toContain('data-recovery-action="quit"')
  })
})

it('waits for the Host handshake listener before sending the secret and an early shutdown', () => {
  const child = Object.assign(new EventEmitter(), {
    connected: true,
    send: vi.fn(() => true),
    kill: vi.fn(() => true),
  })
  const channel = createHostChannel(child, 10_000)
  const receive = vi.fn()
  const exited = vi.fn()
  channel.onMessage(receive)
  channel.onExit(exited)
  const secret = { type: 'secret', secret: 'fixture' } as const
  channel.send(secret)
  channel.kill('SIGTERM')
  expect(child.send).not.toHaveBeenCalled()
  const starting = { type: 'starting' }
  const complete = { type: 'shutdown-complete' }
  child.emit('message', starting)
  child.emit('message', { type: 'autoloop-cli-approved', path: 'fixture', sha256: '0'.repeat(64) })
  child.emit('message', { type: 'url' })
  child.emit('message', complete)
  child.emit('close', 0)
  expect(child.send).toHaveBeenNthCalledWith(1, secret, expect.any(Function))
  expect(child.send).toHaveBeenNthCalledWith(2, { type: 'shutdown' }, expect.any(Function))
  expect(child.kill).not.toHaveBeenCalled()
  expect(receive.mock.calls).toEqual([[starting], [complete]])
  expect(exited).toHaveBeenCalledWith(0)
})
