// reuse-exempt: Shell-side wiring assertions; the counter/slot logic itself is covered by @tzs/updater's tests.
/**
 * S26 — the Shell's boot probe.
 *
 * The guard is faked with the two-attempt rule `@tzs/updater` implements, so the
 * test pins the Shell's half: when it counts, when it promotes, and that a crash
 * loop ends in a rollback instead of another restart.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { UpdateBootGuardPort, UpdateSlotState } from '@tzs/contracts/src/v03-ports.ts'
import { BOOT_VERIFICATION_WINDOW_MS } from '@tzs/updater/src/boot-guard.ts'
import { createBootProbe, type BootAttemptMark } from '../src/boot-guard-probe.ts'

function fakeGuard(options: { readonly pending?: boolean; readonly attempts?: number } = {}) {
  let attempts = options.attempts ?? 0
  const calls: string[] = []
  const guard: UpdateBootGuardPort = {
    readActiveSlotState: async (): Promise<UpdateSlotState> => ({
      activeSlot: 'A',
      pendingVerification: options.pending ?? true,
      bootAttempts: attempts,
      version: '1.2.3',
    }),
    recordBootSuccess: async () => {
      attempts = 0
      calls.push('success')
    },
    recordBootFailureAndMaybeRollback: async () => {
      attempts += 1
      calls.push(`failure:${String(attempts)}`)
      return attempts < 2 ? {} : { rolledBackTo: 'B' as const, disabledVersion: '1.2.3' }
    },
  }
  return { guard, calls }
}

function fakeMark(initial = false): BootAttemptMark & { readonly present: boolean } {
  let present = initial
  return {
    read: () => present,
    write: () => { present = true },
    clear: () => { present = false },
    get present() { return present },
  }
}

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

describe('boot probe', () => {
  it('leaves a promoted build alone and clears any stale in-flight mark', async () => {
    const { guard, calls } = fakeGuard({ pending: false })
    const mark = fakeMark(true)
    const probe = createBootProbe({ guard, mark })
    await expect(probe.arm()).resolves.toMatchObject({ kind: 'not-pending' })
    expect(mark.present).toBe(false)
    expect(calls).toEqual([])
  })

  it('arms probation without counting, and promotes only after the 15s stability window', async () => {
    const { guard, calls } = fakeGuard()
    const mark = fakeMark()
    const probe = createBootProbe({ guard, mark })
    await expect(probe.arm()).resolves.toMatchObject({ kind: 'probation' })
    expect(mark.present).toBe(true)
    probe.noteReady()
    await vi.advanceTimersByTimeAsync(BOOT_VERIFICATION_WINDOW_MS - 1)
    expect(calls).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    expect(calls).toEqual(['success'])
    expect(mark.present).toBe(false)
  })

  it('rolls back on the second consecutive failure instead of restarting the same build', async () => {
    const { guard, calls } = fakeGuard()
    const probe = createBootProbe({ guard, mark: fakeMark() })
    await probe.arm()
    await expect(probe.noteFailure()).resolves.toEqual({})
    const outcome = await probe.noteFailure()
    expect(outcome).toMatchObject({ rolledBackTo: 'B', disabledVersion: '1.2.3' })
    expect(calls).toEqual(['failure:1', 'failure:2'])
    // A third failure must not be counted: the slot already moved.
    await expect(probe.noteFailure()).resolves.toEqual({})
  })

  it('counts a launch that died before the handshake, using the durable mark', async () => {
    const { guard, calls } = fakeGuard()
    const mark = fakeMark(true)
    const probe = createBootProbe({ guard, mark })
    await expect(probe.arm()).resolves.toMatchObject({ kind: 'probation' })
    expect(calls).toEqual(['failure:1'])
    expect(mark.present).toBe(true)
  })

  it('reports the rollback from arm() when the previous launch already failed once', async () => {
    const { guard } = fakeGuard({ attempts: 1 })
    const probe = createBootProbe({ guard, mark: fakeMark(true) })
    await expect(probe.arm()).resolves.toMatchObject({ kind: 'rolled-back', rolledBackTo: 'B' })
  })

  it('clears the in-flight mark on dispose and does not count a clean quit as a failed launch', async () => {
    const { guard, calls } = fakeGuard()
    const mark = fakeMark()
    const first = createBootProbe({ guard, mark })
    await expect(first.arm()).resolves.toMatchObject({ kind: 'probation' })
    expect(mark.present).toBe(true)

    first.dispose()
    expect(mark.present).toBe(false)

    const next = createBootProbe({ guard, mark })
    await expect(next.arm()).resolves.toMatchObject({ kind: 'probation' })
    expect(calls).toEqual([])
    expect(mark.present).toBe(true)
    next.dispose()
  })

  it('cancels the pending promotion when the app quits, and refuses a second arm', async () => {
    const { guard, calls } = fakeGuard()
    const probe = createBootProbe({ guard, mark: fakeMark() })
    await probe.arm()
    await expect(probe.arm()).rejects.toThrow('already judged')
    probe.noteReady()
    probe.dispose()
    await vi.advanceTimersByTimeAsync(BOOT_VERIFICATION_WINDOW_MS)
    expect(calls).toEqual([])
  })
})
