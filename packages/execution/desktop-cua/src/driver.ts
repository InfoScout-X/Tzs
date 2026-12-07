// 复用形态: F5 | 来源: Orchestration-Engineering/openai-agents-js-main/packages/agents-core/src/computer.ts:14-42
import type { DesktopCuaTarget } from '@tzs/contracts'
import type { Bounds, Display, Point } from './dpi.ts'

export interface DesktopWindow extends DesktopCuaTarget {
  readonly processId: number
  /** Trusted observation from the native driver, never supplied by a tool caller. */
  readonly executablePath?: string
  readonly windowBounds: Bounds
}

export interface DriverControl {
  readonly id: string
  readonly automationId: string
  readonly controlType: string
  readonly isPassword: boolean
  readonly isEnabled: boolean
}

export interface DriverNode extends DriverControl {
  readonly name: string
  readonly bounds: Bounds | null
  readonly children: readonly DriverNode[]
}

export interface LocatedControl extends DriverControl {
  readonly windowHandle: string
}

export interface DesktopObservation {
  readonly window: DesktopWindow
  readonly displays: readonly Display[]
  readonly foregroundHandle: string | null
  readonly secureDesktop: boolean
  readonly focused: LocatedControl | null
  readonly hit: LocatedControl | null
  readonly tree: DriverNode
  readonly truncated?: boolean
}

export type DriverAction =
  | { readonly kind: 'click'; readonly point: Point; readonly element?: DriverControl }
  | { readonly kind: 'typeText'; readonly text: string; readonly element?: DriverControl }
  | { readonly kind: 'pressKey'; readonly key: string; readonly element?: DriverControl }

export interface DesktopScreenshot {
  readonly pngBase64: string
  readonly bounds: Bounds
}

export interface DesktopUiaDriver {
  /** Trusted, bounded OS inventory for the controller's policy filter. */
  listWindows?(signal: AbortSignal): Promise<readonly DesktopWindow[]>
  observe(target: DesktopCuaTarget, signal: AbortSignal, point?: Point): Promise<DesktopObservation>
  screenshot(window: DesktopWindow, signal: AbortSignal): Promise<DesktopScreenshot>
  perform(window: DesktopWindow, action: DriverAction, signal: AbortSignal): Promise<void>
}
