import { expect, expectTypeOf, it } from 'vitest'
import {
  ERROR_CODES,
  ERROR_TABLE,
  PAGED_SESSION_BUDGET,
  V03_ERROR_CODES,
  type AutoloopCardKind,
  type PagedSessionBudget,
  type UpdateBootGuardPort,
  type UpdateSlotState,
} from '../src/index.ts'

it('registers the exact v0.3 specification codes independently of the management API', () => {
  expect(V03_ERROR_CODES).toEqual({
    E16: 'CHECKPOINT_DIRTY_CONFLICT',
    E17: 'CHECKPOINT_NOT_FOUND',
    E18: 'OS_SEAL_UNAVAILABLE',
    E19: 'OS_SEAL_DECRYPT_FAILED',
    E20: 'PROVIDER_ALL_EXHAUSTED',
    E21: 'PROVIDER_CAPABILITY_MISMATCH',
    E22: 'UPDATE_SIGNATURE_INVALID',
    E23: 'UPDATE_ROLLBACK_TRIGGERED',
    E24: 'AUTOLOOP_HOP_LIMIT_EXCEEDED',
    E25: 'FEISHU_AUTH_REQUIRED',
    E26: 'TAINT_POLICY_BLOCKED',
    E27: 'MEMORY_CONSOLIDATION_CONFLICT',
    E28: 'DOCTOR_REDACTION_BREACH',
    E29: 'BACKUP_IN_USE_OR_CORRUPT',
    E30: 'EVAL_REGRESSION_FAILED',
    E31: 'CUA_KILLED_OR_DENIED',
    E32: 'CORRUPT_SESSION_METADATA',
  })
  expect(Object.keys(ERROR_TABLE).toSorted()).toEqual([...ERROR_CODES].toSorted())
  const apiCodes = new Set<string>(ERROR_CODES)
  expect(Object.values(V03_ERROR_CODES).some(code => apiCodes.has(code))).toBe(false)
})

it('exports the exact paging limits in both the value and type contract', () => {
  expect(PAGED_SESSION_BUDGET).toEqual({
    maxResponseBytes: 524_288,
    maxMessageBytes: 131_072,
    maxTextBytes: 65_536,
    maxToolFieldBytes: 8_192,
    previewChars: 280,
  })
  expectTypeOf(PAGED_SESSION_BUDGET).toEqualTypeOf<PagedSessionBudget>()
})

it('uses the shared slot view for boot health', () => {
  expectTypeOf<UpdateBootGuardPort['readActiveSlotState']>().returns.toEqualTypeOf<Promise<UpdateSlotState>>()
})

it('preserves the automation channel card kinds', () => {
  expectTypeOf<AutoloopCardKind>().toEqualTypeOf<'ask' | 'notice'>()
})
