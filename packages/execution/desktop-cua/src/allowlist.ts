// reuse-exempt: Shared strict validator for the Shell policy and the Host launch boundary.
import { canonicalCuaExecutablePath, handle, processName, type DesktopAllowRule } from './policy.ts'

function nonempty(value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '' || value.length > 1024 || /[\x00-\x1f\x7f*?]/.test(value)) {
    throw new Error('Invalid CUA allowlist field')
  }
  return value.trim()
}

export type ParsedDesktopAllowRule = DesktopAllowRule & { windowTitle: string; processName: string }

export function parseDesktopAllowlist(input: unknown): readonly ParsedDesktopAllowRule[] {
  if (!Array.isArray(input) || input.length < 1 || input.length > 64) throw new Error('Expected 1–64 CUA rules')
  return input.map((value: unknown) => {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid CUA rule')
    const rule = value as Record<string, unknown>
    if (Object.keys(rule).some(key => !['windowTitle', 'processName', 'executablePath', 'windowHandle'].includes(key))) {
      throw new Error('Unexpected CUA rule field')
    }
    const windowTitle = nonempty(rule['windowTitle'])
    const process = nonempty(rule['processName'])
    const hwnd = rule['windowHandle'] === undefined ? undefined : nonempty(rule['windowHandle'])
    const path = rule['executablePath'] === undefined ? undefined : nonempty(rule['executablePath'])
    if (!processName(process) || (hwnd !== undefined && !handle(hwnd))
      || (path !== undefined && canonicalCuaExecutablePath(path) === undefined)) throw new Error('Invalid CUA rule')
    return { windowTitle, processName: process, ...(hwnd === undefined ? {} : { windowHandle: hwnd }),
      ...(path === undefined ? {} : { executablePath: canonicalCuaExecutablePath(path) as string }) }
  })
}
