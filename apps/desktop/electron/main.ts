/**
 * Electron Main Process for `@tzs/desktop` (`08 §3–§4`, `§8.13`, `§11.6`).
 *
 * Responsibilities:
 * - Single-instance enforcement (`app.requestSingleInstanceLock`).
 * - Spawn the self-contained Host runtime (`primary-runtime/index.mjs`) using
 *   `ELECTRON_RUN_AS_NODE=1` and conduct the `§8.13` IPC secret handshake.
 * - Manage BrowserWindows (hardened `contextIsolation: true`, `nodeIntegration: false`,
 *   `sandbox: true`, integrated Windows frameless titlebar overlay without legacy menu bar),
 *   system tray residency (`§11.6`), safe directory picker & external URL opener.
 * - Orchestrate graceful `§8.13` Host shutdown (`{ type: 'shutdown' }` -> wait for
 *   `shutdown-complete`) before quitting so SQLite locks are always cleanly released.
 * @module @tzs/desktop/electron/main
 */

import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import {
  appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import {
  app,
  BrowserWindow,
  crashReporter,
  globalShortcut,
  Menu,
  Tray,
  dialog,
  ipcMain,
  nativeImage,
  nativeTheme,
  safeStorage,
  shell,
} from 'electron'
import { parseShortcutDefinitions, parseShortcutEdit } from '@tzs/client-shortcuts/src/configuration.ts'
import { ShortcutPersistence } from '@tzs/client-shortcuts/src/persistence.ts'
import type { ShortcutConfigSnapshot, ShortcutRevision } from '@tzs/client-shortcuts/src/persistence.ts'
import type { ShortcutPlatform } from '@tzs/client-shortcuts/src/binding.ts'
import { MAX_RESTARTS, SHUTDOWN_TIMEOUT_MS } from '../../../packages/platform/desktop-ipc/src/protocol.ts'
import { HostSupervisor, type HostReady } from '../../../packages/platform/desktop-ipc/src/supervisor.ts'
import { DEFAULT_STALE_MS, LOCK_FILE } from '../../../packages/orchestration/store/src/lock.ts'
import {
  WindowRegistry,
  decideCloseAction,
  type HostConnection,
} from '../src/windows.ts'
import {
  abandonedLockDelay,
  buildCrashEventRecord,
  CrashBudgetTracker,
  createHostChannel,
  createHostTimers,
  decideGpuFallback,
  decideRendererRecovery,
  isUnexpectedExit,
  renderSafeModeHtml,
  type CrashEventInput,
  type RecoveryPageKind,
} from '../src/crash-recovery.ts'
import { createHostStderrCapture, type HostStderrCapture } from '../src/host-stderr.ts'
import { fingerprintLarkCli, readLarkCliApproval, writeLarkCliApproval, type LarkCliApproval } from '../src/autoloop-cli-approval.ts'
import { PICK_LARK_CLI } from '../src/desktop-settings-channels.ts'
import {
  createSealedCredentialChannels,
  SEALED_CREDENTIAL_CHANNELS,
  type SenderIdentity,
} from '../src/safe-storage-bridge.ts'
import {
  createBootProbe,
  type BootAttemptMark,
  type BootFailureOutcome,
  type BootProbe,
} from '../src/boot-guard-probe.ts'
import {
  createCuaHostLaunchGate,
  createCuaKillSwitch,
  readCuaShellAllowlist,
  CUA_ACTIVITY_CHANNEL,
  requestHostCuaKill,
  type CuaKillSwitch,
} from '../src/cua-kill-switch.ts'
import { CUA_SETTINGS_CHANNELS, createCuaSettingsActions, requireCuaSettingsSender, type CuaSettingsRule } from '../src/cua-settings.ts'
import { checkTitlebarLayout, WINDOWS_TITLEBAR_HEIGHT } from '../src/titlebar-layout.ts'
import { createUpdateBootGuard } from '@tzs/updater/src/boot-guard.ts'
import { CUA_TRACE_DIR_ENV, createCuaTrace, type CuaTraceSink } from '@tzs/desktop-cua/src/trace.ts'
import {
  attachQaCapture,
  qaCaptureDir,
  qaKeyRecorder,
  registerQaExternalPlugin,
  type QaExternalSetup,
} from './qa-capture.ts'

const MAX_CRASH_LOG_BYTES = 2 * 1024 * 1024
const MAX_MINIDUMPS = 10
const HOST_PROBE_TIMEOUT_MS = 1_500

// Never route loopback Desktop Host traffic through a system HTTP/SOCKS proxy.
app.commandLine.appendSwitch('proxy-bypass-list', '127.0.0.1;localhost;::1')

const CHROME_LIGHT = {
  background: '#f9fafb',
  symbolColor: '#0f1115',
} as const

const CHROME_DARK = {
  background: '#1b1b1c',
  symbolColor: '#f9fafb',
} as const

let lastTitlebarDark: boolean | undefined

const FALLBACK_TRAY_ICON_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAGklEQVR4nGNgGAWjYBSMglEwCkbBKBgFQwAAAhAAAS5B62kAAAAASUVORK5CYII='

/**
 * Desktop platforms whose Client shortcut service runs on native input.
 *
 * `@tzs/client-shortcuts` installs the native keyboard adapter only on Windows
 * and macOS and leaves DOM delivery in charge elsewhere, so forwarding keys on
 * any other platform would dispatch every bound command twice.
 */
const NATIVE_KEYBOARD_PLATFORMS: readonly NodeJS.Platform[] = ['win32', 'darwin']

/** Windows whose shortcut recorder is capturing keys; native forwarding pauses for them. */
const recordingWindows = new Set<number>()

/** QA-only: records what Electron actually delivered to `before-input-event`. */
const qaKeyEvents: Array<{ type: string; code: string; control: boolean }> = []

/** QA-only: the external artifact a capture run installed before the page loaded. */
let qaExternalSetup: QaExternalSetup | undefined

let managedHost: HostConnection | undefined
let registry: WindowRegistry | undefined
let tray: Tray | undefined
let quitting = false
let shutdown: Promise<void> | undefined
let shutdownComplete = false
const windowsById = new Map<string, BrowserWindow>()
const recoveringWindows = new Set<string>()
const rendererBudget = new CrashBudgetTracker()
const hostTimers = createHostTimers()
let supervisor: HostSupervisor | undefined
let hostPid: number | undefined
let autoloopHostChild: ChildProcess | undefined
let larkCliApproval: LarkCliApproval | undefined
let pickingLarkCli = false

function larkApprovalFile(): string {
  return join(app.getPath('userData'), 'autoloop-lark-cli-approval.bin')
}

function sendLarkCliApproval(child: ChildProcess, pin: LarkCliApproval): Promise<void> {
  return new Promise<void>((resolveApproval, rejectApproval) => {
    const fail = () => finish(new Error('The local Host did not acknowledge the approved lark-cli'))
    const timer = setTimeout(fail, 5_000)
    function finish(error?: Error): void {
      clearTimeout(timer)
      child.off('message', receive)
      child.off('close', fail)
      if (error === undefined) resolveApproval()
      else rejectApproval(error)
    }
    function receive(raw: unknown): void {
      if (typeof raw !== 'object' || raw === null || !('type' in raw) || raw.type !== 'autoloop-cli-approved') return
      if ('path' in raw && raw.path === pin.path && 'sha256' in raw && raw.sha256 === pin.sha256) finish()
    }
    child.on('message', receive)
    child.once('close', fail)
    if (!child.connected) { fail(); return }
    child.send({ type: 'autoloop-cli-approval', ...pin }, error => { if (error !== null) fail() })
  })
}
let lastHostExit: number | null = null
/** Every Host launch writes stderr to this one capped diagnostics file. */
let hostStderr: HostStderrCapture | undefined

type RendererFailure = Pick<CrashEventInput, 'reason' | 'exitCode' | 'pid'> & {
  readonly route: string
  readonly healthySince: number | undefined
  readonly retryReserved?: boolean
}
const pendingWindows = new Map<string, RendererFailure>()
let pendingProbe: ReturnType<typeof setTimeout> | undefined
let recoveryPage: { window: BrowserWindow; kind: RecoveryPageKind; route: string } | undefined
let manualReopenRoute: string | undefined
let initialWindowPending = true
let bootProbe: BootProbe | undefined
let cuaTrace: CuaTraceSink | undefined
let cuaTraceDir: string | undefined
let killSwitch: CuaKillSwitch | undefined
let cuaHostLaunch: ReturnType<typeof createCuaHostLaunchGate> | undefined
let cuaSettings: ReturnType<typeof createCuaSettingsActions> | undefined
let cuaPolicySha: string | undefined
let cuaLatestKill: string | null = null
let cuaHotkeyConflict = false
let cuaLaunchEpoch = 0
let rollbackRelaunched = false
/** Renderers that declared an active CUA session; the `Esc` accelerator lives only while this is non-empty. */
const cuaActiveWindows = new Set<number>()

function diagnosticsDir(): string {
  return join(app.getPath('userData'), 'crash-recovery')
}

function dumpDir(): string {
  return join(app.getPath('userData'), 'crash-dumps')
}

function gpuFlagPath(): string {
  return join(diagnosticsDir(), 'gpu-fallback.json')
}

/** The one Host stderr log this run writes; created lazily so early spawn paths share it. */
function hostStderrCapture(): HostStderrCapture {
  hostStderr ??= createHostStderrCapture({
    file: join(diagnosticsDir(), 'host-stderr.log'),
    maxBytes: MAX_CRASH_LOG_BYTES,
  })
  return hostStderr
}

function hasGpuFallback(): boolean {
  try {
    const flag = JSON.parse(readFileSync(gpuFlagPath(), 'utf8')) as { readonly disabled?: unknown } | null
    return flag?.disabled === true
  } catch {
    return false
  }
}

function persistGpuFallback(): boolean {
  try {
    mkdirSync(diagnosticsDir(), { recursive: true })
    const target = gpuFlagPath()
    writeFileSync(`${target}.tmp`, '{"disabled":true}\n', 'utf8')
    renameSync(`${target}.tmp`, target)
    return true
  } catch {
    recordCrash({ kind: 'main', processType: 'Main', reason: 'diagnostics-unavailable' })
    return false
  }
}

function recordCrash(input: CrashEventInput): ReturnType<typeof buildCrashEventRecord> {
  const record = buildCrashEventRecord(input)
  try {
    const dir = diagnosticsDir()
    mkdirSync(dir, { recursive: true })
    const file = join(dir, 'crash-events.jsonl')
    const line = `${JSON.stringify(record)}\n`
    const bytes = statSync(file, { throwIfNoEntry: false })?.size ?? 0
    if (bytes + Buffer.byteLength(line) > MAX_CRASH_LOG_BYTES) {
      rmSync(`${file}.1`, { force: true })
      renameSync(file, `${file}.1`)
    }
    appendFileSync(file, line, 'utf8')
  } catch {
    console.warn('Tzs could not write a local crash event.')
  }
  return record
}

function pruneCrashDumps(): void {
  try {
    const dumps = readdirSync(dumpDir(), { withFileTypes: true, recursive: true })
      .filter(file => file.isFile() && file.name.endsWith('.dmp'))
      .map(file => {
        const path = join(file.parentPath, file.name)
        return { path, mtime: statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? 0 }
      })
      .sort((a, b) => b.mtime - a.mtime)
    for (const { path } of dumps.slice(MAX_MINIDUMPS)) rmSync(path, { force: true })
  } catch {
    recordCrash({ kind: 'main', processType: 'Main', reason: 'diagnostics-unavailable' })
  }
}

function startLocalCrashDiagnostics(): void {
  process.on('uncaughtException', () => {
    recordCrash({ kind: 'main', processType: 'Main', pid: process.pid, reason: 'uncaught-exception' })
    app.quit()
  })
  process.on('unhandledRejection', () => {
    recordCrash({ kind: 'main', processType: 'Main', pid: process.pid, reason: 'unhandled-rejection' })
  })
  if (process.env['TZS_DISABLE_GPU'] === '1' || hasGpuFallback()) app.disableHardwareAcceleration()
  try {
    mkdirSync(dumpDir(), { recursive: true })
    app.setPath('crashDumps', dumpDir())
    crashReporter.start({ productName: 'Tzs', submitURL: '', uploadToServer: false, compress: true })
    pruneCrashDumps()
  } catch {
    recordCrash({ kind: 'main', processType: 'Main', reason: 'diagnostics-unavailable' })
  }
}

let dumpPruning: ReturnType<typeof setTimeout> | undefined
function scheduleDumpPruning(): void {
  dumpPruning ??= setTimeout(() => {
    dumpPruning = undefined
    pruneCrashDumps()
  }, 2_000)
}

function resolveHostEntryPath(): string {
  if (app.isPackaged) {
    return join(process.resourcesPath, 'primary-runtime', 'index.mjs')
  }
  const devCandidate = resolve(__dirname, '../dist-runtime/primary-runtime/index.mjs')
  if (existsSync(devCandidate)) return devCandidate
  return resolve(__dirname, '../../desktop-host/lib/index.js')
}

function resolveWebDistDir(): string | undefined {
  const candidates = app.isPackaged
    ? [join(process.resourcesPath, 'web-dist')]
    : [
        resolve(__dirname, '../../web/dist'),
        resolve(__dirname, '../dist-runtime/web-dist'),
      ]
  for (const dir of candidates) {
    if (existsSync(join(dir, 'index.html'))) return dir
  }
  return undefined
}

function resolveRendererIndexHtml(): string {
  if (app.isPackaged) {
    return join(app.getAppPath(), 'dist-renderer', 'index.html')
  }
  return resolve(__dirname, '../dist-renderer/index.html')
}

function resolveStateDir(): string {
  const override = process.env['TZS_STATE_DIR']?.trim()
  if (override !== undefined && override.length > 0) {
    return resolve(override)
  }
  return join(app.getPath('userData'), 'state')
}

/**
 * Durable mark for one in-flight boot (S26).
 *
 * The launch that dies before the handshake cannot report itself; the next
 * launch sees this file and counts the lost attempt, which is what bounds a
 * crash loop to `MAX_BOOT_ATTEMPTS` instead of an unlimited restart cycle.
 */
function createBootAttemptMark(): BootAttemptMark {
  const file = join(resolveStateDir(), 'updater', 'boot-in-flight')
  return {
    read: () => existsSync(file),
    write: () => {
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, new Date().toISOString(), 'utf8')
    },
    clear: () => { rmSync(file, { force: true }) },
  }
}

/**
 * Count one Host failure against the update probe.
 *
 * The Supervisor retries the same build in-process, so every failed start is
 * counted: the second consecutive one is the crash loop the guard exists for.
 * A rollback is not retried by that supervisor — the app relaunches instead.
 */
async function noteBootFailure(): Promise<void> {
  if (bootProbe === undefined || quitting) return
  const outcome = await bootProbe.noteFailure().catch(() => ({}))
  if (outcome.rolledBackTo !== undefined) handleBootRollback(outcome)
}

/** Record the rollback, then restart once into the restored slot. */
function handleBootRollback(outcome: BootFailureOutcome): void {
  recordCrash({ kind: 'host', processType: 'Host', reason: 'update-rollback', action: 'update-rollback' })
  if (quitting || rollbackRelaunched) return
  rollbackRelaunched = true
  const disabled = outcome.disabledVersion ?? 'The failed build'
  const restored = outcome.rolledBackTo ?? 'the previous slot'
  void dialog.showMessageBox({
    type: 'warning',
    title: 'Tzs recovered from a failed update',
    message: `Slot ${restored} was restored automatically.`,
    detail: `${disabled} failed to stay up twice, so it will not be started again. Tzs restarts now.`,
    buttons: ['Restart now'],
  }).catch(() => undefined)
  quitting = true
  void supervisor?.stop().finally(() => {
    app.relaunch()
    app.quit()
  })
}

/**
 * Own the `Esc` accelerator: it exists only while some window reports an active
 * CUA session, so ordinary typing is never intercepted between sessions.
 */
function syncCuaKillSwitch(): void {
  const switchBoard = killSwitch
  if (switchBoard === undefined || cuaHostLaunch?.active === true) return
  if (cuaActiveWindows.size > 0 && !quitting) {
    if (!switchBoard.arm()) recordCrash({ kind: 'main', processType: 'Main', reason: 'cua-hotkey-unavailable' })
    return
  }
  switchBoard.disarm()
}

/** Fire the Host kill; the token stays in this closure and out of the log. */
async function triggerCuaKill(): Promise<void> {
  cuaLaunchEpoch += 1
  cuaSettings?.invalidate()
  const launch = cuaHostLaunch
  const trustedHost = launch?.active === true
  if (trustedHost && !launch.beginStop()) return
  const connection = managedHost
  if (connection === undefined) {
    // An early Esc must stop a child still in the launch handshake, not be lost.
    if (trustedHost) app.quit()
    return
  }
  try {
    cuaTrace?.('kill-request')
    await requestHostCuaKill(connection)
    cuaTrace?.('kill-ack')
    if (trustedHost) {
      cuaLatestKill = new Date().toISOString()
      launch.retire()
      killSwitch?.disarm()
      cuaTrace?.('disarmed')
    }
  } catch (error) {
    cuaTrace?.('kill-failed')
    recordCrash({ kind: 'main', processType: 'Main', reason: 'cua-kill-failed' })
    console.warn('CUA kill request failed:', error instanceof Error ? error.message : 'unknown error')
    // Never leave an opted-in Host running if its authenticated stop route failed.
    if (trustedHost) app.quit()
  }
}

/**
 * Durable shortcut preference file owned by the Shell (`userData/keybindings.json`).
 *
 * The Client documents this path in its preference copy and never sees it: only
 * the validated document crosses the IPC boundary.
 */
function resolveKeybindingsPath(): string {
  return join(app.getPath('userData'), 'keybindings.json')
}

/** The Client platform name, which selects the preference profile. */
const CLIENT_PLATFORM: ShortcutPlatform = process.platform === 'darwin' ? 'macos'
  : process.platform === 'win32' ? 'windows' : 'linux'

/** Subscribed Renderers receiving accepted shortcut preferences. */
const shortcutSubscribers = new Set<Electron.WebContents>()

/** Latest accepted snapshot; the close gate compares against it. */
let latestShortcutSnapshot: ShortcutConfigSnapshot | undefined

function publishShortcuts(snapshot: ShortcutConfigSnapshot): void {
  latestShortcutSnapshot = snapshot
  for (const contents of shortcutSubscribers) {
    if (contents.isDestroyed()) {
      shortcutSubscribers.delete(contents)
      continue
    }
    contents.send('tzs:shortcuts-changed', snapshot)
  }
}

const shortcutPersistence = new ShortcutPersistence({
  read: () => {
    const file = resolveKeybindingsPath()
    return existsSync(file) ? readFileSync(file, 'utf8') : null
  },
  write: (raw) => {
    const file = resolveKeybindingsPath()
    mkdirSync(dirname(file), { recursive: true })
    const staging = `${file}.tmp`
    writeFileSync(staging, raw, 'utf8')
    renameSync(staging, file)
  },
}, 'desktop', CLIENT_PLATFORM, true, publishShortcuts)

function resolveAppIcon(): Electron.NativeImage {
  const candidates = [
    join(process.resourcesPath, 'icon.png'),
    join(process.resourcesPath, 'icon.ico'),
    resolve(__dirname, '../build/icon.png'),
    resolve(__dirname, '../build/icon.ico'),
  ]
  for (const file of candidates) {
    if (existsSync(file)) {
      const img = nativeImage.createFromPath(file)
      if (!img.isEmpty()) return img
    }
  }
  return nativeImage.createFromDataURL(FALLBACK_TRAY_ICON_DATA_URL)
}

/** Optional local, payload-free tracing for a trusted CLI or Settings activation. */
function beginCuaTrace(): void {
  if (process.platform !== 'win32' || !process.argv.includes('--desktop-cua-trace')) return
  try {
    const profile = app.getPath('userData')
    mkdirSync(profile, { recursive: true, mode: 0o700 })
    cuaTraceDir = mkdtempSync(join(profile, 'cua-trace-'))
    cuaTrace = createCuaTrace(cuaTraceDir, 'shell')
  } catch { /* Diagnostics never change activation or emergency-stop behavior. */ }
}

async function enableConfiguredCua(path: string, policySha: string): Promise<void> {
  const host = supervisor
  const board = killSwitch
  if (quitting || host?.state !== 'ready' || board === undefined || (cuaHostLaunch?.active === true && cuaHostLaunch.stopping)) {
    throw new Error('Host 尚未就绪 / Host is not ready')
  }
  const launchEpoch = cuaLaunchEpoch
  beginCuaTrace()
  cuaHotkeyConflict = !board.arm()
  cuaTrace?.(cuaHotkeyConflict ? 'arm-refused' : 'armed')
  if (cuaHotkeyConflict) return
  // Stop the old child before creating a gate for the one allowed armed launch.
  await host.stop()
  if (quitting || host !== supervisor) {
    board.disarm()
    throw new Error('Host is shutting down')
  }
  if (launchEpoch !== cuaLaunchEpoch || !board.armed) {
    board.disarm()
    host.start()
    throw new Error('急停已取消启用 / Emergency stop cancelled activation')
  }
  cuaPolicySha = policySha
  cuaHostLaunch = createCuaHostLaunchGate(path, board)
  host.start()
  if (!cuaHostLaunch.active) board.disarm()
}

function createSupervisor(): HostSupervisor {
  const stateDir = resolveStateDir()
  const secret = randomBytes(32).toString('hex')
  return new HostSupervisor({
    secret,
    timers: hostTimers,
    spawn: () => {
      const webDistDir = resolveWebDistDir()
      const cuaArgs = cuaHostLaunch?.takeArgs() ?? []
      const cuaSha = cuaPolicySha
      cuaPolicySha = undefined
      const child = spawn(process.execPath, [
        resolveHostEntryPath(),
        '--state-dir', stateDir,
        '--port', '0',
        '--version', app.getVersion() || '0.1.0',
        '--build', 'desktop-win',
        ...cuaArgs,
        `--tzs-secret=${secret}`,
        ...(webDistDir === undefined ? [] : ['--web-dist', webDistDir]),
      ], {
        env: { ...process.env, [CUA_TRACE_DIR_ENV]: cuaArgs.length === 0 ? undefined : cuaTraceDir,
          TZS_CUA_SHELL_POLICY_SHA256: cuaArgs.length === 0 ? undefined : cuaSha, ELECTRON_RUN_AS_NODE: '1' },
        stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
        windowsHide: true,
      })
      // A Host refusal (held state directory, failed plugin) is only visible on
      // stderr; keep it on disk so `exit 1` is diagnosable after the fact.
      child.stderr?.setEncoding('utf8')
      child.stderr?.on('data', (chunk: string) => { hostStderrCapture().push(chunk) })
      hostPid = child.pid
      autoloopHostChild = child
      child.once('close', () => { if (autoloopHostChild === child) autoloopHostChild = undefined })
      child.on('message', (raw: unknown) => {
        if (typeof raw === 'object' && raw !== null && 'type' in raw && raw.type === 'starting') {
          void (async () => {
            const pin = larkCliApproval ?? await readLarkCliApproval(larkApprovalFile(), safeStorage)
            if (pin !== undefined && child === autoloopHostChild && (larkCliApproval === undefined || pin === larkCliApproval)) {
              await sendLarkCliApproval(child, pin)
            }
          })().catch(() => {})
        }
      })
      return createHostChannel(child, SHUTDOWN_TIMEOUT_MS)
    },
    hooks: {
      onReady: (ready) => {
        if (quitting) return
        void activateHost(ready).then(() => {
          // Handshake done: the stability window decides whether this build is promoted.
          if (!quitting && managedHost?.origin === new URL(ready.url).origin) bootProbe?.noteReady()
        }).catch(showHostFailure)
      },
      onExit: (code) => {
        hostStderrCapture().push(`\n=== host exit code=${String(code)} at ${new Date().toISOString()} ===\n`)
        const hadHost = managedHost !== undefined
        if (cuaHostLaunch?.active === true) {
          cuaHostLaunch.retire()
          killSwitch?.disarm()
        }
        lastHostExit = code
        managedHost = undefined
        // An exit before promotion is a boot failure; after promotion it is a plain crash.
        void noteBootFailure()
        if (quitting || supervisor?.state === 'stopping') return
        const attempt = supervisor?.restarts ?? 0
        if (hadHost && attempt < MAX_RESTARTS && code !== 0) {
          // A killed Host cannot remove its own lock. Let the store reclaim it at expiry.
          try {
            const lock = statSync(join(stateDir, `${LOCK_FILE}.lock`), { throwIfNoEntry: false })
            if (lock !== undefined) hostTimers.delayNextRestart(abandonedLockDelay(Date.now(), lock.mtimeMs, DEFAULT_STALE_MS))
          } catch {
            hostTimers.delayNextRestart(DEFAULT_STALE_MS + 1_000)
          }
        }
        recordCrash({
          kind: 'host', processType: 'Host', reason: 'exit', exitCode: code, pid: hostPid,
          hostHealthy: false, attempt, action: attempt < MAX_RESTARTS ? 'restart-host' : 'show-safe-mode',
        })
      },
      onProtocolError: () => {
        recordCrash({ kind: 'host', processType: 'Host', pid: hostPid, reason: 'protocol-error' })
      },
      onGaveUp: () => {
        if (cuaHostLaunch?.active === true) {
          cuaHostLaunch.retire()
          killSwitch?.disarm()
        }
        if (!quitting) showHostFailure()
      },
    },
  })
}

async function activateHost(ready: HostReady): Promise<void> {
  const previousOrigin = registry?.host.origin
  const connection = { origin: new URL(ready.url).origin, token: ready.token }
  if (registry === undefined) registry = new WindowRegistry(connection)
  else registry.setHost(connection)
  managedHost = connection
  setupTray()

  if (previousOrigin !== undefined) {
    for (const [id, win] of windowsById) {
      if (win.isDestroyed() || win.webContents.isDestroyed() || win.webContents.isCrashed()) continue
      const currentUrl = win.webContents.getURL()
      win.webContents.send('tzs:host-changed', connection)
      const route = currentUrl === '' ? registry.get(id)?.route : windowRoute(currentUrl, previousOrigin)
      if (route !== undefined) {
        // A new navigation bootstraps against the new Host. No pending application writes are replayed.
        void win.loadURL(`${connection.origin}${route}`).catch(() => {
          recordCrash({ kind: 'renderer', processType: 'Renderer', reason: 'load-failed', route })
        })
      }
    }
    recordCrash({
      kind: 'host', processType: 'Host', reason: 'ready', pid: hostPid,
      hostHealthy: true, attempt: supervisor?.restarts ?? 0,
    })
  }

  if (initialWindowPending) {
    // Capture fixtures must be registered before the first page reads the plugin list.
    qaExternalSetup = await registerQaExternalPlugin(connection)
    if (quitting || managedHost !== connection) return
    initialWindowPending = false
    createDesktopWindow(manualReopenRoute ?? '/tickets')
    manualReopenRoute = undefined
  } else if (manualReopenRoute !== undefined) {
    createDesktopWindow(manualReopenRoute)
    manualReopenRoute = undefined
  }
  resumePendingWindows()
  if (recoveryPage?.kind === 'host') recoveryPage.window.close()
}

function showHostFailure(): void {
  const record = recordCrash({
    kind: 'host', processType: 'Host', reason: 'gave-up', exitCode: lastHostExit,
    pid: hostPid, hostHealthy: false, attempt: supervisor?.restarts ?? 0, action: 'show-safe-mode',
  })
  showRecoveryPage(record, 'host')
}

function windowRoute(rawUrl: string, origin: string): string | undefined {
  try {
    const url = new URL(rawUrl)
    return url.protocol === 'http:' && url.origin === origin ? `${url.pathname}${url.search}${url.hash}` : undefined
  } catch {
    return undefined
  }
}

async function probeHost(connection: HostConnection | undefined): Promise<boolean> {
  if (connection === undefined) return false
  try {
    const response = await fetch(`${connection.origin}/api/v1/health`, {
      headers: { 'x-tzs-request': '1', authorization: `Bearer ${connection.token}` },
      redirect: 'error',
      signal: AbortSignal.timeout(HOST_PROBE_TIMEOUT_MS),
    })
    void response.body?.cancel().catch(() => {})
    return response.ok && connection === managedHost
  } catch {
    return false
  }
}

function schedulePendingProbe(): void {
  if (quitting || pendingWindows.size === 0 || pendingProbe !== undefined || managedHost === undefined) return
  pendingProbe = setTimeout(() => {
    void probeHost(managedHost).then(healthy => {
      pendingProbe = undefined
      if (healthy && !quitting) resumePendingWindows()
      else schedulePendingProbe()
    })
  }, HOST_PROBE_TIMEOUT_MS)
}

function resumePendingWindows(): void {
  clearTimeout(pendingProbe)
  pendingProbe = undefined
  for (const [id, failure] of pendingWindows) {
    pendingWindows.delete(id)
    recoveringWindows.add(id)
    void recoverRenderer(id, failure, true)
  }
}

async function recoverRenderer(id: string, failure: RendererFailure, hostHealthy: boolean): Promise<void> {
  try {
    if (quitting) return
    const now = Date.now()
    const decision = failure.retryReserved === true && hostHealthy
      ? { action: 'recreate-window' as const, delayMs: 0 }
      : decideRendererRecovery({ ...failure, budget: rendererBudget, now, hostHealthy })
    const record = recordCrash({
      ...failure, now, kind: 'renderer', processType: 'Renderer', hostHealthy,
      attempt: rendererBudget.used(now), action: decision.action,
    })
    if (decision.action === 'show-safe-mode') {
      showRecoveryPage(record, 'renderer', failure.route)
    } else if (decision.action === 'wait-for-host') {
      pendingWindows.set(id, failure)
      schedulePendingProbe()
    } else if (decision.action === 'recreate-window') {
      await new Promise<void>(resolveDelay => { setTimeout(resolveDelay, decision.delayMs) })
      if (quitting) return
      if (managedHost === undefined) {
        pendingWindows.set(id, { ...failure, retryReserved: true })
        return
      }
      createDesktopWindow(failure.route, true)
    }
  } finally {
    recoveringWindows.delete(id)
  }
}

function showRecoveryPage(
  record: ReturnType<typeof buildCrashEventRecord>,
  kind: RecoveryPageKind,
  route = recoveryPage?.route ?? '/tickets',
): void {
  if (quitting || (recoveryPage?.kind === 'host' && kind === 'renderer')) return
  const dark = lastTitlebarDark ?? nativeTheme.shouldUseDarkColors
  const backgroundColor = (dark ? CHROME_DARK : CHROME_LIGHT).background
  const window = recoveryPage?.window ?? new BrowserWindow({
    width: 660, height: 420, title: 'Tzs Recovery', icon: resolveAppIcon(), autoHideMenuBar: true, backgroundColor,
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true,
    },
  })
  if (recoveryPage === undefined) {
    window.setMenuBarVisibility(false)
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    window.webContents.on('will-navigate', event => { event.preventDefault() })
    window.on('closed', () => {
      if (recoveryPage?.window === window) recoveryPage = undefined
    })
  }
  recoveryPage = { window, kind, route }
  window.setBackgroundColor(backgroundColor)
  window.show()
  window.focus()
  const html = renderSafeModeHtml(record, kind, dark)
  void window.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`)
    .catch(() => {
      if (!window.isDestroyed()) dialog.showErrorBox('Tzs Recovery', 'Could not display the local recovery page.')
    })
}

async function queryActiveAssignmentsCount(): Promise<number> {
  const connection = managedHost
  if (connection === undefined) return 0
  try {
    const res = await fetch(`${connection.origin}/api/v1/state`, {
      headers: {
        'x-tzs-request': '1',
        authorization: `Bearer ${connection.token}`,
      },
      signal: AbortSignal.timeout(2_000),
    })
    if (!res.ok) return 0
    const body = (await res.json()) as {
      readonly sessions?: { readonly active?: number }
      readonly tickets?: { readonly byStage?: { readonly working?: number } }
      readonly queueDepth?: number
    }
    return Math.max(body.sessions?.active ?? 0, body.tickets?.byStage?.working ?? 0, body.queueDepth ?? 0)
  } catch {
    return 0
  }
}

function createDesktopWindow(route = '/tickets', recovering = false): string {
  if (registry === undefined) {
    throw new Error('WindowRegistry is not initialized')
  }
  const descriptor = registry.openWindow(route)
  const icon = resolveAppIcon()
  const win = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 780,
    minHeight: 600,
    title: 'Tzs',
    icon,
    autoHideMenuBar: true,
    backgroundColor: CHROME_LIGHT.background,
    ...(process.platform === 'win32'
      ? {
          titleBarStyle: 'hidden' as const,
          titleBarOverlay: {
            height: WINDOWS_TITLEBAR_HEIGHT,
            color: CHROME_LIGHT.background,
            symbolColor: CHROME_LIGHT.symbolColor,
          },
        }
      : {}),
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
    },
  })

  win.setMenuBarVisibility(false)
  windowsById.set(descriptor.id, win)
  let currentRoute = descriptor.route
  let rendererPid: number | undefined
  let healthySince: number | undefined
  const contents = win.webContents
  // Captured now: reading `.id` off a destroyed `webContents` in `closed` is not guaranteed.
  const contentsId = contents.id
  const trackNavigation = (url: string): void => {
    const origin = registry?.host.origin
    const nextRoute = origin === undefined ? undefined : windowRoute(url, origin)
    if (nextRoute !== undefined) {
      currentRoute = nextRoute
      registry?.navigate(descriptor.id, nextRoute)
    }
  }
  contents.on('did-navigate', (_event, url) => { trackNavigation(url) })
  contents.on('did-navigate-in-page', (_event, url, isMainFrame) => {
    if (isMainFrame) trackNavigation(url)
  })
  contents.on('dom-ready', () => {
    const pid = contents.getOSProcessId()
    if (pid !== rendererPid) healthySince = undefined
    if (pid > 0) rendererPid = pid
  })
  contents.on('did-finish-load', () => { healthySince ??= Date.now() })
  if (recovering) {
    contents.once('did-finish-load', () => {
      recordCrash({
        kind: 'renderer', processType: 'Renderer', reason: 'recovered', pid: rendererPid, route: currentRoute,
      })
    })
  }
  contents.on('render-process-gone', (_event, details) => {
    if (quitting || !isUnexpectedExit(details.reason) || recoveringWindows.has(descriptor.id)) return
    const failure = {
      reason: details.reason, exitCode: details.exitCode, pid: rendererPid, route: currentRoute, healthySince,
    }
    recoveringWindows.add(descriptor.id)
    win.destroy()
    scheduleDumpPruning()
    void probeHost(managedHost).then(healthy => recoverRenderer(descriptor.id, failure, healthy))
  })
  for (const reason of ['unresponsive', 'responsive'] as const) {
    win.on(reason, () => {
      recordCrash({ kind: 'renderer', processType: 'Renderer', reason, pid: rendererPid, route: currentRoute })
    })
  }

  // Native keyboard forwarding (`19 §13` M1): the Client keeps configurable
  // bindings on this path on Windows and macOS, so every accepted combination
  // must arrive from the trusted preload instead of DOM delivery.
  if (NATIVE_KEYBOARD_PLATFORMS.includes(process.platform)) {
    const keyboardWindowId = win.webContents.id
    // Capture runs keep a transcript of what Electron really delivered, which is the
    // only way to tell a dropped key from a key the Client refused. Unset: no work.
    const record = qaKeyRecorder(qaKeyEvents, keyboardWindowId, recordingWindows)
    win.webContents.on('before-input-event', (_event, input) => {
      if (input.type !== 'keyDown') {
        record(input, 'skip:not-keydown')
        return
      }
      // A preference recorder owns the key and must not also trigger its command.
      if (recordingWindows.has(keyboardWindowId)) {
        record(input, 'skip:recording')
        return
      }
      if (input.code === '' || input.code === undefined) {
        record(input, 'skip:no-code')
        return
      }
      record(input, 'forwarded')
      try {
        win.webContents.send('tzs:shortcut-input', {
          kind: 'keyboard',
          frameName: '',
          code: input.code,
          control: input.control,
          alt: input.alt,
          shift: input.shift,
          meta: input.meta,
          repeat: input.isAutoRepeat,
        })
        record(input, 'send-ok')
      } catch (sendError) {
        record(input, `send-threw:${sendError instanceof Error ? sendError.message : String(sendError)}`)
      }
    })
    win.on('closed', () => { recordingWindows.delete(keyboardWindowId) })
  }

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isSafeExternalUrl(url)) {
      void shell.openExternal(url)
    }
    return { action: 'deny' }
  })

  // Only the current Host may navigate a window carrying the Shell preload.
  contents.on('will-navigate', (event, targetUrl) => {
    const origin = managedHost?.origin
    if (origin !== undefined && windowRoute(targetUrl, origin) !== undefined) return
    event.preventDefault()
    const previousOrigin = registry?.host.origin
    if (previousOrigin !== undefined && windowRoute(targetUrl, previousOrigin) !== undefined) return
    if (isSafeExternalUrl(targetUrl)) {
      void shell.openExternal(targetUrl)
    }
  })
  contents.on('will-redirect', (event, targetUrl, _isInPlace, isMainFrame) => {
    if (!isMainFrame) return
    const origin = managedHost?.origin
    if (origin === undefined || windowRoute(targetUrl, origin) === undefined) event.preventDefault()
  })

  win.on('closed', () => {
    // A controlled Esc must not outlive the page that armed it (S33).
    if (cuaActiveWindows.delete(contentsId)) syncCuaKillSwitch()
    windowsById.delete(descriptor.id)
    registry?.closeWindow(descriptor.id)
    if (quitting || recoveringWindows.has(descriptor.id)) return
    void (async () => {
      const active = await queryActiveAssignmentsCount()
      if (quitting || recoveringWindows.size > 0 || pendingWindows.size > 0
        || recoveryPage !== undefined || managedHost === undefined) return
      const decision = decideCloseAction({
        openWindowCount: windowsById.size,
        activeAssignments: active,
      })
      if (decision.action === 'shutdown') {
        quitting = true
        app.quit()
      }
    })()
  })

  const captureDir = qaCaptureDir()
  if (captureDir !== undefined && managedHost !== undefined) {
    attachQaCapture({
      window: win,
      captureDir,
      connection: managedHost,
      keyEvents: qaKeyEvents,
      keybindingsPath: resolveKeybindingsPath(),
      external: qaExternalSetup,
    }, () => {
      quitting = true
      app.quit()
    })
  }

  const webDistDir = resolveWebDistDir()
  const connection = managedHost
  let loaded: Promise<void>
  if (webDistDir !== undefined && connection !== undefined) {
    const cleanRoute = descriptor.route
    // The M10 probe reads the live Client Context through `__DSH_QA_CTX__`, which the
    // page publishes only when this flag is present. A normal window never carries it.
    const qaQuery = captureDir === undefined ? '' : `${cleanRoute.includes('?') ? '&' : '?'}dsh-qa=1`
    loaded = win.loadURL(`${connection.origin}${cleanRoute}${qaQuery}`)
  } else {
    loaded = win.loadFile(resolveRendererIndexHtml())
  }
  void loaded.catch(() => {
    if (win.isDestroyed() || quitting || managedHost !== connection) return
    const record = recordCrash({
      kind: 'renderer', processType: 'Renderer', reason: 'load-failed', pid: rendererPid, route: currentRoute,
    })
    if (recovering) showRecoveryPage(record, 'renderer', currentRoute)
  })
  return descriptor.id
}

function isSafeExternalUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw)
    return parsed.protocol === 'https:' || parsed.protocol === 'http:'
  } catch {
    return false
  }
}

function openPrimaryWindow(): void {
  const existing = recoveryPage?.window ?? [...windowsById.values()][0]
  if (existing !== undefined) {
    if (existing.isMinimized()) existing.restore()
    existing.show()
    existing.focus()
  } else if (supervisor?.state === 'gave-up') {
    showHostFailure()
  } else if (managedHost !== undefined && pendingWindows.size === 0 && recoveringWindows.size === 0) {
    createDesktopWindow()
  }
}

function setupTray(): void {
  if (tray !== undefined) return
  tray = new Tray(resolveAppIcon())
  tray.setToolTip('Tzs')
  const menu = Menu.buildFromTemplate([
    {
      label: 'Open Tzs',
      click: openPrimaryWindow,
    },
    { type: 'separator' },
    {
      label: 'Quit Tzs',
      click: () => {
        quitting = true
        app.quit()
      },
    },
  ])
  tray.setContextMenu(menu)
  tray.on('double-click', openPrimaryWindow)
}

function registerIpcHandlers(): void {
  ipcMain.handle('tzs:get-host-connection', () => {
    if (managedHost === undefined) {
      throw new Error('Tzs Host is not running')
    }
    return managedHost
  })

  ipcMain.handle('tzs:open-window', (_event, route: string) => {
    if (managedHost === undefined) throw new Error('Tzs Host is not running')
    return createDesktopWindow(typeof route === 'string' ? route : '/tickets')
  })

  ipcMain.handle('tzs:recovery-action', async (event, action: unknown) => {
    const page = recoveryPage
    const frame = event.senderFrame
    if (quitting || page === undefined || event.sender !== page.window.webContents
      || frame === null || frame !== event.sender.mainFrame || !frame.url.startsWith('data:text/html;')) {
      throw new Error('Recovery action unavailable')
    }
    if (action === 'diagnostics') {
      try {
        mkdirSync(diagnosticsDir(), { recursive: true })
        if ((await shell.openPath(diagnosticsDir())) === '') return
      } catch {
        // A filesystem or shell exception may contain local paths.
      }
      throw new Error('Could not open local diagnostics')
    }
    if (page.kind === 'host') {
      if (action === 'quit') {
        app.quit()
      } else if (action === 'retry-host') {
        const host = supervisor
        if (host === undefined || host.state === 'starting' || host.state === 'stopping') return
        if (host.state === 'ready') await host.stop()
        if (quitting) return
        if (windowsById.size === 0 && pendingWindows.size === 0) manualReopenRoute = page.route
        host.start()
      }
      return
    }
    if (action === 'reopen') {
      rendererBudget.reset()
      if (managedHost === undefined) manualReopenRoute = page.route
      else createDesktopWindow(page.route)
      page.window.close()
    } else if (action === 'disable-gpu') {
      if (!persistGpuFallback()) throw new Error('Could not save software rendering preference')
      app.relaunch()
      app.quit()
    }
  })

  ipcMain.handle('tzs:request-close', async (_event, windowId: string) => {
    const active = await queryActiveAssignmentsCount()
    const win = windowsById.get(windowId)
    win?.close()
    return decideCloseAction({
      openWindowCount: Math.max(0, windowsById.size - (win !== undefined ? 1 : 0)),
      activeAssignments: active,
    })
  })

  ipcMain.handle('tzs:pick-directory', async (event) => {
    const owner = BrowserWindow.fromWebContents(event.sender) ?? undefined
    const dialogOptions: Electron.OpenDialogOptions = {
      properties: ['openDirectory'],
    }
    const result = owner === undefined
      ? await dialog.showOpenDialog(dialogOptions)
      : await dialog.showOpenDialog(owner, dialogOptions)
    if (result.canceled || result.filePaths.length === 0) return null
    return result.filePaths[0] ?? null
  })

  ipcMain.handle('tzs:open-external', async (_event, rawUrl: string) => {
    if (typeof rawUrl !== 'string' || !isSafeExternalUrl(rawUrl)) {
      throw new Error('Refusing to open non-HTTP(S) external URL')
    }
    await shell.openExternal(rawUrl)
  })

  ipcMain.handle('tzs:set-titlebar-theme', (event, dark: unknown) => {
    const owner = BrowserWindow.fromWebContents(event.sender)
    if (owner === null || owner.isDestroyed()) return
    lastTitlebarDark = dark === true
    const palette = lastTitlebarDark ? CHROME_DARK : CHROME_LIGHT
    owner.setBackgroundColor(palette.background)
    if (process.platform === 'win32') {
      owner.setTitleBarOverlay({
        height: WINDOWS_TITLEBAR_HEIGHT,
        color: palette.background,
        symbolColor: palette.symbolColor,
      })
    }
  })

  /**
   * Close the window owning this Renderer after it confirmed its configuration.
   *
   * The revision gate keeps a Renderer that lost the preference race from
   * closing a window whose bindings it no longer represents.
   */
  ipcMain.handle('tzs:window-close', (event, revision: unknown) => {
    const owner = BrowserWindow.fromWebContents(event.sender)
    if (owner === null || owner.isDestroyed()) return
    if (latestShortcutSnapshot !== undefined && revision !== latestShortcutSnapshot.revision) {
      throw new Error('Shortcut configuration is no longer current')
    }
    owner.close()
  })

  ipcMain.handle('tzs:shortcuts-get', async (event, definitions: unknown) => {
    // Every re-read adds a subscriber, but the cleanup listener may only be attached
    // once per Renderer or the EventEmitter starts warning about leaks.
    if (!shortcutSubscribers.has(event.sender)) {
      const sender = event.sender
      shortcutSubscribers.add(sender)
      sender.once('destroyed', () => { shortcutSubscribers.delete(sender) })
    }
    shortcutPersistence.setDefinitions(parseShortcutDefinitions(definitions))
    return shortcutPersistence.readCurrent()
  })

  ipcMain.handle('tzs:shortcuts-edit', async (_event, edit: unknown, revision: unknown) => {
    return shortcutPersistence.edit(parseShortcutEdit(edit), revision as ShortcutRevision)
  })

  ipcMain.handle('tzs:shortcuts-recording', (event, active: unknown) => {
    if (active === true) recordingWindows.add(event.sender.id)
    else recordingWindows.delete(event.sender.id)
  })

  /**
   * Which Shell page is allowed to touch the OS keychain.
   *
   * A window created by this Shell, its main frame, on the current Host origin.
   * Subframes, windows this Shell did not create, and pages on a foreign origin
   * are refused before `safeStorage` is reached.
   */
  const isTrustedSender = (sender: SenderIdentity): boolean => {
    const connection = managedHost
    if (connection === undefined || !sender.isMainFrame || sender.url === '') return false
    for (const win of windowsById.values()) {
      if (win.isDestroyed() || win.webContents.id !== sender.windowId) continue
      return windowRoute(sender.url, connection.origin) !== undefined
    }
    return false
  }
  const sealed = createSealedCredentialChannels({ storage: safeStorage, isTrustedSender })

  const sealedSender = (event: Electron.IpcMainInvokeEvent): SenderIdentity => ({
    windowId: event.sender.id,
    url: event.senderFrame?.url ?? '',
    isMainFrame: event.senderFrame === event.sender.mainFrame,
  })

  ipcMain.handle(PICK_LARK_CLI, async (event) => {
    const sender = sealedSender(event)
    if (!isTrustedSender(sender) || pickingLarkCli) return null
    const owner = BrowserWindow.fromWebContents(event.sender)
    if (owner === null || owner.isDestroyed() || !owner.isFocused()) return null
    const child = autoloopHostChild
    if (child === undefined || !child.connected) throw new Error('Local Host is unavailable')
    pickingLarkCli = true
    const zh = app.getLocale().startsWith('zh')
    try {
      const selection = await dialog.showOpenDialog(owner, {
        title: zh ? '选择受信任的 lark-cli' : 'Choose a trusted lark-cli',
        properties: ['openFile'],
        ...(process.platform === 'win32' ? { filters: [{ name: 'lark-cli', extensions: ['exe'] }] } : {}),
      })
      const path = selection.filePaths[0]
      if (selection.canceled || path === undefined || !isTrustedSender(sealedSender(event))) return null
      const pin = await fingerprintLarkCli(path)
      if (!isTrustedSender(sealedSender(event)) || owner.isDestroyed() || child !== autoloopHostChild) return null
      const choice = await dialog.showMessageBox(owner, {
        type: 'warning', noLink: true, cancelId: 0, defaultId: 0,
        buttons: zh ? ['取消', '确认信任'] : ['Cancel', 'Trust executable'],
        message: zh ? '允许 Tzs 运行这个本机可执行文件？' : 'Allow Tzs to run this local executable?',
        detail: pin.path + '\nSHA-256: ' + pin.sha256 +
          (zh ? '\n请仅确认来自你信任来源的官方 lark-cli。' : '\nApprove only an official lark-cli from a source you trust.'),
      })
      if (choice.response !== 1 || !isTrustedSender(sealedSender(event)) || child !== autoloopHostChild) return null
      await sendLarkCliApproval(child, pin)
      larkCliApproval = pin
      await writeLarkCliApproval(larkApprovalFile(), safeStorage, pin)
      return pin.path
    } finally { pickingLarkCli = false }
  })

  ipcMain.handle(SEALED_CREDENTIAL_CHANNELS.status, (event) => sealed.status(sealedSender(event)))
  ipcMain.handle(SEALED_CREDENTIAL_CHANNELS.seal, (event, request: unknown) => sealed.seal(sealedSender(event), request))
  ipcMain.handle(SEALED_CREDENTIAL_CHANNELS.unseal, (event, request: unknown) => sealed.unseal(sealedSender(event), request))

  const settings = (event: Electron.IpcMainInvokeEvent) => {
    requireCuaSettingsSender(isTrustedSender(sealedSender(event)))
    if (cuaSettings === undefined) throw new Error('CUA settings are not ready')
    return cuaSettings
  }
  const confirmCua = (event: Electron.IpcMainInvokeEvent) =>
    async (kind: 'save' | 'enable', rules: readonly CuaSettingsRule[]): Promise<boolean> => {
      const win = BrowserWindow.fromWebContents(event.sender)
      if (win === null || win.isDestroyed() || !win.isFocused()) return false
      const frame = event.senderFrame
      const detail = rules.map(rule => [rule.windowTitle, rule.processName, rule.executablePath].filter(Boolean).join(' | ')).join('\n')
      const { response } = await dialog.showMessageBox(win, {
        type: 'warning',
        title: '桌面控制 / Desktop Control',
        message: kind === 'save' ? '保存下列精确白名单？ / Save these exact window rules?'
          : '启用桌面控制？ / Enable desktop control?',
        detail: (kind === 'enable' ? '按 Esc 立即停发。 / Press Esc to stop immediately.\n\n' : '') + detail,
        buttons: ['取消 / Cancel', '确认 / Confirm'],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
      })
      return response === 1 && !quitting && event.senderFrame === frame && isTrustedSender(sealedSender(event))
    }
  ipcMain.handle(CUA_SETTINGS_CHANNELS.state, event => settings(event).state())
  ipcMain.handle(CUA_SETTINGS_CHANNELS.save, (event, rules: unknown) => settings(event).save(rules, confirmCua(event)))
  ipcMain.handle(CUA_SETTINGS_CHANNELS.enabled, (event, enabled: unknown) => settings(event).setEnabled(enabled, confirmCua(event)))
  ipcMain.handle(CUA_SETTINGS_CHANNELS.kill, event => settings(event).kill())

  ipcMain.handle(CUA_ACTIVITY_CHANNEL, (event, active: unknown) => {
    if (!isTrustedSender(sealedSender(event)) || typeof active !== 'boolean') return
    if (active === true) cuaActiveWindows.add(event.sender.id)
    else cuaActiveWindows.delete(event.sender.id)
    syncCuaKillSwitch()
  })
}

const gotSingleInstanceLock = app.requestSingleInstanceLock()
if (!gotSingleInstanceLock) {
  app.quit()
} else {
  startLocalCrashDiagnostics()
  const gpuCrashes: number[] = []
  app.on('child-process-gone', (_event, details) => {
    if (quitting) return
    let fallback = false
    if (details.type === 'GPU') {
      if (isUnexpectedExit(details.reason)) {
        const now = Date.now()
        gpuCrashes.push(now)
        if (gpuCrashes.length > 2) gpuCrashes.shift()
        fallback = decideGpuFallback(gpuCrashes, now) && !hasGpuFallback() && persistGpuFallback()
      } else {
        gpuCrashes.length = 0
      }
    }
    recordCrash({
      kind: 'child', processType: details.type, reason: details.reason, exitCode: details.exitCode,
      pid: 'pid' in details && typeof details.pid === 'number' ? details.pid : undefined,
      action: fallback ? 'gpu-fallback' : 'record',
    })
    scheduleDumpPruning()
  })

  app.on('second-instance', openPrimaryWindow)

  app.on('window-all-closed', () => {
    // Residency policy is handled in the `closed` listener via `decideCloseAction` (§11.6).
  })

  app.on('before-quit', (event) => {
    quitting = true
    bootProbe?.dispose()
    if (supervisor === undefined || shutdownComplete) {
      killSwitch?.dispose()
      return
    }
    event.preventDefault()
    if (shutdown !== undefined) return
    clearTimeout(pendingProbe)
    clearTimeout(dumpPruning)
    hostTimers.cancel()
    shutdown = supervisor.stop().finally(() => {
      shutdownComplete = true
      killSwitch?.dispose()
      tray?.destroy()
      tray = undefined
      app.quit()
    })
  })

  void app.whenReady().then(async () => {
    if (quitting) return
    // The layout constants and the overlay are one contract; drift here hides clicks under the drag band.
    for (const problem of checkTitlebarLayout()) console.warn('Titlebar layout:', problem)
    Menu.setApplicationMenu(null)
    registerIpcHandlers()
    setupTray()
    killSwitch = createCuaKillSwitch({
      shortcuts: globalShortcut,
      kill: () => {
        cuaTrace?.('esc-callback')
        return triggerCuaKill()
      },
      onError: () => { recordCrash({ kind: 'main', processType: 'Main', reason: 'cua-kill-failed' }) },
    })
    cuaSettings = createCuaSettingsActions({
      supported: process.platform === 'win32',
      path: join(app.getPath('userData'), 'cua-allowlist.json'),
      enable: enableConfiguredCua,
      kill: async () => {
        cuaHotkeyConflict = false
        if (cuaHostLaunch?.active === true) await triggerCuaKill()
        else {
          cuaLaunchEpoch += 1
          killSwitch?.disarm()
        }
      },
      snapshot: () => {
        const enabled = cuaHostLaunch?.active === true && !cuaHostLaunch.stopping && managedHost !== undefined
        return { enabled, hotkeyRegistered: killSwitch?.armed === true, lastKillAt: cuaLatestKill,
          status: enabled ? 'armed' : cuaHotkeyConflict ? 'hotkey-conflict' : 'off' }
      },
    })
    bootProbe = createBootProbe({
      guard: createUpdateBootGuard({
        stateDir: resolveStateDir(),
        onRollback: (event) => { console.warn('Update rollback:', event.disabledVersion) },
      }),
      mark: createBootAttemptMark(),
    })
    // Judge the previous launch before the Host starts, so a lost boot is counted first.
    const start = await bootProbe.arm()
    if (quitting) return
    if (start.kind === 'rolled-back') {
      handleBootRollback(start)
      return
    }
    const requestedAllowlist = readCuaShellAllowlist(process.argv, process.platform)
    let allowlist: string | undefined
    if (requestedAllowlist !== undefined) {
      try {
        if (statSync(requestedAllowlist, { throwIfNoEntry: false })?.isFile() === true) allowlist = requestedAllowlist
      } catch {
        // Unreadable policy means the Host boots without desktop automation.
      }
      if (allowlist === undefined) console.warn('CUA remains disabled: no readable local allowlist file')
    }
    // A local launch flag alone never arms CUA; CLI diagnostics require a readable allowlist.
    if (allowlist !== undefined) beginCuaTrace()
    cuaHostLaunch = createCuaHostLaunchGate(allowlist, {
      arm: () => {
        const armed = killSwitch?.arm() === true
        cuaTrace?.(armed ? 'armed' : 'arm-refused')
        if (!armed) recordCrash({ kind: 'main', processType: 'Main', reason: 'cua-hotkey-unavailable' })
        return armed
      },
    })
    supervisor = createSupervisor()
    supervisor.start()
  }).catch(showHostFailure)
}
