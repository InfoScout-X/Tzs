/**
 * Windows x64 `.exe` installer packager for `@tzs/desktop`.
 *
 * Uses a local preinstalled toolchain — an Electron x64 runtime directory and an
 * NSIS `makensis.exe` — named through `TZS_ELECTRON_PATH` and `TZS_MAKENSIS_PATH`
 * (the legacy `TZS_ELECTRON_DIST` / `TZS_MAKENSIS` names still resolve). Nothing
 * is assumed about where those live, so the script carries no drive letters.
 * Test packaging runs offline. Release packaging uses Windows Authenticode and RFC 3161.
 *
 * Assembles:
 * 1. Portable unpacked app: `apps/desktop/dist/win-unpacked/Tzs.exe`
 * 2. Windows NSIS installer: `apps/desktop/dist/Tzs-Setup-<version>-x64.exe`
 * 3. Checksums: `apps/desktop/dist/SHA256SUMS.txt`
 */

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { assertModelPluginPayload, MODEL_PLUGIN_FILES, SHIPPED_MODEL_PLUGINS } from './model-plugin-payload.ts'

const REPO_ROOT = resolve(import.meta.dirname, '..')
const DESKTOP_DIR = resolve(REPO_ROOT, 'apps/desktop')
const DIST_DIR = resolve(DESKTOP_DIR, 'dist')
const UNPACKED_DIR = resolve(DIST_DIR, 'win-unpacked')
const ICON_PATH = resolve(DESKTOP_DIR, 'build/icon.ico')

const APP_NAME = 'Tzs'

export function resolveAppVersion(): string {
  const manifest = JSON.parse(readFileSync(join(DESKTOP_DIR, 'package.json'), 'utf8')) as {
    readonly version?: unknown
  } | null
  const version = manifest?.version
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+(?:-[\da-z.-]+)?(?:\+[\da-z.-]+)?$/i.test(version)) {
    throw new Error('apps/desktop/package.json must declare a valid desktop version.')
  }
  return version
}

/** Local toolchain locations every packaging step must read from. */
export interface LocalToolchain {
  /** Directory holding the Electron x64 runtime (`electron.exe` sits inside). */
  readonly electronDir: string
  /** Path to the NSIS compiler executable. */
  readonly makensisExe: string
}

/**
 * Resolve the local packaging toolchain from the environment.
 *
 * Canonical variables win; the legacy names still work so an existing operator
 * shell keeps building. A missing value stays `undefined` here — {@link
 * ensureLocalToolchain} turns it into a configuration error.
 */
export function resolveLocalToolchain(env: NodeJS.ProcessEnv): {
  readonly electronDir: string | undefined
  readonly makensisExe: string | undefined
} {
  return {
    electronDir: env['TZS_ELECTRON_PATH'] ?? env['TZS_ELECTRON_DIST'],
    makensisExe: env['TZS_MAKENSIS_PATH'] ?? env['TZS_MAKENSIS'],
  }
}

/**
 * Resolve and verify the local toolchain, failing with an actionable message.
 *
 * @param env - Environment to read the toolchain locations from.
 * @returns Verified {@link LocalToolchain}.
 */
export function ensureLocalToolchain(env: NodeJS.ProcessEnv): LocalToolchain {
  const { electronDir, makensisExe } = resolveLocalToolchain(env)
  if (electronDir === undefined || electronDir === '') {
    throw new Error('Electron runtime directory is not configured. Set TZS_ELECTRON_PATH to the directory holding electron.exe.')
  }
  if (!statSync(join(electronDir, 'electron.exe'), { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`Electron runtime not found at ${electronDir}. Set TZS_ELECTRON_PATH to a directory holding electron.exe.`)
  }
  if (makensisExe === undefined || makensisExe === '') {
    throw new Error('NSIS compiler is not configured. Set TZS_MAKENSIS_PATH to makensis.exe.')
  }
  if (!statSync(makensisExe, { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`NSIS compiler makensis.exe not found at ${makensisExe}. Set TZS_MAKENSIS_PATH to makensis.exe.`)
  }
  return { electronDir, makensisExe }
}

/** Require an explicit publisher certificate and timestamp for release packaging. */
export function requireReleaseSigner(env: NodeJS.ProcessEnv): (filePath: string) => void {
  const signTool = env['TZS_SIGNTOOL_PATH']
  if (signTool === undefined || !statSync(signTool, { throwIfNoEntry: false })?.isFile()) {
    throw new Error('Signed packaging requires TZS_SIGNTOOL_PATH to name the Windows SDK signtool.exe.')
  }
  const thumbprint = env['TZS_SIGN_CERT_SHA1']
  if (thumbprint === undefined || !/^[0-9a-f]{40}$/i.test(thumbprint)) {
    throw new Error('Signed packaging requires TZS_SIGN_CERT_SHA1 to name the publisher certificate in CurrentUser\\My.')
  }
  const timestamp = env['TZS_SIGN_TIMESTAMP_URL']
  const timestampUrl = timestamp === undefined ? null : URL.parse(timestamp)
  if (timestampUrl === null || !['http:', 'https:'].includes(timestampUrl.protocol)) {
    throw new Error('Signed packaging requires TZS_SIGN_TIMESTAMP_URL to name an RFC 3161 HTTP(S) endpoint.')
  }
  return (filePath) => {
    const options = { stdio: 'inherit', windowsHide: true } as const
    execFileSync(signTool, [
      'sign', '/sha1', thumbprint, '/fd', 'SHA256', '/tr', timestampUrl.href, '/td', 'SHA256', filePath,
    ], options)
    execFileSync(signTool, ['verify', '/pa', '/all', '/tw', '/v', filePath], options)
  }
}

function sha256File(filePath: string): string {
  const hash = createHash('sha256')
  hash.update(readFileSync(filePath))
  return hash.digest('hex')
}

/** Mods the Host mounts by id; nothing else under `mods/` is read at runtime. */
const SHIPPED_MODS = ['tzs-ponytail', 'tzs-taint-guard']

/**
 * One probe SKILL.md per preset group besides ponytail. A whole group missing
 * from the payload used to ship silently and only surface as an empty skill menu.
 */
const shippedSkillProbes = [
  'egm/skills/egm-brainstorm',
  'ms/engineering/tdd',
  'ms/productivity/handoff',
  'thermos/skills/thermos',
  'cp/skills/advisor',
]

const requiredPackageFiles = [
  'apps/desktop/build/icon.ico',
  'apps/desktop/dist-electron/main.cjs',
  'apps/desktop/dist-electron/preload.cjs',
  'apps/desktop/dist-renderer/index.html',
  'apps/desktop/dist-runtime/primary-runtime/index.mjs',
  ...SHIPPED_MODEL_PLUGINS.flatMap(id => MODEL_PLUGIN_FILES.map(
    file => 'apps/desktop/dist-runtime/primary-runtime/model-plugins/' + id + '/' + file,
  )),
  'apps/web/dist/index.html',
  'THIRD_PARTY_NOTICES.md',
  'presets/mcp/catalog.json',
  'presets/skills/ponytail/LICENSE',
  ...['ponytail', 'ponytail-audit', 'ponytail-debt', 'ponytail-review'].map(
    (skill) => `presets/skills/ponytail/skills/${skill}/SKILL.md`,
  ),
  ...shippedSkillProbes.map((skill) => `presets/skills/${skill}/SKILL.md`),
  ...SHIPPED_MODS.map((id) => `mods/${id}/hooks/register.ts`),
  'mods/tzs-ponytail/hooks/rules.ts',
  'packages/util/tzs-base/package.json',
  'packages/util/tzs-base/cordis.patch.yml',
]

export function assembleWinUnpacked(
  electronDir: string,
  repoRoot: string,
  unpackedDir: string,
  appVersion: string,
): void {
  for (const file of requiredPackageFiles) {
    if (!statSync(join(repoRoot, file), { throwIfNoEntry: false })?.isFile()) {
      throw new Error(`Missing required Windows package file: ${file}`)
    }
  }

  const desktopDir = join(repoRoot, 'apps/desktop')
  const builtRuntimeDir = join(desktopDir, 'dist-runtime/primary-runtime')
  // Refuse incomplete or mismatched official manifests before changing the target payload directory.
  assertModelPluginPayload(join(builtRuntimeDir, 'model-plugins'))
  const resourcesDir = join(unpackedDir, 'resources')
  rmSync(unpackedDir, { recursive: true, force: true })
  mkdirSync(unpackedDir, { recursive: true })

  // Copy Electron x64 runtime files, renaming electron.exe -> Tzs.exe and omitting default_app.asar.
  for (const entry of readdirSync(electronDir, { withFileTypes: true })) {
    const src = join(electronDir, entry.name)
    if (entry.name.toLowerCase() === 'electron.exe') {
      copyFileSync(src, join(unpackedDir, `${APP_NAME}.exe`))
      continue
    }
    if (entry.name.toLowerCase() === 'resources') {
      continue
    }
    if (entry.name.toLowerCase() === 'source.txt') {
      continue
    }
    cpSync(src, join(unpackedDir, entry.name), { recursive: true })
  }

  // Populate clean resources/app directory (main + preload + static Vite renderer).
  const appDir = join(resourcesDir, 'app')
  mkdirSync(join(appDir, 'dist-electron'), { recursive: true })
  mkdirSync(join(appDir, 'dist-renderer'), { recursive: true })

  writeFileSync(
    join(appDir, 'package.json'),
    JSON.stringify(
      {
        name: 'tzs-desktop',
        productName: APP_NAME,
        version: appVersion,
        private: true,
        main: 'dist-electron/main.cjs',
      },
      null,
      2,
    ) + '\n',
    'utf8',
  )

  copyFileSync(
    join(desktopDir, 'dist-electron/main.cjs'),
    join(appDir, 'dist-electron/main.cjs'),
  )
  copyFileSync(
    join(desktopDir, 'dist-electron/preload.cjs'),
    join(appDir, 'dist-electron/preload.cjs'),
  )
  cpSync(join(desktopDir, 'dist-renderer'), join(appDir, 'dist-renderer'), { recursive: true })

  // Copy standalone self-contained Host runtime (`primary-runtime/` incl. native koffi win32-x64 addon),
  // primary Route A web SPA (`resources/web-dist/`), bundled presets, third-party notices, and official icons.
  cpSync(builtRuntimeDir, join(resourcesDir, 'primary-runtime'), { recursive: true })
  cpSync(join(repoRoot, 'presets'), join(resourcesDir, 'presets'), { recursive: true })
  // The Host mounts mods and the base bundle from paths relative to its own `index.mjs`, so they
  // ride inside `primary-runtime/`: that also puts `@tzs/*` imports in reach of the runtime's
  // `node_modules`. Tests are not part of the released surface.
  const runtimeDir = join(resourcesDir, 'primary-runtime')
  for (const id of SHIPPED_MODS) {
    cpSync(join(repoRoot, 'mods', id), join(runtimeDir, 'mods', id), {
      recursive: true,
      filter: (source) => !source.split(/[\\/]/).includes('tests'),
    })
  }
  const bundleDir = join(runtimeDir, 'packages/util/tzs-base')
  mkdirSync(bundleDir, { recursive: true })
  for (const file of ['package.json', 'cordis.patch.yml']) {
    copyFileSync(join(repoRoot, 'packages/util/tzs-base', file), join(bundleDir, file))
  }
  copyFileSync(join(repoRoot, 'THIRD_PARTY_NOTICES.md'), join(resourcesDir, 'THIRD_PARTY_NOTICES.md'))
  cpSync(join(repoRoot, 'apps/web/dist'), join(resourcesDir, 'web-dist'), { recursive: true })
  copyFileSync(join(desktopDir, 'build/icon.ico'), join(resourcesDir, 'icon.ico'))
  const iconPngPath = join(desktopDir, 'build/icon.png')
  if (existsSync(iconPngPath)) {
    copyFileSync(iconPngPath, join(resourcesDir, 'icon.png'))
  }
}

function installerPathFor(appVersion: string): string {
  return resolve(DIST_DIR, `${APP_NAME}-Setup-${appVersion}-x64.exe`)
}

/** Longest payload path NSIS 3 can open: one less than Windows' legacy `MAX_PATH`. */
const MAX_PAYLOAD_PATH = 259

/**
 * Whether any file below `dir` is too deep for `makensis.exe` to open.
 *
 * NSIS 3 has no long-path support, so a deep checkout aborts on the `File /r`
 * line with `failed opening file` rather than a usable message.
 */
export function exceedsMaxPayloadPath(dir: string): boolean {
  const pending = [dir]
  while (pending.length > 0) {
    const current = pending.pop() as string
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name)
      if (path.length > MAX_PAYLOAD_PATH) {
        return true
      }
      if (entry.isDirectory()) {
        pending.push(path)
      }
    }
  }
  return false
}

/**
 * Run `use` against `root` reached through an unused drive letter.
 *
 * `subst` shortens the path prefix without copying the ~240 MiB payload; the
 * files land in the same real directory. Without a free letter the original
 * root is used so the caller still sees the real NSIS error.
 */
export function withShortRoot<T>(root: string, use: (shortRoot: string) => T): T {
  const letter = 'ZYXWVUTSRQPONMLKJIHGFED'
    .split('')
    .find((candidate) => !existsSync(`${candidate}:\\`))
  if (letter === undefined) {
    return use(root)
  }
  execFileSync('subst', [`${letter}:`, root], { stdio: 'ignore', windowsHide: true })
  try {
    return use(`${letter}:\\`)
  } finally {
    execFileSync('subst', [`${letter}:`, '/d'], { stdio: 'ignore', windowsHide: true })
  }
}

/**
 * Render the NSIS script.
 *
 * @param appVersion - Version written to `DisplayVersion` and the file name.
 * @param payloadRoot - Directory `File /r` walks; a `subst` root keeps it short.
 */
export function renderNsisScript(appVersion: string, payloadRoot: string = UNPACKED_DIR): string {
  // Shared shell entries belong to one install directory per Windows user.
  // A separate /D install gets program files but does not take over those entries.
  const shortcuts = [
    { link: '$DESKTOP\\${APP_NAME}.lnk', target: '$INSTDIR\\${APP_EXE}', icon: ' "$INSTDIR\\resources\\icon.ico"' },
    { link: '$SMPROGRAMS\\${APP_NAME}\\${APP_NAME}.lnk', target: '$INSTDIR\\${APP_EXE}', icon: ' "$INSTDIR\\resources\\icon.ico"' },
    { link: '$SMPROGRAMS\\${APP_NAME}\\Uninstall ${APP_NAME}.lnk', target: '$INSTDIR\\Uninstall ${APP_NAME}.exe', icon: '' },
  ]
  return [
    'Unicode True',
    '!include "LogicLib.nsh"',
    '!include "Win\\COM.nsh"',
    `!define APP_NAME "${APP_NAME}"`,
    `!define APP_VERSION "${appVersion}"`,
    `!define APP_EXE "${APP_NAME}.exe"`,
    `!define UNINST_KEY "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${APP_NAME}"`,
    '',
    'Name "${APP_NAME} ${APP_VERSION}"',
    `OutFile "${installerPathFor(appVersion)}"`,
    'InstallDir "$LOCALAPPDATA\\Programs\\${APP_NAME}"',
    'InstallDirRegKey HKCU "${UNINST_KEY}" "InstallLocation"',
    'RequestExecutionLevel user',
    'SetCompressor /SOLID zlib',
    `Icon "${ICON_PATH}"`,
    `UninstallIcon "${ICON_PATH}"`,
    '',
    'Page directory',
    'Page instfiles',
    'UninstPage uninstConfirm',
    'UninstPage instfiles',
    '',
    // Read the stored target without resolving the link or following a moved target.
    // Win\\COM.nsh ships with NSIS. Unreadable shortcuts must never be changed.
    '!macro ReadShortcutTarget LINK',
    '  StrCpy $2 ""',
    '  !insertmacro ComHlpr_CreateInProcInstance ${CLSID_ShellLink} ${IID_IShellLink} r0 ""',
    '  ${If} $0 P<> 0',
    '    ${IUnknown::QueryInterface} $0 \'("${IID_IPersistFile}",.r1)\'',
    '    ${If} $1 P<> 0',
    '      ${IPersistFile::Load} $1 \'("${LINK}",0).r3\'',
    '      ${If} $3 = 0',
    '        ${IShellLink::GetPath} $0 \'(.r2,${NSIS_MAX_STRLEN},0,4).r3\'',
    '        ${If} $3 != 0',
    '          StrCpy $2 ""',
    '        ${EndIf}',
    '      ${EndIf}',
    '      ${IUnknown::Release} $1 ""',
    '    ${EndIf}',
    '    ${IUnknown::Release} $0 ""',
    '  ${EndIf}',
    '!macroend',
    '',
    'Section "Install"',
    '  SetOutPath "$INSTDIR"',
    `  File /r "${payloadRoot}\\*.*"`,
    '  WriteUninstaller "$INSTDIR\\Uninstall ${APP_NAME}.exe"',
    '  GetFullPathName $R0 "$INSTDIR"',
    '  ClearErrors',
    '  WriteINIStr "$INSTDIR\\.tzs-install.ini" "Tzs" "InstallLocation" "$R0"',
    '  ${If} ${Errors}',
    '    SetErrorLevel 1',
    '    Abort "Cannot record the Tzs installation location."',
    '  ${EndIf}',
    '',
    '  GetFullPathName $R0 "$INSTDIR"',
    '  ReadRegStr $R1 HKCU "${UNINST_KEY}" "InstallLocation"',
    '  ${If} $R1 != ""',
    '    GetFullPathName $R1 "$R1"',
    '    ${If} $R1 != $R0',
    '      Goto install_files_only',
    '    ${EndIf}',
    '  ${Else}',
    '    ClearErrors',
    '    EnumRegValue $R1 HKCU "${UNINST_KEY}" 0',
    '    ${IfNot} ${Errors}',
    '      Goto install_files_only',
    '    ${EndIf}',
    '  ${EndIf}',
    ...shortcuts.flatMap(({ link, target }) => [
      `  \${If} \${FileExists} "${link}"`,
      `    !insertmacro ReadShortcutTarget "${link}"`,
      `    GetFullPathName $R2 "${target}"`,
      '    ${If} $2 != $R2',
      '      Goto install_files_only',
      '    ${EndIf}',
      '  ${EndIf}',
    ]),
    '  CreateDirectory "$SMPROGRAMS\\${APP_NAME}"',
    ...shortcuts.map(({ link, target, icon }) => `  CreateShortCut "${link}" "${target}" ""${icon}`),
    '',
    '  WriteRegStr HKCU "${UNINST_KEY}" "DisplayName" "${APP_NAME}"',
    `  WriteRegStr HKCU "\${UNINST_KEY}" "DisplayVersion" "${appVersion}"`,
    '  WriteRegStr HKCU "${UNINST_KEY}" "Publisher" "Tzs Contributors"',
    '  WriteRegStr HKCU "${UNINST_KEY}" "InstallLocation" "$INSTDIR"',
    '  WriteRegStr HKCU "${UNINST_KEY}" "DisplayIcon" "$INSTDIR\\resources\\icon.ico"',
    '  WriteRegStr HKCU "${UNINST_KEY}" "UninstallString" "$\\"$INSTDIR\\Uninstall ${APP_NAME}.exe$\\""',
    '  WriteRegDWORD HKCU "${UNINST_KEY}" "NoModify" 1',
    '  WriteRegDWORD HKCU "${UNINST_KEY}" "NoRepair" 1',
    '  install_files_only:',
    'SectionEnd',
    '',
    'Section "Uninstall"',
    // The generated uninstaller must verify the install root before touching files or shell entries.
    '  GetFullPathName $R0 "$INSTDIR"',
    '  ReadINIStr $R1 "$INSTDIR\\.tzs-install.ini" "Tzs" "InstallLocation"',
    '  ${If} $R1 != $R0',
    '    SetErrorLevel 1',
    '    Abort "The Tzs installation location could not be verified."',
    '  ${EndIf}',
    ...shortcuts.flatMap(({ link, target }) => [
      `  !insertmacro ReadShortcutTarget "${link}"`,
      `  GetFullPathName $R2 "${target}"`,
      '  ${If} $2 == $R2',
      `    Delete "${link}"`,
      '  ${EndIf}',
    ]),
    '  GetFullPathName $R0 "$INSTDIR"',
    '  ReadRegStr $R1 HKCU "${UNINST_KEY}" "InstallLocation"',
    '  ${If} $R1 != ""',
    '    GetFullPathName $R1 "$R1"',
    '    ${If} $R1 == $R0',
    '      DeleteRegKey HKCU "${UNINST_KEY}"',
    '    ${EndIf}',
    '  ${EndIf}',
    '  RMDir /r "$INSTDIR"',
    'SectionEnd',
    '',
  ].join('\r\n')
}

function buildNsisInstaller(makensisExe: string, appVersion: string): string {
  const nsiPath = resolve(DIST_DIR, 'tzs-installer.nsi')
  const compile = (payloadRoot: string): void => {
    writeFileSync(nsiPath, renderNsisScript(appVersion, payloadRoot), 'utf8')
    execFileSync(makensisExe, ['/V2', nsiPath], { stdio: 'inherit', windowsHide: true })
  }
  // NSIS 3 cannot open a payload file at or beyond MAX_PATH; `subst` keeps the
  // real files in place while shortening the prefix it walks.
  if (exceedsMaxPayloadPath(UNPACKED_DIR)) {
    withShortRoot(UNPACKED_DIR, (shortRoot) => compile(shortRoot))
  } else {
    compile(UNPACKED_DIR)
  }
  rmSync(nsiPath, { force: true })
  return installerPathFor(appVersion)
}

export async function packageWindowsExe(release = false): Promise<{
  readonly installerPath: string
  readonly unpackedExePath: string
}> {
  const sign = release ? requireReleaseSigner(process.env) : undefined
  const toolchain = ensureLocalToolchain(process.env)
  const appVersion = resolveAppVersion()
  const checksumsPath = resolve(DIST_DIR, 'SHA256SUMS.txt')
  const { buildDesktopElectronArtifacts } = await import('./bundle-desktop-electron.ts')
  await buildDesktopElectronArtifacts()
  rmSync(checksumsPath, { force: true })
  assembleWinUnpacked(toolchain.electronDir, REPO_ROOT, UNPACKED_DIR, appVersion)
  const unpackedExePath = join(UNPACKED_DIR, `${APP_NAME}.exe`)

  sign?.(unpackedExePath)
  const installerPath = buildNsisInstaller(toolchain.makensisExe, appVersion)
  sign?.(installerPath)

  const sums = [
    `${sha256File(installerPath)}  ${basename(installerPath)}`,
    `${sha256File(unpackedExePath)}  win-unpacked/${APP_NAME}.exe`,
  ].join('\n') + '\n'
  writeFileSync(checksumsPath, sums, 'utf8')

  const installerMb = (statSync(installerPath).size / (1024 * 1024)).toFixed(1)
  console.log(`package-win-exe: built ${installerPath} (${installerMb} MiB)`)
  console.log(`package-win-exe: portable executable ${unpackedExePath}`)
  return { installerPath, unpackedExePath }
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { release: { type: 'boolean', default: false } } })
  await packageWindowsExe(values.release)
}
