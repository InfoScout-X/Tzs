/**
 * Result constructors shared by the probe cluster.
 *
 * @module @tzs/doctor/checks/shared
 */

import type { DoctorCheckCategory, DoctorCheckResult } from '@tzs/contracts'

/** Build one check result, omitting `remediation` when the probe has no advice. */
export function checkResult(
  category: DoctorCheckCategory,
  id: string,
  status: DoctorCheckResult['status'],
  summary: string,
  remediation?: string,
): DoctorCheckResult {
  return remediation === undefined
    ? { id, category, status, summary }
    : { id, category, status, summary, remediation }
}

/** Render an unknown thrown value without leaking more than its message. */
export function describeError(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}`
  return typeof error === 'string' ? error : 'non-error thrown'
}
