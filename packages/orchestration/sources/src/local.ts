/**
 * Local trigger source wrapping `EngineForSources.intake` (`§2.1 #10`, `§7.6`, `§8.1`).
 *
 * Keeps the single-writer boundary intact: the source never touches storage directly, derives
 * a deterministic `sha256(source:thread:externalId)` idempotency key when the caller omits
 * one (`§7.6`), and hands a complete `TriggerInput` + `CommandContext` to `EngineForSources`.
 * @module @tzs/sources/local
 */

import { createHash } from 'node:crypto'
import {
  ApiError,
  newId,
  triggerDedupeKey,
  utcNow,
  type ActorRef,
  type ChannelRef,
} from '@tzs/contracts'
import type {
  CommandContext,
  Disposition,
  EngineForSources,
  TriggerInput,
} from '@tzs/core'

/** Sender metadata optionally provided with a local trigger (`§8.1`). */
export interface LocalSender {
  /** Stable identifier of the person sending the local trigger. */
  readonly id: string
  /** Optional display name carried in trigger metadata. */
  readonly name?: string
}

/** Input accepted by {@link LocalSource.intake} (`§8.1`). */
export interface LocalTriggerParams {
  /** Thread identifier for grouping related local work. */
  readonly thread: string
  /** Caller-assigned message identifier, unique within `(local, thread)`. */
  readonly externalId: string
  /** Request text submitted by the person. */
  readonly text: string
  /** Optional sender identity; defaults to the source's default local actor. */
  readonly sender?: LocalSender
  /** Optional explicit idempotency key; derived via `§7.6` when omitted. */
  readonly idempotencyKey?: string
  /** Addressing strength; defaults to `'direct'` for local requests. */
  readonly addressed?: 'mention' | 'direct'
  /** Optional trace identifier propagated into audit events (`§7.6`). */
  readonly traceId?: string
  /** Optional command identifier; defaults to a generated UUID v4. */
  readonly commandId?: string
  /** Optional causation identifier; defaults to `commandId`. */
  readonly causationId?: string
  /** Optional ISO 8601 UTC arrival timestamp; defaults to the source clock. */
  readonly at?: string
  /** Optional BCP-47 language tag for the thread (`Line 8`). */
  readonly threadLanguage?: string
  /** Optional extra metadata merged into `TriggerInput.meta`. */
  readonly meta?: Readonly<Record<string, unknown>>
}

/** Configuration for {@link LocalSource}. */
export interface LocalSourceOptions {
  /** Wall clock in epoch milliseconds; injected so tests can pin timestamps. */
  readonly now?: () => number
  /** Fallback local actor identifier when `params.sender` is omitted. */
  readonly defaultActorId?: string
  /** Default addressing level for local requests; defaults to `'direct'`. */
  readonly defaultAddressed?: 'mention' | 'direct'
}

/**
 * Derive the deterministic `§7.6` idempotency key `sha256(source:thread:externalId)`.
 * @param source - Source kind (for example `'local'`, `'github'`, or `'feishu'`).
 * @param thread - Thread key on that source.
 * @param externalId - Source-assigned message identifier.
 * @returns Lowercase hexadecimal SHA-256 digest.
 */
export function deriveIdempotencyKey(source: string, thread: string, externalId: string): string {
  return createHash('sha256')
    .update(triggerDedupeKey(source, thread, externalId))
    .digest('hex')
}

/**
 * Local trigger source (`§2.1 #10`, `§8.1`).
 *
 * Wraps the narrow {@link EngineForSources} contract for `source: 'local'` triggers so local
 * tickets remain completely independent of external CLI integrations (`§5.1`, `§11.4`).
 */
export class LocalSource {
  private readonly defaultActorId: string
  private readonly defaultAddressed: 'mention' | 'direct'

  /**
   * @param engine - Narrow engine surface permitted for trigger sources (`§8.12`).
   * @param options - Optional clock and default actor configuration.
   */
  constructor(
    private readonly engine: EngineForSources,
    private readonly options: LocalSourceOptions = {},
  ) {
    this.defaultActorId = options.defaultActorId?.trim() || 'local-user'
    this.defaultAddressed = options.defaultAddressed ?? 'direct'
  }

  /**
   * Validate and submit a local trigger to the orchestration engine (`§8.1`).
   * @param params - Local trigger fields.
   * @returns The engine's {@link Disposition}.
   * @throws ApiError `invalid-params` when `thread`, `externalId`, or `text` is empty.
   */
  intake(params: LocalTriggerParams): Disposition {
    const thread = params.thread.trim()
    if (thread === '') {
      throw new ApiError('invalid-params', 'Trigger thread must not be empty', { field: 'thread' })
    }
    const externalId = params.externalId.trim()
    if (externalId === '') {
      throw new ApiError('invalid-params', 'Trigger externalId must not be empty', {
        field: 'externalId',
      })
    }
    if (params.text.trim() === '') {
      throw new ApiError('invalid-params', 'Trigger text must not be empty', { field: 'text' })
    }

    const actorId = params.sender?.id.trim() || this.defaultActorId
    const actor: ActorRef = { source: 'local', id: actorId }
    const channel: ChannelRef = {
      source: 'local',
      thread,
      address: { thread },
    }
    const idempotencyKey =
      params.idempotencyKey !== undefined && params.idempotencyKey.trim() !== ''
        ? params.idempotencyKey.trim()
        : deriveIdempotencyKey('local', thread, externalId)

    const commandId = params.commandId ?? newId()
    const traceId = params.traceId ?? newId()
    const causationId = params.causationId ?? commandId
    const at = params.at ?? utcNow(this.options.now)

    const meta: Record<string, unknown> = {
      ...params.meta,
      ...(params.sender?.name === undefined ? {} : { senderName: params.sender.name }),
      ...(params.threadLanguage === undefined ? {} : { threadLanguage: params.threadLanguage }),
    }

    const trigger: TriggerInput = {
      source: 'local',
      thread,
      externalId,
      text: params.text,
      actor,
      human: true,
      addressed: params.addressed ?? this.defaultAddressed,
      channel,
      meta,
      at,
    }
    const command: CommandContext = {
      commandId,
      traceId,
      causationId,
      actor,
      idempotencyKey,
      principal: 'root_user',
    }

    return this.engine.intake(trigger, command)
  }
}
