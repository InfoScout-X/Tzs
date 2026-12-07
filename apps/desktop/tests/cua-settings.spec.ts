// reuse-exempt: Exercises the Shell CUA confirmation and fail-closed launch boundary in isolation.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createCuaSettingsActions, requireCuaSettingsSender } from '../src/cua-settings.ts'
import { createCuaHostLaunchGate, createCuaKillSwitch } from '../src/cua-kill-switch.ts'
import { parseDesktopAllowlist } from '@tzs/desktop-cua/src/allowlist.ts'
import { checkTarget } from '@tzs/desktop-cua/src/policy.ts'

const dirs: string[] = []
const rule = { windowTitle: 'Isolated QA window', processName: 'qa-app', executablePath: 'C:\\QA\\qa-app.exe' }
const confirm = async () => true
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

function settings(register: boolean) {
  const dir = mkdtempSync(join(tmpdir(), 'tzs-cua-settings-'))
  dirs.push(dir)
  const path = join(dir, 'cua-allowlist.json')
  const shortcuts = { register: vi.fn(() => register), unregister: vi.fn() }
  const board = createCuaKillSwitch({ shortcuts, kill: async () => {} })
  let conflict = false
  let enabled = false
  const kill = vi.fn(async () => { enabled = false; board.disarm() })
  const enable = vi.fn(async (file: string, hash: string) => {
    expect(hash).toMatch(/^[0-9a-f]{64}$/)
    const gate = createCuaHostLaunchGate(file, board)
    enabled = gate.takeArgs().includes('--cua-arm')
    conflict = !enabled
  })
  const controller = createCuaSettingsActions({
    supported: true, path, kill, enable,
    snapshot: () => ({
      hotkeyRegistered: board.armed, enabled, lastKillAt: null,
      status: enabled ? 'armed' : conflict ? 'hotkey-conflict' : 'off',
    }),
  })
  return { controller, shortcuts, kill, enable, path }
}

describe('CUA settings Shell boundary', () => {
  it('rejects untrusted IPC callers at the settings guard', () => {
    expect(() => requireCuaSettingsSender(false)).toThrow('Untrusted CUA settings sender')
    expect(() => requireCuaSettingsSender(true)).not.toThrow()
  })

  it('never persists an unconfirmed allowlist or arms after cancel', async () => {
    const { controller, path, enable } = settings(true)
    expect(controller.state()).toMatchObject({ enabled: false, rules: [], status: 'off' })
    await expect(controller.save([rule], async () => false)).rejects.toThrow('not confirmed')
    expect(() => readFileSync(path)).toThrow()
    await controller.save([rule], confirm)
    await expect(controller.setEnabled(true, async () => false)).rejects.toThrow('not confirmed')
    expect(enable).not.toHaveBeenCalled()
  })

  it('fails closed when Esc is occupied and releases Esc immediately after confirmed activation is stopped', async () => {
    const blocked = settings(false)
    await blocked.controller.save([rule], confirm)
    expect(await blocked.controller.setEnabled(true, confirm)).toMatchObject({
      enabled: false, status: 'hotkey-conflict', hotkeyRegistered: false,
    })
    const ready = settings(true)
    await ready.controller.save([rule], confirm)
    expect(await ready.controller.setEnabled(true, confirm)).toMatchObject({ enabled: true, hotkeyRegistered: true })
    expect(await ready.controller.setEnabled(false, async () => false)).toMatchObject({ enabled: false, hotkeyRegistered: false })
    expect(ready.shortcuts.unregister).toHaveBeenCalledOnce()
    expect(ready.shortcuts.unregister).toHaveBeenCalledWith('Escape')
  })

  it('emergency stop cancels an outstanding native confirmation rather than queue behind it', async () => {
    const { controller, enable } = settings(true)
    await controller.save([rule], confirm)
    let release: (value: boolean) => void = () => {}
    const enabling = controller.setEnabled(true, () => new Promise(resolve => { release = resolve }))
    await controller.kill()
    release(true)
    await expect(enabling).rejects.toThrow('not confirmed')
    expect(enable).not.toHaveBeenCalled()
  })

  it('rejects invalid rule shapes, wildcards and UNC/relative paths; binds a path against native observation', () => {
    for (const invalid of [
      [], Array(65).fill(rule), [{ ...rule, executablePath: '..\\qa-app.exe' }],
      [{ ...rule, executablePath: '\\\\server\\share\\qa-app.exe' }], [{ ...rule, processName: ' ' }],
      [{ ...rule, windowTitle: '*' }], [{ ...rule, executablePath: 'C:\\QA\\..\\qa-app.exe' }],
    ]) expect(() => parseDesktopAllowlist(invalid)).toThrow()
    const allow = parseDesktopAllowlist([rule])
    const target = { windowHandle: '123', windowTitle: rule.windowTitle, processName: rule.processName }
    const native = { ...target, processId: 7, windowBounds: { x: 0, y: 0, width: 1, height: 1 } }
    expect(() => checkTarget(target, allow, native)).toThrow()
    expect(() => checkTarget(target, allow, { ...native, executablePath: 'D:\\qa-app.exe' })).toThrow()
    expect(() => checkTarget(target, allow, { ...native, executablePath: rule.executablePath })).not.toThrow()
  })
})
