// reuse-exempt: Tests the real Host loader's Shell policy hash and legacy HWND requirements.
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MockDesktopUiaDriver } from '@tzs/desktop-cua'
import type { ToolRunContext } from '@tzs/tools'
import { readCuaAllowlist, startCua } from '../src/cua-runtime.ts'

const dirs: string[] = []
afterEach(() => {
  vi.unstubAllEnvs()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function file() {
  const dir = mkdtempSync(join(tmpdir(), 'tzs-cua-host-policy-'))
  dirs.push(dir)
  return join(dir, 'policy.json')
}
const rule = { windowTitle: 'Isolated QA', processName: 'test-window' }
const hashEnv = 'TZS_CUA_SHELL_POLICY_SHA256'

describe('CUA Host policy loading', () => {
  it('rejects post-confirmation policy tampering and cannot silently broaden to another window', async () => {
    const path = file()
    const bytes = JSON.stringify([rule])
    vi.stubEnv(hashEnv, createHash('sha256').update(bytes).digest('hex'))
    writeFileSync(path, bytes)
    await expect(readCuaAllowlist(path)).resolves.toEqual([rule])
    writeFileSync(path, JSON.stringify([{ ...rule, windowTitle: 'Different window' }]))
    await expect(readCuaAllowlist(path)).rejects.toThrow()
    const extra = JSON.stringify([{ ...rule, processId: 42 }])
    vi.stubEnv(hashEnv, createHash('sha256').update(extra).digest('hex'))
    writeFileSync(path, extra)
    await expect(readCuaAllowlist(path)).rejects.toThrow()
  })

  it('keeps the legacy CLI policy pinned to HWND and refuses UNC/relative executable rules', async () => {
    const path = file()
    vi.stubEnv(hashEnv, undefined)
    writeFileSync(path, JSON.stringify([rule]))
    await expect(readCuaAllowlist(path)).rejects.toThrow()
    writeFileSync(path, JSON.stringify([{ ...rule, windowHandle: 'w-123', processId: 42,
      windowBounds: { x: 0, y: 0, width: 400, height: 300 } }]))
    await expect(readCuaAllowlist(path)).resolves.toEqual([{ ...rule, windowHandle: 'w-123' }])
    writeFileSync(path, JSON.stringify([{ ...rule, windowHandle: 'w-123', executablePath: '\\\\share\\test-window.exe' }]))
    await expect(readCuaAllowlist(path)).rejects.toThrow()
  })
})

it('discovery through the Host desktop tool reveals only authorized metadata while armed and untainted', async () => {
  const windowBounds = { x: 0, y: 0, width: 300, height: 200 }
  const target = { windowHandle: '42', windowTitle: rule.windowTitle, processName: rule.processName, windowBounds }
  const tree = { id: 'fixture-root', automationId: '', name: 'contents must not leave inventory', controlType: 'Window',
    bounds: windowBounds, children: [], isPassword: false, isEnabled: true }
  const driver = new MockDesktopUiaDriver({ displays: [], windows: [
    { window: { ...target, processId: 999, executablePath: 'C:\\Fixture\\test-window.exe' }, tree },
    { window: { ...target, windowHandle: '43', processId: 998, windowTitle: 'Private window' }, tree },
  ] })
  const context = { signal: AbortSignal.timeout(3_000) } as ToolRunContext
  const approval = vi.fn(async () => true)
  const args = { action: { kind: 'listAllowedWindows' } }
  const runtime = await startCua([rule], true, driver)
  const run = (input: unknown, tainted = false) => runtime.tool(() => tainted, approval).execute(input, context)
  try {
    await expect(run(args)).resolves.toEqual({ kind: 'listAllowedWindows', windows: [target] })
    await expect(run({ ...args, target })).rejects.toThrow('Window discovery does not accept')
    await expect(run({ action: { kind: 'inspect' } })).rejects.toThrow()
    await expect(run(args, true)).rejects.toMatchObject({ reason: 'target-denied' })
    runtime.kill()
    await expect(run(args)).rejects.toMatchObject({ reason: 'killed' })
    expect(approval).not.toHaveBeenCalled()
    expect(driver.actions).toEqual([])
  } finally { runtime.close() }
})
