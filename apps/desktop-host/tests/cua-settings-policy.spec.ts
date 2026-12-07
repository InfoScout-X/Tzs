// reuse-exempt: Tests the real Host loader's Shell policy hash and legacy HWND requirements.
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readCuaAllowlist } from '../src/cua-runtime.ts'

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
