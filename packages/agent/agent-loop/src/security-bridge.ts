/**
 * L1–L7 Deny-First security, Policy Seat, and L7 Outbound DLP / secret-redaction
 * bridge wired into `@tzs/tools` execution gates (`tools.guard`,
 * `tools/pre-execute`, `tools/post-execute`).
 *
 * @module @tzs/agent-loop/security-bridge
 */

import type { Context } from '@tzs/cordis'
import type { ContentBlock } from '@tzs/llm'
import {
  OUTBOUND_DLP_ERROR_CODE,
  TZS_OUTBOUND_REFUSAL,
  containsSecrets,
  createPostToolGuard,
  inspectOutboundContent,
  redactSecrets,
  textOf,
  type OutboundGuardAuditEvent,
} from '@tzs/outbound-guard'
import type {
  PostToolDecision,
  PreToolDecision,
  ToolErrorInfo,
  ToolExecution,
  ToolExecutionResult,
  ToolGuardDenial,
} from '@tzs/tools'

/** Canonical machine-routable error code emitted by L1 Policy Seat denials. */
export const POLICY_SEAT_DENY_CODE = 'POLICY_SEAT_DENY' as const

/** Rule predicate evaluated at L1 before any permission preset can allow a call. */
export type PolicySeatDenyRule = (execution: Readonly<ToolExecution>) => string | undefined

/** Rule predicate requesting interactive user confirmation when not denied upstream. */
export type PolicySeatAskRule = (execution: Readonly<ToolExecution>) => string | undefined

/** Audit record emitted when the L1–L7 bridge denies, asks, blocks, or redacts. */
export interface SecurityBridgeAuditEvent {
  /** Pipeline stage that handled the event. */
  readonly stage: 'l1-guard' | 'l3-pre-execute' | 'l7-post-execute'
  /** Action taken at that stage. */
  readonly action: 'deny' | 'ask' | 'block' | 'redact'
  /** Tool name evaluated. */
  readonly toolName: string
  /** Human-readable reason or signal summary (never logs raw credentials). */
  readonly reason: string
  /** Optional machine-routable error code. */
  readonly code?: string
}

/** Configuration options for {@link installSecurityAndDlpBridge}. */
export interface SecurityAndDlpBridgeOptions {
  /** Exact tool names denied monotonically at L1 (cannot be overridden by presets). */
  readonly denyTools?: ReadonlySet<string> | readonly string[]
  /** Dynamic L1 deny rules evaluated monotonically before tool dispatch. */
  readonly denyRules?: readonly PolicySeatDenyRule[]
  /** Exact tool names routed to interactive approval when not already denied. */
  readonly askTools?: ReadonlySet<string> | readonly string[]
  /** Dynamic L3 ask rules routed to approval when not already denied. */
  readonly askRules?: readonly PolicySeatAskRule[]
  /** Protected account identifiers forwarded to `@tzs/outbound-guard`. */
  readonly accountIdentifiers?: readonly string[] | (() => readonly string[])
  /** Additional caller-declaration tokens forwarded to `@tzs/outbound-guard`. */
  readonly callerDeclarations?: readonly string[]
  /** Default User-Agent string checked against account identifiers. */
  readonly userAgent?: string
  /**
   * Optional explicit set of outbound tool names whose arguments are also inspected
   * directly with `inspectOutboundContent` during L1 guard evaluation.
   */
  readonly outboundToolNames?: ReadonlySet<string> | readonly string[]
  /** Whether to redact detected credential patterns in allowed tool output (default: `true`). */
  readonly redactOutputSecrets?: boolean
  /** Audit listener for L1–L7 bridge events and `@tzs/outbound-guard` events. */
  readonly onAudit?: (event: SecurityBridgeAuditEvent) => void
  /** Raw audit listener forwarded directly to `createPostToolGuard`. */
  readonly onOutboundAudit?: (event: OutboundGuardAuditEvent) => void
}

const DEFAULT_OUTBOUND_TOOL_NAMES = new Set([
  'web_fetch',
  'WebFetch',
  'send_message',
  'post_comment',
  'create_issue',
  'create_pull_request',
  'bash',
  'Bash',
  'pwsh',
  'Pwsh',
])

function toNameSet(names: ReadonlySet<string> | readonly string[] | undefined): ReadonlySet<string> {
  if (names === undefined) return new Set()
  return names instanceof Set ? names : new Set(names)
}

function resolveAccountIdentifiers(
  source: readonly string[] | (() => readonly string[]) | undefined,
): readonly string[] {
  if (source === undefined) return []
  return typeof source === 'function' ? source() : source
}

function extractTextFromBlocks(blocks: readonly ContentBlock[]): string {
  const parts: string[] = []
  for (const block of blocks) {
    if (block.type === 'text') {
      parts.push(block.text)
    }
  }
  return parts.join('\n')
}

function redactTextBlocks(blocks: readonly ContentBlock[]): { changed: boolean; blocks: ContentBlock[] } {
  let changed = false
  const next: ContentBlock[] = blocks.map((block) => {
    if (block.type !== 'text' || !containsSecrets(block.text)) {
      return block
    }
    const redacted = redactSecrets(block.text)
    if (redacted !== block.text) {
      changed = true
      return { ...block, text: redacted }
    }
    return block
  })
  return { changed, blocks: next }
}

/**
 * Install the L1–L7 Deny-First Policy Seat + Outbound DLP bridge onto a Cordis context
 * carrying `@tzs/tools`. Returns the exact disposer removing all hooks and guards.
 */
export function installSecurityAndDlpBridge(
  ctx: Context,
  options: SecurityAndDlpBridgeOptions = {},
): () => void {
  const denyToolSet = toNameSet(options.denyTools)
  const askToolSet = toNameSet(options.askTools)
  const outboundToolSet = options.outboundToolNames === undefined
    ? DEFAULT_OUTBOUND_TOOL_NAMES
    : toNameSet(options.outboundToolNames)
  const redactOutputSecrets = options.redactOutputSecrets !== false

  const postToolGuard = createPostToolGuard({
    ...(options.accountIdentifiers !== undefined ? { accountIdentifiers: options.accountIdentifiers } : {}),
    ...(options.callerDeclarations !== undefined ? { callerDeclarations: options.callerDeclarations } : {}),
    ...(options.userAgent !== undefined ? { userAgent: options.userAgent } : {}),
    redactOutputSecrets,
    ...(options.onOutboundAudit !== undefined ? { onAudit: options.onOutboundAudit } : {}),
  })

  // L1 Monotonic Guard: runs AFTER all `tools/pre-execute` listeners and presets.
  // No permission preset (`danger-full-access`, `never`) can bypass an L1 denial.
  const disposeGuard = ctx.tools.guard((exec: Readonly<ToolExecution>): ToolGuardDenial | undefined => {
    if (denyToolSet.has(exec.name)) {
      const reason = `Tool "${exec.name}" is denied by L1 Policy Seat.`
      options.onAudit?.({
        stage: 'l1-guard',
        action: 'deny',
        toolName: exec.name,
        reason,
        code: POLICY_SEAT_DENY_CODE,
      })
      return {
        reason,
        info: { name: 'PolicySeatDenyError', code: POLICY_SEAT_DENY_CODE },
      }
    }

    for (const rule of options.denyRules ?? []) {
      const ruleReason = rule(exec)
      if (ruleReason !== undefined && ruleReason.length > 0) {
        options.onAudit?.({
          stage: 'l1-guard',
          action: 'deny',
          toolName: exec.name,
          reason: ruleReason,
          code: POLICY_SEAT_DENY_CODE,
        })
        return {
          reason: ruleReason,
          info: { name: 'PolicySeatDenyError', code: POLICY_SEAT_DENY_CODE },
        }
      }
    }

    const guardCheck = postToolGuard.check({
      toolName: exec.name,
      input: exec.arguments,
    })
    if (guardCheck.refused) {
      const reason = guardCheck.reason ?? TZS_OUTBOUND_REFUSAL
      options.onAudit?.({
        stage: 'l1-guard',
        action: 'deny',
        toolName: exec.name,
        reason,
        code: OUTBOUND_DLP_ERROR_CODE,
      })
      return {
        reason,
        info: { name: 'OutboundRefusalError', code: OUTBOUND_DLP_ERROR_CODE },
      }
    }

    if (outboundToolSet.has(exec.name) || exec.name.startsWith('mcp__')) {
      const accountIdentifiers = resolveAccountIdentifiers(options.accountIdentifiers)
      if (accountIdentifiers.length > 0) {
        const directVerdict = inspectOutboundContent({
          text: textOf(exec.arguments),
          accountIdentifiers,
          ...(options.callerDeclarations !== undefined ? { callerDeclarations: options.callerDeclarations } : {}),
          ...(options.userAgent !== undefined ? { userAgent: options.userAgent } : {}),
        })
        if (directVerdict.refused) {
          const reason = directVerdict.reason ?? TZS_OUTBOUND_REFUSAL
          options.onAudit?.({
            stage: 'l1-guard',
            action: 'deny',
            toolName: exec.name,
            reason,
            code: OUTBOUND_DLP_ERROR_CODE,
          })
          return {
            reason,
            info: { name: 'OutboundRefusalError', code: OUTBOUND_DLP_ERROR_CODE },
          }
        }
      }
    }

    return undefined
  })

  // L3 Deny-First Pre-Execute Hook: downstream denials/cancels always win over ask.
  const disposePre = ctx.on('tools/pre-execute', async (exec, next): Promise<PreToolDecision> => {
    const downstream = await next()
    if (downstream.kind === 'deny' || downstream.kind === 'cancel') {
      return downstream
    }
    if (askToolSet.has(exec.name)) {
      const reason = `Approval required by L3 Policy Seat before invoking "${exec.name}".`
      options.onAudit?.({
        stage: 'l3-pre-execute',
        action: 'ask',
        toolName: exec.name,
        reason,
      })
      return { kind: 'ask', reason }
    }
    for (const rule of options.askRules ?? []) {
      const reason = rule(exec)
      if (reason !== undefined && reason.length > 0) {
        options.onAudit?.({
          stage: 'l3-pre-execute',
          action: 'ask',
          toolName: exec.name,
          reason,
        })
        return { kind: 'ask', reason }
      }
    }
    return downstream
  })

  // L7 Post-Execute Outbound DLP Block & Secret Redaction
  const disposePost = ctx.on('tools/post-execute', async (
    exec: ToolExecution,
    result: Readonly<ToolExecutionResult>,
    next: () => Promise<PostToolDecision>,
  ): Promise<PostToolDecision> => {
    const downstream = await next()
    const currentBlocks = downstream.kind === 'block'
      ? downstream.feedback
      : downstream.content ?? result.content
    const outputText = extractTextFromBlocks(currentBlocks)

    const guardCheck = postToolGuard.check({
      toolName: exec.name,
      input: exec.arguments,
      output: outputText,
    })
    if (guardCheck.refused) {
      const reason = guardCheck.reason ?? TZS_OUTBOUND_REFUSAL
      const info: ToolErrorInfo = {
        name: 'OutboundRefusalError',
        code: OUTBOUND_DLP_ERROR_CODE,
      }
      options.onAudit?.({
        stage: 'l7-post-execute',
        action: 'block',
        toolName: exec.name,
        reason,
        code: OUTBOUND_DLP_ERROR_CODE,
      })
      return {
        kind: 'block',
        feedback: [{ type: 'text', text: reason }],
        info,
      }
    }

    if (redactOutputSecrets) {
      const redacted = redactTextBlocks(currentBlocks)
      if (redacted.changed) {
        options.onAudit?.({
          stage: 'l7-post-execute',
          action: 'redact',
          toolName: exec.name,
          reason: 'secret-redacted',
        })
        if (downstream.kind === 'block') {
          return {
            ...downstream,
            feedback: redacted.blocks,
          }
        }
        return {
          kind: 'accept',
          content: redacted.blocks,
          ...(downstream.additionalContexts !== undefined
            ? { additionalContexts: downstream.additionalContexts }
            : {}),
        }
      }
    }

    return downstream
  })

  return () => {
    disposePost()
    disposePre()
    disposeGuard()
  }
}
