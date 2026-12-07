// reuse-exempt: 确定性无头驱动用于模拟目标切换、焦点、受保护控件和急停。
import { setTimeout } from 'node:timers/promises'
import type { DesktopCuaTarget } from '@tzs/contracts'
import { contains, type Display, type Point } from './dpi.ts'
import type { DesktopObservation, DesktopScreenshot, DesktopUiaDriver, DesktopWindow, DriverAction, DriverNode, LocatedControl } from './driver.ts'
import { DesktopCuaError } from './errors.ts'
import { checkAction, handle, sameTarget, sameWindow } from './policy.ts'

export interface MockDesktopWindow {
  readonly window: DesktopWindow
  readonly tree: DriverNode
  readonly focusedId?: string
}

export interface MockDesktopOptions {
  readonly windows: readonly MockDesktopWindow[]
  readonly displays: readonly Display[]
  readonly foregroundHandle?: string
  readonly secureDesktop?: boolean
  readonly actionDelayMs?: number
}

const pixel = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aKVoAAAAASUVORK5CYII='

function find(node: DriverNode, match: (candidate: DriverNode) => boolean): DriverNode | undefined {
  if (match(node)) return node
  for (const child of node.children) {
    const found = find(child, match)
    if (found !== undefined) return found
  }
  return undefined
}

function hit(node: DriverNode, point: Point): DriverNode | undefined {
  if (node.bounds === null || !contains(node.bounds, point)) return undefined
  if (node.isPassword) return node
  for (const child of [...node.children].reverse()) {
    const found = hit(child, point)
    if (found !== undefined) return found
  }
  return node
}

function located(node: DriverNode | undefined, windowHandle: string | null): LocatedControl | null {
  if (node === undefined || windowHandle === null) return null
  const { id, automationId, controlType, isEnabled, isPassword } = node
  return { id, automationId, controlType, isEnabled, isPassword, windowHandle }
}

export class MockDesktopUiaDriver implements DesktopUiaDriver {
  windows: readonly MockDesktopWindow[]
  displays: readonly Display[]
  foregroundHandle: string | null
  secureDesktop: boolean
  actionDelayMs: number
  started = 0
  readonly actions: { readonly windowHandle: string; readonly action: DriverAction }[] = []

  constructor(options: MockDesktopOptions) {
    this.windows = options.windows
    this.displays = options.displays
    this.foregroundHandle = options.foregroundHandle ?? options.windows[0]?.window.windowHandle ?? null
    this.secureDesktop = options.secureDesktop ?? false
    this.actionDelayMs = options.actionDelayMs ?? 0
  }

  listWindows(signal: AbortSignal): Promise<readonly DesktopWindow[]> {
    if (signal.aborted) return Promise.reject(new DesktopCuaError('killed'))
    if (this.secureDesktop) return Promise.reject(new DesktopCuaError('secure-desktop'))
    return Promise.resolve(this.windows.map(({ window }) => window))
  }

  async observe(target: DesktopCuaTarget, signal: AbortSignal, point?: Point): Promise<DesktopObservation> {
    if (signal.aborted) throw new DesktopCuaError('killed')
    if (this.secureDesktop) throw new DesktopCuaError('secure-desktop')
    const selected = this.windows.find(candidate => sameTarget(candidate.window, target))
    if (selected === undefined) throw new DesktopCuaError('target-denied')
    const foreground = this.windows.find(candidate => handle(candidate.window.windowHandle) === handle(this.foregroundHandle ?? ''))
    const focused = foreground === undefined ? undefined : find(foreground.tree, node => node.id === foreground.focusedId)
    const ordered = foreground === undefined ? [...this.windows] : [foreground, ...this.windows.filter(window => window !== foreground)]
    let hitControl: LocatedControl | null = null
    if (point !== undefined) for (const window of ordered) {
      const found = hit(window.tree, point)
      if (found !== undefined) {
        hitControl = located(found, window.window.windowHandle)
        break
      }
    }
    return {
      window: selected.window, displays: this.displays, foregroundHandle: this.foregroundHandle,
      secureDesktop: this.secureDesktop, tree: selected.tree,
      focused: located(focused ?? foreground?.tree, this.foregroundHandle), hit: hitControl,
    }
  }

  async screenshot(window: DesktopWindow, signal: AbortSignal): Promise<DesktopScreenshot> {
    const state = await this.observe(window, signal)
    if (!sameWindow(state.window, window) || handle(state.foregroundHandle ?? '') !== handle(window.windowHandle)) {
      throw new DesktopCuaError('target-denied')
    }
    if (find(state.tree, node => node.isPassword) !== undefined) throw new DesktopCuaError('password-control')
    return { pngBase64: pixel, bounds: { ...state.window.windowBounds } }
  }

  async perform(window: DesktopWindow, action: DriverAction, signal: AbortSignal): Promise<void> {
    this.started++
    if (this.actionDelayMs > 0) {
      await setTimeout(this.actionDelayMs, undefined, { signal }).catch(() => { throw new DesktopCuaError('killed') })
    }
    const state = await this.observe(window, signal, action.kind === 'click' ? action.point : undefined)
    if (!sameWindow(state.window, window)) throw new DesktopCuaError('target-denied')
    checkAction(state, action)
    if (action.element !== undefined) {
      const live = find(state.tree, node => node.id === action.element?.id)
      if (live?.isPassword) throw new DesktopCuaError('password-control')
      if (live?.isEnabled !== true) throw new DesktopCuaError('target-denied')
    }
    this.actions.push({ windowHandle: window.windowHandle, action })
  }
}
