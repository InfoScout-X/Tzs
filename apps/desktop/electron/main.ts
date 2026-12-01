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
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import {
  app,
  BrowserWindow,
  Menu,
  Tray,
  dialog,
  ipcMain,
  nativeImage,
  shell,
} from 'electron'
import { parseShortcutDefinitions, parseShortcutEdit } from '@tzs/client-shortcuts/src/configuration.ts'
import { ShortcutPersistence } from '@tzs/client-shortcuts/src/persistence.ts'
import type { ShortcutConfigSnapshot, ShortcutRevision } from '@tzs/client-shortcuts/src/persistence.ts'
import type { ShortcutPlatform } from '@tzs/client-shortcuts/src/binding.ts'
import {
  WindowRegistry,
  decideCloseAction,
  isLoopbackHostOrigin,
  type HostConnection,
  type HostToShellMessage,
} from '../src/windows.ts'
import {
  attachQaCapture,
  qaCaptureDir,
  qaKeyRecorder,
  registerQaExternalPlugin,
  type QaExternalSetup,
} from './qa-capture.ts'

const HANDSHAKE_TIMEOUT_MS = 30_000
const SHUTDOWN_TIMEOUT_MS = 10_000
const WINDOWS_TITLEBAR_HEIGHT = 40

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

interface ManagedHost {
  readonly child: ChildProcess
  readonly connection: HostConnection
  shutdown(): Promise<void>
}

let managedHost: ManagedHost | undefined
let registry: WindowRegistry | undefined
let tray: Tray | undefined
let quitting = false
const windowsById = new Map<string, BrowserWindow>()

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

async function spawnManagedHost(): Promise<ManagedHost> {
  const entry = resolveHostEntryPath()
  if (!existsSync(entry)) {
    throw new Error(`Tzs Host runtime entry not found at ${entry}`)
  }
  const stateDir = resolveStateDir()
  const secret = randomBytes(32).toString('hex')

  const webDistDir = resolveWebDistDir()
  const hostArgs = [
    entry,
    '--state-dir',
    stateDir,
    '--port',
    '0',
    '--version',
    app.getVersion() || '0.1.0',
    '--build',
    'desktop-win',
    `--tzs-secret=${secret}`,
    ...(webDistDir === undefined ? [] : ['--web-dist', webDistDir]),
  ]

  const child = spawn(
    process.execPath,
    hostArgs,
    {
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1',
      },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      windowsHide: true,
    },
  )

  const stderrLines: string[] = []
  child.stderr?.on('data', (chunk: Buffer) => {
    const line = chunk.toString('utf8').trim()
    if (line.length > 0) {
      stderrLines.push(line)
      if (stderrLines.length > 40) stderrLines.shift()
    }
  })

  const connection = await new Promise<HostConnection>((resolveConn, rejectConn) => {
    let settled = false
    let secretSent = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      child.kill()
      rejectConn(
        new Error(
          `Timed out waiting for Tzs Host handshake (${String(HANDSHAKE_TIMEOUT_MS)}ms). ${stderrLines.slice(-5).join(' | ')}`,
        ),
      )
    }, HANDSHAKE_TIMEOUT_MS)

    const sendSecretOnce = (): void => {
      if (secretSent || !child.connected) return
      secretSent = true
      child.send({ type: 'secret', secret })
    }

    child.on('message', (raw: unknown) => {
      if (settled || typeof raw !== 'object' || raw === null) return
      const msg = raw as HostToShellMessage
      if (msg.type === 'starting') {
        sendSecretOnce()
        return
      }
      if (msg.type === 'url') {
        if (!isLoopbackHostOrigin(msg.url) || msg.token.trim() === '') {
          settled = true
          clearTimeout(timer)
          child.kill()
          rejectConn(new Error(`Host announced invalid loopback coordinates: ${msg.url}`))
          return
        }
        settled = true
        clearTimeout(timer)
        resolveConn({ origin: msg.url, token: msg.token })
      }
    })

    child.once('exit', (code, signal) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      rejectConn(
        new Error(
          `Tzs Host exited prematurely (code=${String(code)}, signal=${String(signal)}): ${stderrLines.slice(-5).join(' | ')}`,
        ),
      )
    })

    child.once('error', (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      rejectConn(error)
    })
  })

  let shuttingDown: Promise<void> | undefined
  const shutdown = (): Promise<void> => {
    shuttingDown ??= new Promise<void>((resolveStop) => {
      if (child.exitCode !== null || child.killed) {
        resolveStop()
        return
      }
      let done = false
      const finish = (): void => {
        if (done) return
        done = true
        clearTimeout(timer)
        resolveStop()
      }
      const timer = setTimeout(() => {
        try {
          child.kill()
        } catch {
          // ignore
        }
        finish()
      }, SHUTDOWN_TIMEOUT_MS)

      child.on('message', (raw: unknown) => {
        if (typeof raw === 'object' && raw !== null && (raw as { type?: unknown }).type === 'shutdown-complete') {
          finish()
        }
      })
      child.once('exit', finish)

      if (child.connected) {
        child.send({ type: 'shutdown' })
      } else {
        try {
          child.kill('SIGTERM')
        } catch {
          finish()
        }
      }
    })
    return shuttingDown
  }

  return { child, connection, shutdown }
}

async function queryActiveAssignmentsCount(): Promise<number> {
  if (managedHost === undefined) return 0
  try {
    const res = await fetch(`${managedHost.connection.origin}/api/v1/state`, {
      headers: {
        'x-tzs-request': '1',
        authorization: `Bearer ${managedHost.connection.token}`,
      },
      signal: AbortSignal.timeout(2_000),
    })
    if (!res.ok) return 0
    const body = (await res.json()) as {
      readonly sessions?: { readonly active?: number }
      readonly tickets?: { readonly byStage?: { readonly working?: number } }
    }
    return Math.max(body.sessions?.active ?? 0, body.tickets?.byStage?.working ?? 0)
  } catch {
    return 0
  }
}

function createDesktopWindow(route = '/tickets'): string {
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

  // Prevent navigation away from the loopback Host origin (or packaged local file).
  win.webContents.on('will-navigate', (event, targetUrl) => {
    if (managedHost !== undefined && targetUrl.startsWith(managedHost.connection.origin)) {
      return
    }
    if (targetUrl.startsWith('file://')) return
    event.preventDefault()
    if (isSafeExternalUrl(targetUrl)) {
      void shell.openExternal(targetUrl)
    }
  })

  win.on('closed', () => {
    windowsById.delete(descriptor.id)
    registry?.closeWindow(descriptor.id)
    if (quitting) return
    void (async () => {
      const active = await queryActiveAssignmentsCount()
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
      connection: managedHost.connection,
      keyEvents: qaKeyEvents,
      keybindingsPath: resolveKeybindingsPath(),
      external: qaExternalSetup,
    }, () => {
      quitting = true
      app.quit()
    })
  }

  const webDistDir = resolveWebDistDir()
  if (webDistDir !== undefined && managedHost !== undefined) {
    const cleanRoute = route.startsWith('/') ? route : `/${route}`
    // The M10 probe reads the live Client Context through `__DSH_QA_CTX__`, which the
    // page publishes only when this flag is present. A normal window never carries it.
    const qaQuery = captureDir === undefined ? '' : `${cleanRoute.includes('?') ? '&' : '?'}dsh-qa=1`
    void win.loadURL(`${managedHost.connection.origin}${cleanRoute}${qaQuery}`)
  } else {
    void win.loadFile(resolveRendererIndexHtml())
  }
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

function setupTray(): void {
  if (tray !== undefined) return
  tray = new Tray(resolveAppIcon())
  tray.setToolTip('Tzs')
  const menu = Menu.buildFromTemplate([
    {
      label: 'Open Tzs',
      click: () => {
        const existing = [...windowsById.values()][0]
        if (existing !== undefined) {
          existing.show()
          existing.focus()
        } else {
          createDesktopWindow('/tickets')
        }
      },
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
  tray.on('double-click', () => {
    const existing = [...windowsById.values()][0]
    if (existing !== undefined) {
      existing.show()
      existing.focus()
    } else {
      createDesktopWindow('/tickets')
    }
  })
}

function registerIpcHandlers(): void {
  ipcMain.handle('tzs:get-host-connection', () => {
    if (managedHost === undefined) {
      throw new Error('Tzs Host is not running')
    }
    return managedHost.connection
  })

  ipcMain.handle('tzs:open-window', (_event, route: string) => {
    return createDesktopWindow(typeof route === 'string' ? route : '/tickets')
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
    const palette = dark === true ? CHROME_DARK : CHROME_LIGHT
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
}

const gotSingleInstanceLock = app.requestSingleInstanceLock()
if (!gotSingleInstanceLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    const existing = [...windowsById.values()][0]
    if (existing !== undefined) {
      if (existing.isMinimized()) existing.restore()
      existing.show()
      existing.focus()
    } else if (registry !== undefined) {
      createDesktopWindow('/tickets')
    }
  })

  app.on('window-all-closed', () => {
    // Residency policy is handled in the `closed` listener via `decideCloseAction` (§11.6).
  })

  app.on('before-quit', (event) => {
    if (managedHost === undefined) return
    const hostToStop = managedHost
    managedHost = undefined
    quitting = true
    event.preventDefault()
    void hostToStop.shutdown().finally(() => {
      tray?.destroy()
      tray = undefined
      app.quit()
    })
  })

  void app.whenReady().then(async () => {
    try {
      Menu.setApplicationMenu(null)
      registerIpcHandlers()
      managedHost = await spawnManagedHost()
      registry = new WindowRegistry(managedHost.connection)
      // Sample B: the Client syncs the Host's plugin list once, at boot, so a capture
      // run has to register before the window loads or the plugin never leaves
      // `client_mounting`.
      await registerQaExternalPlugin(managedHost.connection).then((setup) => { qaExternalSetup = setup })
      setupTray()
      createDesktopWindow('/tickets')
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      dialog.showErrorBox('Tzs Startup Failed', detail)
      quitting = true
      app.quit()
    }
  })
}
