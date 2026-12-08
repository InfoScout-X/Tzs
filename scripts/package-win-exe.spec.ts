/**
 * R12 (S20.3): the Windows packager resolves its toolchain from configuration.
 *
 * A build must never fall back to a fixed drive letter, so the two resolution
 * paths are pinned here: canonical variables win, legacy names still work, and a
 * missing or wrong location fails with a message that names the variable to set.
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  assembleWinUnpacked,
  ensureLocalToolchain,
  exceedsMaxPayloadPath,
  planStaleWebAssets,
  renderNsisScript,
  requireReleaseSigner,
  resolveAppVersion,
  resolveLocalToolchain,
} from './package-win-exe.ts'
import { SHIPPED_MODEL_PLUGINS, stageModelPluginPayload } from './model-plugin-payload.ts'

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

it.skipIf(process.platform !== 'win32' || process.env['TZS_MAKENSIS_PATH'] === undefined)(
  'preserves foreign shell entries when installing and uninstalling a side-by-side copy',
  () => {
    const makensis = process.env['TZS_MAKENSIS_PATH']
    if (makensis === undefined) throw new Error('Set TZS_MAKENSIS_PATH')
    const root = tempDir()
    const payload = join(root, 'payload')
    const desktop = join(root, 'desktop')
    const menu = join(root, 'menu')
    const primary = join(root, 'primary')
    const side = join(root, 'side')
    const installer = join(root, 'fixture.exe')
    const nsi = join(root, 'fixture.nsi')
    const regPath = `Software\\TzsQaNsis-${basename(root)}`
    const key = `HKCU\\${regPath}`
    for (const dir of [payload, desktop, menu]) mkdirSync(dir)
    writeFileSync(join(payload, 'Tzs.exe'), 'test payload')


    // Only fixture paths and a unique test registry key are touched.
    const fixture = renderNsisScript('0.2.0', payload)
      .replace(/^OutFile ".*"$/m, `OutFile "${installer}"`)
      .replace(/^!define UNINST_KEY ".*"$/m, `!define UNINST_KEY "${regPath}"`)
      .replace(/^InstallDir ".*"$/m, `InstallDir "${primary}"`)
      .replaceAll('$DESKTOP', desktop)
      .replaceAll('$SMPROGRAMS', menu)
    expect(fixture).not.toMatch(/\$(?:DESKTOP|SMPROGRAMS|LOCALAPPDATA)|CurrentVersion\\Uninstall/u)
    writeFileSync(nsi, fixture)

    const runNsis = (exe: string, lastArg: string) => {
      const result = spawnSync(exe, ['/S', lastArg], {
        timeout: 30_000, windowsHide: true, windowsVerbatimArguments: true, stdio: 'pipe',
      })
      if (result.error !== undefined) throw result.error
      if (result.status !== 0) throw new Error('NSIS fixture failed: ' + String(result.status ?? result.signal))
    }
    const shortcuts = [
      join(desktop, 'Tzs.lnk'), join(menu, 'Tzs', 'Tzs.lnk'), join(menu, 'Tzs', 'Uninstall Tzs.lnk'),
    ]
    const lookup = () => spawnSync('reg.exe', ['query', key, '/v', 'InstallLocation'], {
      timeout: 30_000, windowsHide: true, encoding: 'utf8',
    })
    const clear = () => spawnSync('reg.exe', ['delete', key, '/f'], {
      timeout: 30_000, windowsHide: true, stdio: 'ignore',
    })
    const install = (dir: string) => runNsis(installer, '/D=' + dir)
    const uninstall = (dir: string) => runNsis(join(dir, 'Uninstall Tzs.exe'), '_?=' + dir)

    try {
      execFileSync(makensis, ['/V2', nsi], { timeout: 30_000, windowsHide: true, stdio: 'pipe' })
      install(primary)
      expect(lookup().stdout).toContain(primary)
      const originalLinks = shortcuts.map(path => readFileSync(path))
      const assertOriginalLinks = () => {
        expect(shortcuts.map(path => readFileSync(path))).toEqual(originalLinks)
      }
      install(side)
      expect(existsSync(join(side, 'Tzs.exe'))).toBe(true)
      expect(lookup().stdout).toContain(primary)
      assertOriginalLinks()
      const ownerFile = join(side, '.tzs-install.ini')
      const owner = readFileSync(ownerFile)
      rmSync(ownerFile)
      expect(() => uninstall(side)).toThrow()
      expect(existsSync(join(side, 'Tzs.exe'))).toBe(true)
      assertOriginalLinks()
      writeFileSync(ownerFile, owner)
      uninstall(side)
      expect(existsSync(join(side, 'Tzs.exe'))).toBe(false)
      expect(lookup().stdout).toContain(primary)
      assertOriginalLinks()

      // Foreign links alone also prevent an unregistered side copy taking over.
      expect(clear().status).toBe(0)
      install(side)
      expect(lookup().status).toBe(1)
      assertOriginalLinks()
      uninstall(side)
      assertOriginalLinks()

      // The original path can still register/upgrade itself and uninstall its own links.
      install(primary)
      expect(lookup().stdout).toContain(primary)
      uninstall(primary)
      expect(lookup().status).toBe(1)
      expect(shortcuts.map(path => existsSync(path))).toEqual([false, false, false])
    } finally {
      clear()
    }
  },
  120_000,
)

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
  ...['egm/skills/egm-brainstorm', 'ms/engineering/tdd', 'ms/productivity/handoff', 'thermos/skills/thermos', 'cp/skills/advisor'].map(
    (skill) => {
      const path = `presets/skills/${skill}/SKILL.md`
      return [path, path] as const
    },
  ),
  ...['tzs-ponytail/hooks/register.ts', 'tzs-ponytail/hooks/rules.ts', 'tzs-taint-guard/hooks/register.ts'].map(
    (path) => [`mods/${path}`, `primary-runtime/mods/${path}`] as const,
  ),
  ...['package.json', 'cordis.patch.yml'].map(
    (file) =>
      [`packages/util/tzs-base/${file}`, `primary-runtime/packages/util/tzs-base/${file}`] as const,
  ),
  ...SHIPPED_MODEL_PLUGINS.flatMap(id =>
    ['package.json', '.tzs-plugin/plugin.json', 'lib/index.js'].map(file => {
      const path = `primary-runtime/model-plugins/${id}/${file}`
      return [`apps/desktop/dist-runtime/${path}`, path] as const
    }),
  ),
] as const

function payloadFixture(): { repoRoot: string; unpackedDir: string } {
  const repoRoot = tempDir()
  for (const [source] of requiredPayload) {
    const path = join(repoRoot, source)
    mkdirSync(dirname(path), { recursive: true })
    const modelPackage = /model-plugins\/([^/]+)\/(?:package\.json|\.tzs-plugin\/plugin\.json)$/u.exec(source)?.[1]
    writeFileSync(path, modelPackage === undefined
      ? source : JSON.stringify({ name: `@tzs/${modelPackage}`, version: '0.0.0' }))
  }
  return { repoRoot, unpackedDir: join(repoRoot, 'win-unpacked') }
}

it('stages only the named official model plug-ins, preserving their compiled chunks', () => {
  const source = tempDir()
  const runtime = tempDir()
  for (const id of [...SHIPPED_MODEL_PLUGINS, 'surprise-provider']) {
    const dir = join(source, id)
    mkdirSync(join(dir, 'lib/chunks'), { recursive: true })
    mkdirSync(join(dir, '.tzs-plugin'))
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: `@tzs/${id}` }))
    writeFileSync(join(dir, '.tzs-plugin/plugin.json'), JSON.stringify({ name: `@tzs/${id}`, version: '0.0.0' }))
    writeFileSync(join(dir, 'lib/index.js'), 'entry')
    writeFileSync(join(dir, 'lib/chunks/model.js'), 'chunk')
    writeFileSync(join(dir, 'lib/index.js.map'), 'not runtime')
    writeFileSync(join(dir, 'lib/client.js'), 'browser only')
    writeFileSync(join(dir, '.credentials.yaml'), 'do not ship')
  }
  stageModelPluginPayload(source, runtime)
  for (const id of SHIPPED_MODEL_PLUGINS) {
    const root = join(runtime, 'model-plugins', id)
    expect(readFileSync(join(root, 'lib/chunks/model.js'), 'utf8')).toBe('chunk')
    expect(existsSync(join(root, 'lib/index.js.map'))).toBe(false)
    expect(existsSync(join(root, 'lib/client.js'))).toBe(false)
    expect(existsSync(join(root, '.credentials.yaml'))).toBe(false)
  }
  expect(existsSync(join(runtime, 'model-plugins/surprise-provider'))).toBe(false)
  expect(() => stageModelPluginPayload(tempDir(), runtime)).toThrow('llm-provider-ollama')
})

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

  it('refuses a mismatched model manifest without replacing the previous payload', () => {
    const { repoRoot, unpackedDir } = payloadFixture()
    const previous = join(unpackedDir, 'previous.exe')
    mkdirSync(unpackedDir)
    writeFileSync(previous, 'known-good')
    const metadata = join(repoRoot,
      'apps/desktop/dist-runtime/primary-runtime/model-plugins/llm-workbuddy/.tzs-plugin/plugin.json')
    writeFileSync(metadata, JSON.stringify({ name: 'custom-workbuddy', version: '0.0.0' }))
    expect(() => assembleWinUnpacked(electronDir(), repoRoot, unpackedDir, resolveAppVersion()))
      .toThrow('Unexpected metadata in model plugin manifest: llm-workbuddy')
    expect(readFileSync(previous, 'utf8')).toBe('known-good')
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


describe('verified prior web assets', () => {
  const digest = (bytes: string): string => createHash('sha256').update(bytes).digest('hex')
  const prefix = 'resources/web-dist/assets/'
  const renderer = 'resources/app/dist-renderer/assets/'
  const rendererOld = 'index-CLeHPkvT.js'
  const rendererCurrent = 'index-BBT6ucmG.js'
  const rendererUnlisted = 'index-AbCd0123.js'
  const rendererModified = 'index-ZyXw9876.js'
  const removed = 'main-0Ld0Hash.js'
  const modified = 'worker-0Ld0Hash.js'
  const unknown = 'other-0Ld0Hash.js'
  const current = 'main-N3w0Hash.js'
  const rows = [
    { path: prefix + removed, sha256: digest('known release bytes') },
    { path: prefix + modified, sha256: digest('known library bytes') },
    { path: prefix + current.toUpperCase(), sha256: digest('old bytes at current name') },
    { path: renderer + rendererOld, sha256: digest('known old renderer entry') },
    { path: renderer + rendererModified, sha256: digest('known modified renderer entry') },
    { path: renderer + rendererCurrent.toUpperCase(), sha256: digest('prior current renderer entry') },
    { path: prefix + '../outside-0Ld0Hash.js', sha256: digest('outside') },
    { path: 'resources/model-plugins/' + unknown, sha256: digest('not web output') },
  ]
  const inventory = JSON.stringify(rows)
  const currentPaths = [prefix + current, renderer + rendererCurrent]
  const plan = planStaleWebAssets(inventory, digest(inventory), currentPaths)

  it('pins the prior inventory and excludes current, ambiguous and non-owned paths', () => {
    expect(plan.map(row => row.path)).toEqual([renderer + rendererOld, renderer + rendererModified, prefix + removed, prefix + modified])
    expect(() => planStaleWebAssets(inventory, '0'.repeat(64), currentPaths)).toThrow('SHA-256')
    expect(() => {
      const duplicated = JSON.stringify([...rows, { ...rows[0], path: prefix + removed.toUpperCase() }])
      return planStaleWebAssets(duplicated, digest(duplicated), currentPaths)
    }).toThrow('Duplicate generated file')
    expect(() => renderNsisScript('0.2.0', tempDir(), [{ path: '../outside.js', sha256: '0'.repeat(64) }]))
      .toThrow('Invalid prior web asset')
  })

  it('plans the exact obsolete Electron renderer entry independently of web-dist', () => {
    const input = JSON.stringify([
      { path: renderer + rendererOld, sha256: digest('old renderer') },
      { path: renderer + 'index-BBT6ucmG.js', sha256: digest('current renderer') },
      { path: renderer + 'index-CgU9RtRD.css', sha256: digest('outside JS scope') },
      { path: renderer + 'worker-CLeHPkvT.js', sha256: digest('outside entry scope') },
      { path: renderer + 'nested/' + rendererOld, sha256: digest('outside flat directory') },
      { path: 'resources/app/user/' + rendererOld, sha256: digest('outside owned directory') },
    ])
    expect(planStaleWebAssets(input, digest(input), [prefix + rendererOld, renderer + 'INDEX-BBT6UCMG.js']))
      .toEqual([{ path: renderer + rendererOld, sha256: digest('old renderer') }])
  })

  it.skipIf(process.platform !== 'win32' || process.env['TZS_MAKENSIS_PATH'] === undefined)(
    'removes exactly verified obsolete bytes on overlay and refuses a linked prior root',
    () => {
      const root = tempDir()
      const payload = join(root, 'payload')
      const app = join(root, 'app')
      const foreign = join(root, 'foreign')
      const linked = join(root, 'linked')
      const linkedRenderer = join(root, 'linked-renderer')
      const installer = join(root, 'fixture.exe')
      const nsi = join(root, 'fixture.nsi')
      const assets = (dir: string, filename: string): string => join(dir, prefix, filename)
      mkdirSync(join(payload, prefix), { recursive: true })
      writeFileSync(assets(payload, current), 'new generated asset')
      mkdirSync(join(payload, renderer), { recursive: true })
      writeFileSync(join(payload, renderer, rendererCurrent), 'new renderer')
      writeFileSync(join(payload, 'Tzs.exe'), 'new program fixture')
      const seed = (dir: string, owned: boolean, rendererFixture = true): void => {
        mkdirSync(join(dir, prefix), { recursive: true })
        if (owned) writeFileSync(join(dir, '.tzs-install.ini'), '[Tzs]\r\nInstallLocation=' + dir + '\r\n')
        writeFileSync(join(dir, 'Tzs.exe'), 'old program fixture')
        writeFileSync(assets(dir, removed), 'known release bytes')
        writeFileSync(assets(dir, modified), 'user changed bytes')
        writeFileSync(assets(dir, unknown), 'not listed in prior inventory')
        if (!rendererFixture) return
        mkdirSync(join(dir, renderer), { recursive: true })
        writeFileSync(join(dir, renderer, rendererOld), 'known old renderer entry')
        writeFileSync(join(dir, renderer, rendererModified), 'user changed renderer bytes')
        writeFileSync(join(dir, renderer, rendererUnlisted), 'unlisted renderer bytes')
      }
      seed(app, true)
      seed(foreign, false)
      seed(linkedRenderer, true, false)
      const rendererJunction = join(linkedRenderer, renderer)
      mkdirSync(dirname(rendererJunction), { recursive: true })
      symlinkSync(join(foreign, renderer), rendererJunction, 'junction')
      symlinkSync(app, linked, 'junction')
      const fixture = renderNsisScript('0.2.0', payload, plan)
        .replace(/^OutFile ".*"$/mu, 'OutFile "' + installer + '"')
        // Keep the complete copy+prune pipeline; skip registration in this fixture.
        .replace('  ReadRegStr $R1 HKCU', '  Goto install_files_only\r\n  ReadRegStr $R1 HKCU')
      writeFileSync(nsi, fixture)
      const makensis = process.env['TZS_MAKENSIS_PATH']
      if (makensis === undefined) throw new Error('Set TZS_MAKENSIS_PATH')
      execFileSync(makensis, ['/V2', nsi], { stdio: 'pipe', windowsHide: true })
      const install = (dir: string): number | null =>
        spawnSync(installer, ['/S', '/D=' + dir], { stdio: 'ignore', windowsHide: true }).status
      expect(install(linked)).toBe(2)
      expect(install(linkedRenderer)).toBe(2)
      expect(readFileSync(join(linkedRenderer, 'Tzs.exe'), 'utf8')).toBe('old program fixture')
      expect(readFileSync(join(foreign, renderer, rendererOld), 'utf8')).toBe('known old renderer entry')
      expect(readFileSync(join(app, 'Tzs.exe'), 'utf8')).toBe('old program fixture')
      expect(readFileSync(assets(app, removed), 'utf8')).toBe('known release bytes')
      expect(install(app)).toBe(0)
      expect(existsSync(assets(app, removed))).toBe(false)
      expect(readFileSync(assets(app, modified), 'utf8')).toBe('user changed bytes')
      expect(readFileSync(assets(app, unknown), 'utf8')).toBe('not listed in prior inventory')
      expect(readFileSync(assets(app, current), 'utf8')).toBe('new generated asset')
      expect(existsSync(join(app, renderer, rendererOld))).toBe(false)
      expect(readFileSync(join(app, renderer, rendererModified), 'utf8')).toBe('user changed renderer bytes')
      expect(readFileSync(join(app, renderer, rendererUnlisted), 'utf8')).toBe('unlisted renderer bytes')
      expect(readFileSync(join(app, renderer, rendererCurrent), 'utf8')).toBe('new renderer')
      expect(install(foreign)).toBe(0)
      expect(readFileSync(assets(foreign, removed), 'utf8')).toBe('known release bytes')
      expect(readFileSync(join(foreign, renderer, rendererOld), 'utf8')).toBe('known old renderer entry')
    },
  )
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
