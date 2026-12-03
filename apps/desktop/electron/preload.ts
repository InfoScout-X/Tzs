/**
 * Electron Preload script (`08 §3` #1, `19 §13` M1).
 *
 * Exposes two narrow, versioned capabilities through `contextBridge`:
 * - `window.tzsShell` — the {@link ShellIpcBridge} lifecycle contract.
 * - `window.dshDesktop` — the Renderer-facing Desktop capability set the Client
 *   plugins gate on (`protocolVersion: 1`), currently `keyboard` (native input
 *   forwarding plus window close) and `shortcuts` (durable preference file).
 *
 * Never exposes `ipcRenderer`, `process`, `fs`, or any Node primitive to the Renderer.
 * @module @tzs/desktop/electron/preload
 */

import { contextBridge, ipcRenderer } from 'electron'
import type { DesktopKeyboardApi, DesktopShortcutInput } from '@tzs/client-shortcuts/src/native.ts'
import type { DesktopShortcutsApi, ShortcutRevision } from '@tzs/client-shortcuts/src/persistence.ts'
import type { CloseActionDecision, HostConnection, ShellIpcBridge } from '../src/windows.ts'

/**
 * `data-platform` value the Client reads to select the Desktop runtime.
 *
 * `@tzs/client-shortcuts` treats any value here as "desktop" and derives the key
 * platform from it, and `@tzs/client-ui-primitives` looks for `darwin` verbatim.
 * Marking every platform keeps Desktop on the native keyboard path everywhere,
 * as the shortcuts README requires.
 */
const PLATFORM_MARK = process.platform === 'win32'
  ? 'win32'
  : process.platform === 'darwin' ? 'darwin' : 'linux'

const markDesktopShell = (): void => {
  const root = document.documentElement
  if (root === null) return
  root.setAttribute('data-platform', PLATFORM_MARK)
  if (process.platform === 'win32') root.setAttribute('data-windows-titlebar', '')
}

if (document.documentElement !== null) {
  markDesktopShell()
} else {
  window.addEventListener('DOMContentLoaded', markDesktopShell, { once: true })
}

const bridge: ShellIpcBridge = {
  getHostConnection: () => ipcRenderer.invoke('tzs:get-host-connection') as Promise<HostConnection>,
  onHostChanged: (listener: (connection: HostConnection) => void) => {
    const wrapped = (_event: unknown, connection: HostConnection): void => {
      listener(connection)
    }
    ipcRenderer.on('tzs:host-changed', wrapped)
    return () => {
      ipcRenderer.off('tzs:host-changed', wrapped)
    }
  },
  openWindow: (route: string) => ipcRenderer.invoke('tzs:open-window', route) as Promise<string>,
  requestClose: (windowId: string) =>
    ipcRenderer.invoke('tzs:request-close', windowId) as Promise<CloseActionDecision>,
  pickDirectory: () => ipcRenderer.invoke('tzs:pick-directory') as Promise<string | null>,
  openExternal: (url: string) => ipcRenderer.invoke('tzs:open-external', url) as Promise<void>,
  setTitleBarTheme: (dark: boolean) => ipcRenderer.invoke('tzs:set-titlebar-theme', dark) as Promise<void>,
}

/**
 * Accepted configuration revision stamped onto every forwarded input.
 *
 * The Shell cannot know when the Client accepts new preferences, so the Client
 * pushes this value through `keyboard.setRevision`. Input that arrives before
 * the first push is dropped rather than delivered with a stale identity.
 */
let acceptedRevision: string | undefined

/** Input listeners owned by the current Client shortcut service. */
const inputListeners = new Set<(input: DesktopShortcutInput) => void>()

ipcRenderer.on('tzs:shortcut-input', (_event, raw: Omit<DesktopShortcutInput, 'revision'>) => {
  const revision = acceptedRevision
  if (revision === undefined) return
  const input = { ...raw, revision: revision as ShortcutRevision } as DesktopShortcutInput
  for (const listener of [...inputListeners]) {
    if (!inputListeners.has(listener)) continue
    try {
      listener(input)
    } catch (error) {
      console.error('Desktop shortcut listener failed', error)
    }
  }
})

const keyboard: DesktopKeyboardApi = {
  subscribe: (listener: (input: DesktopShortcutInput) => void) => {
    inputListeners.add(listener)
    return () => {
      inputListeners.delete(listener)
    }
  },
  setRevision: (revision: ShortcutRevision) => {
    acceptedRevision = revision
  },
  closeWindow: (revision: ShortcutRevision) =>
    ipcRenderer.invoke('tzs:window-close', revision) as Promise<void>,
}

const shortcuts: DesktopShortcutsApi = {
  get: (definitions) => ipcRenderer.invoke('tzs:shortcuts-get', definitions) as ReturnType<DesktopShortcutsApi['get']>,
  edit: (edit, revision) => ipcRenderer.invoke('tzs:shortcuts-edit', edit, revision) as ReturnType<DesktopShortcutsApi['edit']>,
  subscribe: (listener) => {
    const wrapped = (_event: unknown, snapshot: Parameters<typeof listener>[0]): void => {
      listener(snapshot)
    }
    ipcRenderer.on('tzs:shortcuts-changed', wrapped)
    return () => {
      ipcRenderer.off('tzs:shortcuts-changed', wrapped)
    }
  },
  recording: (active: boolean) => ipcRenderer.invoke('tzs:shortcuts-recording', active) as Promise<void>,
}

if (window.location.protocol === 'data:') {
  document.addEventListener('click', (event) => {
    if (!(event.target instanceof HTMLButtonElement)) return
    const button = event.target
    const action = button.dataset['recoveryAction']
    if (action === undefined || button.disabled) return
    const status = document.getElementById('recovery-status')
    button.disabled = true
    if (status !== null) status.textContent = action === 'retry-host' ? '正在启动 Host / Starting Host…' : ''
    void ipcRenderer.invoke('tzs:recovery-action', action).then(() => {
      if (action !== 'retry-host') button.disabled = false
    }, () => {
      button.disabled = false
      if (status !== null) status.textContent = '操作未完成 / Recovery action failed'
    })
  })
} else {
  contextBridge.exposeInMainWorld('tzsShell', bridge)
  contextBridge.exposeInMainWorld('dshDesktop', { protocolVersion: 1, keyboard, shortcuts })
}
