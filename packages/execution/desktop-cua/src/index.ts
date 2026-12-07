/** The @tzs/desktop-cua Wave 1 entry point. */
export const VERSION = '0.0.0'

export type { DesktopCuaTarget, DesktopCuaAction, DesktopCuaGuardDecision } from '@tzs/contracts'
export { DesktopCuaController, type DesktopCuaControllerOptions, type DesktopCuaContext,
  type DesktopCuaCommand, type DesktopCuaResult, type DesktopCuaAuditEntry } from './controller.ts'
export { DesktopCuaError, type DesktopCuaErrorReason, type GuardDenial } from './errors.ts'
export { logicalToPhysical, physicalToLogical, calibrateDisplays, type Point, type Bounds, type Display, type PhysicalDisplay } from './dpi.ts'
export type { DesktopUiaDriver, DesktopWindow, DesktopObservation, DesktopScreenshot,
  DriverControl, DriverNode, DriverAction, LocatedControl } from './driver.ts'
export { type DesktopAllowRule } from './policy.ts'
export { parseDesktopAllowlist, type ParsedDesktopAllowRule } from './allowlist.ts'
export type { UiNode, DesktopSnapshot } from './snapshot.ts'
export { AgentDesktopCliDriver, selectDesktopUiaDriver, type AgentDesktopCliDriverOptions } from './cli.ts'
export { Win32UiaDriver, type Win32UiaDriverOptions } from './win32.ts'
export { MockDesktopUiaDriver, type MockDesktopOptions, type MockDesktopWindow } from './mock.ts'
export type { ProcessRequest, ProcessResponse, DesktopProcessRunner } from './process.ts'
export { CUA_TRACE_DIR_ENV, createCuaTrace, type CuaTraceSink } from './trace.ts'
