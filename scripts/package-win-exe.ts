/**
 * 100% offline Windows x64 `.exe` installer packager for `@tzs/desktop`.
 *
 * Uses a local preinstalled toolchain — an Electron x64 runtime directory and an
 * NSIS `makensis.exe` — named through `TZS_ELECTRON_PATH` and `TZS_MAKENSIS_PATH`
 * (the legacy `TZS_ELECTRON_DIST` / `TZS_MAKENSIS` names still resolve). Nothing
 * is assumed about where those live, so the script carries no drive letters.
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
import { join, resolve } from 'node:path'
import { buildDesktopElectronArtifacts } from './bundle-desktop-electron.ts'

const REPO_ROOT = resolve(import.meta.dirname, '..')
const DESKTOP_DIR = resolve(REPO_ROOT, 'apps/desktop')
const DIST_DIR = resolve(DESKTOP_DIR, 'dist')
const UNPACKED_DIR = resolve(DIST_DIR, 'win-unpacked')
const BUILD_DIR = resolve(DESKTOP_DIR, 'build')
const ICON_PATH = resolve(BUILD_DIR, 'icon.ico')
const ICON_PNG_PATH = resolve(BUILD_DIR, 'icon.png')

const APP_NAME = 'Tzs'
const APP_VERSION = '0.1.0'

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
  if (!existsSync(join(electronDir, 'electron.exe'))) {
    throw new Error(`Electron runtime not found at ${electronDir}. Set TZS_ELECTRON_PATH to a directory holding electron.exe.`)
  }
  if (makensisExe === undefined || makensisExe === '') {
    throw new Error('NSIS compiler is not configured. Set TZS_MAKENSIS_PATH to makensis.exe.')
  }
  if (!existsSync(makensisExe)) {
    throw new Error(`NSIS compiler makensis.exe not found at ${makensisExe}. Set TZS_MAKENSIS_PATH to makensis.exe.`)
  }
  return { electronDir, makensisExe }
}

function sha256File(filePath: string): string {
  const hash = createHash('sha256')
  hash.update(readFileSync(filePath))
  return hash.digest('hex')
}

function assembleWinUnpacked(electronDir: string): void {
  rmSync(UNPACKED_DIR, { recursive: true, force: true })
  mkdirSync(UNPACKED_DIR, { recursive: true })

  // Copy Electron x64 runtime files, renaming electron.exe -> Tzs.exe and omitting default_app.asar.
  for (const entry of readdirSync(electronDir, { withFileTypes: true })) {
    const src = join(electronDir, entry.name)
    if (entry.name.toLowerCase() === 'electron.exe') {
      copyFileSync(src, join(UNPACKED_DIR, `${APP_NAME}.exe`))
      continue
    }
    if (entry.name.toLowerCase() === 'resources') {
      mkdirSync(join(UNPACKED_DIR, 'resources'), { recursive: true })
      continue
    }
    if (entry.name.toLowerCase() === 'source.txt') {
      continue
    }
    cpSync(src, join(UNPACKED_DIR, entry.name), { recursive: true })
  }

  // Populate clean resources/app directory (main + preload + static Vite renderer).
  const appDir = join(UNPACKED_DIR, 'resources', 'app')
  mkdirSync(join(appDir, 'dist-electron'), { recursive: true })
  mkdirSync(join(appDir, 'dist-renderer'), { recursive: true })

  writeFileSync(
    join(appDir, 'package.json'),
    JSON.stringify(
      {
        name: 'tzs-desktop',
        productName: APP_NAME,
        version: APP_VERSION,
        private: true,
        main: 'dist-electron/main.cjs',
      },
      null,
      2,
    ) + '\n',
    'utf8',
  )

  copyFileSync(
    resolve(DESKTOP_DIR, 'dist-electron/main.cjs'),
    join(appDir, 'dist-electron/main.cjs'),
  )
  copyFileSync(
    resolve(DESKTOP_DIR, 'dist-electron/preload.cjs'),
    join(appDir, 'dist-electron/preload.cjs'),
  )
  cpSync(resolve(DESKTOP_DIR, 'dist-renderer'), join(appDir, 'dist-renderer'), { recursive: true })

  // Copy standalone self-contained Host runtime (`primary-runtime/` incl. native koffi win32-x64 addon),
  // primary Route A web SPA (`resources/web-dist/`), bundled presets, third-party notices, and official icons.
  const hostSrcDir = resolve(DESKTOP_DIR, 'dist-runtime/primary-runtime')
  const hostOutDir = join(UNPACKED_DIR, 'resources', 'primary-runtime')
  cpSync(hostSrcDir, hostOutDir, { recursive: true })

  const presetsSrc = resolve(REPO_ROOT, 'presets')
  if (existsSync(presetsSrc)) {
    cpSync(presetsSrc, join(UNPACKED_DIR, 'resources', 'presets'), { recursive: true })
  }
  const noticesSrc = resolve(REPO_ROOT, 'THIRD_PARTY_NOTICES.md')
  if (existsSync(noticesSrc)) {
    copyFileSync(noticesSrc, join(UNPACKED_DIR, 'resources', 'THIRD_PARTY_NOTICES.md'))
  }

  const webDistSrc = resolve(REPO_ROOT, 'apps/web/dist')
  if (!existsSync(join(webDistSrc, 'index.html'))) {
    throw new Error(`Built @tzs/web-frontend SPA not found at ${webDistSrc}`)
  }
  cpSync(webDistSrc, join(UNPACKED_DIR, 'resources', 'web-dist'), { recursive: true })
  copyFileSync(ICON_PATH, join(UNPACKED_DIR, 'resources', 'icon.ico'))
  if (existsSync(ICON_PNG_PATH)) {
    copyFileSync(ICON_PNG_PATH, join(UNPACKED_DIR, 'resources', 'icon.png'))
  }
}

function buildNsisInstaller(makensisExe: string): string {
  const installerPath = resolve(DIST_DIR, `${APP_NAME}-Setup-${APP_VERSION}-x64.exe`)
  const nsiPath = resolve(DIST_DIR, 'tzs-installer.nsi')
  const nsiScript = [
    'Unicode True',
    `!define APP_NAME "${APP_NAME}"`,
    `!define APP_VERSION "${APP_VERSION}"`,
    `!define APP_EXE "${APP_NAME}.exe"`,
    `!define UNINST_KEY "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${APP_NAME}"`,
    '',
    'Name "${APP_NAME} ${APP_VERSION}"',
    `OutFile "${installerPath}"`,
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
    'Section "Install"',
    '  SetOutPath "$INSTDIR"',
    `  File /r "${UNPACKED_DIR}\\*.*"`,
    '  WriteUninstaller "$INSTDIR\\Uninstall ${APP_NAME}.exe"',
    '',
    '  CreateDirectory "$SMPROGRAMS\\${APP_NAME}"',
    '  CreateShortCut "$SMPROGRAMS\\${APP_NAME}\\${APP_NAME}.lnk" "$INSTDIR\\${APP_EXE}" "" "$INSTDIR\\resources\\icon.ico"',
    '  CreateShortCut "$SMPROGRAMS\\${APP_NAME}\\Uninstall ${APP_NAME}.lnk" "$INSTDIR\\Uninstall ${APP_NAME}.exe"',
    '  CreateShortCut "$DESKTOP\\${APP_NAME}.lnk" "$INSTDIR\\${APP_EXE}" "" "$INSTDIR\\resources\\icon.ico"',
    '',
    '  WriteRegStr HKCU "${UNINST_KEY}" "DisplayName" "${APP_NAME}"',
    '  WriteRegStr HKCU "${UNINST_KEY}" "DisplayVersion" "${APP_VERSION}"',
    '  WriteRegStr HKCU "${UNINST_KEY}" "Publisher" "Tzs Contributors"',
    '  WriteRegStr HKCU "${UNINST_KEY}" "InstallLocation" "$INSTDIR"',
    '  WriteRegStr HKCU "${UNINST_KEY}" "DisplayIcon" "$INSTDIR\\resources\\icon.ico"',
    '  WriteRegStr HKCU "${UNINST_KEY}" "UninstallString" "$\\"$INSTDIR\\Uninstall ${APP_NAME}.exe$\\""',
    '  WriteRegDWORD HKCU "${UNINST_KEY}" "NoModify" 1',
    '  WriteRegDWORD HKCU "${UNINST_KEY}" "NoRepair" 1',
    'SectionEnd',
    '',
    'Section "Uninstall"',
    '  Delete "$DESKTOP\\${APP_NAME}.lnk"',
    '  Delete "$SMPROGRAMS\\${APP_NAME}\\${APP_NAME}.lnk"',
    '  Delete "$SMPROGRAMS\\${APP_NAME}\\Uninstall ${APP_NAME}.lnk"',
    '  RMDir "$SMPROGRAMS\\${APP_NAME}"',
    '  RMDir /r "$INSTDIR"',
    '  DeleteRegKey HKCU "${UNINST_KEY}"',
    'SectionEnd',
    '',
  ].join('\r\n')

  writeFileSync(nsiPath, nsiScript, 'utf8')
  execFileSync(makensisExe, ['/V2', nsiPath], { stdio: 'inherit', windowsHide: true })
  rmSync(nsiPath, { force: true })
  return installerPath
}

export async function packageWindowsExe(): Promise<{
  readonly installerPath: string
  readonly unpackedExePath: string
}> {
  const toolchain = ensureLocalToolchain(process.env)
  mkdirSync(BUILD_DIR, { recursive: true })
  mkdirSync(DIST_DIR, { recursive: true })

  if (!existsSync(ICON_PATH)) {
    throw new Error(`Tzs icon not found at ${ICON_PATH}. Expected official circular logo in apps/desktop/build/icon.ico.`)
  }

  await buildDesktopElectronArtifacts()
  assembleWinUnpacked(toolchain.electronDir)
  const installerPath = buildNsisInstaller(toolchain.makensisExe)
  const unpackedExePath = join(UNPACKED_DIR, `${APP_NAME}.exe`)

  const sums = [
    `${sha256File(installerPath)}  ${APP_NAME}-Setup-${APP_VERSION}-x64.exe`,
    `${sha256File(unpackedExePath)}  win-unpacked/${APP_NAME}.exe`,
  ].join('\n') + '\n'
  writeFileSync(resolve(DIST_DIR, 'SHA256SUMS.txt'), sums, 'utf8')

  const installerMb = (statSync(installerPath).size / (1024 * 1024)).toFixed(1)
  console.log(`package-win-exe: built ${installerPath} (${installerMb} MiB)`)
  console.log(`package-win-exe: portable executable ${unpackedExePath}`)
  return { installerPath, unpackedExePath }
}

if (import.meta.main) {
  await packageWindowsExe()
}
