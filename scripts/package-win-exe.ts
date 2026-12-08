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


const WEB_ASSETS_PREFIX = 'resources/web-dist/assets/'
const RENDERER_ASSETS_PREFIX = 'resources/app/dist-renderer/assets/'
// The legacy renderer ships a single Vite entry JS, not an owned CSS/font/image inventory.
const RENDERER_ENTRY_FILE = /^index-[a-z0-9_-]{8}\.js$/iu
const WEB_ASSET_FILE = /^[a-z0-9_.-]{1,96}-[a-z0-9_-]{8}\.js(?:\.map)?$/iu
const SHA256 = /^[a-f0-9]{64}$/iu

function ownedAssetPrefix(path: string): string | undefined {
  if (path.startsWith(WEB_ASSETS_PREFIX) && WEB_ASSET_FILE.test(path.slice(WEB_ASSETS_PREFIX.length))) {
    return WEB_ASSETS_PREFIX
  }
  if (path.startsWith(RENDERER_ASSETS_PREFIX) && RENDERER_ENTRY_FILE.test(path.slice(RENDERER_ASSETS_PREFIX.length))) {
    return RENDERER_ASSETS_PREFIX
  }
  return undefined
}

export interface PriorWebAsset {
  readonly path: string
  readonly sha256: string
}

/** Select only known, obsolete Vite output from a hash-pinned prior installed-payload inventory. */
export function planStaleWebAssets(
  installedInventory: string,
  inventorySha256: string,
  currentAssetPaths: readonly string[],
): readonly PriorWebAsset[] {
  if (!SHA256.test(inventorySha256)
    || createHash('sha256').update(installedInventory, 'utf8').digest('hex') !== inventorySha256.toLowerCase()) {
    throw new Error('Prior Windows payload inventory SHA-256 does not match.')
  }
  const inventory: unknown = JSON.parse(installedInventory)
  if (!Array.isArray(inventory) || inventory.length > 100_000) {
    throw new Error('Invalid prior Windows payload inventory.')
  }
  const names = new Set(currentAssetPaths.map(path => path.toLowerCase()))
  const result: PriorWebAsset[] = []
  const priorNames = new Set<string>()
  for (const value of inventory as readonly unknown[]) {
    if (typeof value !== 'object' || value === null || !('path' in value) || typeof value.path !== 'string') {
      throw new Error('Invalid file row in prior Windows payload inventory.')
    }
    if (ownedAssetPrefix(value.path) === undefined) continue
    if (!('sha256' in value) || typeof value.sha256 !== 'string' || !SHA256.test(value.sha256)) {
      throw new Error('Invalid SHA-256 for generated file in prior Windows payload inventory.')
    }
    const folded = value.path.toLowerCase()
    if (priorNames.has(folded)) throw new Error('Duplicate generated file in prior Windows payload inventory.')
    priorNames.add(folded)
    if (!names.has(folded)) result.push({ path: value.path, sha256: value.sha256.toLowerCase() })
  }
  return result.sort((first, second) => first.path.localeCompare(second.path, 'en'))
}

function loadStaleWebAssets(env: NodeJS.ProcessEnv, payloadRoot: string): readonly PriorWebAsset[] {
  const inventoryFile = env['TZS_PRIOR_WINDOWS_PAYLOAD_INVENTORY']
  const digest = env['TZS_PRIOR_WINDOWS_PAYLOAD_INVENTORY_SHA256']
  if (inventoryFile === undefined && digest === undefined) return []
  if (inventoryFile === undefined || digest === undefined || statSync(inventoryFile).size > 16 * 1024 * 1024) {
    throw new Error('Set TZS_PRIOR_WINDOWS_PAYLOAD_INVENTORY and its SHA-256 to the trusted prior payload inventory.')
  }
  const current = readdirSync(join(payloadRoot, WEB_ASSETS_PREFIX)).map(name => WEB_ASSETS_PREFIX + name)
  const rendererDir = join(payloadRoot, RENDERER_ASSETS_PREFIX)
  if (existsSync(rendererDir)) current.push(...readdirSync(rendererDir).map(name => RENDERER_ASSETS_PREFIX + name))
  return planStaleWebAssets(readFileSync(inventoryFile, 'utf8'), digest, current)
}

/** NSIS helper: only an exact SHA-256 match on the validated open file can be removed. */
const prunePriorWebAssetsNsis = [
  "Function TzsValidateUpgradeRoot",
  "  Pop $R0",
  "  GetFullPathName $R0 \"$R0\"",
  "  validate_ancestors:",
  "    System::Call 'Kernel32::GetFileAttributesW(w r10) i.r2 ? e'",
  "    Pop $0",
  "    ${If} $2 = -1",
  "      ${If} $0 != 2",
  "      ${AndIf} $0 != 3",
  "        Goto invalid_upgrade_root",
  "      ${EndIf}",
  "    ${Else}",
  "      IntOp $3 $2 & 1040",
  "      ${If} $3 != 16",
  "        Goto invalid_upgrade_root",
  "      ${EndIf}",
  "    ${EndIf}",
  "    StrLen $3 \"$R0\"",
  "    ${If} $3 <= 3",
  "      Push 0",
  "      Return",
  "    ${EndIf}",
  "    ${GetParent} \"$R0\" $R1",
  "    StrCmp $R1 \"\" invalid_upgrade_root",
  "    StrCmp $R1 $R0 invalid_upgrade_root",
  "    StrCpy $R0 $R1",
  "    Goto validate_ancestors",
  "  invalid_upgrade_root:",
  "    Push 1",
  "FunctionEnd",
  "",
  "Function TzsPruneOwnedAsset",
  "  Pop $R1 ; SHA256 digest",
  "  Pop $R0 ; exact absolute old file path",
  "  GetFullPathName $R0 \"$R0\"",
  "  StrCpy $R2 -1",
  "  StrCpy $R3 0",
  "  StrCpy $R4 0",
  "  StrCpy $R5 0",
  "  StrCpy $R9 0",
  "  System::Call 'Kernel32::GetFileAttributesW(w r10) i.r2 ? e'",
  "  Pop $0",
  "  ${If} $2 = -1",
  "    ${If} $0 = 2",
  "      Goto tzs_prune_cleanup",
  "    ${EndIf}",
  "    ${If} $0 = 3",
  "      Goto tzs_prune_cleanup",
  "    ${EndIf}",
  "    Goto tzs_prune_failed",
  "  ${EndIf}",
  "  IntOp $3 $2 & 1040",
  "  ${If} $3 != 0",
  "    Goto tzs_prune_failed",
  "  ${EndIf}",
  "  ; GENERIC_READ | DELETE, FILE_SHARE_READ, OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT.",
  "  System::Call 'Kernel32::CreateFileW(w r10, i 0x80010000, i 1, p 0, i 3, i 0x00200000, p 0) p.r12'",
  "  ${If} $R2 P= -1",
  "    Goto tzs_prune_failed",
  "  ${EndIf}",
  "  System::Call 'Kernel32::GetFinalPathNameByHandleW(p r12, w .r1, i ${NSIS_MAX_STRLEN}, i 0) i.r7'",
  "  ${If} $7 <= 0",
  "    Goto tzs_prune_failed",
  "  ${EndIf}",
  "  ${If} $7 >= ${NSIS_MAX_STRLEN}",
  "    Goto tzs_prune_failed",
  "  ${EndIf}",
  "  StrCpy $6 \"\\\\?\\$R0\"",
  "  StrCmp $1 $6 +2",
  "    Goto tzs_prune_failed",
  "  System::Alloc 52",
  "  Pop $R5",
  "  ${If} $R5 P= 0",
  "    Goto tzs_prune_failed",
  "  ${EndIf}",
  "  System::Call 'Kernel32::GetFileInformationByHandle(p r12, p r15) i.r7'",
  "  ${If} $7 = 0",
  "    Goto tzs_prune_failed",
  "  ${EndIf}",
  "  System::Call '*$R5(&i4 .r3)'",
  "  IntOp $3 $3 & 1040",
  "  ${If} $3 != 0",
  "    Goto tzs_prune_failed",
  "  ${EndIf}",
  "  System::Call 'Kernel32::GetFileSize(p r12, *i .r4) i.r3'",
  "  ; FILE_SIZE_ERROR=-1, 32 MiB upper limit. Unusual valid bytes are never pruned.",
  "  ${If} $3 = -1",
  "    Goto tzs_prune_failed",
  "  ${EndIf}",
  "  ${If} $4 != 0",
  "    Goto tzs_prune_cleanup",
  "  ${EndIf}",
  "  ${If} $3 <= 0",
  "    Goto tzs_prune_cleanup",
  "  ${EndIf}",
  "  ${If} $3 > 33554432",
  "    Goto tzs_prune_cleanup",
  "  ${EndIf}",
  "  System::Call 'Kernel32::CreateFileMappingW(p r12, p 0, i 2, i 0, i 0, p 0) p.r13'",
  "  ${If} $R3 P= 0",
  "    Goto tzs_prune_failed",
  "  ${EndIf}",
  "  System::Call 'Kernel32::MapViewOfFile(p r13, i 4, i 0, i 0, p 0) p.r14'",
  "  ${If} $R4 P= 0",
  "    Goto tzs_prune_failed",
  "  ${EndIf}",
  "  System::Call 'Crypt32::CryptHashCertificate2(w \"SHA256\", i 0, p 0, p r14, i r3, p r15, *i 32) i.r7'",
  "  ${If} $7 = 0",
  "    Goto tzs_prune_failed",
  "  ${EndIf}",
  "  StrCpy $5 \"\"",
  "  StrCpy $R6 $R5",
  "  StrCpy $R7 0",
  "  tzs_prune_hash_loop:",
  "    System::Call '*$R6(&i1 .r8)'",
  "    IntOp $8 $8 & 255",
  "    IntFmt $8 \"%02x\" $8",
  "    StrCpy $5 \"$5$8\"",
  "    IntOp $R6 $R6 + 1",
  "    IntOp $R7 $R7 + 1",
  "    IntCmp $R7 32 0 tzs_prune_hash_loop 0",
  "  StrCmp $5 $R1 tzs_prune_delete",
  "    DetailPrint \"Preserving modified prior asset: $R0\"",
  "    Goto tzs_prune_cleanup",
  "  tzs_prune_delete:",
  "    System::Call 'Kernel32::UnmapViewOfFile(p r14)'",
  "    StrCpy $R4 0",
  "    System::Call 'Kernel32::CloseHandle(p r13)'",
  "    StrCpy $R3 0",
  "    System::Call '*$R5(&i1 1)'",
  "    System::Call 'Kernel32::SetFileInformationByHandle(p r12, i 4, p r15, i 1) i.r7'",
  "    ${If} $7 = 0",
  "      Goto tzs_prune_failed",
  "    ${EndIf}",
  "    DetailPrint \"Removed verified stale asset: $R0\"",
  "    Goto tzs_prune_cleanup",
  "  tzs_prune_failed:",
  "    DetailPrint \"Could not safely prune prior asset: $R0\"",
  "    StrCpy $R9 1",
  "  tzs_prune_cleanup:",
  "    ${If} $R4 P<> 0",
  "      System::Call 'Kernel32::UnmapViewOfFile(p r14)'",
  "    ${EndIf}",
  "    ${If} $R3 P<> 0",
  "      System::Call 'Kernel32::CloseHandle(p r13)'",
  "    ${EndIf}",
  "    ${If} $R5 P<> 0",
  "      System::Free $R5",
  "    ${EndIf}",
  "    ${If} $R2 P<> -1",
  "      System::Call 'Kernel32::CloseHandle(p r12)'",
  "    ${EndIf}",
  "    Push $R9",
  "FunctionEnd",
] as const


function verifyPriorWebOwnershipNsis(staleAssets: readonly PriorWebAsset[]): readonly string[] {
  return [
    "  StrCpy $R8 0",
    "  GetFullPathName $R7 \"$INSTDIR\"",
    "  IfFileExists \"$R7\\.tzs-install.ini\" 0 tzs_upgrade_ready",
    ...[...new Set(staleAssets.map(({ path }) => ownedAssetPrefix(path)))].flatMap(prefix => {
      if (prefix === undefined) throw new Error('Invalid prior web asset cleanup entry.')
      return [
        '  Push "$R7\\' + prefix.slice(0, -1).replaceAll('/', '\\') + '"',
        '  Call TzsValidateUpgradeRoot',
        '  Pop $0',
        '  ${If} $0 != 0',
        '    SetErrorLevel 2',
        '    Abort "Previous Tzs asset directories could not be verified; installation was not changed."',
        '  ${EndIf}',
      ]
    }),
    "  StrCpy $0 \"$R7\\.tzs-install.ini\"",
    "  System::Call 'Kernel32::GetFileAttributesW(w r0) i.r2'",
    "  IntOp $3 $2 & 1040",
    "  ${If} $2 = -1",
    "  ${OrIf} $3 != 0",
    "    SetErrorLevel 2",
    "    Abort \"Previous Tzs installation marker is not a regular file; installation was not changed.\"",
    "  ${EndIf}",
    "  ReadINIStr $0 \"$R7\\.tzs-install.ini\" \"Tzs\" \"InstallLocation\"",
    "  ${If} $0 != $R7",
    "    SetErrorLevel 2",
    "    Abort \"Previous Tzs installation marker has a different owner; installation was not changed.\"",
    "  ${EndIf}",
    "  StrCpy $R8 1",
    "  tzs_upgrade_ready:",
    "  ClearErrors",
  ]
}

function renderStaleWebAssetCleanup(staleAssets: readonly PriorWebAsset[]): readonly string[] {
  const names = new Set<string>()
  for (const { path, sha256 } of staleAssets) {
    if (ownedAssetPrefix(path) === undefined || !SHA256.test(sha256) || names.has(path.toLowerCase())) {
      throw new Error('Invalid prior web asset cleanup entry.')
    }
    names.add(path.toLowerCase())
  }
  return [
    '  ${If} ${Errors}',
    '    SetErrorLevel 3',
    '    Abort "Tzs did not finish writing the new payload; previous web asset cleanup was not attempted."',
    '  ${EndIf}',
    '  ${If} $R8 = 1',
    ...staleAssets.flatMap(({ path, sha256 }) => [
      '    Push "$INSTDIR\\' + path.replaceAll('/', '\\') + '"',
      '    Push "' + sha256 + '"',
      '    Call TzsPruneOwnedAsset',
      '    Pop $0',
      '    ${If} $0 != 0',
      '      SetErrorLevel 4',
      '      Abort "Tzs could not safely remove a stale web asset: ' + path + '. Close Tzs and retry, or reinstall after backing up state."',
      '    ${EndIf}',
    ]),
    '  ${EndIf}',
  ]
}

/**
 * Render the NSIS script.
 *
 * @param appVersion - Version written to `DisplayVersion` and the file name.
 * @param staleAssets - Trusted obsolete web assets, omitted if no previous payload was supplied.
 * @param payloadRoot - Directory `File /r` walks; a `subst` root keeps it short.
 */
export function renderNsisScript(
  appVersion: string,
  payloadRoot: string = UNPACKED_DIR,
  staleAssets: readonly PriorWebAsset[] = [],
): string {
  const hasCleanup = staleAssets.length > 0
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
    ...(hasCleanup ? ['!include "FileFunc.nsh"'] : []),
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
    ...(hasCleanup ? prunePriorWebAssetsNsis : []),
    'Section "Install"',
    ...(hasCleanup ? verifyPriorWebOwnershipNsis(staleAssets) : []),
    '  SetOutPath "$INSTDIR"',
    `  File /r "${payloadRoot}\\*.*"`,
    ...(hasCleanup ? renderStaleWebAssetCleanup(staleAssets) : []),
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
  const staleAssets = loadStaleWebAssets(process.env, UNPACKED_DIR)
  const compile = (payloadRoot: string): void => {
    writeFileSync(nsiPath, renderNsisScript(appVersion, payloadRoot, staleAssets), 'utf8')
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
