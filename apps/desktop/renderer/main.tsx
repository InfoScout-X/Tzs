/**
 * Browser / Electron Renderer entry mounting {@link DesktopApp} against the single Host
 * connection coordinates supplied by `window.tzsShell` (or URL query in local dev mode).
 * @module @tzs/desktop/renderer/main
 */

import { useEffect, useState, type ReactElement } from 'react'
import { createRoot } from 'react-dom/client'
import { DesktopApp } from '../src/app.tsx'
import { isLoopbackHostOrigin, type HostConnection, type ShellIpcBridge } from '../src/windows.ts'

declare global {
  interface Window {
    readonly tzsShell?: ShellIpcBridge
  }
}

function readDevFallbackConnection(): HostConnection | undefined {
  const params = new URLSearchParams(window.location.search)
  const origin = params.get('origin')
  const token = params.get('token')
  if (origin === null || token === null || !isLoopbackHostOrigin(origin) || token.trim() === '') {
    return undefined
  }
  return { origin, token }
}

function DesktopRoot(): ReactElement {
  const shellBridge = window.tzsShell
  const [connection, setConnection] = useState<HostConnection | undefined>(() =>
    shellBridge === undefined ? readDevFallbackConnection() : undefined,
  )
  const [bootError, setBootError] = useState<string | undefined>(undefined)

  useEffect(() => {
    if (shellBridge === undefined) {
      if (readDevFallbackConnection() === undefined) {
        setBootError('Missing Electron Shell bridge or loopback host connection parameters.')
      }
      return
    }
    let mounted = true
    void shellBridge
      .getHostConnection()
      .then((conn) => {
        if (mounted) setConnection(conn)
      })
      .catch((err) => {
        if (mounted) setBootError(err instanceof Error ? err.message : String(err))
      })
    const unsubscribe = shellBridge.onHostChanged((nextConn) => {
      if (mounted) setConnection(nextConn)
    })
    return () => {
      mounted = false
      unsubscribe()
    }
  }, [shellBridge])

  if (bootError !== undefined) {
    return (
      <div className="tzs-boot-screen">
        <div className="tzs-boot-brand">
          <img className="tzs-brand-avatar" src="./assets/tzs-logo.png" alt="Tzs" width={40} height={40} />
          <h1>Tzs</h1>
        </div>
        <p className="tzs-event-error">{bootError}</p>
      </div>
    )
  }

  if (connection === undefined) {
    return (
      <div className="tzs-boot-screen">
        <div className="tzs-boot-brand">
          <img className="tzs-brand-avatar" src="./assets/tzs-logo.png" alt="Tzs" width={40} height={40} />
          <h1>Tzs</h1>
        </div>
        <p className="tzs-boot-hint">正在连接本地主机...</p>
      </div>
    )
  }

  return (
    <DesktopApp
      origin={connection.origin}
      token={connection.token}
      logoSrc="./assets/tzs-logo.png"
      {...(shellBridge?.pickDirectory === undefined ? {} : { pickDirectory: () => shellBridge.pickDirectory!() })}
      {...(shellBridge?.openExternal === undefined
        ? {}
        : { openExternal: (url: string) => shellBridge.openExternal!(url) })}
      {...(shellBridge?.setTitleBarTheme === undefined
        ? {}
        : { setTitleBarTheme: (dark: boolean) => shellBridge.setTitleBarTheme!(dark) })}
    />
  )
}

const container = document.getElementById('root')
if (container !== null) {
  createRoot(container).render(<DesktopRoot />)
}
