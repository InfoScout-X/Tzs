/**
 * Public exports of `@tzs/desktop` — Electron Shell window/residency abstraction and
 * React Renderer application composing `@tzs/panel` (`08 §3–§4`, `§11.6`).
 * @module @tzs/desktop
 */

export { DesktopApp, type DesktopAppProps, type DesktopRoute } from './app.tsx'
export {
  WindowRegistry,
  decideCloseAction,
  isLoopbackHostOrigin,
  type CloseActionDecision,
  type CloseActionInput,
  type HostConnection,
  type HostToShellMessage,
  type ShellIpcBridge,
  type ShellToHostMessage,
  type WindowDescriptor,
} from './windows.ts'
