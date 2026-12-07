// reuse-exempt: S33 的窗口白名单与前台、命中控件一致性校验为本切片独立策略。
import { win32 } from 'node:path'
import type { DesktopCuaTarget } from '@tzs/contracts'
import { contains } from './dpi.ts'
import type { DesktopObservation, DesktopWindow, DriverAction, DriverControl } from './driver.ts'
import { DesktopCuaError } from './errors.ts'

export type DesktopAllowRule = Partial<Pick<DesktopCuaTarget, 'windowHandle' | 'processName' | 'windowTitle'>>
  & { readonly executablePath?: string }

export function canonicalCuaExecutablePath(value: string): string | undefined {
  if (!/^[a-z]:[\\/][^\x00-\x1f\x7f:*?"<>|]+\.exe$/i.test(value) || value.length > 1024) return undefined
  const components = value.slice(3).split(/[\\/]/)
  if (components.some(part => part === '' || part === '.' || part === '..' || /[ .]$/.test(part))) return undefined
  return win32.normalize(value).toLowerCase()
}

export function handle(value: string): string {
  value = value.replace(/^w-(?=\d+$)/i, '')
  if (/^(?:0x[0-9a-f]{1,16}|[1-9][0-9]{0,19})$/i.test(value)) {
    const number = BigInt(value)
    return number > 0n && number <= 0xffff_ffff_ffff_ffffn ? number.toString() : ''
  }
  return /^[a-z][a-z0-9-]{0,79}$/i.test(value) ? value.toLowerCase() : ''
}

export function processName(value: string): string {
  const name = value.trim().toLowerCase().replace(/\.exe$/, '')
  return /^(?=.*[\p{L}\p{N}])[\p{L}\p{N} ._-]{1,128}$/u.test(name) ? name : ''
}

function matchesExecutable(expected: string, observed: string | undefined): boolean {
  const path = canonicalCuaExecutablePath(expected)
  return path !== undefined && observed !== undefined && canonicalCuaExecutablePath(observed) === path
}

function title(value: string): string {
  return value.length <= 1024 && !/[\u0000-\u001f\u007f]/u.test(value) ? value.trim().toLowerCase() : ''
}

const secureProcesses = /^(?:consent|logonui|winlogon|lockapp|credentialuibroker|authui)$/i
const secureTitles = /\b(?:user account control|windows security|windows sign.in|system credentials|secure desktop|lock screen)\b|用户帐户控制|用户账户控制|Windows 安全中心|锁屏/i
const deniedProcesses = /^(?:1password(?:[- ._].*)?|bitwarden(?:[- ._].*)?|keepass(?:xc|x|2)?(?:[- ._].*)?|lastpass|dashlane|credentialui)$/i
const deniedTitles = /\b(?:1password|bitwarden|keepass(?:xc)?|internet banking|online banking|banking|credential manager|password manager)\b|网上银行|手机银行|银行登录|凭据管理器|密码管理器/i

export function checkTarget(target: DesktopCuaTarget, allow: readonly DesktopAllowRule[], observed?: DesktopWindow): void {
  const hwnd = handle(target.windowHandle)
  const process = processName(target.processName)
  const name = title(target.windowTitle)
  if (secureProcesses.test(process) || secureTitles.test(name)) throw new DesktopCuaError('secure-desktop')
  if (!hwnd || !process || !name || deniedProcesses.test(process) || deniedTitles.test(name)) {
    throw new DesktopCuaError('target-denied')
  }
  const permitted = allow.some(rule => {
    if (rule.windowHandle === undefined && rule.processName === undefined && rule.windowTitle === undefined) return false
    return (rule.windowHandle === undefined || handle(rule.windowHandle) === hwnd)
      && (rule.processName === undefined || processName(rule.processName) === process)
      && (rule.windowTitle === undefined || title(rule.windowTitle) === name)
      && (rule.executablePath === undefined || observed === undefined || matchesExecutable(rule.executablePath, observed.executablePath))
  })
  if (!permitted) throw new DesktopCuaError('target-denied')
}

export function sameTarget(a: DesktopCuaTarget, b: DesktopCuaTarget): boolean {
  return handle(a.windowHandle) !== '' && handle(a.windowHandle) === handle(b.windowHandle)
    && processName(a.processName) === processName(b.processName) && title(a.windowTitle) === title(b.windowTitle)
}

export function sameWindow(a: DesktopWindow, b: DesktopWindow): boolean {
  return sameTarget(a, b) && a.processId === b.processId && a.executablePath === b.executablePath && Number.isSafeInteger(a.processId) && a.processId > 0
}

export function sameControl(a: DriverControl, b: DriverControl): boolean {
  return a.id !== '' && a.id === b.id && a.automationId === b.automationId && a.controlType === b.controlType
}

export function checkAction(state: DesktopObservation, action: DriverAction): void {
  if (state.secureDesktop) throw new DesktopCuaError('secure-desktop')
  const hwnd = handle(state.window.windowHandle)
  if (handle(state.foregroundHandle ?? '') !== hwnd) throw new DesktopCuaError('target-denied')
  if (state.focused?.isPassword === true || action.element?.isPassword === true || state.hit?.isPassword === true) {
    throw new DesktopCuaError('password-control')
  }
  const control = action.kind === 'click' ? state.hit : state.focused
  if (control === null || handle(control.windowHandle) !== hwnd || control.isPassword !== false || control.isEnabled !== true) {
    throw new DesktopCuaError('target-denied')
  }
  if (action.kind === 'click' && !contains(state.window.windowBounds, action.point)) throw new DesktopCuaError('target-denied')
  if (action.element !== undefined && action.kind !== 'typeText' && !sameControl(control, action.element)) {
    throw new DesktopCuaError('target-denied')
  }
}

const virtualKeys: Readonly<Record<string, number>> = Object.freeze({
  backspace: 0x08, tab: 0x09, enter: 0x0d, escape: 0x1b, esc: 0x1b, space: 0x20, pageup: 0x21,
  pagedown: 0x22, end: 0x23, home: 0x24, arrowleft: 0x25, arrowup: 0x26, arrowright: 0x27,
  arrowdown: 0x28, delete: 0x2e,
})

export function virtualKey(key: string): number {
  const normalized = key.toLowerCase()
  const code = /^[a-z0-9]$/.test(normalized) ? normalized.toUpperCase().charCodeAt(0)
    : Object.hasOwn(virtualKeys, normalized) ? virtualKeys[normalized] : undefined
  if (code === undefined) throw new DesktopCuaError('target-denied')
  return code
}
