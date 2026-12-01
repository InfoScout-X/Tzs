/**
 * The panel's only door to the Host: `§8.0`'s wire, typed.
 *
 * Three rules are enforced here rather than by every caller, because a caller that forgets
 * one of them produces a bug that looks like a server problem:
 *
 * - Every request carries `X-Tzs-Request: 1` and the bearer token. The Host refuses a request
 *   without either, and it refuses them identically so a cross-origin page cannot probe the
 *   token's validity.
 * - Writes carry an `Idempotency-Key` derived from the caller's intent, so a retry after a
 *   dropped response returns the first answer instead of applying the command twice (`§7.7`).
 * - A retry happens only when the command is replay-safe and the failure is transient.
 *   Retrying a `409` would replay a verdict somebody else already formed.
 *
 * Timeouts are `§8.0`'s: five seconds for a read, ten for a write. A panel that waits forever
 * on a wedged Host shows a spinner where it should show a failure.
 * @module @tzs/panel/client
 */

import type {
  ErrorCode,
  FindingListQueryValue,
  FindingView,
  HealthResponse,
  InterventionDecideResponse,
  Page,
  StateResponse,
  TicketDecideResponse,
  TicketDetail,
  TicketInputResponse,
  TicketListQueryValue,
  TicketStopResponse,
  TicketSummary,
  TriggerResponse,
  TriggerRequestValue,
} from '@tzs/contracts'

/** `§8.0`: a read must answer within five seconds. */
export const READ_TIMEOUT_MS = 5_000

/** `§8.0`: a write must answer within ten seconds. */
export const WRITE_TIMEOUT_MS = 10_000

/** `§8.0`: retry delays for idempotent writes, in order; three entries means three retries. */
export const RETRY_DELAYS_MS: readonly number[] = [1_000, 2_000, 4_000]

/** The one method this client needs from `fetch`, named so a test can supply its own. */
export type FetchLike = (input: string, init: RequestInit) => Promise<Response>

/** A failure the Host reported, or one that stood in for a Host that did not answer. */
export class PanelError extends Error {
  /** Machine-routable code; `internal` for a failure that never reached the Host. */
  readonly code: ErrorCode
  /** HTTP status, or 0 when no response arrived. */
  readonly status: number
  /** The trace id from the error envelope, or `''` when the failure was local. */
  readonly traceId: string
  /** Field-level detail the form can show beside the offending input. */
  readonly details: Readonly<Record<string, unknown>> | undefined
  /** How long the Host asked the caller to wait, in milliseconds, when it said so. */
  readonly retryAfterMs: number | undefined

  constructor(
    code: ErrorCode,
    message: string,
    status: number,
    traceId = '',
    details?: Readonly<Record<string, unknown>>,
    retryAfterMs?: number,
  ) {
    super(message)
    this.name = 'PanelError'
    this.code = code
    this.status = status
    this.traceId = traceId
    this.details = details
    this.retryAfterMs = retryAfterMs
  }
}

/** How to reach the Host. */
export interface PanelClientOptions {
  /** Loopback origin the Host announced over IPC, e.g. `http://127.0.0.1:41234`. */
  readonly origin: string
  /** Bearer token from the same announcement; the window holds it, never a config file. */
  readonly token: string
  /** Injected in tests; defaults to the platform `fetch`. */
  readonly fetch?: FetchLike
  /** Injected in tests so a retry does not make the suite wait seven seconds. */
  readonly sleep?: (milliseconds: number) => Promise<void>
}

/** What a verdict the person clicks turns into on the wire (`§8.6`). */
export type DecideAction = 'accept' | 'rework' | 'drop' | 'answer'

/** Arguments for `decideTicket`. */
export interface DecideArguments {
  readonly action: DecideAction
  readonly text?: string
  /** The revision the person was looking at; a mismatch is the Host's `conflict`. */
  readonly expectedRevision?: number
  readonly idempotencyKey: string
}

/**
 * Deterministic key for "this person pressed this button on this ticket at this view".
 *
 * Deterministic on purpose: the whole point of the key is that a second press of the same
 * button carries the same value, so the Host answers with the first result. A random key
 * would make every press a new command, which is the behaviour the header exists to prevent.
 * @param parts - the facts that make two presses the same command.
 * @returns a key the Host can hold for its 24-hour window.
 */
export function commandKey(...parts: readonly (string | number)[]): string {
  return parts.map(part => String(part)).join(':')
}

const sleepFor = async (milliseconds: number): Promise<void> => {
  await new Promise<void>(resolve => {
    setTimeout(resolve, milliseconds)
  })
}

/** Read-only summary of one registered LLM provider returned by `GET /llm/providers`. */
export interface PanelLlmProviderSummary {
  readonly id: string
  readonly displayName: string
  readonly routes: readonly string[]
}

/** Read-only summary of one registered LLM model returned by `GET /llm/models`. */
export interface PanelLlmModelSummary {
  readonly id: string
  readonly provider: string
  readonly displayName: string
  readonly contextWindow: number
  readonly maxOutputTokens: number
  readonly isHidden?: boolean
}

/** Query filter accepted by `PanelClient.listLlmModels`. */
export interface PanelLlmModelQuery {
  readonly provider?: string
  readonly includeHidden?: boolean
}

/** Default LLM model selection stored on the Host. */
export interface PanelLlmDefaultSelection {
  readonly provider: string
  readonly modelId: string
  readonly reasoningEffort?: string
}

/** Input accepted by `PanelClient.createTask` (`POST /tasks`). */
export interface PanelCreateTaskInput {
  readonly text: string
  readonly workspaceDir: string
  readonly provider?: string
  readonly modelId?: string
  readonly reasoningEffort?: string
  readonly maxSteps?: number
  readonly idempotencyKey?: string
}

/** Response returned by `POST /tasks`. */
export interface PanelCreateTaskResponse {
  readonly triggerId: string
  readonly disposition: 'accepted' | 'merged' | 'ignored'
  readonly ticketId?: string
  readonly execution?: {
    readonly ticketId: string
    readonly workspaceDir: string
    readonly provider: string
    readonly modelId: string
    readonly reasoningEffort?: string
    readonly maxSteps: number
  }
}

/** One persisted or streamed Coding Agent run event (`GET /tickets/{id}/run-log` or SSE). */
export interface PanelTicketRunEvent {
  readonly seq: number
  readonly ticketId: string
  readonly assignmentId: string
  readonly kind: string
  readonly step: number
  readonly payload: Readonly<Record<string, unknown>>
  readonly at: string
}

/** Response returned by `GET /tickets/{id}/run-log`. */
export interface PanelTicketRunLogResponse {
  readonly ticketId: string
  readonly config?: {
    readonly ticketId: string
    readonly workspaceDir: string
    readonly provider: string
    readonly modelId: string
    readonly reasoningEffort?: string
    readonly maxSteps: number
  }
  readonly events: readonly PanelTicketRunEvent[]
  readonly git?: {
    readonly isGitRepo?: boolean
    readonly status?: string
    readonly diff?: string
    readonly truncated?: boolean
  }
}

/** Response returned by `POST /llm/workbuddy/oauth/start`. */
export interface PanelWorkBuddyOAuthStart {
  readonly state: string
  readonly authUrl: string
  readonly region: 'cn' | 'global'
  readonly expiresAtMs: number
  readonly expiresInSeconds: number
}

/** Sanitized response returned by `GET /llm/workbuddy/oauth/{state}`. */
export interface PanelWorkBuddyOAuthPoll {
  readonly done: boolean
  readonly status: 'pending' | 'authenticated' | 'expired' | 'error'
  readonly accountId?: string
  readonly label?: string
  readonly error?: string
}

/** Input accepted by `PanelClient.addChannelPackAccount`. */
export interface PanelAddChannelPackAccountInput {
  readonly id: string
  readonly provider: string
  readonly nickname?: string
  readonly credential: Readonly<Record<string, unknown>>
}

/** Sanitized summary returned after adding a Channel-Pack account. */
export interface PanelChannelPackAccountSummary {
  readonly id: string
  readonly provider: string
  readonly nickname?: string
  readonly enabled: boolean
}

/**
 * A typed client for one Host.
 *
 * Not a React hook: a hook would tie the request shape to a particular component's lifetime,
 * and half these calls (stop, decide) outlive the component that made them.
 */
export class PanelClient {
  private readonly origin: string
  private readonly token: string
  private readonly fetchImpl: FetchLike
  private readonly sleep: (milliseconds: number) => Promise<void>

  constructor(options: PanelClientOptions) {
    this.origin = options.origin.replace(/\/+$/u, '')
    this.token = options.token
    const injected = options.fetch
    this.fetchImpl =
      injected ??
      (async (input, init) => {
        return await fetch(input, init)
      })
    this.sleep = options.sleep ?? sleepFor
  }

  /** `GET /tickets` (`§8.2`). */
  async listTickets(query: TicketListQueryValue = {}): Promise<Page<TicketSummary>> {
    return await this.read<Page<TicketSummary>>(`/tickets${queryString(query)}`)
  }

  /** `GET /tickets/{id}` (`§8.3`). */
  async ticketDetail(ticketId: string): Promise<TicketDetail> {
    return await this.read<TicketDetail>(`/tickets/${encodeURIComponent(ticketId)}`)
  }

  /** `POST /tickets/{id}/input` (`§8.4`). */
  async sendInput(ticketId: string, text: string, expectedRevision?: number): Promise<TicketInputResponse> {
    return await this.write<TicketInputResponse>(
      `/tickets/${encodeURIComponent(ticketId)}/input`,
      { text },
      commandKey('input', ticketId, expectedRevision ?? '', text),
      expectedRevision,
    )
  }

  /** `POST /tickets/{id}/stop` (`§8.5`). Repeat calls return the first stop's instant. */
  async stopTicket(ticketId: string, reason?: string): Promise<TicketStopResponse> {
    return await this.write<TicketStopResponse>(
      `/tickets/${encodeURIComponent(ticketId)}/stop`,
      reason === undefined ? {} : { reason },
      commandKey('stop', ticketId),
    )
  }

  /** `POST /tickets/{id}/decide` (`§8.6`). */
  async decideTicket(ticketId: string, arguments_: DecideArguments): Promise<TicketDecideResponse> {
    const body: Record<string, unknown> = { action: arguments_.action }
    if (arguments_.text !== undefined) body['text'] = arguments_.text
    return await this.write<TicketDecideResponse>(
      `/tickets/${encodeURIComponent(ticketId)}/decide`,
      body,
      arguments_.idempotencyKey,
      arguments_.expectedRevision,
    )
  }

  /**
   * `POST /triggers` (`§8.1`). The key makes a resend answer with the first ticket.
   * @param trigger - the message, without `source` — this panel only speaks for `local`.
   * @param idempotencyKey - a key the caller derives from the message it is sending.
   */
  async createTrigger(
    trigger: Omit<TriggerRequestValue, 'source' | 'idempotencyKey'>,
    idempotencyKey: string,
  ): Promise<TriggerResponse> {
    return await this.write<TriggerResponse>('/triggers', { source: 'local', ...trigger }, idempotencyKey)
  }

  /** `GET /watchdog/findings` (`§8.7`). */
  async listFindings(query: FindingListQueryValue = {}): Promise<Page<FindingView>> {
    return await this.read<Page<FindingView>>(`/watchdog/findings${queryString(query)}`)
  }

  /**
   * `POST /watchdog/interventions/{requestId}/decide` (`§8.8`).
   *
   * One-shot semantics: never retried automatically, because a repeat decide is a `409 conflict`
   * and an expired or re-leased request must be observed again rather than replayed.
   * @param requestId - the intervention request identifier.
   * @param approve - whether to approve the requested intervention.
   */
  async decideIntervention(requestId: string, approve: boolean): Promise<InterventionDecideResponse> {
    return await this.send<InterventionDecideResponse>(
      'POST',
      `/watchdog/interventions/${encodeURIComponent(requestId)}/decide`,
      WRITE_TIMEOUT_MS,
      undefined,
      undefined,
      { approve },
    )
  }

  /** `GET /health` (`§8.11`). */
  async health(): Promise<HealthResponse> {
    return await this.read<HealthResponse>('/health')
  }

  /** `GET /state` (`§8.11`). */
  async state(): Promise<StateResponse> {
    return await this.read<StateResponse>('/state')
  }

  /** `GET /llm/providers`. */
  async listLlmProviders(): Promise<{ readonly items: readonly PanelLlmProviderSummary[] }> {
    return await this.read<{ readonly items: readonly PanelLlmProviderSummary[] }>('/llm/providers')
  }

  /** `GET /llm/models`. */
  async listLlmModels(
    query: PanelLlmModelQuery = {},
  ): Promise<{ readonly items: readonly PanelLlmModelSummary[] }> {
    const qs = queryString({
      ...(query.provider === undefined ? {} : { provider: query.provider }),
      ...(query.includeHidden === true ? { includeHidden: 'true' } : {}),
    })
    return await this.read<{ readonly items: readonly PanelLlmModelSummary[] }>(`/llm/models${qs}`)
  }

  /** `GET /llm/models/{provider}/{modelId}/context-profile`. */
  async getLlmContextProfile(
    provider: string,
    modelId: string,
  ): Promise<Readonly<Record<string, unknown>>> {
    const encodedModel = modelId
      .split('/')
      .map(segment => encodeURIComponent(segment))
      .join('/')
    return await this.read<Readonly<Record<string, unknown>>>(
      `/llm/models/${encodeURIComponent(provider)}/${encodedModel}/context-profile`,
    )
  }

  /** `GET /llm/pools`. */
  async listLlmPools(): Promise<{ readonly pools: Readonly<Record<string, unknown>> }> {
    return await this.read<{ readonly pools: Readonly<Record<string, unknown>> }>('/llm/pools')
  }

  /** `POST /llm/pools/probe`. */
  async probeLlmPools(): Promise<{ readonly pools: Readonly<Record<string, unknown>> }> {
    return await this.send<{ readonly pools: Readonly<Record<string, unknown>> }>(
      'POST',
      '/llm/pools/probe',
      WRITE_TIMEOUT_MS,
      undefined,
      undefined,
      {},
    )
  }

  /** `GET /llm/defaults`. */
  async getLlmDefaults(): Promise<{ readonly defaults: PanelLlmDefaultSelection | null }> {
    return await this.read<{ readonly defaults: PanelLlmDefaultSelection | null }>('/llm/defaults')
  }

  /** `PUT /llm/defaults`. */
  async setLlmDefaults(
    input: PanelLlmDefaultSelection,
  ): Promise<{ readonly defaults: PanelLlmDefaultSelection }> {
    return await this.send<{ readonly defaults: PanelLlmDefaultSelection }>(
      'PUT',
      '/llm/defaults',
      WRITE_TIMEOUT_MS,
      undefined,
      undefined,
      input,
    )
  }

  /** `POST /llm/workbuddy/oauth/start`. */
  async startWorkBuddyOAuth(region: 'cn' | 'global' = 'cn'): Promise<PanelWorkBuddyOAuthStart> {
    return await this.send<PanelWorkBuddyOAuthStart>(
      'POST',
      '/llm/workbuddy/oauth/start',
      WRITE_TIMEOUT_MS,
      undefined,
      undefined,
      { region },
    )
  }

  /** `GET /llm/workbuddy/oauth/{state}`. */
  async pollWorkBuddyOAuth(state: string): Promise<PanelWorkBuddyOAuthPoll> {
    return await this.read<PanelWorkBuddyOAuthPoll>(
      `/llm/workbuddy/oauth/${encodeURIComponent(state)}`,
    )
  }

  /** `POST /llm/channel-pack/accounts`. */
  async addChannelPackAccount(
    input: PanelAddChannelPackAccountInput,
  ): Promise<PanelChannelPackAccountSummary> {
    return await this.send<PanelChannelPackAccountSummary>(
      'POST',
      '/llm/channel-pack/accounts',
      WRITE_TIMEOUT_MS,
      undefined,
      undefined,
      input,
    )
  }

  /** `DELETE /llm/channel-pack/accounts/{provider}/{accountId}`. */
  async removeChannelPackAccount(
    provider: string,
    accountId: string,
  ): Promise<{ readonly removed: boolean; readonly provider: string; readonly id: string }> {
    return await this.send<{ readonly removed: boolean; readonly provider: string; readonly id: string }>(
      'DELETE',
      `/llm/channel-pack/accounts/${encodeURIComponent(provider)}/${encodeURIComponent(accountId)}`,
      WRITE_TIMEOUT_MS,
    )
  }

  /** `POST /tasks` — submit a coding task bound to a workspace directory and LLM model. */
  async createTask(input: PanelCreateTaskInput): Promise<PanelCreateTaskResponse> {
    const key =
      input.idempotencyKey
      ?? commandKey('task', input.workspaceDir, input.provider ?? '', input.modelId ?? '', input.text.slice(0, 64))
    return await this.write<PanelCreateTaskResponse>('/tasks', input, key)
  }

  /** `GET /tickets/{id}/run-log`. */
  async getTicketRunLog(
    ticketId: string,
    options: { readonly afterSeq?: number; readonly limit?: number } = {},
  ): Promise<PanelTicketRunLogResponse> {
    const qs = queryString({
      ...(options.afterSeq === undefined ? {} : { afterSeq: options.afterSeq }),
      ...(options.limit === undefined ? {} : { limit: options.limit }),
    })
    return await this.read<PanelTicketRunLogResponse>(
      `/tickets/${encodeURIComponent(ticketId)}/run-log${qs}`,
    )
  }

  /**
   * Subscribe to `GET /tickets/{id}/events` Server-Sent Events using authenticated `fetch`
   * streaming so the bearer token stays in the `Authorization` header (never a URL query).
   * @returns disposer callback aborting the SSE connection cleanly.
   */
  subscribeTicketEvents(
    ticketId: string,
    onEvent: (event: PanelTicketRunEvent) => void,
    options: { readonly afterSeq?: number; readonly onError?: (error: unknown) => void } = {},
  ): () => void {
    const controller = new AbortController()
    const qs = queryString({
      ...(options.afterSeq === undefined ? {} : { afterSeq: options.afterSeq }),
    })
    const url = `${this.origin}/api/v1/tickets/${encodeURIComponent(ticketId)}/events${qs}`

    void (async () => {
      try {
        const response = await this.fetchImpl(url, {
          method: 'GET',
          headers: {
            'x-tzs-request': '1',
            authorization: `Bearer ${this.token}`,
            accept: 'text/event-stream',
          },
          signal: controller.signal,
        })
        if (!response.ok || response.body === null) {
          throw new PanelError('internal', `SSE stream refused with status ${String(response.status)}`, response.status)
        }
        const reader = response.body.getReader()
        const decoder = new TextDecoder()
        let buffer = ''
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          buffer += decoder.decode(value, { stream: true })
          for (;;) {
            const sepIdx = buffer.indexOf('\n\n')
            if (sepIdx === -1) break
            const rawBlock = buffer.slice(0, sepIdx)
            buffer = buffer.slice(sepIdx + 2)
            const dataLines = rawBlock
              .split(/\r?\n/u)
              .filter((line) => line.startsWith('data:'))
              .map((line) => line.slice(5).trimStart())
            if (dataLines.length === 0) continue
            try {
              const parsed = JSON.parse(dataLines.join('\n')) as PanelTicketRunEvent
              onEvent(parsed)
            } catch {
              // Ignore malformed SSE frames.
            }
          }
        }
      } catch (error) {
        if (!controller.signal.aborted) {
          options.onError?.(error)
        }
      }
    })()

    return () => {
      controller.abort()
    }
  }

  /** One read, retried on nothing: a read that failed was not a command that might apply twice. */
  private async read<T>(path: string): Promise<T> {
    return await this.send<T>('GET', path, READ_TIMEOUT_MS)
  }

  /**
   * One write, retried while the failure is transient and the command carries a key.
   *
   * Both conditions matter. A retry without an `Idempotency-Key` risks applying the command
   * twice; a retry of a `409` replays a decision somebody else already formed against a
   * revision the caller no longer holds.
   */
  private async write<T>(path: string, body: unknown, idempotencyKey: string, expectedRevision?: number): Promise<T> {
    let attempt = 0
    for (;;) {
      try {
        return await this.send<T>('POST', path, WRITE_TIMEOUT_MS, idempotencyKey, expectedRevision, body)
      } catch (error) {
        if (!(error instanceof PanelError)) throw error
        const delay = RETRY_DELAYS_MS[attempt]
        if (delay === undefined || !isTransient(error)) throw error
        attempt += 1
        await this.sleep(error.retryAfterMs ?? delay)
      }
    }
  }

  /** Issue one request and translate whatever came back into a value or a `PanelError`. */
  private async send<T>(
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    path: string,
    timeoutMs: number,
    idempotencyKey?: string,
    expectedRevision?: number,
    body?: unknown,
  ): Promise<T> {
    const headers: Record<string, string> = {
      // `§8.0`: the same-origin marker. A cross-origin `fetch` cannot set it, and the Host
      // answers identically to its absence and to a bad token.
      'x-tzs-request': '1',
      authorization: `Bearer ${this.token}`,
      accept: 'application/json',
    }
    if (body !== undefined) headers['content-type'] = 'application/json'
    if (idempotencyKey !== undefined) headers['idempotency-key'] = idempotencyKey
    if (expectedRevision !== undefined) headers['if-match'] = String(expectedRevision)

    let response: Response
    try {
      response = await this.fetchImpl(`${this.origin}/api/v1${path}`, {
        method,
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(timeoutMs),
      })
    } catch {
      // No response at all: the Host is gone, wedged, or the timeout fired. There is no code
      // to read, and inventing one from the message would be guessing.
      throw new PanelError('internal', `the host did not answer within ${String(timeoutMs)} ms`, 0)
    }

    const text = await response.text()
    let payload: unknown
    if (text !== '') {
      try {
        payload = JSON.parse(text)
      } catch {
        throw new PanelError('internal', 'the host answered with something that is not JSON', response.status)
      }
    }
    if (response.ok) return payload as T
    throw toPanelError(payload, response)
  }
}

/** Whether the Host said, by code, that the same request could work later. */
function isTransient(error: PanelError): boolean {
  // Only the codes whose meaning is "nothing was decided, come back": a busy resource and a
  // full queue. Everything else — a stale revision, an ended ticket, a malformed body — is an
  // answer, and repeating the question cannot change it.
  return error.code === 'rate-limited' || error.code === 'queue-full'
}

/** Translate `§8.0`'s error envelope into a `PanelError`. */
function toPanelError(payload: unknown, response: Response): PanelError {
  const envelope = (payload ?? {}) as { error?: Record<string, unknown> }
  const failure = envelope.error ?? {}
  const code = typeof failure['code'] === 'string' ? (failure['code'] as ErrorCode) : 'internal'
  const message = typeof failure['message'] === 'string' ? failure['message'] : `the host answered ${String(response.status)}`
  const traceId = typeof failure['traceId'] === 'string' ? failure['traceId'] : ''
  const details =
    typeof failure['details'] === 'object' && failure['details'] !== null
      ? (failure['details'] as Record<string, unknown>)
      : undefined
  const header = response.headers.get('retry-after')
  const retryAfterMs = header === null ? undefined : parseRetryAfter(header)
  return new PanelError(code, message, response.status, traceId, details, retryAfterMs)
}

/** `Retry-After` in seconds, which is the only form this Host sends. */
function parseRetryAfter(value: string): number | undefined {
  const seconds = Number(value)
  if (!Number.isFinite(seconds) || seconds < 0) return undefined
  return Math.ceil(seconds * 1_000)
}

/** Serialise only the query keys that were given, so a default is the Host's to pick. */
function queryString(query: Record<string, string | number | undefined>): string {
  const parts: string[] = []
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined) continue
    parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`)
  }
  return parts.length === 0 ? '' : `?${parts.join('&')}`
}
