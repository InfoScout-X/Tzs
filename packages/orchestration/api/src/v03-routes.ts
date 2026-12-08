// reuse-exempt: New Wave 2 management routes share the existing authenticated API transport.
import {
  ApiError, PAGED_SESSION_BUDGET, V03_ERROR_CODES, invalidParams,
  type PagedSessionIndexEntry, type PagedSessionPage, type ProviderHealthState,
  type RollbackOutcome, type TurnCheckpointManifest,
} from '@tzs/contracts'
import type { Principal, SerializedJson } from './transport.ts'

export interface FailoverSettings {
  readonly autoFailoverEnabled: boolean
  readonly failoverChain: readonly { readonly provider: string; readonly modelId: string }[]
}

export interface SessionPageInput {
  readonly cursor?: string
  readonly limit?: number
  readonly seqs?: readonly number[]
  readonly includeInternal: boolean
}

export interface CredentialSealingHealth {
  readonly backend: string
  readonly available: boolean
  readonly policy: 'strict' | 'warn-plaintext'
  readonly degraded: boolean
}

export type MemoryMutation =
  | { readonly action: 'consolidate'; readonly scope: string }
  | { readonly action: 'pin'; readonly scope: string; readonly memoryId: string; readonly pinned: boolean }
  | { readonly action: 'archive'; readonly scope: string; readonly memoryId: string }
  | { readonly action: 'rollback'; readonly scope: string; readonly memoryId: string; readonly targetVersion?: number }

export type AutoloopMutation =
  | { readonly action: 'pause'; readonly rule: string }
  | { readonly action: 'resume'; readonly rule: string }
  | { readonly action: 'replay'; readonly rule: string; readonly since: number }
  | { readonly action: 'answer'; readonly cardId: string; readonly choice?: number; readonly text?: string }

export interface V03ManagementPort {
  readonly checkpoints: {
    list(sessionId: string): Promise<readonly TurnCheckpointManifest[]>
    rollback(sessionId: string, turnSeq: number, options: { files?: readonly string[]; force?: boolean }): Promise<RollbackOutcome>
    redo(sessionId: string, checkpointId: string): Promise<RollbackOutcome>
  }
  readonly history: {
    index(sessionId: string, includeInternal: boolean, after: number, limit: number): Promise<readonly PagedSessionIndexEntry[]>
    page(sessionId: string, input: SessionPageInput): Promise<Extract<PagedSessionPage, { kind: 'full' }>>
  }
  readonly llm?: {
    settings(): FailoverSettings
    configure(settings: FailoverSettings): Promise<FailoverSettings>
    health(): readonly ProviderHealthState[]
    sealing?(): CredentialSealingHealth
    probe(provider: 'ollama' | 'lm-studio'): Promise<unknown>
  }
  readonly autoloop?: {
    status(): unknown
    why(runId: string): unknown
    wakeups(rule?: string): unknown
    mutate(input: AutoloopMutation, actor: Principal): unknown
    readonly settings?: {
      get(): Promise<unknown>
      put(input: unknown): Promise<unknown>
      probe(input: unknown): Promise<unknown>
    }
  }
  readonly memory: {
    entries(scope: string, limit: number, cursor?: string, memoryId?: string, query?: string): unknown
    stats(scope: string): unknown
    mutate(input: MemoryMutation, actor: Principal): unknown
  }
  readonly diagnostics: {
    checks(): Promise<unknown>
    bundle(): Promise<unknown>
  }
  killCua(): void
}

interface Request {
  readonly method: string
  readonly segments: readonly string[]
  readonly query: URLSearchParams
  readonly principal: Principal
  readonly traceId: string
}

interface Reply {
  readonly serializedJson?: SerializedJson
  readonly status: number
  readonly body: unknown
}

function object(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) invalidParams('body', 'Expected an object')
  return value as Record<string, unknown>
}

function string(key: string, value: unknown, max = 512): string {
  if (typeof value !== 'string' || value.trim() === '' || value.length > max) invalidParams(key, 'Expected a nonempty string')
  return value
}

function integer(key: string, value: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  const n = typeof value === 'string' && /^\d+$/u.test(value) ? Number(value) : value
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < min || n > max) invalidParams(key, 'Integer outside the allowed range')
  return n
}

function boolean(key: string, value: unknown): boolean {
  if (typeof value !== 'boolean') invalidParams(key, 'Expected a boolean')
  return value
}

function required<T>(port: T | undefined): T {
  if (port === undefined) throw new ApiError('internal', 'Host feature is unavailable')
  return port
}

/** Validate stored and API-supplied failover settings with the same route identifiers. */
export function parseFailoverSettings(value: unknown): FailoverSettings {
  const { autoFailoverEnabled, failoverChain } = object(value)
  if (!Array.isArray(failoverChain) || failoverChain.length > 32) invalidParams('failoverChain', 'Expected at most 32 routes')
  return {
    autoFailoverEnabled: boolean('autoFailoverEnabled', autoFailoverEnabled),
    failoverChain: failoverChain.map(item => {
      const { provider, modelId } = object(item)
      return { provider: string('provider', provider), modelId: string('modelId', modelId) }
    }),
  }
}

function scope(value: unknown): string {
  return string('scope', value).normalize('NFC').trim()
}

function pageInput(query: URLSearchParams): SessionPageInput {
  const cursor = query.get('cursor')
  const limit = query.get('limit')
  const seqs = query.get('seqs')
  const selected = seqs?.split(',')
  if (selected !== undefined && selected.length > 40) invalidParams('seqs', 'Expected at most 40 sequences')
  return {
    includeInternal: query.get('includeInternal') === '1',
    ...(cursor === null ? {} : { cursor: String(integer('cursor', cursor)) }),
    ...(limit === null ? {} : { limit: integer('limit', limit, 1, 20) }),
    ...(selected === undefined ? {} : { seqs: selected.map(value => integer('seqs', value)) }),
  }
}

function sessionId(segment: string | undefined): string {
  try {
    const id = decodeURIComponent(segment ?? '')
    if (/^[A-Za-z0-9_-]{1,128}$/u.test(id)) return id
  } catch {
    // Fall through to the same path validation error.
  }
  return invalidParams('sessionId', 'Invalid session identifier')
}

function indexPage(entries: readonly PagedSessionIndexEntry[], after: number, limit: number): PagedSessionPage {
  const items: PagedSessionIndexEntry[] = []
  const limitBytes = PAGED_SESSION_BUDGET.maxResponseBytes
  let bytes = Buffer.byteLength(JSON.stringify({ kind: 'index', items, nextCursor: String(Number.MAX_SAFE_INTEGER) }))
  for (const entry of entries) {
    if (entry.seq <= after) continue
    bytes += Buffer.byteLength(JSON.stringify(entry)) + Number(items.length > 0)
    if (items.length === limit || bytes > limitBytes) {
      return { kind: 'index', items, nextCursor: String(items.at(-1)?.seq ?? after) }
    }
    items.push(entry)
  }
  return { kind: 'index', items, nextCursor: null }
}

/** Serialize each item once, validating byte caps on the exact text sent. */
function serializeBodyPage(page: Extract<PagedSessionPage, { kind: 'full' }>): SerializedJson {
  const start = '{"kind":"full","items":['
  const end = '],"nextCursor":' + JSON.stringify(page.nextCursor) + '}'
  let bytes = Buffer.byteLength(start) + Buffer.byteLength(end)
  const chunks = [start]
  const tooLarge = () => new ApiError('budget-exceeded', 'Session page exceeds the response byte budget')
  for (const [index, item] of page.items.entries()) {
    const text = JSON.stringify(item)
    const itemBytes = Buffer.byteLength(text)
    bytes += itemBytes + Number(index !== 0)
    if (itemBytes > PAGED_SESSION_BUDGET.maxMessageBytes || bytes > PAGED_SESSION_BUDGET.maxResponseBytes) {
      throw tooLarge()
    }
    if (index !== 0) chunks.push(',')
    chunks.push(text)
  }
  if (bytes > PAGED_SESSION_BUDGET.maxResponseBytes) throw tooLarge()
  chunks.push(end)
  return { chunks, bytes }
}
function memoryMutation(action: MemoryMutation['action'], body: Record<string, unknown>): MemoryMutation {
  const selected = scope(body['scope'])
  if (action === 'consolidate') return { action, scope: selected }
  const memoryId = string('memoryId', body['memoryId'])
  if (action === 'pin') return { action, scope: selected, memoryId, pinned: boolean('pinned', body['pinned']) }
  if (action === 'archive') return { action, scope: selected, memoryId }
  const version = body['targetVersion']
  return { action, scope: selected, memoryId, ...(version === undefined ? {} : { targetVersion: integer('targetVersion', version, 1) }) }
}

function autoloopMutation(action: AutoloopMutation['action'], body: Record<string, unknown>): AutoloopMutation {
  if (action === 'answer') {
    const cardId = string('cardId', body['cardId'])
    const choice = body['choice']
    const text = body['text']
    if (choice === undefined && text === undefined) invalidParams('answer', 'Expected a choice or text')
    return { action, cardId, ...(choice === undefined ? {} : { choice: integer('choice', choice) }),
      ...(text === undefined ? {} : { text: string('text', text, 8192) }) }
  }
  const rule = string('rule', body['rule'])
  return action === 'replay' ? { action, rule, since: integer('since', body['since']) } : { action, rule }
}

const PATHS = new Set([
  'GET sessions/*/index', 'GET sessions/*/pages', 'GET sessions/*/full', 'GET sessions/*/checkpoints',
  'POST sessions/*/checkpoints/rollback', 'POST sessions/*/checkpoints/redo',
  'GET llm/failover', 'PUT llm/failover', 'GET llm/health', 'POST llm/local/probe',
  'GET autoloop/config', 'PUT autoloop/config', 'POST autoloop/feishu/probe',
  'GET autoloop/status', 'GET autoloop/why', 'GET autoloop/wakeups',
  'POST autoloop/pause', 'POST autoloop/resume', 'POST autoloop/replay', 'POST autoloop/answer',
  'GET memory/entries', 'GET memory/stats', 'POST memory/consolidate', 'POST memory/pin',
  'POST memory/archive', 'POST memory/rollback', 'GET diagnostics/checks', 'POST diagnostics/bundle', 'POST cua/kill',
])

export async function routeV03(
  request: Request, port: V03ManagementPort | undefined, readBody: () => Promise<unknown>,
): Promise<Reply | undefined> {
  const { method, segments, query, principal } = request
  const [group, name, third, fourth] = segments
  const path = group === 'sessions' ? [group, '*', ...segments.slice(2)] : segments
  if (!PATHS.has(method + ' ' + path.join('/'))) return undefined
  if (principal !== 'root_user' && principal !== 'admin') throw new ApiError('unauthorized')
  const host = required(port)
  const reply = (body: unknown): Reply => ({ status: 200, body })

  try {
    if (group === 'sessions') {
      const id = sessionId(name)
      if (third === 'index') {
        const after = query.has('cursor') ? integer('cursor', query.get('cursor')) : -1
        const limit = query.has('limit') ? integer('limit', query.get('limit'), 1, 1000) : 1000
        return reply(indexPage(await host.history.index(id, query.get('includeInternal') === '1', after, limit), after, limit))
      }
      if (third === 'pages' || third === 'full') {
        const page = await host.history.page(id, pageInput(query))
        return { ...reply(page), serializedJson: serializeBodyPage(page) }
      }
      if (method === 'GET') return reply({ items: await host.checkpoints.list(id) })
      const body = object(await readBody())
      if (fourth === 'redo') {
        return reply(await host.checkpoints.redo(id, string('checkpointId', body['checkpointId'] ?? body['undoCheckpointId'])))
      }
      const { files, force, turnSeq } = body
      if (files !== undefined && (!Array.isArray(files) || files.length > 256 || files.length === 0)) {
        invalidParams('files', 'Expected one to 256 paths')
      }
      return reply(await host.checkpoints.rollback(id, integer('turnSeq', turnSeq), {
        ...(files === undefined ? {} : { files: files.map(value => string('files', value, 4096)) }),
        ...(force === undefined ? {} : { force: boolean('force', force) }),
      }))
    }
    if (group === 'llm') {
      const llm = required(host.llm)
      if (name === 'health') {
        const sealing = llm.sealing?.()
        return reply({ providers: llm.health(), ...(sealing === undefined ? {} : { sealing }) })
      }
      if (name === 'failover') return reply(method === 'GET' ? llm.settings() : await llm.configure(parseFailoverSettings(await readBody())))
      const provider = object(await readBody())['provider']
      if (provider !== 'ollama' && provider !== 'lm-studio') invalidParams('provider', 'Expected ollama or lm-studio')
      return reply(await llm.probe(provider))
    }
    if (group === 'autoloop') {
      const loop = required(host.autoloop)
      if (name === 'config') {
        const settings = required(loop.settings)
        return reply(await (method === 'GET' ? settings.get() : settings.put(await readBody())))
      }
      if (name === 'feishu' && third === 'probe') return reply(await required(loop.settings).probe(await readBody()))
      if (name === 'status') return reply(loop.status())
      if (name === 'why') return reply(loop.why(string('runId', query.get('runId'))))
      if (name === 'wakeups') return reply(loop.wakeups(query.get('rule') ?? undefined))
      return reply(loop.mutate(autoloopMutation(name as AutoloopMutation['action'], object(await readBody())), principal))
    }
    if (group === 'memory') {
      if (method !== 'GET') return reply(host.memory.mutate(memoryMutation(name as MemoryMutation['action'], object(await readBody())), principal))
      const selected = scope(query.get('scope'))
      if (name === 'stats') return reply(host.memory.stats(selected))
      const limit = integer('limit', query.get('limit') ?? '25', 1, 100)
      const q = query.get('q') ?? undefined
      return reply(host.memory.entries(selected, limit, query.get('cursor') ?? undefined, query.get('memoryId') ?? undefined,
        q === undefined ? undefined : string('q', q, 1_000)))
    }
    if (group === 'diagnostics') return reply(await (method === 'POST' ? host.diagnostics.bundle() : host.diagnostics.checks()))
    host.killCua()
    return reply({ killed: true })
  } catch (error) {
    if (!(error instanceof Error) || !('code' in error)) throw error
    const code = error.code
    const { E16, E17, E20, E21, E26, E28, E31, E32 } = V03_ERROR_CODES
    const failure = (status: number, message: string, detail?: Readonly<Record<string, unknown>>): Reply =>
      ({ status, body: { error: { code, message, traceId: request.traceId, ...detail } } })
    switch (code) {
      case E16: return failure(409, 'Workspace files changed since the checkpoint',
        { conflicts: 'conflicts' in error && Array.isArray(error.conflicts) ? error.conflicts : [] })
      case E17: return failure(404, 'Checkpoint not found')
      case E20: return failure(503, 'No configured provider is available',
        { manualCandidates: 'manualCandidates' in error && Array.isArray(error.manualCandidates) ? error.manualCandidates : [] })
      case E21: return failure(422, 'Configured models do not meet request capabilities')
      case E26: return failure(403, 'Taint policy blocked the requested action')
      case E28: return failure(422, 'Diagnostic archive failed its redaction check')
      case E31: return failure(409, 'Desktop action was killed or denied')
      case E32: return failure(422, 'Session metadata could not be verified')
      default: throw error
    }
  }
}
