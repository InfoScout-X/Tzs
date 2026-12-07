// reuse-exempt: Windows PowerShell 启动与 JSON 协议是独立安全边界，参数只经 stdin。
import { win32 } from 'node:path'
import type { DesktopCuaTarget } from '@tzs/contracts'
import { calibrateDisplays, validBounds, type PhysicalDisplay, type Point } from './dpi.ts'
import type { DesktopObservation, DesktopScreenshot, DesktopUiaDriver, DesktopWindow, DriverAction } from './driver.ts'
import { DesktopCuaError, safeError } from './errors.ts'
import { handle, processName, virtualKey } from './policy.ts'
import { runDesktopProcess, type DesktopProcessRunner } from './process.ts'
import { win32Script } from './win32-script.ts'

export interface Win32UiaDriverOptions {
  readonly platform?: NodeJS.Platform
  readonly runner?: DesktopProcessRunner
}

interface NativeObservation extends Omit<DesktopObservation, 'displays'> {
  readonly displays: readonly PhysicalDisplay[]
}

interface NativeReply {
  readonly ok?: boolean
  readonly reason?: string
  readonly data?: unknown
}

export class Win32UiaDriver implements DesktopUiaDriver {
  readonly #platform: NodeJS.Platform
  readonly #run: DesktopProcessRunner

  constructor(options: Win32UiaDriverOptions = {}) {
    this.#platform = options.platform ?? process.platform
    this.#run = options.runner ?? runDesktopProcess
  }

  private async call(
    operation: 'observe' | 'perform' | 'screenshot' | 'list', target: DesktopCuaTarget | undefined, signal: AbortSignal,
    extra: Record<string, unknown> = {},
  ): Promise<unknown> {
    if (signal.aborted) throw new DesktopCuaError('killed')
    if (this.#platform !== 'win32') throw new DesktopCuaError('driver-unavailable')
    let nativeTarget
    if (target !== undefined) {
      const rawHandle = handle(target.windowHandle).replace(/^w-(?=\d+$)/, '')
      if (!/^[1-9]\d{0,18}$/.test(rawHandle) || BigInt(rawHandle) > 0x7fff_ffff_ffff_ffffn) {
        throw new DesktopCuaError('target-denied')
      }
      const processId = 'processId' in target ? target.processId : undefined
      const executablePath = 'executablePath' in target ? target.executablePath : undefined
      nativeTarget = { windowHandle: rawHandle, processName: processName(target.processName), windowTitle: target.windowTitle,
        processId, executablePath }
    }
    try {
      const executable = win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
      const request = {
        operation, ...extra,
        ...(nativeTarget === undefined ? {} : { target: nativeTarget }),
      }
      const response = await this.#run({
        executable, args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-Mta', '-Command', win32Script],
        input: JSON.stringify(request), signal,
      })
      if (signal.aborted) throw new DesktopCuaError('killed')
      if (response.status !== 0) throw new DesktopCuaError('driver-unavailable')
      const result = JSON.parse(response.output) as NativeReply
      if (result.ok === true) return result.data
      if (result.reason === 'secure-desktop' || result.reason === 'password-control' || result.reason === 'target-denied') {
        throw new DesktopCuaError(result.reason)
      }
      throw new DesktopCuaError('driver-unavailable')
    } catch (error) {
      throw safeError(error, signal)
    }
  }

  async listWindows(signal: AbortSignal): Promise<readonly DesktopWindow[]> {
    const result = await this.call('list', undefined, signal)
    if (!Array.isArray(result) || result.length > 256) throw new DesktopCuaError('driver-unavailable')
    return result as readonly DesktopWindow[]
  }

  async observe(target: DesktopCuaTarget, signal: AbortSignal, point?: Point): Promise<DesktopObservation> {
    if (point !== undefined && ![point.x, point.y].every(value =>
      Number.isInteger(value) && value >= -0x80000000 && value <= 0x7fffffff)) {
      throw new DesktopCuaError('target-denied')
    }
    const result = await this.call('observe', target, signal, { point }) as NativeObservation | undefined
    if (result === undefined || !Array.isArray(result.displays) || result.displays.length === 0
      || result.secureDesktop !== false || result.window === undefined || result.tree === undefined) {
      throw new DesktopCuaError('driver-unavailable')
    }
    return { ...result, displays: calibrateDisplays(result.displays) }
  }

  async screenshot(window: DesktopWindow, signal: AbortSignal): Promise<DesktopScreenshot> {
    const result = await this.call('screenshot', window, signal) as DesktopScreenshot | undefined
    if (result === undefined || typeof result.pngBase64 !== 'string' || !result.pngBase64.startsWith('iVBORw0KGgo')
      || result.bounds === undefined || !validBounds(result.bounds)) {
      throw new DesktopCuaError('driver-unavailable')
    }
    return result
  }

  async perform(window: DesktopWindow, action: DriverAction, signal: AbortSignal): Promise<void> {
    if (action.kind === 'click' && ![action.point.x, action.point.y].every(value =>
      Number.isInteger(value) && value >= -0x80000000 && value <= 0x7fffffff)) {
      throw new DesktopCuaError('target-denied')
    }
    await this.call('perform', window, signal, {
      action: action.kind === 'pressKey' ? { ...action, virtualKey: virtualKey(action.key) } : action,
    })
  }
}
