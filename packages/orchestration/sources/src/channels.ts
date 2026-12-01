/**
 * Multi-channel durable Outbox transport and minimal-attention filter (`§9.6`, `§10.7`, `§11.5`).
 *
 * Implements `@tzs/core`'s {@link OutboxTransport} by routing `'local'`, `'github'`, and
 * `'feishu'` messages to registered {@link ChannelSender} implementations, reconciling
 * `outcome_unknown` rows through the channel's reconciler, and enforcing the `§9.6`
 * minimal-attention policy via `@tzs/core`'s {@link noticeReason}.
 * @module @tzs/sources/channels
 */

import type { OutboxRecordValue } from '@tzs/contracts'
import {
  noticeReason,
  type NoticeInput,
  type NoticeReason,
  type OutboxReconcileResult,
  type OutboxSendResult,
  type OutboxTransport,
  type TicketStage,
} from '@tzs/core'
import type { Severity } from '@tzs/orchestration-store'

/** Outbound channel kinds supported by {@link ChannelOutboxTransport}. */
export type ChannelKind = 'local' | 'github' | 'feishu'

/** Receipt id recorded when a notification is intentionally silenced by `§9.6`. */
export const SUPPRESSED_NOTICE_RECEIPT = 'suppressed:minimal-attention'

/** Pluggable delivery and reconciliation handler for one channel kind (`§10.7`, `§11.5`). */
export interface ChannelSender {
  /** Deliver one outbound message to the backing channel. */
  send(row: OutboxRecordValue): Promise<OutboxSendResult>
  /** Reconcile an `outcome_unknown` message without blindly re-sending it. */
  reconcile?(row: OutboxRecordValue): Promise<OutboxReconcileResult>
}

/** Policy evaluation outcome for one outbox row under `§9.6`. */
export type ChannelNotificationDecision =
  | { readonly allow: true; readonly reason?: NoticeReason }
  | { readonly allow: false; readonly input: NoticeInput }

/** Configuration for {@link ChannelOutboxTransport}. */
export interface ChannelOutboxTransportOptions {
  /** Initial channel senders keyed by channel kind (`'local'`, `'github'`, `'feishu'`). */
  readonly senders?: Partial<Record<ChannelKind, ChannelSender>>
  /**
   * When `true` (default), notification payloads carrying attention metadata are filtered
   * through `@tzs/core`'s {@link noticeReason} (`§9.6`).
   */
  readonly enforceMinimalAttention?: boolean
  /** Optional observer invoked whenever a notification is silenced under `§9.6`. */
  readonly onSuppressed?: (row: OutboxRecordValue, input: NoticeInput) => void
}

const VALID_STAGES: readonly TicketStage['stage'][] = ['working', 'person', 'idle', 'ended']
const VALID_ACTIONS: readonly NonNullable<TicketStage['action']>[] = [
  'delivery',
  'answer',
  'review',
  'blocked',
  'failed',
  'queued',
]
const VALID_SEVERITIES: readonly Severity[] = ['info', 'warning', 'critical']

/**
 * Resolve the channel kind (`'local'`, `'github'`, or `'feishu'`) from an outbox channel key.
 *
 * Accepts either the bare source name (`'github'`) or a canonical thread key
 * (`'github:owner/repo#42'`, `'feishu:oc_1:om_1'`, `'local:demo'`).
 * @param channel - Outbox `channel` column value.
 * @returns The matched {@link ChannelKind}, or `undefined` if unrecognized.
 */
export function resolveChannelKind(channel: string): ChannelKind | undefined {
  const normalized = channel.trim().toLowerCase()
  if (normalized === 'local' || normalized.startsWith('local:')) return 'local'
  if (normalized === 'github' || normalized.startsWith('github:')) return 'github'
  if (normalized === 'feishu' || normalized.startsWith('feishu:')) return 'feishu'
  return undefined
}

/**
 * Extract `§9.6` {@link NoticeInput} metadata from an outbox payload, if present.
 *
 * Returns `undefined` for direct channel messages that do not carry notification policy
 * metadata (`notice`, `stage`, `severity`, or `kind: 'notification'`).
 * @param body - Structured outbox payload.
 * @returns Parsed {@link NoticeInput} for {@link noticeReason}, or `undefined`.
 */
export function extractNoticeInput(body: Readonly<Record<string, unknown>>): NoticeInput | undefined {
  const container = isRecord(body.notice) ? body.notice : body
  const stage = parseTicketStage(container.stage)
  const severity = parseSeverity(container.severity)
  const isExplicitNotification =
    isRecord(body.notice) || body.kind === 'notification' || body.notification === true

  if (stage === undefined && severity === undefined) {
    return isExplicitNotification ? { stage: { stage: 'idle' } } : undefined
  }
  const resolvedStage: TicketStage = stage ?? { stage: 'idle' }
  return severity === undefined ? { stage: resolvedStage } : { stage: resolvedStage, severity }
}

/**
 * Evaluate whether an outbox row is allowed to interrupt the person under `§9.6`.
 * @param row - Outbox record about to be dispatched.
 * @returns Delivery permission and the `@tzs/core` {@link NoticeReason} when applicable.
 */
export function evaluateOutboxNotification(row: OutboxRecordValue): ChannelNotificationDecision {
  const input = extractNoticeInput(row.body)
  if (input === undefined) return { allow: true }
  const reason = noticeReason(input)
  if (reason === undefined) return { allow: false, input }
  return { allow: true, reason }
}

/**
 * Outbox transport routing `'local'`, `'github'`, and `'feishu'` deliveries (`§9.6`, `§10.7`).
 */
export class ChannelOutboxTransport implements OutboxTransport {
  private readonly senders = new Map<ChannelKind, ChannelSender>()
  private readonly enforceMinimalAttention: boolean

  /**
   * @param options - Optional initial senders and minimal-attention filter settings.
   */
  constructor(private readonly options: ChannelOutboxTransportOptions = {}) {
    this.enforceMinimalAttention = options.enforceMinimalAttention ?? true
    if (options.senders !== undefined) {
      for (const kind of ['local', 'github', 'feishu'] as const) {
        const sender = options.senders[kind]
        if (sender !== undefined) {
          this.senders.set(kind, sender)
        }
      }
    }
  }

  /**
   * Register or replace the sender for a channel kind.
   * @param kind - Target channel kind (`'local'`, `'github'`, or `'feishu'`).
   * @param sender - Channel sender implementation.
   * @returns `this` for fluent setup.
   */
  register(kind: ChannelKind, sender: ChannelSender): this {
    this.senders.set(kind, sender)
    return this
  }

  /**
   * Remove the registered sender for a channel kind.
   * @param kind - Target channel kind.
   * @returns `true` if a sender was removed, `false` otherwise.
   */
  unregister(kind: ChannelKind): boolean {
    return this.senders.delete(kind)
  }

  /**
   * Check whether a sender is currently registered for `kind`.
   * @param kind - Channel kind to inspect.
   * @returns `true` when registered.
   */
  hasSender(kind: ChannelKind): boolean {
    return this.senders.has(kind)
  }

  /**
   * Route and deliver one outbox row, applying the `§9.6` minimal-attention filter first.
   *
   * Bound as an arrow property so callers detaching `transport.send` keep instance binding.
   * @param row - Claimed outbox record from `OutboxService`.
   * @returns Structured delivery outcome (`sent`, `outcome_unknown`, `unroutable`, or `failed`).
   */
  readonly send = async (row: OutboxRecordValue): Promise<OutboxSendResult> => {
    if (this.enforceMinimalAttention) {
      const decision = evaluateOutboxNotification(row)
      if (!decision.allow) {
        this.options.onSuppressed?.(row, decision.input)
        return { status: 'sent', externalId: SUPPRESSED_NOTICE_RECEIPT }
      }
    }

    const kind = resolveChannelKind(row.channel)
    if (kind === undefined) {
      return {
        status: 'unroutable',
        reason: `Unknown outbound channel "${row.channel}"`,
      }
    }

    const sender = this.senders.get(kind)
    if (sender === undefined) {
      return {
        status: 'unroutable',
        reason: `No channel sender is registered for "${kind}" (channel "${row.channel}")`,
      }
    }

    try {
      return await sender.send(row)
    } catch (error: unknown) {
      return {
        status: 'failed',
        reason: errorMessage(error),
      }
    }
  }

  /**
   * Reconcile an `outcome_unknown` outbox row via its channel sender's reconciler (`§10.7`, `§11.5`).
   *
   * Bound as an arrow property because `OutboxService.reconcileUnknown` detaches
   * `this.transport.reconcile` before invoking it. Returns `'dead'` rather than `'unsent'`
   * when no reconciler is registered so an uncertain outbound delivery is never blindly duplicated.
   * @param row - Outbox record stuck in `outcome_unknown`.
   * @returns `'sent'`, `'unsent'`, or `'dead'`.
   */
  readonly reconcile = async (row: OutboxRecordValue): Promise<OutboxReconcileResult> => {
    const kind = resolveChannelKind(row.channel)
    if (kind === undefined) return 'dead'
    const sender = this.senders.get(kind)
    if (sender?.reconcile === undefined) return 'dead'
    return sender.reconcile(row)
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseTicketStage(value: unknown): TicketStage | undefined {
  if (!isRecord(value)) return undefined
  const rawStage = value.stage
  if (typeof rawStage !== 'string' || !VALID_STAGES.includes(rawStage as TicketStage['stage'])) {
    return undefined
  }
  const stage = rawStage as TicketStage['stage']
  const rawAction = value.action
  if (
    typeof rawAction === 'string' &&
    VALID_ACTIONS.includes(rawAction as NonNullable<TicketStage['action']>)
  ) {
    return { stage, action: rawAction as NonNullable<TicketStage['action']> }
  }
  return { stage }
}

function parseSeverity(value: unknown): Severity | undefined {
  if (typeof value !== 'string') return undefined
  return VALID_SEVERITIES.includes(value as Severity) ? (value as Severity) : undefined
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
