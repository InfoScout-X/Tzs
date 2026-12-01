/**
 * Runtime guard factories attaching L7 outbound DLP and secret redaction to
 * tool pipelines (`PostTool`) and outbound message channels (`Outbox`).
 * @module @tzs/outbound-guard/guards
 */

import {
  inspectOutboundContent,
  textOf,
  type OutboundInspectInput,
  type OutboundInspectResult,
} from './dlp.ts'
import { redactSecrets, redactUnknown } from './redact.ts'
import {
  OUTBOUND_DLP_ERROR_CODE,
  OutboundRefusalError,
  TZS_OUTBOUND_REFUSAL,
} from './refusal.ts'

const WEB_FETCH_TOOL = 'WebFetch'
const EDIT_TOOL = 'Edit'

/**
 * Tools where only a single outgoing content field should be inspected for DLP.
 */
const OUTGOING_FIELDS: ReadonlyMap<string, string> = new Map([
  ['Write', 'content'],
  [EDIT_TOOL, 'new_string'],
  ['NotebookEdit', 'new_source'],
  [WEB_FETCH_TOOL, 'url'],
])

/**
 * Audit event emitted when a guard refuses or redacts content.
 */
export interface OutboundGuardAuditEvent {
  /** Guard attachment surface. */
  readonly surface: 'post-tool' | 'outbox'
  /** Action taken by the guard. */
  readonly action: 'refused' | 'redacted'
  /** Tool name (for `post-tool`) or channel name (for `outbox`). */
  readonly target: string
  /** Matched signal categories (empty for secret-redaction-only events). */
  readonly matchedSignals: readonly string[]
  /** Number of account identifiers matched (never logs raw secrets). */
  readonly matchedIdentifierCount: number
}

/**
 * Configuration for {@link createPostToolGuard}.
 */
export interface PostToolGuardOptions {
  /** Account identifiers (or lazy provider) protected against leakage. */
  readonly accountIdentifiers?: readonly string[] | (() => readonly string[])
  /** Additional caller-declaration phrases to detect. */
  readonly callerDeclarations?: readonly string[]
  /** Default User-Agent string associated with guarded tool calls. */
  readonly userAgent?: string
  /** Redact secrets from allowed tool outputs (default: `true`). */
  readonly redactOutputSecrets?: boolean
  /** Optional audit callback invoked on refusal or secret redaction. */
  readonly onAudit?: (event: OutboundGuardAuditEvent) => void
}

/**
 * Single tool invocation checked by a {@link PostToolGuard}.
 */
export interface PostToolGuardInput {
  /** Tool name (e.g. `Bash`, `WebFetch`, `Write`, `Edit`, `mcp__...`). */
  readonly toolName: string
  /** Tool call input arguments. */
  readonly input?: unknown
  /** Tool call result / output payload. */
  readonly output?: unknown
  /** Optional per-call User-Agent header override. */
  readonly userAgent?: string
}

/**
 * Result produced by {@link PostToolGuard.check}.
 */
export interface PostToolGuardResult {
  /** Policy decision (`'allow'` or `'deny'`). */
  readonly decision: 'allow' | 'deny'
  /** Convenience boolean equal to `decision === 'deny'`. */
  readonly refused: boolean
  /** Refusal message (`TZS_OUTBOUND_REFUSAL`) present when refused. */
  readonly reason?: string
  /** Machine-routable refusal code present when refused. */
  readonly code?: typeof OUTBOUND_DLP_ERROR_CODE
  /** Account identifiers matched when refused. */
  readonly matchedIdentifiers: readonly string[]
  /** Leakage signals matched when refused. */
  readonly matchedSignals: readonly string[]
  /** Whether any secret was redacted from `output`. */
  readonly redacted: boolean
  /** Sanitized tool output (present when `output` was provided and call was allowed). */
  readonly sanitizedOutput?: unknown
}

/**
 * Guard attached to a tool execution pipeline (`PostTool`).
 */
export interface PostToolGuard {
  /** Inspect a tool invocation and sanitize allowed outputs. */
  readonly check: (call: PostToolGuardInput) => PostToolGuardResult
}

/**
 * Configuration for {@link createOutboxDlpGuard}.
 */
export interface OutboxDlpGuardOptions {
  /** Account identifiers (or lazy provider) protected against leakage. */
  readonly accountIdentifiers?: readonly string[] | (() => readonly string[])
  /** Additional caller-declaration phrases to detect. */
  readonly callerDeclarations?: readonly string[]
  /** Default User-Agent string associated with outbound channel deliveries. */
  readonly userAgent?: string
  /** Redact secrets from allowed outbound text (default: `true`). */
  readonly redactSecrets?: boolean
  /** Throw {@link OutboundRefusalError} instead of returning a deny verdict (default: `false`). */
  readonly throwOnRefusal?: boolean
  /** Optional audit callback invoked on refusal or secret redaction. */
  readonly onAudit?: (event: OutboundGuardAuditEvent) => void
}

/**
 * Outbound message checked by an {@link OutboxDlpGuard}.
 */
export interface OutboxMessageInput {
  /** Target outbound channel identifier (e.g. `'github'`, `'feishu'`, `'local'`). */
  readonly channel: string
  /** Outbound message body text. */
  readonly text: string
  /** Optional structured message metadata checked for leakage. */
  readonly metadata?: Readonly<Record<string, unknown>>
  /** Optional per-message User-Agent header override. */
  readonly userAgent?: string
}

/**
 * Result produced by {@link OutboxDlpGuard.inspect}.
 */
export interface OutboxDlpGuardResult {
  /** Policy decision (`'allow'` or `'deny'`). */
  readonly decision: 'allow' | 'deny'
  /** Convenience boolean equal to `decision === 'deny'`. */
  readonly refused: boolean
  /** Refusal message (`TZS_OUTBOUND_REFUSAL`) present when refused. */
  readonly reason?: string
  /** Machine-routable refusal code present when refused. */
  readonly code?: typeof OUTBOUND_DLP_ERROR_CODE
  /** Account identifiers matched when refused. */
  readonly matchedIdentifiers: readonly string[]
  /** Leakage signals matched when refused. */
  readonly matchedSignals: readonly string[]
  /** Whether any secret was redacted from `text`. */
  readonly redacted: boolean
  /** Sanitized outbound text (empty string when refused). */
  readonly text: string
}

/**
 * Guard attached to an outbound message delivery channel (`Outbox`).
 */
export interface OutboxDlpGuard {
  /** Inspect an outbound message and return either a refusal or sanitized text. */
  readonly inspect: (message: OutboxMessageInput) => OutboxDlpGuardResult
}

function resolveIdentifiers(
  source: readonly string[] | (() => readonly string[]) | undefined,
): readonly string[] {
  if (source === undefined) {
    return []
  }
  return typeof source === 'function' ? source() : source
}

function readFieldText(input: unknown, field: string): string {
  if (typeof input !== 'object' || input === null) {
    return ''
  }
  const entry = Object.entries(input).find(([key]) => key === field)
  return entry === undefined ? '' : textOf(entry[1])
}

function buildInspectInput(
  text: string,
  accountIdentifiers: readonly string[],
  callerDeclarations: readonly string[] | undefined,
  userAgent: string | undefined,
  isUrl: boolean,
): OutboundInspectInput {
  return {
    text,
    accountIdentifiers,
    ...(callerDeclarations !== undefined ? { callerDeclarations } : {}),
    ...(userAgent !== undefined ? { userAgent } : {}),
    ...(isUrl ? { isUrl: true } : {}),
  }
}

function inspectToolPayload(
  call: PostToolGuardInput,
  accountIdentifiers: readonly string[],
  callerDeclarations: readonly string[] | undefined,
  userAgent: string | undefined,
): OutboundInspectResult {
  const field = OUTGOING_FIELDS.get(call.toolName)
  const inputText =
    field === undefined ? textOf(call.input) : readFieldText(call.input, field)

  const inputVerdict = inspectOutboundContent(
    buildInspectInput(
      inputText,
      accountIdentifiers,
      callerDeclarations,
      userAgent,
      call.toolName === WEB_FETCH_TOOL,
    ),
  )

  if (inputVerdict.refused) {
    // Preserve Edit carry-over exception: if `old_string` already held the same
    // account+identity pairing, the edit did not introduce new leakage.
    if (call.toolName === EDIT_TOOL) {
      const oldText = readFieldText(call.input, 'old_string')
      const oldVerdict = inspectOutboundContent(
        buildInspectInput(oldText, accountIdentifiers, callerDeclarations, userAgent, false),
      )
      if (!oldVerdict.refused) {
        return inputVerdict
      }
    } else {
      return inputVerdict
    }
  }

  if (call.output !== undefined) {
    const outputText = textOf(call.output)
    const outputVerdict = inspectOutboundContent(
      buildInspectInput(outputText, accountIdentifiers, callerDeclarations, userAgent, false),
    )
    if (outputVerdict.refused) {
      return outputVerdict
    }
  }

  return {
    decision: 'allow',
    refused: false,
    matchedIdentifiers: [],
    matchedSignals: [],
  }
}

/**
 * Create a PostTool L7 guard that enforces outbound DLP refusal rules on tool
 * inputs/outputs and redacts credentials from allowed outputs.
 *
 * @param options - Guard configuration.
 * @returns Reusable {@link PostToolGuard} instance.
 */
export function createPostToolGuard(
  options: PostToolGuardOptions = {},
): PostToolGuard {
  const shouldRedact = options.redactOutputSecrets !== false

  return {
    check(call: PostToolGuardInput): PostToolGuardResult {
      const accountIdentifiers = resolveIdentifiers(options.accountIdentifiers)
      const userAgent = call.userAgent ?? options.userAgent

      const verdict = inspectToolPayload(
        call,
        accountIdentifiers,
        options.callerDeclarations,
        userAgent,
      )

      if (verdict.refused) {
        options.onAudit?.({
          surface: 'post-tool',
          action: 'refused',
          target: call.toolName,
          matchedSignals: verdict.matchedSignals,
          matchedIdentifierCount: verdict.matchedIdentifiers.length,
        })
        return {
          decision: 'deny',
          refused: true,
          reason: TZS_OUTBOUND_REFUSAL,
          code: OUTBOUND_DLP_ERROR_CODE,
          matchedIdentifiers: verdict.matchedIdentifiers,
          matchedSignals: verdict.matchedSignals,
          redacted: false,
        }
      }

      if (call.output === undefined) {
        return {
          decision: 'allow',
          refused: false,
          matchedIdentifiers: [],
          matchedSignals: [],
          redacted: false,
        }
      }

      if (!shouldRedact) {
        return {
          decision: 'allow',
          refused: false,
          matchedIdentifiers: [],
          matchedSignals: [],
          redacted: false,
          sanitizedOutput: call.output,
        }
      }

      const sanitized = redactUnknown(call.output)
      if (sanitized.redacted) {
        options.onAudit?.({
          surface: 'post-tool',
          action: 'redacted',
          target: call.toolName,
          matchedSignals: ['secret-redacted'],
          matchedIdentifierCount: 0,
        })
      }

      return {
        decision: 'allow',
        refused: false,
        matchedIdentifiers: [],
        matchedSignals: [],
        redacted: sanitized.redacted,
        sanitizedOutput: sanitized.value,
      }
    },
  }
}

/**
 * Create an Outbox L7 DLP guard for outbound notification and messaging channels.
 *
 * @param options - Guard configuration.
 * @returns Reusable {@link OutboxDlpGuard} instance.
 */
export function createOutboxDlpGuard(
  options: OutboxDlpGuardOptions = {},
): OutboxDlpGuard {
  const shouldRedact = options.redactSecrets !== false
  const throwOnRefusal = options.throwOnRefusal === true

  return {
    inspect(message: OutboxMessageInput): OutboxDlpGuardResult {
      const accountIdentifiers = resolveIdentifiers(options.accountIdentifiers)
      const userAgent = message.userAgent ?? options.userAgent
      const combinedText =
        message.metadata === undefined
          ? message.text
          : `${message.text}\n${textOf(message.metadata)}`

      const verdict = inspectOutboundContent(
        buildInspectInput(
          combinedText,
          accountIdentifiers,
          options.callerDeclarations,
          userAgent,
          false,
        ),
      )

      if (verdict.refused) {
        options.onAudit?.({
          surface: 'outbox',
          action: 'refused',
          target: message.channel,
          matchedSignals: verdict.matchedSignals,
          matchedIdentifierCount: verdict.matchedIdentifiers.length,
        })

        if (throwOnRefusal) {
          throw new OutboundRefusalError(
            verdict.matchedIdentifiers,
            verdict.matchedSignals,
          )
        }

        return {
          decision: 'deny',
          refused: true,
          reason: TZS_OUTBOUND_REFUSAL,
          code: OUTBOUND_DLP_ERROR_CODE,
          matchedIdentifiers: verdict.matchedIdentifiers,
          matchedSignals: verdict.matchedSignals,
          redacted: false,
          text: '',
        }
      }

      const sanitizedText = shouldRedact ? redactSecrets(message.text) : message.text
      const redacted = sanitizedText !== message.text

      if (redacted) {
        options.onAudit?.({
          surface: 'outbox',
          action: 'redacted',
          target: message.channel,
          matchedSignals: ['secret-redacted'],
          matchedIdentifierCount: 0,
        })
      }

      return {
        decision: 'allow',
        refused: false,
        matchedIdentifiers: [],
        matchedSignals: [],
        redacted,
        text: sanitizedText,
      }
    },
  }
}
