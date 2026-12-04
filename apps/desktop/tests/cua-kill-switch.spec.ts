// reuse-exempt: Shell-side wiring assertions for the S33 hotkey; the Host route itself is covered by its own tests.
/**
 * S33 — the Esc kill switch.
 *
 * Two properties matter and both are cheap to pin: the accelerator exists only
 * while CUA is active (so ordinary typing is never swallowed), and the request
 * carries the token without ever surfacing it in an error.
 */
import { describe, expect, it, vi } from 'vitest'
import {
  CUA_KILL_PATH,
  CUA_KILL_SHORTCUT,
  createCuaHostLaunchGate,
  createCuaKillSwitch,
  readCuaShellAllowlist,
  requestHostCuaKill,
  type GlobalShortcutLike,
} from '../src/cua-kill-switch.ts'

function fakeShortcuts(accept = true) {
  const registered = new Map<string, () => void>()
  const shortcuts: GlobalShortcutLike = {
    register: (accelerator, callback) => {
      if (!accept) return false
      registered.set(accelerator, callback)
      return true
    },
    unregister: (accelerator) => { registered.delete(accelerator) },
  }
  return { shortcuts, registered }
}

describe('cua kill switch', () => {
  it('fires the kill on Esc and releases the accelerator on disarm', async () => {
    const { shortcuts, registered } = fakeShortcuts()
    const kill = vi.fn(async () => {})
    const board = createCuaKillSwitch({ shortcuts, kill })
    expect(board.arm()).toBe(true)
    expect([...registered.keys()]).toEqual([CUA_KILL_SHORTCUT])
    registered.get(CUA_KILL_SHORTCUT)?.()
    expect(kill).toHaveBeenCalledTimes(1)
    board.disarm()
    expect(board.armed).toBe(false)
    expect(registered.size).toBe(0)
  })

  it('stays disarmed when the OS refuses the accelerator, and reports it', () => {
    const { shortcuts, registered } = fakeShortcuts(false)
    const board = createCuaKillSwitch({ shortcuts, kill: async () => {} })
    expect(board.arm()).toBe(false)
    expect(board.armed).toBe(false)
    expect(registered.size).toBe(0)
  })

  it('is idempotent on arm, and dispose releases a registered accelerator', () => {
    const { shortcuts, registered } = fakeShortcuts()
    const board = createCuaKillSwitch({ shortcuts, kill: async () => {} })
    expect([board.arm(), board.arm()]).toEqual([true, true])
    expect(registered.size).toBe(1)
    board.dispose()
    expect(registered.size).toBe(0)
  })

  it('routes a failed kill to onError without blocking the handler', async () => {
    const { shortcuts, registered } = fakeShortcuts()
    const onError = vi.fn()
    const board = createCuaKillSwitch({ shortcuts, kill: async () => { throw new Error('host down') }, onError })
    board.arm()
    expect(() => registered.get(CUA_KILL_SHORTCUT)?.()).not.toThrow()
    await vi.waitFor(() => { expect(onError).toHaveBeenCalledTimes(1) })
  })
})

describe('trusted desktop CUA launch', () => {
  const path = 'C:\\S33 QA\\allow.json'

  it('accepts only a single explicit Windows local file flag', () => {
    const flag = (value: string) => '--desktop-cua-allowlist=' + value
    expect(readCuaShellAllowlist([flag(path)], 'win32')).toBe(path)
    expect(readCuaShellAllowlist([flag(path)], 'linux')).toBeUndefined()
    for (const value of ['allow.json', 'C:allow.json', '\\\\server\\allow.json', '\\\\?\\C:\\allow.json', 'C:\\allow.exe']) {
      expect(readCuaShellAllowlist([flag(value)], 'win32')).toBeUndefined()
    }
    expect(readCuaShellAllowlist([flag(path), '--desktop-cua-allowlist'], 'win32')).toBeUndefined()
  })

  it('starts disabled by default and never arms if registration was refused', () => {
    const arm = vi.fn(() => false)
    expect(createCuaHostLaunchGate(undefined, { arm }).takeArgs()).toEqual([])
    expect(arm).not.toHaveBeenCalled()
    const gate = createCuaHostLaunchGate(path, { arm })
    expect(gate.takeArgs()).toEqual([])
    expect(gate.takeArgs()).toEqual([])
    expect(gate.active).toBe(false)
    expect(arm).toHaveBeenCalledOnce()
  })

  it('registers Esc first, latches stop, and never re-arms a replacement Host', () => {
    const arm = vi.fn(() => true)
    const gate = createCuaHostLaunchGate(path, { arm })
    expect(gate.beginStop()).toBe(false)
    expect(gate.takeArgs()).toEqual(['--cua-allowlist', path, '--cua-arm'])
    expect(arm).toHaveBeenCalledOnce()
    expect(gate.active).toBe(true)
    expect(gate.beginStop()).toBe(true)
    expect(gate.beginStop()).toBe(false)
    gate.retire()
    expect(gate.active).toBe(false)
    expect(gate.takeArgs()).toEqual([])
  })
})
describe('requestHostCuaKill', () => {
  it('POSTs to the Host with the request header and bearer token', async () => {
    const fetchImpl = vi.fn(async () => new Response(null, { status: 200 }))
    await expect(requestHostCuaKill({ origin: 'http://127.0.0.1:4100', token: 'tok-abc' }, fetchImpl as unknown as typeof fetch))
      .resolves.toBe(true)
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe(`http://127.0.0.1:4100${CUA_KILL_PATH}`)
    expect(init.method).toBe('POST')
    expect(init.headers).toEqual({ 'x-tzs-request': '1', authorization: 'Bearer tok-abc' })
    expect(init.redirect).toBe('error')
  })

  it('reports the status code and keeps the token out of the error message', async () => {
    const fetchImpl = vi.fn(async () => new Response(null, { status: 409 }))
    const failure = requestHostCuaKill({ origin: 'http://127.0.0.1:4100', token: 'tok-abc' }, fetchImpl as unknown as typeof fetch)
    await expect(failure).rejects.toThrow('status 409')
    await expect(failure).rejects.not.toThrow('tok-abc')
  })
})
