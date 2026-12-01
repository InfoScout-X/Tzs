/**
 * `@tzs/outbound-guard` — L7 outbound DLP inspection, refusal rules, and
 * credential redaction bridge for tool pipelines and outbound channels.
 * @module @tzs/outbound-guard
 */

export {
  OUTBOUND_DLP_ERROR_CODE,
  OutboundRefusalError,
  TZS_OUTBOUND_REFUSAL,
} from './refusal.ts'

export {
  QUOTING,
  holdsAccountIdentifier,
  inspectOutboundContent,
  textOf,
  type OutboundInspectInput,
  type OutboundInspectResult,
} from './dlp.ts'

export {
  REDACTION_PLACEHOLDER,
  containsSecrets,
  redactSecrets,
  redactUnknown,
} from './redact.ts'

export {
  createOutboxDlpGuard,
  createPostToolGuard,
  type OutboxDlpGuard,
  type OutboxDlpGuardOptions,
  type OutboxDlpGuardResult,
  type OutboxMessageInput,
  type OutboundGuardAuditEvent,
  type PostToolGuard,
  type PostToolGuardInput,
  type PostToolGuardOptions,
  type PostToolGuardResult,
} from './guards.ts'
