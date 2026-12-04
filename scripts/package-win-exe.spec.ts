/**
 * R12 (S20.3): the Windows packager resolves its toolchain from configuration.
 *
 * A build must never fall back to a fixed drive letter, so the two resolution
 * paths are pinned here: canonical variables win, legacy names still work, and a
 * missing or wrong location fails with a message that names the variable to set.
 */
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  assembleWinUnpacked,
  ensureLocalToolchain,
  exceedsMaxPayloadPath,
  renderNsisScript,
  requireReleaseSigner,
  resolveAppVersion,
  resolveLocalToolchain,
} from './package-win-exe.ts'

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

it('uses the desktop manifest version in the installer filename and registry', () => {
  const desktopManifest = new URL('../apps/desktop/package.json', import.meta.url)
  const version = resolveAppVersion()
  expect(version).toBe('0.2.0')
  expect(version).toBe(JSON.parse(readFileSync(desktopManifest, 'utf8')).version)
  const script = renderNsisScript(version)
  expect(script).toContain('!define APP_VERSION "0.2.0"')
  expect(script).toContain('"DisplayVersion" "0.2.0"')
  expect(script).toMatch(/OutFile ".*Tzs-Setup-0\.2\.0-x64\.exe"/)
  expect(script).toMatch(/File \/r ".*win-unpacked\\\*\.\*"/)
})

it('walks the payload root it is given so a short root can be substituted', () => {
  const script = renderNsisScript('0.2.0', join(tempDir(), 'payload'))
  expect(script).toContain('File /r "')
  expect(script).toMatch(/File \/r ".*payload\\\*\.\*"/)
})

it('only reports a too-deep payload when a path really is too long', () => {
  expect(exceedsMaxPayloadPath(tempDir())).toBe(false)
})

const requiredPayload = [
  ['apps/desktop/build/icon.ico', 'icon.ico'],
  ['apps/desktop/dist-electron/main.cjs', 'app/dist-electron/main.cjs'],
  ['apps/desktop/dist-electron/preload.cjs', 'app/dist-electron/preload.cjs'],
  ['apps/desktop/dist-renderer/index.html', 'app/dist-renderer/index.html'],
  ['apps/desktop/dist-runtime/primary-runtime/index.mjs', 'primary-runtime/index.mjs'],
  ['apps/web/dist/index.html', 'web-dist/index.html'],
  ['THIRD_PARTY_NOTICES.md', 'THIRD_PARTY_NOTICES.md'],
  ['presets/mcp/catalog.json', 'presets/mcp/catalog.json'],
  ['presets/skills/ponytail/LICENSE', 'presets/skills/ponytail/LICENSE'],
  ...['ponytail', 'ponytail-audit', 'ponytail-debt', 'ponytail-review'].map((skill) => {
    const path = `presets/skills/ponytail/skills/${skill}/SKILL.md`
    return [path, path] as const
  }),
  ...['tzs-ponytail/hooks/register.ts', 'tzs-ponytail/hooks/rules.ts', 'tzs-taint-guard/hooks/register.ts'].map(
    (path) => [`mods/${path}`, `primary-runtime/mods/${path}`] as const,
  ),
  ...['package.json', 'cordis.patch.yml'].map(
    (file) =>
      [`packages/util/tzs-base/${file}`, `primary-runtime/packages/util/tzs-base/${file}`] as const,
  ),
] as const

function payloadFixture(): { repoRoot: string; unpackedDir: string } {
  const repoRoot = tempDir()
  for (const [source] of requiredPayload) {
    const path = join(repoRoot, source)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, source)
  }
  return { repoRoot, unpackedDir: join(repoRoot, 'win-unpacked') }
}

describe('assembleWinUnpacked', () => {
  it('copies the resources byte for byte and writes the desktop version', () => {
    const { repoRoot, unpackedDir } = payloadFixture()
    const presets = new URL('../presets/', import.meta.url)
    cpSync(presets, join(repoRoot, 'presets'), { recursive: true })
    cpSync(new URL('../THIRD_PARTY_NOTICES.md', import.meta.url), join(repoRoot, 'THIRD_PARTY_NOTICES.md'))
    const electron = electronDir()
    writeFileSync(join(electron, 'electron.exe'), 'Electron runtime')
    assembleWinUnpacked(electron, repoRoot, unpackedDir, resolveAppVersion())
    expect(readFileSync(join(unpackedDir, 'Tzs.exe'), 'utf8')).toBe('Electron runtime')
    const resources = join(unpackedDir, 'resources')
    for (const [source, destination] of requiredPayload) {
      expect(readFileSync(join(resources, destination))).toEqual(readFileSync(join(repoRoot, source)))
    }
    expect(readFileSync(join(resources, 'presets/mcp/LICENSE-AUDIT.md')))
      .toEqual(readFileSync(new URL('mcp/LICENSE-AUDIT.md', presets)))
    expect(JSON.parse(readFileSync(join(resources, 'app/package.json'), 'utf8'))).toMatchObject({
      version: '0.2.0',
      main: 'dist-electron/main.cjs',
    })
  })

  it.each(requiredPayload)('fails when %s is missing', (source) => {
    const { repoRoot, unpackedDir } = payloadFixture()
    rmSync(join(repoRoot, source))
    const electron = electronDir()
    expect(() => assembleWinUnpacked(electron, repoRoot, unpackedDir, resolveAppVersion())).toThrow(source)
  })
})

it('rejects release packaging without a signer, publisher thumbprint or RFC 3161 endpoint', () => {
  const env = { TZS_SIGNTOOL_PATH: makensisExe(), TZS_SIGN_CERT_SHA1: 'a'.repeat(40) }
  expect(() => requireReleaseSigner({})).toThrow('TZS_SIGNTOOL_PATH')
  expect(() => requireReleaseSigner({ ...env, TZS_SIGN_CERT_SHA1: 'invalid' })).toThrow('TZS_SIGN_CERT_SHA1')
  expect(() => requireReleaseSigner({ ...env, TZS_SIGN_TIMESTAMP_URL: 'file:///tmp' })).toThrow('TZS_SIGN_TIMESTAMP_URL')
  expect(requireReleaseSigner({ ...env, TZS_SIGN_TIMESTAMP_URL: 'https://timestamp.example.com' })).toBeTypeOf('function')
})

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

  it('rejects directories in place of the toolchain executables', () => {
    const dir = tempDir()
    mkdirSync(join(dir, 'electron.exe'))
    expect(() => ensureLocalToolchain({ TZS_ELECTRON_PATH: dir, TZS_MAKENSIS_PATH: makensisExe() }))
      .toThrow(/TZS_ELECTRON_PATH/)
    expect(() => ensureLocalToolchain({ TZS_ELECTRON_PATH: electronDir(), TZS_MAKENSIS_PATH: dir }))
      .toThrow(/TZS_MAKENSIS_PATH/)
  })

  it('has no hard-coded drive-rooted path in the packaging source', () => {
    const source = readFileSync(new URL('./package-win-exe.ts', import.meta.url), 'utf8')
    expect(source).not.toMatch(/['"`][a-z]:[\\/]/i)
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
