/**
 * Feishu (Lark) topic trigger source adapter (`§2.1 #10`, `§5.1`, `§11.4`, `Line 8`).
 *
 * Wraps the optional `lark` CLI behind a pluggable {@link LarkCliPort}. When `lark` is missing
 * (`ENOENT`) or unauthenticated, the source degrades `source-feishu` on `HealthBoard`, backs
 * off polling, and never throws to block local tickets. Topic intake preserves thread language
 * metadata (`threadLanguage`), and outbound topic replies honor the thread's language (`Line 8`).
 * @module @tzs/sources/feishu
 */

import { execFile, spawn } from 'node:child_process'
import { dirname } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { ApiError, newId, V03_ERROR_CODES, type ChannelRef } from '@tzs/contracts'
import { feishuCallbackCardId } from './feishu-card.ts'
import type {
  CommandContext,
  Disposition,
  EngineForSources,
  HealthBoard,
  TriggerInput,
} from '@tzs/core'
import { TzsError } from '@tzs/error'
import type { FeishuCardCliPort } from './feishu-card.ts'
import { SourceCliError } from './github.ts'
import { deriveIdempotencyKey } from './local.ts'

const execFileAsync = promisify(execFile)

/** Subsystem name recorded on `HealthBoard` for the Feishu source (`§5.1`, `§11.4`). */
export const FEISHU_HEALTH_CHECK = 'source-feishu'

/** Operator-facing English detail reported when `lark` CLI is unavailable (`Line 8`). */
export const FEISHU_DEGRADED_DETAIL =
  'lark CLI is unavailable; Feishu source degraded while local tickets continue'

const DEFAULT_CLI_TIMEOUT_MS = 15_000
const DEFAULT_BACKOFF_BASE_MS = 15_000
const DEFAULT_BACKOFF_MAX_MS = 60_000

/** Result of probing `lark` CLI availability and authentication status. */
export interface LarkCliProbeResult {
  /** Whether the `lark` executable can be spawned. */
  readonly available: boolean
  /** Whether the `lark` CLI holds a usable authenticated session. */
  readonly authenticated: boolean
  /** Reported `lark` version line, when available. */
  readonly version?: string
  /** Structured failure class when unavailable or unauthenticated. */
  readonly reason?: 'missing' | 'unauthenticated' | 'error'
  /** English explanation when unavailable or unauthenticated. */
  readonly detail?: string
}

/** One message observed inside a Feishu topic thread. */
export interface FeishuTopicMessage {
  /** Stable Feishu message identifier. */
  readonly messageId: string
  /** Chat identifier containing the topic. */
  readonly chatId: string
  /** Root message identifier defining the topic thread. */
  readonly rootMessageId: string
  /** Message body text. */
  readonly text: string
  /** Sender open_id / user_id. */
  readonly senderId: string
  /** Optional display name of the sender. */
  readonly senderName?: string
  /** True when the message was authored by a bot rather than a person. */
  readonly isBot?: boolean
  /** Message creation instant, ISO 8601 UTC. */
  readonly createdAt: string
  /** Addressing strength, when the message mentioned or directly addressed the agent. */
  readonly addressed?: 'mention' | 'direct'
  /** Optional explicit BCP-47 thread language tag; auto-detected from `text` when omitted. */
  readonly threadLanguage?: string
}

/** Receipt returned by {@link LarkCliPort.replyTopic}. */
export interface LarkReplyReceipt {
  /** Stable identifier of the reply message created in Feishu. */
  readonly messageId: string
}

/** Pluggable port abstracting the `lark` CLI (`§5.1`, `§11.4`). */
export interface LarkCliPort {
  /** Probe whether `lark` is installed and authenticated. */
  probe(): Promise<LarkCliProbeResult>
  /** Fetch messages belonging to one Feishu topic. */
  pollTopic(chatId: string, rootMessageId: string): Promise<readonly FeishuTopicMessage[]>
  /** Post a reply to a Feishu topic. */
  replyTopic(chatId: string, rootMessageId: string, text: string): Promise<LarkReplyReceipt>
}

/** Configuration for {@link NodeLarkCliPort}. */
export interface NodeLarkCliPortOptions {
  /** Executable name or path; defaults to `'lark'`. */
  readonly binary?: string
  /** Per-command timeout in milliseconds; defaults to `15_000`. */
  readonly timeoutMs?: number
  /** Optional working directory for spawning `lark`. */
  readonly cwd?: string
  /** Optional separate executable for the card API. Defaults to lark-cli. */
  readonly cardBinary?: string
  /** Fixed arguments for an executable wrapper, such as a local Node adapter. */
  readonly cardArgs?: readonly string[]
  /** Resolve a Shell-approved executable immediately before each card subprocess. */
  readonly resolveCardBinary?: () => Promise<string>
  /** Real connector readiness, not merely lock ownership or process creation. */
  readonly onCardListenerState?: (ready: boolean) => void
}

export class FeishuAuthorizationError extends TzsError {
  constructor() {
    super('Feishu authorization is required', V03_ERROR_CODES.E25)
  }
}

/** Outbound reply text, either pre-rendered or keyed by BCP-47 language tag (`Line 8`). */
export type LocalizedReplyText =
  | string
  | {
      /** Fallback message when the thread language has no explicit translation. */
      readonly default: string
      /** Language-specific variants keyed by BCP-47 tag (for example `'zh-CN'`, `'en'`). */
      readonly byLanguage: Readonly<Record<string, string>>
    }

/** Current degradation and backoff snapshot for {@link FeishuSource}. */
export interface FeishuSourceStatus {
  /** True while `lark` CLI is missing, unauthenticated, or failing. */
  readonly degraded: boolean
  /** Number of consecutive CLI failures since the last healthy probe. */
  readonly consecutiveFailures: number
  /** Earliest instant the next poll should run while backed off, ISO 8601 UTC. */
  readonly nextPollAt?: string
  /** Operator-facing English detail when degraded. */
  readonly detail?: string
}

/** Outcome of {@link FeishuSource.pollTopic}. */
export interface FeishuPollResult {
  /** True when `lark` CLI is unavailable and polling degraded gracefully. */
  readonly degraded: boolean
  /** True when the poll was skipped because the backoff window has not elapsed. */
  readonly backedOff: boolean
  /** Next allowed poll instant while backed off, ISO 8601 UTC. */
  readonly nextPollAt?: string
  /** Engine dispositions produced for topic messages ingested in this poll. */
  readonly dispositions: readonly Disposition[]
}

/** Outcome of {@link FeishuSource.replyToTopic}. */
export interface FeishuReplyResult {
  /** True when the reply was delivered to Feishu. */
  readonly sent: boolean
  /** True when `lark` CLI was unavailable and the reply degraded gracefully. */
  readonly degraded: boolean
  /** Reply message identifier returned by Feishu when `sent` is true. */
  readonly messageId?: string
  /** Thread language tag applied to the outbound message (`Line 8`). */
  readonly threadLanguage: string
  /** Rendered text resolved for `threadLanguage`. */
  readonly text: string
  /** English diagnostic reason when `sent` is false. */
  readonly reason?: string
}

/** Optional trace and idempotency overrides for {@link FeishuSource.intakeTopicMessage}. */
export interface FeishuIntakeOptions {
  /** Explicit idempotency key; defaults to `sha256(feishu:thread:messageId)` (`§7.6`). */
  readonly idempotencyKey?: string
  /** Optional trace identifier propagated into audit events. */
  readonly traceId?: string
  /** Optional command identifier; defaults to a generated UUID v4. */
  readonly commandId?: string
  /** Optional causation identifier; defaults to `commandId`. */
  readonly causationId?: string
}

/** Optional language override for {@link FeishuSource.replyToTopic}. */
export interface FeishuReplyOptions {
  /** Override the thread language instead of reading the cached language for the topic. */
  readonly threadLanguage?: string
}

/** Configuration for {@link FeishuSource}. */
export interface FeishuSourceOptions {
  /** Pluggable `lark` CLI port; defaults to {@link NodeLarkCliPort}. */
  readonly cli?: LarkCliPort
  /** Optional health board updated on CLI availability changes (`§5.1`, `§11.4`). */
  readonly healthBoard?: HealthBoard
  /** Wall clock in epoch milliseconds; injected so tests can pin timestamps. */
  readonly now?: () => number
  /** Initial backoff interval when degraded, in milliseconds; defaults to `15_000`. */
  readonly backoffBaseMs?: number
  /** Maximum backoff interval when degraded, in milliseconds; defaults to `60_000`. */
  readonly backoffMaxMs?: number
}

/**
 * Derive the canonical Feishu topic thread key (`feishu:${chatId}:${rootMessageId}`).
 * @param chatId - Chat identifier.
 * @param rootMessageId - Root message identifier of the topic.
 * @returns Thread key string.
 */
export function feishuTopicThreadKey(chatId: string, rootMessageId: string): string {
  return `feishu:${chatId.trim()}:${rootMessageId.trim()}`
}

/**
 * Detect a BCP-47 thread language tag from user text when none was supplied explicitly.
 * @param text - Incoming user message text.
 * @returns `'zh-CN'`, `'ja'`, `'ko'`, or `'en'`.
 */
export function detectThreadLanguage(text: string): string {
  if (/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(text)) return 'ja'
  if (/\p{Script=Hangul}/u.test(text)) return 'ko'
  if (/\p{Script=Han}/u.test(text)) return 'zh-CN'
  return 'en'
}

/**
 * Resolve outbound reply copy for a thread's language (`Line 8`).
 *
 * Checks exact tag match first (case-insensitive), then primary language subtag (for example
 * `'zh'` matching `'zh-CN'`), and finally falls back to `content.default`.
 * @param content - Plain string or language-keyed copy map.
 * @param threadLanguage - BCP-47 language tag recorded for the thread.
 * @returns Rendered text in the thread's language.
 */
export function resolveThreadLanguageText(
  content: LocalizedReplyText,
  threadLanguage: string,
): string {
  if (typeof content === 'string') return content
  const normalizedTarget = threadLanguage.trim().toLowerCase()
  const primaryTarget = normalizedTarget.split('-')[0] ?? normalizedTarget

  for (const [tag, text] of Object.entries(content.byLanguage)) {
    if (tag.trim().toLowerCase() === normalizedTarget) return text
  }
  for (const [tag, text] of Object.entries(content.byLanguage)) {
    const primaryCandidate = tag.trim().toLowerCase().split('-')[0]
    if (primaryCandidate === primaryTarget) return text
  }
  return content.default
}

/**
 * Default {@link LarkCliPort} spawning the local `lark` binary through `execFile`.
 */
export class NodeLarkCliPort implements LarkCliPort, FeishuCardCliPort {
  private readonly binary: string
  private readonly cardBinary: string
  private readonly cardArgs: readonly string[]
  private readonly timeoutMs: number
  private readonly resolveCardBinary: (() => Promise<string>) | undefined
  private readonly onCardListenerState: ((ready: boolean) => void) | undefined
  private readonly cwd?: string

  /**
   * @param options - Optional executable path, timeout, and working directory.
   */
  constructor(options: NodeLarkCliPortOptions = {}) {
    this.binary = options.binary ?? 'lark'
    this.cardBinary = options.cardBinary ?? options.binary ?? 'lark-cli'
    this.cardArgs = [...options.cardArgs ?? []]
    this.resolveCardBinary = options.resolveCardBinary
    this.onCardListenerState = options.onCardListenerState
    this.timeoutMs = options.timeoutMs ?? DEFAULT_CLI_TIMEOUT_MS
    if (options.cwd !== undefined) this.cwd = options.cwd
  }

  /** Probe `lark --version` and `lark auth status`. */
  async probe(): Promise<LarkCliProbeResult> {
    let version: string | undefined
    try {
      const { stdout } = await this.exec(['--version'])
      const firstLine = stdout.split(/\r?\n/u)[0]?.trim()
      if (firstLine !== undefined && firstLine !== '') version = firstLine
    } catch (error: unknown) {
      if (isMissingCliError(error)) {
        return {
          available: false,
          authenticated: false,
          reason: 'missing',
          detail: `${this.binary} CLI binary was not found in PATH`,
        }
      }
      return {
        available: false,
        authenticated: false,
        reason: 'error',
        detail: errorMessage(error),
      }
    }

    try {
      await this.exec(['auth', 'status'])
      return {
        available: true,
        authenticated: true,
        ...(version === undefined ? {} : { version }),
      }
    } catch (error: unknown) {
      if (isMissingCliError(error)) {
        return {
          available: false,
          authenticated: false,
          reason: 'missing',
          detail: `${this.binary} CLI binary was not found in PATH`,
        }
      }
      return {
        available: true,
        authenticated: false,
        ...(version === undefined ? {} : { version }),
        reason: 'unauthenticated',
        detail: `${this.binary} CLI is not authenticated`,
      }
    }
  }

  /** Poll messages in a Feishu topic via `lark im messages list`. */
  async pollTopic(chatId: string, rootMessageId: string): Promise<readonly FeishuTopicMessage[]> {
    const { stdout } = await this.exec([
      'im',
      'messages',
      'list',
      '--chat-id',
      chatId,
      '--root-id',
      rootMessageId,
      '--json',
    ])
    const parsed: unknown = JSON.parse(stdout || '[]')
    if (!Array.isArray(parsed)) {
      throw new SourceCliError('lark im messages list returned non-array JSON', 'CLI_FAILED')
    }
    return parsed.map(item => parseLarkMessage(chatId, rootMessageId, item))
  }

  /** Post a reply to a Feishu topic via `lark im messages reply`. */
  async replyTopic(
    chatId: string,
    rootMessageId: string,
    text: string,
  ): Promise<LarkReplyReceipt> {
    const { stdout } = await this.exec([
      'im',
      'messages',
      'reply',
      '--chat-id',
      chatId,
      '--root-id',
      rootMessageId,
      '--text',
      text,
      '--json',
    ])
    const trimmed = stdout.trim()
    if (trimmed.startsWith('{')) {
      const parsed: unknown = JSON.parse(trimmed)
      if (isRecord(parsed) && typeof parsed.messageId === 'string' && parsed.messageId !== '') {
        return { messageId: parsed.messageId }
      }
      if (isRecord(parsed) && typeof parsed.message_id === 'string' && parsed.message_id !== '') {
        return { messageId: parsed.message_id }
      }
    }
    return { messageId: trimmed !== '' ? trimmed : newId() }
  }

  async sendCardMessage(userId: string, content: string, idempotencyKey: string): Promise<string> {
    return this.sendInteractiveCard('--user-id', userId, content, idempotencyKey)
  }

  async sendChatCardMessage(chatId: string, content: string, idempotencyKey: string): Promise<string> {
    return this.sendInteractiveCard('--chat-id', chatId, content, idempotencyKey)
  }

  private async sendInteractiveCard(
    recipientFlag: '--user-id' | '--chat-id', recipientId: string, content: string, idempotencyKey: string,
  ): Promise<string> {
    const response = await this.cardCommand([
      'im', '+messages-send', recipientFlag, recipientId, '--as', 'bot', '--msg-type', 'interactive',
      '--idempotency-key', idempotencyKey, '--content', content,
    ])
    const data = isRecord(response['data']) ? response['data'] : response
    const actualChat = data['chat_id']
    if (recipientFlag === '--chat-id' && typeof actualChat === 'string' && actualChat !== recipientId) {
      throw new SourceCliError('Feishu returned a card for a different conversation', 'CLI_FAILED')
    }
    const id = data['message_id']
    if (typeof id !== 'string' || !id.trim()) throw new SourceCliError('Feishu returned no card message ID', 'CLI_FAILED')
    return id
  }

  async patchCardMessage(messageId: string, content: string): Promise<void> {
    await this.cardCommand([
      'im', 'messages', 'patch', '--message-id', messageId, '--as', 'bot', '--data', '-',
    ], JSON.stringify({ content }))
  }

  /** Consumes the CLI stream asynchronously and reconnects after a transient disconnect. */
  async *watchCardActions(signal: AbortSignal): AsyncGenerator<unknown> {
    let reconnectMs = 1_000
    while (!signal.aborted) {
      const binary = await this.resolveCardBinary?.() ?? this.cardBinary
      if (signal.aborted) return
      const child = spawn(binary, [...this.cardArgs, 'event', 'consume', 'card.action.trigger', '--as', 'bot'], {
        stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, signal,
        cwd: this.resolveCardBinary === undefined ? this.cwd : dirname(binary),
      })
      let failure: Error | undefined
      let stderr = ''
      child.on('error', error => { failure = error })
      let ready = false
      const markReady = (): void => {
        if (!ready && !signal.aborted) {
          ready = true
          this.onCardListenerState?.(true)
        }
      }
      child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
        stderr = (stderr + chunk).slice(-8_192)
        if (/(?:^|\n)\[event\] ready event_key=card\.action\.trigger\r?\n/u.test(stderr)) markReady()
      })
      const closed = new Promise<void>(resolve => { child.once('close', () => { resolve() }) })
      const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
      // Keep stdin open until the listener is closed. The CLI treats EOF as a subscription stop.
      try {
        for await (const line of lines) {
          if (signal.aborted) break
          if (line.length > 65_536) continue
          const event = parseCliJson(line)
          if (event === undefined) continue
          if (hasFeishuAuthorizationError(event)) throw new FeishuAuthorizationError()
          reconnectMs = 1_000
          if (feishuCallbackCardId(event) !== undefined) markReady()
          yield event
        }
        await closed
      } finally {
        this.onCardListenerState?.(false)
        lines.close()
        if (child.exitCode === null && child.signalCode === null && !child.killed) child.kill()
        await closed
      }
      if (signal.aborted) return
      if (isMissingCliError(failure)) throw new SourceCliError('lark-cli was not found in PATH', 'CLI_MISSING')
      if (FEISHU_AUTH_PATTERN.test(stderr)) throw new FeishuAuthorizationError()
      await delay(reconnectMs, undefined, { signal }).catch(error => {
        if (!signal.aborted) throw error
      })
      reconnectMs = Math.min(reconnectMs * 2, 60_000)
    }
  }

  private async cardCommand(args: readonly string[], input?: string): Promise<Record<string, unknown>> {
    let printed: string
    try {
      const binary = await this.resolveCardBinary?.() ?? this.cardBinary
      const execution = execFileAsync(binary, [...this.cardArgs, ...args], {
        encoding: 'utf8', timeout: this.timeoutMs, windowsHide: true,
        cwd: this.resolveCardBinary === undefined ? this.cwd : dirname(binary),
      })
      const { stdin } = execution.child
      let stdinError: Error | undefined
      if (input !== undefined && stdin !== null) {
        stdin.once('error', error => { stdinError = error })
        stdin.end(input, 'utf8')
      }
      const { stdout } = await execution
      if (stdinError !== undefined) throw stdinError
      printed = stdout
    } catch (error) {
      if (isRecord(error) && [error['stdout'], error['stderr']].some(value =>
        typeof value === 'string' && FEISHU_AUTH_PATTERN.test(value))) throw new FeishuAuthorizationError()
      if (isMissingCliError(error)) throw new SourceCliError('lark-cli was not found in PATH', 'CLI_MISSING')
      throw new SourceCliError('Feishu card command failed', 'CLI_FAILED')
    }
    const response = parseCliJson(printed)
    if (hasFeishuAuthorizationError(response)) throw new FeishuAuthorizationError()
    if (response === undefined || response['ok'] === false || response['error'] != null) {
      throw new SourceCliError('Feishu card command returned an invalid or unsuccessful response', 'CLI_FAILED')
    }
    return response
  }

  private async exec(args: readonly string[]): Promise<{ stdout: string; stderr: string }> {
    try {
      const result = await execFileAsync(this.binary, [...args], {
        encoding: 'utf8',
        timeout: this.timeoutMs,
        ...(this.cwd === undefined ? {} : { cwd: this.cwd }),
      })
      return { stdout: result.stdout, stderr: result.stderr }
    } catch (error: unknown) {
      if (isMissingCliError(error)) {
        throw new SourceCliError(
          `${this.binary} CLI binary was not found in PATH`,
          'CLI_MISSING',
          { cause: error },
        )
      }
      if (isUnauthenticatedCliError(error)) {
        throw new SourceCliError(`${this.binary} CLI is not authenticated`, 'CLI_UNAUTHENTICATED', {
          cause: error,
        })
      }
      throw new SourceCliError(errorMessage(error), 'CLI_FAILED', { cause: error })
    }
  }
}

/**
 * Feishu topic trigger source adapter (`§2.1 #10`, `§5.1`, `§11.4`, `Line 8`).
 */
export class FeishuSource {
  private readonly cli: LarkCliPort
  private readonly backoffBaseMs: number
  private readonly backoffMaxMs: number
  private readonly threadLanguages = new Map<string, string>()
  private degraded = false
  private consecutiveFailures = 0
  private nextPollAtMs: number | undefined
  private detail: string | undefined

  /**
   * @param engine - Narrow engine interface permitted for sources (`§8.12`).
   * @param options - Optional CLI port, health board, clock, and backoff settings.
   */
  constructor(
    private readonly engine: EngineForSources,
    private readonly options: FeishuSourceOptions = {},
  ) {
    this.cli = options.cli ?? new NodeLarkCliPort()
    this.backoffBaseMs = options.backoffBaseMs ?? DEFAULT_BACKOFF_BASE_MS
    this.backoffMaxMs = options.backoffMaxMs ?? DEFAULT_BACKOFF_MAX_MS
  }

  /** Return the current degradation and polling-backoff state. */
  getStatus(): FeishuSourceStatus {
    return {
      degraded: this.degraded,
      consecutiveFailures: this.consecutiveFailures,
      ...(this.nextPollAtMs === undefined
        ? {}
        : { nextPollAt: new Date(this.nextPollAtMs).toISOString() }),
      ...(this.detail === undefined ? {} : { detail: this.detail }),
    }
  }

  /** Return the recorded thread language for a Feishu topic, if known. */
  getThreadLanguage(chatId: string, rootMessageId: string): string | undefined {
    return this.threadLanguages.get(feishuTopicThreadKey(chatId, rootMessageId))
  }

  /**
   * Probe `lark` CLI availability and update `HealthBoard` without throwing (`§5.1`, `§11.4`).
   * @returns The probe result; degraded state is recorded whenever `lark` is missing or unauthenticated.
   */
  async checkHealth(): Promise<LarkCliProbeResult> {
    try {
      const probe = await this.cli.probe()
      if (probe.available && probe.authenticated) {
        this.markHealthy()
        return probe
      }
      this.markDegraded()
      return {
        available: probe.available,
        authenticated: probe.authenticated,
        ...(probe.version === undefined ? {} : { version: probe.version }),
        reason: probe.reason ?? (probe.available ? 'unauthenticated' : 'missing'),
        detail: probe.detail ?? FEISHU_DEGRADED_DETAIL,
      }
    } catch (error: unknown) {
      this.markDegraded()
      return {
        available: false,
        authenticated: false,
        reason: classifyCliFailure(error),
        detail: FEISHU_DEGRADED_DETAIL,
      }
    }
  }

  /**
   * Ingest one Feishu topic message, preserving `threadLanguage` metadata (`Line 8`).
   * @param msg - Incoming Feishu topic message.
   * @param options - Optional idempotency and trace overrides.
   * @returns The engine's {@link Disposition}.
   */
  intakeTopicMessage(msg: FeishuTopicMessage, options: FeishuIntakeOptions = {}): Disposition {
    const chatId = assertNonEmpty(msg.chatId, 'chatId', 'Feishu chatId must not be empty')
    const rootMessageId = assertNonEmpty(
      msg.rootMessageId,
      'rootMessageId',
      'Feishu rootMessageId must not be empty',
    )
    const messageId = assertNonEmpty(
      msg.messageId,
      'messageId',
      'Feishu messageId must not be empty',
    )
    if (msg.text.trim() === '') {
      throw new ApiError('invalid-params', 'Feishu message text must not be empty', {
        field: 'text',
      })
    }
    const senderId = assertNonEmpty(msg.senderId, 'senderId', 'Feishu senderId must not be empty')

    const thread = feishuTopicThreadKey(chatId, rootMessageId)
    const threadLanguage =
      msg.threadLanguage !== undefined && msg.threadLanguage.trim() !== ''
        ? msg.threadLanguage.trim()
        : detectThreadLanguage(msg.text)
    this.threadLanguages.set(thread, threadLanguage)

    const channel: ChannelRef = {
      source: 'feishu',
      thread,
      address: {
        chatId,
        rootMessageId,
        threadLanguage,
      },
    }
    const actor = { source: 'feishu', id: senderId }
    const commandId = options.commandId ?? newId()
    const traceId = options.traceId ?? newId()
    const causationId = options.causationId ?? commandId
    const idempotencyKey =
      options.idempotencyKey !== undefined && options.idempotencyKey.trim() !== ''
        ? options.idempotencyKey.trim()
        : deriveIdempotencyKey('feishu', thread, messageId)

    const trigger: TriggerInput = {
      source: 'feishu',
      thread,
      externalId: messageId,
      text: msg.text,
      actor,
      human: msg.isBot !== true,
      ...(msg.addressed === undefined ? {} : { addressed: msg.addressed }),
      channel,
      meta: {
        chatId,
        rootMessageId,
        threadLanguage,
        ...(msg.senderName === undefined ? {} : { senderName: msg.senderName }),
      },
      at: msg.createdAt,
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

  /**
   * Poll messages in a Feishu topic with graceful CLI degradation and backoff (`§5.1`, `§11.4`).
   *
   * Never throws when `lark` is missing or unauthenticated so local tickets continue unimpeded.
   * @param chatId - Chat identifier.
   * @param rootMessageId - Root message identifier of the topic.
   * @returns Poll outcome including degradation/backoff state and ingested dispositions.
   */
  async pollTopic(chatId: string, rootMessageId: string): Promise<FeishuPollResult> {
    const trimmedChatId = assertNonEmpty(chatId, 'chatId', 'Feishu chatId must not be empty')
    const trimmedRootId = assertNonEmpty(
      rootMessageId,
      'rootMessageId',
      'Feishu rootMessageId must not be empty',
    )

    const nowMs = this.now()
    if (this.degraded && this.nextPollAtMs !== undefined && nowMs < this.nextPollAtMs) {
      return {
        degraded: true,
        backedOff: true,
        nextPollAt: new Date(this.nextPollAtMs).toISOString(),
        dispositions: [],
      }
    }

    const probe = await this.checkHealth()
    if (!probe.available || !probe.authenticated) {
      return {
        degraded: true,
        backedOff: false,
        ...(this.nextPollAtMs === undefined
          ? {}
          : { nextPollAt: new Date(this.nextPollAtMs).toISOString() }),
        dispositions: [],
      }
    }

    let messages: readonly FeishuTopicMessage[]
    try {
      messages = await this.cli.pollTopic(trimmedChatId, trimmedRootId)
    } catch {
      this.markDegraded()
      return {
        degraded: true,
        backedOff: false,
        ...(this.nextPollAtMs === undefined
          ? {}
          : { nextPollAt: new Date(this.nextPollAtMs).toISOString() }),
        dispositions: [],
      }
    }
    this.markHealthy()
    const dispositions = messages.map(msg => this.intakeTopicMessage(msg))
    return {
      degraded: false,
      backedOff: false,
      dispositions,
    }
  }

  /**
   * Send an outbound reply to a Feishu topic, honoring the thread's recorded language (`Line 8`).
   *
   * Degrades gracefully on `HealthBoard` instead of throwing when `lark` CLI is unavailable.
   * @param chatId - Chat identifier.
   * @param rootMessageId - Root message identifier of the topic.
   * @param content - Reply string or language-keyed copy map.
   * @param options - Optional explicit language override.
   * @returns Structured reply result with the resolved `threadLanguage` and text.
   */
  async replyToTopic(
    chatId: string,
    rootMessageId: string,
    content: LocalizedReplyText,
    options: FeishuReplyOptions = {},
  ): Promise<FeishuReplyResult> {
    const trimmedChatId = assertNonEmpty(chatId, 'chatId', 'Feishu chatId must not be empty')
    const trimmedRootId = assertNonEmpty(
      rootMessageId,
      'rootMessageId',
      'Feishu rootMessageId must not be empty',
    )
    const threadLanguage =
      options.threadLanguage !== undefined && options.threadLanguage.trim() !== ''
        ? options.threadLanguage.trim()
        : (this.getThreadLanguage(trimmedChatId, trimmedRootId) ?? 'en')
    const text = resolveThreadLanguageText(content, threadLanguage)
    if (text.trim() === '') {
      throw new ApiError('invalid-params', 'Feishu reply text must not be empty', {
        field: 'text',
      })
    }

    try {
      const receipt = await this.cli.replyTopic(trimmedChatId, trimmedRootId, text)
      this.markHealthy()
      return {
        sent: true,
        degraded: false,
        messageId: receipt.messageId,
        threadLanguage,
        text,
      }
    } catch {
      this.markDegraded()
      return {
        sent: false,
        degraded: true,
        threadLanguage,
        text,
        reason: FEISHU_DEGRADED_DETAIL,
      }
    }
  }

  private markHealthy(): void {
    this.degraded = false
    this.consecutiveFailures = 0
    this.nextPollAtMs = undefined
    this.detail = undefined
    this.options.healthBoard?.report(FEISHU_HEALTH_CHECK, 'ok', undefined, this.iso())
  }

  private markDegraded(): void {
    this.degraded = true
    this.consecutiveFailures += 1
    const exponent = Math.min(this.consecutiveFailures - 1, 10)
    const delayMs = Math.min(this.backoffBaseMs * 2 ** exponent, this.backoffMaxMs)
    this.nextPollAtMs = this.now() + delayMs
    this.detail = FEISHU_DEGRADED_DETAIL
    this.options.healthBoard?.report(
      FEISHU_HEALTH_CHECK,
      'degraded',
      FEISHU_DEGRADED_DETAIL,
      this.iso(),
    )
  }

  private now(): number {
    return this.options.now?.() ?? Date.now()
  }

  private iso(): string {
    return new Date(this.now()).toISOString()
  }
}

function assertNonEmpty(value: string, field: string, message: string): string {
  const trimmed = value.trim()
  if (trimmed === '') {
    throw new ApiError('invalid-params', message, { field })
  }
  return trimmed
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const FEISHU_AUTH_PATTERN = /not logged|unauthorized|\bauthorization\b|\bauthentication\b|token expired|http 401/iu

function parseCliJson(value: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(value)
    return isRecord(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

function hasFeishuAuthorizationError(value: Record<string, unknown> | undefined): boolean {
  const error = value?.['error']
  const type = isRecord(error) ? error['type'] : value?.['type']
  return type === 'authorization' || type === 'authentication'
}

function isMissingCliError(error: unknown): boolean {
  if (error instanceof SourceCliError && error.code === 'CLI_MISSING') return true
  if (error instanceof Error && 'code' in error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return true
  }
  return false
}

function isUnauthenticatedCliError(error: unknown): boolean {
  if (error instanceof SourceCliError && error.code === 'CLI_UNAUTHENTICATED') return true
  const text = extractCliOutput(error)
  return /not logged|unauthorized|authentication|token expired|http 401/iu.test(text)
}

function classifyCliFailure(error: unknown): 'missing' | 'unauthenticated' | 'error' {
  if (isMissingCliError(error)) return 'missing'
  if (isUnauthenticatedCliError(error)) return 'unauthenticated'
  return 'error'
}

function extractCliOutput(error: unknown): string {
  if (!(error instanceof Error)) return String(error)
  const parts = [error.message]
  if ('stderr' in error && typeof error.stderr === 'string') parts.push(error.stderr)
  if ('stdout' in error && typeof error.stdout === 'string') parts.push(error.stdout)
  return parts.join('\n')
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function parseLarkMessage(
  chatId: string,
  rootMessageId: string,
  raw: unknown,
): FeishuTopicMessage {
  if (!isRecord(raw)) {
    throw new SourceCliError('lark returned a malformed topic message object', 'CLI_FAILED')
  }
  const messageId =
    typeof raw.messageId === 'string'
      ? raw.messageId
      : typeof raw.message_id === 'string'
        ? raw.message_id
        : ''
  const text = typeof raw.text === 'string' ? raw.text : ''
  const senderId =
    typeof raw.senderId === 'string'
      ? raw.senderId
      : typeof raw.sender_id === 'string'
        ? raw.sender_id
        : 'unknown'
  const createdAt =
    typeof raw.createdAt === 'string'
      ? raw.createdAt
      : typeof raw.created_at === 'string'
        ? raw.created_at
        : new Date().toISOString()
  const threadLanguage =
    typeof raw.threadLanguage === 'string' ? raw.threadLanguage : undefined
  if (messageId === '') {
    throw new SourceCliError('lark returned a topic message without an id', 'CLI_FAILED')
  }
  return {
    messageId,
    chatId,
    rootMessageId,
    text,
    senderId,
    createdAt,
    ...(threadLanguage === undefined ? {} : { threadLanguage }),
  }
}
