/**
 * R12 (S20.3): the Windows packager resolves its toolchain from configuration.
 *
 * A build must never fall back to a fixed drive letter, so the two resolution
 * paths are pinned here: canonical variables win, legacy names still work, and a
 * missing or wrong location fails with a message that names the variable to set.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ensureLocalToolchain, resolveLocalToolchain } from './package-win-exe.ts'

const cleanups: Array<() => void> = []

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})

/** Temporary directory removed when the test ends. */
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tzs-toolchain-'))
  cleanups.push(() => {
    rmSync(dir, { recursive: true, force: true })
  })
  return dir
}

/** An Electron directory holding `electron.exe`. */
function electronDir(): string {
  const dir = tempDir()
  writeFileSync(join(dir, 'electron.exe'), '')
  return dir
}

/** A path to an existing `makensis.exe`. */
function makensisExe(): string {
  const path = join(tempDir(), 'makensis.exe')
  writeFileSync(path, '')
  return path
}

describe('resolveLocalToolchain', () => {
  it('resolves nothing when the environment names no toolchain', () => {
    expect(resolveLocalToolchain({})).toEqual({ electronDir: undefined, makensisExe: undefined })
  })

  it('prefers the canonical variables over the legacy names', () => {
    const resolved = resolveLocalToolchain({
      TZS_ELECTRON_PATH: '/canonical/electron',
      TZS_ELECTRON_DIST: '/legacy/electron',
      TZS_MAKENSIS_PATH: '/canonical/makensis.exe',
      TZS_MAKENSIS: '/legacy/makensis.exe',
    })
    expect(resolved).toEqual({
      electronDir: '/canonical/electron',
      makensisExe: '/canonical/makensis.exe',
    })
  })

  it('falls back to the legacy names when the canonical ones are absent', () => {
    expect(resolveLocalToolchain({
      TZS_ELECTRON_DIST: '/legacy/electron',
      TZS_MAKENSIS: '/legacy/makensis.exe',
    })).toEqual({ electronDir: '/legacy/electron', makensisExe: '/legacy/makensis.exe' })
  })
})

describe('ensureLocalToolchain', () => {
  it('names TZS_ELECTRON_PATH when no Electron runtime is configured', () => {
    expect(() => ensureLocalToolchain({})).toThrow(/TZS_ELECTRON_PATH/)
  })

  it('names TZS_ELECTRON_PATH when the directory holds no electron.exe', () => {
    const empty = tempDir()
    expect(() => ensureLocalToolchain({
      TZS_ELECTRON_PATH: empty,
      TZS_MAKENSIS_PATH: makensisExe(),
    })).toThrow(/TZS_ELECTRON_PATH/)
  })

  it('names TZS_MAKENSIS_PATH when no NSIS compiler is configured', () => {
    expect(() => ensureLocalToolchain({ TZS_ELECTRON_PATH: electronDir() })).toThrow(/TZS_MAKENSIS_PATH/)
  })

  it('names TZS_MAKENSIS_PATH when the path does not exist', () => {
    expect(() => ensureLocalToolchain({
      TZS_ELECTRON_PATH: electronDir(),
      TZS_MAKENSIS_PATH: join(tempDir(), 'missing', 'makensis.exe'),
    })).toThrow(/TZS_MAKENSIS_PATH/)
  })

  it('returns the verified toolchain', () => {
    const dir = electronDir()
    const compiler = makensisExe()
    expect(ensureLocalToolchain({ TZS_ELECTRON_PATH: dir, TZS_MAKENSIS_PATH: compiler }))
      .toEqual({ electronDir: dir, makensisExe: compiler })
  })

  it('accepts the legacy names for the verified toolchain', () => {
    const dir = electronDir()
    const compiler = makensisExe()
    expect(ensureLocalToolchain({ TZS_ELECTRON_DIST: dir, TZS_MAKENSIS: compiler }))
      .toEqual({ electronDir: dir, makensisExe: compiler })
  })

  it('does not create the Electron directory while verifying', () => {
    const missing = join(tempDir(), 'absent')
    expect(() => ensureLocalToolchain({
      TZS_ELECTRON_PATH: missing,
      TZS_MAKENSIS_PATH: makensisExe(),
    })).toThrow(/TZS_ELECTRON_PATH/)
    expect(() => mkdirSync(missing, { recursive: false })).not.toThrow()
  })
})
