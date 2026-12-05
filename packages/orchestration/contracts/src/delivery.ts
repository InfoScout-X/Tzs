// 复用形态: F2 | 来源: packages/orchestration/contracts:src/records.ts:61
import { z } from 'zod'

/** One portable, workspace-relative path. The sandbox still resolves it before any I/O. */
export function deliveryPath(value: string): string | undefined {
  const path = value.replaceAll('\\', '/')
  if (
    path.length === 0 || path.length > 1024 || path !== path.trim() || path.includes(':')
    || [...path].some(character => character.charCodeAt(0) < 32)
    || path.split('/').some(segment => segment === '' || segment === '.' || segment === '..' || /[ .]$/u.test(segment))
  ) return undefined
  return path
}

const path = z.string().refine(value => deliveryPath(value) === value, 'Expected a workspace-relative file path')
const revision = z.number().int().positive()
const instant = z.iso.datetime()

const fileContract = z.strictObject({
  kind: z.literal('file'),
  path,
  expectedText: z.string().max(65_536).optional(),
})

export const DeliveryContract = z.strictObject({
  revision,
  checks: z.array(fileContract).min(1).max(32),
}).refine(contract => new Set(contract.checks.map(check => check.path.toLowerCase())).size === contract.checks.length)
export type DeliveryContract = z.infer<typeof DeliveryContract>

export const ToolReceipt = z.strictObject({
  receiptId: z.uuid(),
  ticketId: z.uuid(),
  assignmentId: z.uuid(),
  callId: z.string().min(1),
  toolName: z.string().min(1),
  status: z.enum(['succeeded', 'denied', 'failed', 'cancelled', 'unknown']),
  errorCode: z.string().min(1).optional(),
  policyId: z.string().min(1).optional(),
  ruleId: z.string().min(1).optional(),
  path: path.optional(),
  retryable: z.boolean(),
  durationMs: z.number().int().nonnegative(),
  at: instant,
}).refine(receipt =>
  receipt.status === 'denied'
    ? receipt.errorCode !== undefined && receipt.policyId !== undefined && receipt.ruleId !== undefined
    : receipt.policyId === undefined && receipt.ruleId === undefined
      && (receipt.status === 'succeeded') === (receipt.errorCode === undefined),
)
export type ToolReceipt = z.infer<typeof ToolReceipt>

const fileCheck = z.strictObject({
  kind: z.literal('file'),
  path,
  status: z.enum(['passed', 'failed']),
  errorCode: z.enum([
    'ARTIFACT_MISSING', 'ARTIFACT_NOT_FILE', 'ARTIFACT_UNREADABLE', 'ARTIFACT_WORKSPACE_UNBOUND',
    'ARTIFACT_CONTENT_MISMATCH', 'ARTIFACT_CHANGE_UNCONFIRMED',
  ]).optional(),
}).refine(check => (check.status === 'passed') === (check.errorCode === undefined))
export type DeliveryCheck = z.infer<typeof fileCheck>

export const DeliveryVerification = z.strictObject({
  status: z.enum(['passed', 'failed', 'not_applicable']),
  contractRevision: revision.optional(),
  checks: z.array(fileCheck).max(32),
  changedFiles: z.array(path),
  verifiedAt: instant,
  verifier: z.literal('host-sandbox-v1'),
}).refine(verification =>
  verification.status === 'not_applicable'
    ? verification.contractRevision === undefined && verification.checks.length === 0
    : verification.contractRevision !== undefined && verification.checks.length > 0
      && (verification.status === 'passed') === verification.checks.every(check => check.status === 'passed'),
)
export type DeliveryVerification = z.infer<typeof DeliveryVerification>

export const DeliveryReportPayload = z.strictObject({
  verification: DeliveryVerification,
  toolReceipts: z.array(ToolReceipt),
})
export type DeliveryReportPayload = z.infer<typeof DeliveryReportPayload>

