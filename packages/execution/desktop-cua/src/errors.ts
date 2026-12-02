// 复用形态: F2 | 来源: packages/platform/error/src/index.ts:13
import { V03_ERROR_CODES, type DesktopCuaGuardDecision } from '@tzs/contracts'
import { TzsError } from '@tzs/error'

export type GuardDenial = Extract<DesktopCuaGuardDecision, { decision: 'deny' }>['reason']
export type DesktopCuaErrorReason = GuardDenial | 'tainted-context' | 'driver-unavailable'

const messages: Record<DesktopCuaErrorReason, string> = {
  'not-armed': 'Desktop emergency stop is not armed',
  killed: 'Desktop automation was stopped',
  'target-denied': 'The desktop target could not be authorized',
  'password-control': 'The desktop control is protected',
  'secure-desktop': 'The desktop is locked or secure',
  'rate-limited': 'The desktop action budget was exceeded',
  'tainted-context': 'Desktop action requires human approval',
  'driver-unavailable': 'The desktop driver is unavailable',
}

export class DesktopCuaError extends TzsError {
  override readonly code = V03_ERROR_CODES.E31

  readonly reason: DesktopCuaErrorReason

  constructor(reason: DesktopCuaErrorReason) {
    const normalized = Object.hasOwn(messages, reason) ? reason : 'driver-unavailable'
    super(messages[normalized], V03_ERROR_CODES.E31)
    this.reason = normalized
  }
}

export function safeError(error: unknown, signal?: AbortSignal): DesktopCuaError {
  if (signal?.aborted) return new DesktopCuaError('killed')
  return new DesktopCuaError(error instanceof DesktopCuaError ? error.reason : 'driver-unavailable')
}
