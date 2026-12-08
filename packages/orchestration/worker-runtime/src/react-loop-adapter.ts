/**
 * Unified `ReactLoopAgent` worker adapter for SuperAgent (`§5.1`, Slice S8).
 *
 * Implements {@link WorkerSessionAdapter} directly atop the canonical Cordis
 * `ReactLoopAgent` (`@tzs/agent-loop`) so SuperAgent Workers and Direct Chat
 * share one execution kernel while remaining strictly isolated by
 * `SessionHeader.ownerKind` (`'superagent-worker'` vs `'direct'`), per-agent
 * tool scoping/guards (`WORKER_FORBIDDEN_TOOLS`), and step-cap budgets
 * (`defaultMaxSteps = 48` for Workers vs `100` for Direct Chat).
 *
 * @module @tzs/worker-runtime/react-loop-adapter
 */

import { randomUUID } from 'node:crypto'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { deliveryPath, type ToolReceipt } from '@tzs/contracts'
import { Context } from '@tzs/cordis'
import {
  AgentRegistry,
  type AgentHandle,
  type AssistantStreamFrame,
} from '@tzs/agent'
import { AgentLoop, reconcileContextCheckpoints, type ContextForgeBridgeState } from '@tzs/agent-loop'
import {
  ReasoningEffortId,
  LlmService,
  createUserMessage,
  type LlmCompletionResult,
  type LlmContentPart,
  type LlmProviderAdapter,
  type LlmRequest,
  type LlmStreamChunk,
} from '@tzs/llm'
import * as llmRetry from '@tzs/llm-retry'
import {
  SessionId,
  SessionStore,
  type SessionEvent,
} from '@tzs/session'
import { SessionProjectionRegistry } from '@tzs/session-projection'
import * as sessionPersistenceSqlite from '@tzs/session-persistence-sqlite'
import SystemPrompt from '@tzs/system-prompt'
import TokenMeter from '@tzs/token-meter'
import {
  ToolsService,
  type JsonSchemaNode,
  type ToolDefinition,
} from '@tzs/tools'
import * as nativeToolExecutor from '@tzs/tool-executor-native'
import { TokenCalibrator, createCompactionSnapshotPolicy } from '@tzs/context-forge'
import type { AmeMemoryStore, MemorySearchable } from '@tzs/ame-memory'
import { verifyDelivery } from './delivery-verifier.ts'
import type { AgentRunStore } from './run-store.ts'
import type {
  LaunchTurnContext,
  SteerContext,
  SteerReceipt,
  WorkerSessionAdapter,
  WorkerTurnResult,
} from './runtime.ts'
import { WORKER_FORBIDDEN_TOOLS, isWorkerToolForbidden } from './preset.ts'
import {
  CODING_TOOL_DEFINITIONS,
  CodingToolExecutor,
} from './tools/index.ts'
import {
  resolveExactModel,
  type CodingAgentLlmPort,
} from './coding-agent.ts'

/** Default per-turn step cap for SuperAgent Workers (`§5.1`, Slice S8). */
export const DEFAULT_WORKER_MAX_STEPS = 48

/** Default per-turn step cap for Direct Chat sessions (`§5.1`, Slice S8). */
export const DEFAULT_DIRECT_CHAT_MAX_STEPS = 100

/** Configuration for {@link ReactLoopWorkerAdapter}. */
export interface ReactLoopWorkerAdapterOptions {
  /** Canonical LLM port/registry used for model selection and provider bridging. */
  readonly llm: CodingAgentLlmPort
  /** Optional durable run event store (`agent-runs.sqlite`) for UI timeline streaming. */
  readonly runStore?: AgentRunStore
  /** Optional AME memory store mounted onto `ctx.ameMemory` and used for episode capture. */
  readonly memory?: AmeMemoryStore
  readonly contextForge?: ContextForgeBridgeState
  /** Shared host service for adapters that own their own Cordis context. */
  readonly llmService?: LlmService
  /** Mount optional host-owned runtime plugins on the owned session context. */
  readonly configureContext?: (context: Context) => Promise<void>
  /**
   * Optional pre-booted Cordis `Context` already providing `sessions`,
   * `sessionProjections`, `sessionPersistence`, `llm`, `systemPrompt`, `tools`,
   * `tokenMeter`, `agents`, and `AgentLoop`. When supplied, Direct Chat and
   * SuperAgent Worker execute inside the exact same Cordis host process.
   */
  readonly sharedContext?: Context
  /**
   * Directory root used for durable SQLite Session storage (`<stateDir>/sessions`)
   * when this adapter owns its own Cordis `Context`. Ignored when `sharedContext`
   * is provided.
   */
  readonly stateDir?: string
  /** Default step cap for Worker turns (defaults to {@link DEFAULT_WORKER_MAX_STEPS} = 48). */
  readonly defaultMaxSteps?: number
  /** Extra toolchain `bin/` directories prepended to shell tool `PATH`. */
  readonly extraToolchainDirs?: readonly string[]
  /** Optional callback to resolve the originating trigger prompt text by trigger ID. */
  readonly resolveOriginPrompt?: (triggerId: string) => string | undefined
  /** Optional callback to enqueue durable `memory-consolidate` effects after episode capture. */
  readonly enqueueMemoryConsolidate?: (episodeId: string, scope: string) => void
}

interface ActiveTurnState {
  readonly ticketId: string
  readonly assignmentId: string
  readonly sessionId: string
  readonly workspaceRoot: string
  readonly allowedTools: ReadonlySet<string>
  readonly approvalRequiredTools: ReadonlySet<string>
  readonly maxSteps: number
  readonly abortController: AbortController
  readonly toolExecutor: CodingToolExecutor
  readonly textChunks: string[]
  readonly reasoningChunks: string[]
  readonly changedFiles: Set<string>
  readonly toolReceipts: ToolReceipt[]
  readonly toolCallsRun: string[]
  stepCount: number
  stepLimitReached: boolean
  cancelled: boolean
  cancelReason: string | undefined
  turnError: string | undefined
}

interface LiveWorkerSession {
  readonly handle: AgentHandle
  readonly sessionId: string
  readonly ticketId: string
  activeTurn: ActiveTurnState | undefined
}

const SUPPORTED_SCHEMA_KEYS = new Set([
  'type',
  'oneOf',
  'properties',
  'required',
  'additionalProperties',
  'items',
  'enum',
  'const',
  'description',
  'title',
  'default',
  'examples',
])

function sanitizeSchemaNode(raw: unknown): JsonSchemaNode {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return {}
  }
  const source = raw as Record<string, unknown>
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(source)) {
    if (!SUPPORTED_SCHEMA_KEYS.has(key)) continue
    if (key === 'properties' && value !== null && typeof value === 'object' && !Array.isArray(value)) {
      const props: Record<string, JsonSchemaNode> = {}
      for (const [propName, propSchema] of Object.entries(value as Record<string, unknown>)) {
        props[propName] = sanitizeSchemaNode(propSchema)
      }
      out.properties = props
    } else if (key === 'items') {
      out.items = sanitizeSchemaNode(value)
    } else if (key === 'oneOf' && Array.isArray(value)) {
      out.oneOf = value.map(item => sanitizeSchemaNode(item))
    } else {
      out[key] = value
    }
  }
  return out as JsonSchemaNode
}

function buildWorkerSystemPrompt(
  workspaceRoot: string,
  allowedTools: readonly string[],
  recoveryNote?: string,
): string {
  const lines = [
    'You are Tzs SuperAgent Worker running on the unified ReactLoopAgent kernel.',
    'Complete the assigned task autonomously using only the provided scoped tools.',
    `Workspace root: ${workspaceRoot}`,
    `Allowed tools: ${allowedTools.join(', ') || '(none)'}`,
    'Rules:',
    '1. Inspect relevant files before editing.',
    '2. Keep changes minimal, verified, and strictly inside the workspace root.',
    '3. Verify edits with tests or build commands when applicable.',
    '4. End with a concise English summary of what was changed and verified.',
  ]
  if (recoveryNote !== undefined && recoveryNote.trim() !== '') {
    lines.push(`Recovery context:\n${recoveryNote.trim()}`)
  }
  return lines.join('\n')
}

function buildInitialUserPrompt(
  ctx: LaunchTurnContext,
  originPrompt: string | undefined,
): string {
  const sections: string[] = []
  if (originPrompt !== undefined && originPrompt.trim() !== '') {
    sections.push(`Task Request:\n${originPrompt.trim()}`)
  } else {
    sections.push(`Task Ticket: ${ctx.ticketId} (assignment ${ctx.assignmentId})`)
  }
  const queuedTexts = ctx.inputs
    .map(item => item.text?.trim() ?? '')
    .filter(text => text.length > 0)
  if (queuedTexts.length > 0) {
    sections.push(`Additional Instructions:\n${queuedTexts.join('\n\n')}`)
  }
  if (ctx.deliveryContract !== undefined) {
    sections.push('Declared file delivery checks. Treat expectedText as literal file contents.\n'
      + JSON.stringify(ctx.deliveryContract.checks))
  }
  if (ctx.attempt > 1) {
    sections.push(`Continue from attempt #${String(ctx.attempt)} and complete remaining work.`)
  }
  return sections.join('\n\n')
}

function createPortProviderAdapter(
  providerId: string,
  port: CodingAgentLlmPort,
): LlmProviderAdapter {
  return {
    id: providerId,
    displayName: providerId,
    routes: [providerId],
    listModels: () => port.listModels().filter(m => m.provider === providerId),
    resolveModel: (modelId: string) => {
      if (port.resolveModel !== undefined) {
        return port.resolveModel(providerId, modelId)
      }
      return port.listModels().find(m => m.provider === providerId && m.id === modelId)
    },
    complete: async (request: LlmRequest, signal?: AbortSignal): Promise<LlmCompletionResult> => {
      let text = ''
      let reasoning = ''
      let finishReason: LlmCompletionResult['finishReason'] = 'stop'
      let usage: LlmCompletionResult['usage'] = {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        totalPromptTokens: 0,
        totalTokens: 0,
      }
      const toolCalls: Array<{
        readonly type: 'tool-call'
        readonly id: string
        readonly name: string
        readonly arguments: string
      }> = []
      for await (const chunk of port.stream(providerId, request, signal)) {
        if (chunk.type === 'text-delta') text += chunk.text
        else if (chunk.type === 'reasoning-delta') reasoning += chunk.text
        else if (chunk.type === 'tool-call') {
          toolCalls.push({
            type: 'tool-call',
            id: chunk.id,
            name: chunk.name,
            arguments: chunk.arguments,
          })
        } else if (chunk.type === 'usage') usage = chunk.usage
        else if (chunk.type === 'finish') finishReason = chunk.finishReason
      }
      const content: LlmContentPart[] = [
        ...(reasoning.length > 0 ? [{ type: 'reasoning' as const, text: reasoning }] : []),
        ...(text.length > 0 ? [{ type: 'text' as const, text }] : []),
        ...toolCalls,
      ]
      return {
        provider: providerId,
        model: request.model,
        content,
        text,
        ...(reasoning.length > 0 ? { reasoningText: reasoning } : {}),
        toolCalls,
        finishReason,
        usage,
      }
    },
    stream: (request: LlmRequest, signal?: AbortSignal): AsyncIterable<LlmStreamChunk> =>
      port.stream(providerId, request, signal),
  }
}

function isFullProviderAdapter(candidate: unknown): candidate is LlmProviderAdapter {
  if (candidate === null || typeof candidate !== 'object') return false
  const record = candidate as Partial<LlmProviderAdapter>
  return typeof record.id === 'string'
    && typeof record.listModels === 'function'
    && typeof record.resolveModel === 'function'
    && typeof record.complete === 'function'
    && typeof record.stream === 'function'
}

const TOOL_OUTPUT_SCHEMA: JsonSchemaNode = {
  type: 'object',
  properties: {
    ok: { type: 'boolean' },
    output: { type: 'string' },
  },
  required: ['ok', 'output'],
  additionalProperties: false,
}

/**
 * SuperAgent Worker adapter backed by the unified Cordis {@link AgentLoop}
 * (`ReactLoopAgent`).
 */
export class ReactLoopWorkerAdapter implements WorkerSessionAdapter {
  private readonly defaultMaxSteps: number
  private readonly sessions = new Map<string, LiveWorkerSession>()
  private readonly bridgedProviders = new Map<string, () => void>()
  private ownedContext: Context | undefined
  private ephemeralStateDir: string | undefined
  private bootPromise: Promise<Context> | undefined
  private disposed = false

  constructor(private readonly options: ReactLoopWorkerAdapterOptions) {
    this.defaultMaxSteps = Math.max(1, options.defaultMaxSteps ?? DEFAULT_WORKER_MAX_STEPS)
  }

  /** Expose the underlying Cordis `Context` once booted (for diagnostics and tests). */
  async getContext(): Promise<Context> {
    return this.ensureContext()
  }

  hasLiveSession(sessionId: string): boolean {
    return this.sessions.has(sessionId)
  }

  async launchTurn(ctx: LaunchTurnContext): Promise<WorkerTurnResult> {
    if (this.disposed) {
      return {
        report: 'failed',
        summary: 'Worker adapter has been disposed.',
      }
    }

    const ticketConfig = this.options.runStore?.getTicketConfig(ctx.ticketId)
    if (ctx.deliveryContract !== undefined && ticketConfig?.workspaceDir === undefined) {
      const delivery = await verifyDelivery(undefined, ctx.deliveryContract, [], new Set())
      const summary = 'A bounded workspace is required to verify this delivery.'
      this.options.runStore?.appendEvent({
        ticketId: ctx.ticketId, assignmentId: ctx.assignmentId, kind: 'run-finished', step: 0,
        payload: { state: 'blocked', summary, verification: delivery.verification },
      })
      return { report: 'blocked', summary, payload: { delivery } }
    }

    const runtimeCtx = await this.ensureContext()
    this.syncProvidersToContext(runtimeCtx)
    const workspaceRoot = resolve(ticketConfig?.workspaceDir ?? process.cwd())
    // The ticket snapshot is the only model source. A missing/deleted model fails this turn
    // with an explicit reason instead of silently switching to another model (`§8.4`).
    const snapshot = this.options.runStore?.getTicketModelSnapshot(ctx.ticketId)
    const selection = snapshot === undefined
      ? undefined
      : resolveExactModel(this.options.llm, snapshot)
    if (snapshot === undefined || selection === undefined) {
      const errorCode = snapshot === undefined ? 'MODEL_NOT_BOUND' : 'MODEL_ROUTE_INVALID'
      const error = snapshot === undefined
        ? 'No model snapshot is bound to this ticket. Create the task again so a SuperAgent model is bound.'
        : `Bound model ${snapshot.provider} · ${snapshot.modelId} is unavailable. The run was not switched to another model.`
      this.options.runStore?.appendEvent({
        ticketId: ctx.ticketId,
        assignmentId: ctx.assignmentId,
        kind: 'run-failed',
        step: 0,
        payload: {
          error,
          errorCode,
          ...(snapshot === undefined
            ? {}
            : {
                provider: snapshot.provider,
                modelId: snapshot.modelId,
                modelSource: snapshot.source,
                boundAt: snapshot.boundAt,
              }),
        },
      })
      return { report: 'failed', summary: error }
    }
    const reasoningEffort = snapshot?.reasoningEffort

    // Ensure the chosen provider is registered on the Cordis LlmService.
    this.ensureProviderRegistered(runtimeCtx, selection.provider)

    const allowedTools: string[] = ctx.toolSurface.filter(name => !isWorkerToolForbidden(name))
    const allowedSet = new Set<string>(allowedTools)
    const permissionPreset = ticketConfig?.permissionPreset
    const effectiveMaxSteps = Math.max(1, ticketConfig?.maxSteps ?? this.defaultMaxSteps)

    const turnState: ActiveTurnState = {
      ticketId: ctx.ticketId,
      assignmentId: ctx.assignmentId,
      sessionId: ctx.sessionId,
      workspaceRoot,
      allowedTools: allowedSet,
      approvalRequiredTools: new Set(ctx.approvalRequiredTools),
      maxSteps: effectiveMaxSteps,
      abortController: new AbortController(),
      toolExecutor: new CodingToolExecutor(
        workspaceRoot,
        {
          ...(permissionPreset === undefined ? {} : { permissionPreset }),
          ...(this.options.extraToolchainDirs === undefined ? {} : { extraToolchainDirs: this.options.extraToolchainDirs }),
          resolveSpillReadPath: path => runtimeCtx.get('spillStore')?.resolveReadPath?.({ sessionId: SessionId(ctx.sessionId) }, path),
        },
      ),
      textChunks: [],
      reasoningChunks: [],
      changedFiles: new Set<string>(),
      toolReceipts: [],
      toolCallsRun: [],
      stepCount: 0,
      stepLimitReached: false,
      cancelled: false,
      cancelReason: undefined,
      turnError: undefined,
    }

    const originPrompt = this.options.resolveOriginPrompt?.(ctx.ticket.origin.triggerId)
    const userPrompt = buildInitialUserPrompt(ctx, originPrompt)

    this.options.runStore?.appendEvent({
      ticketId: ctx.ticketId,
      assignmentId: ctx.assignmentId,
      kind: 'run-started',
      step: 0,
      payload: {
        sessionId: ctx.sessionId,
        attempt: ctx.attempt,
        provider: selection.provider,
        modelId: selection.model.id,
        modelSource: snapshot.source,
        boundAt: snapshot.boundAt,
        ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
        workspaceRoot,
        maxSteps: effectiveMaxSteps,
        allowedTools,
      },
    })

    const liveSession = await this.acquireOrResumeSession(
      runtimeCtx,
      ctx,
      workspaceRoot,
      selection.provider,
      selection.model.id,
    )

    liveSession.activeTurn = turnState

    const agent = liveSession.handle.agent
    const startSeq = Math.max(0, Number(agent.session.seq) + 1)
    const disposers: Array<() => void> = []

    try {
      // 1. Update model selection if changed across assignments.
      const currentModel = agent.model.current()
      if (
        currentModel === undefined
        || currentModel.provider !== selection.provider
        || currentModel.model !== selection.model.id
        || (reasoningEffort !== undefined && currentModel.reasoningEffort !== ReasoningEffortId(reasoningEffort))
      ) {
        agent.model.select({
          provider: selection.provider,
          model: selection.model.id,
          ...(reasoningEffort === undefined ? {} : { reasoningEffort: ReasoningEffortId(reasoningEffort) }),
        })
      }

      // 2. Scope system prompt for this turn.
      disposers.push(
        agent.ctx.systemPrompt.section({
          name: 'superagent-worker:system',
          order: 100,
          interpolate: false,
          text: buildWorkerSystemPrompt(workspaceRoot, allowedTools, ctx.recoveryNote),
        }),
      )

      // 3. Enforce hard worker tool restrictions & monotonic guard.
      const restrictableForbidden = WORKER_FORBIDDEN_TOOLS.filter(
        name => runtimeCtx.tools.get(name) !== undefined,
      )
      if (restrictableForbidden.length > 0) {
        disposers.push(agent.ctx.tools.restrict({ deny: restrictableForbidden }))
      }
      disposers.push(
        agent.ctx.tools.guard((exec) => {
          if (isWorkerToolForbidden(exec.name)) {
            return {
              code: 'WORKER_TOOL_FORBIDDEN',
              reason: `Tool "${exec.name}" is forbidden inside SuperAgent Worker sessions`,
            }
          }
          if (!allowedSet.has(exec.name)) {
            return {
              code: 'WORKER_TOOL_NOT_ALLOWED',
              reason: `Tool "${exec.name}" is not in the worker assignment allowlist`,
            }
          }
          if (!CODING_TOOL_DEFINITIONS.some(def => def.name === exec.name)) {
            if (turnState.approvalRequiredTools.has(exec.name)) {
              return { code: 'WORKER_APPROVAL_REQUIRED', reason: 'Tool approval is unavailable for unattended workers' }
            }
            if (permissionPreset !== undefined) {
              return { code: 'WORKER_TOOL_NOT_ALLOWED', reason: 'This preset permits only built-in filesystem tools' }
            }
          }
          return undefined
        }),
      )

      // 4. Register scoped CodingToolExecutor tool definitions for the allowed tools.
      for (const toolDef of CODING_TOOL_DEFINITIONS) {
        if (!allowedSet.has(toolDef.name)) continue
        disposers.push(
          agent.ctx.tools.register(
            this.buildScopedToolDefinition(toolDef, turnState),
          ),
        )
      }

      // 5. Enforce per-turn step cap and emit `step-started`.
      disposers.push(
        agent.ctx.on('agent/pre-step', async (payload, next) => {
          if (payload.step > turnState.maxSteps) {
            turnState.stepLimitReached = true
            return { kind: 'reject' }
          }
          turnState.stepCount = payload.step
          this.options.runStore?.appendEvent({
            ticketId: ctx.ticketId,
            assignmentId: ctx.assignmentId,
            kind: 'step-started',
            step: payload.step,
            payload: { step: payload.step, turn: payload.turn, maxSteps: turnState.maxSteps },
          })
          return next()
        }),
      )

      // 6. Stream assistant deltas to AgentRunStore.
      disposers.push(
        agent.ctx.on('agent/assistant-stream', ({ frame }: { frame: AssistantStreamFrame }) => {
          if (frame.type !== 'chunk') return
          if (frame.chunk.type === 'text-delta' && frame.chunk.text.length > 0) {
            turnState.textChunks.push(frame.chunk.text)
            this.options.runStore?.appendEvent({
              ticketId: ctx.ticketId,
              assignmentId: ctx.assignmentId,
              kind: 'text-delta',
              step: turnState.stepCount,
              payload: { text: frame.chunk.text, step: turnState.stepCount },
            })
          } else if (frame.chunk.type === 'reasoning-delta' && frame.chunk.text.length > 0) {
            turnState.reasoningChunks.push(frame.chunk.text)
            this.options.runStore?.appendEvent({
              ticketId: ctx.ticketId,
              assignmentId: ctx.assignmentId,
              kind: 'reasoning-delta',
              step: turnState.stepCount,
              payload: { text: frame.chunk.text, step: turnState.stepCount },
            })
          }
        }),
      )

      // 7. Capture agent loop errors without crashing the host process.
      disposers.push(
        agent.ctx.on('agent/error', ({ error }) => {
          const message = error instanceof Error ? error.message : String(error)
          turnState.turnError = message
        }),
      )

      // 8. Capture durable session `turn/end` outcome.
      let turnEndEvent: Extract<SessionEvent, { type: 'turn/end' }> | undefined
      disposers.push(
        agent.ctx.on('session/event', (session, event) => {
          if (session !== agent.session) return
          if (event.type === 'turn/end') {
            turnEndEvent = event
          }
        }),
      )

      // 9. Enqueue the initial user prompt into the ReactLoopAgent and await completion.
      const userMessage = createUserMessage({
        content: [{ type: 'text', text: userPrompt }],
        source: { kind: 'user' },
      })
      agent.followup(userMessage)
      await agent.whenIdle()

      // Flush durable SQLite Session v4 log before reporting turn settlement.
      await runtimeCtx.sessionPersistence.flush()

      const finalText = turnState.textChunks.join('').trim()
      const endReason = turnEndEvent?.data.reason
      const delivery = await verifyDelivery(turnState.toolExecutor.guard, ctx.deliveryContract, turnState.toolReceipts, turnState.changedFiles)

      if (turnState.cancelled || endReason?.kind === 'aborted') {
        const reason = turnState.cancelReason ?? 'Worker turn cancelled.'
        this.options.runStore?.appendEvent({
          ticketId: ctx.ticketId,
          assignmentId: ctx.assignmentId,
          kind: 'run-cancelled',
          step: turnState.stepCount,
          payload: { reason, steps: turnState.stepCount, verification: delivery.verification },
        })
        return {
          report: 'dropped',
          summary: reason,
          payload: { delivery },
        }
      }

      if (turnState.stepLimitReached) {
        const summary = `Reached step limit (${String(turnState.maxSteps)} steps) without final completion; awaiting continuation.`
        const question = 'Confirm whether to continue execution or adjust instructions.'
        this.options.runStore?.appendEvent({
          ticketId: ctx.ticketId,
          assignmentId: ctx.assignmentId,
          kind: 'run-finished',
          step: turnState.stepCount,
          payload: { state: 'waiting', steps: turnState.stepCount, summary, verification: delivery.verification },
        })
        return {
          report: 'waiting',
          summary,
          ask: { question },
          payload: { delivery },
        }
      }

      if (turnState.turnError !== undefined || endReason?.kind === 'error') {
        const errorMsg =
          turnState.turnError
          ?? (endReason?.kind === 'error' ? endReason.error.message : 'Unknown worker turn error')
        this.options.runStore?.appendEvent({
          ticketId: ctx.ticketId,
          assignmentId: ctx.assignmentId,
          kind: 'run-failed',
          step: turnState.stepCount,
          payload: { error: errorMsg, steps: turnState.stepCount, verification: delivery.verification },
        })
        return {
          report: 'failed',
          summary: errorMsg,
          payload: { delivery },
        }
      }

      const report = delivery.verification.status === 'failed' || finalText === '' ? 'blocked' : 'ready'
      const summary = finalText || 'The worker returned no delivery report.'

      const endSeq = Math.max(startSeq, Number(agent.session.seq))
      this.captureAmeEpisode(ctx, startSeq, endSeq, summary, turnState)

      this.options.runStore?.appendEvent({
        ticketId: ctx.ticketId,
        assignmentId: ctx.assignmentId,
        kind: 'run-finished',
        step: turnState.stepCount,
        payload: {
          state: report,
          steps: turnState.stepCount,
          changedFiles: delivery.verification.changedFiles,
          verification: delivery.verification,
          summary: summary.slice(0, 500),
        },
      })

      return {
        report,
        summary,
        payload: { delivery },
      }
    } catch (error: unknown) {
      const errorMsg = error instanceof Error ? error.message : String(error)
      const delivery = await verifyDelivery(turnState.toolExecutor.guard, ctx.deliveryContract, turnState.toolReceipts, turnState.changedFiles)
      this.options.runStore?.appendEvent({
        ticketId: ctx.ticketId,
        assignmentId: ctx.assignmentId,
        kind: 'run-failed',
        step: turnState.stepCount,
        payload: { error: errorMsg, steps: turnState.stepCount, verification: delivery.verification },
      })
      return {
        report: 'failed',
        summary: errorMsg,
        payload: { delivery },
      }
    } finally {
      for (let i = disposers.length - 1; i >= 0; i -= 1) {
        try {
          disposers[i]!()
        } catch {
          // Best-effort cleanup of turn-scoped listeners and tools.
        }
      }
      if (liveSession.activeTurn === turnState) {
        liveSession.activeTurn = undefined
      }
    }
  }

  async steer(ctx: SteerContext): Promise<SteerReceipt> {
    const live = this.sessions.get(ctx.sessionId)
    if (live === undefined) {
      return {
        hostMessageId: `steer:expired:${ctx.inputId}`,
        consumed: false,
        applied: false,
      }
    }

    const steerMessage = createUserMessage({
      content: [{ type: 'text', text: `[Steer #${String(ctx.seq)}]: ${ctx.text}` }],
      source: { kind: 'user' },
    })
    live.handle.agent.steer(steerMessage)

    const hostMessageId = `steer:${ctx.inputId}:${String(ctx.seq)}`
    this.options.runStore?.appendEvent({
      ticketId: ctx.ticketId,
      assignmentId: ctx.assignmentId,
      kind: 'steer-received',
      step: live.activeTurn?.stepCount ?? 0,
      payload: { inputId: ctx.inputId, seq: ctx.seq, text: ctx.text, hostMessageId },
    })

    return {
      hostMessageId,
      consumed: true,
      applied: true,
      checkpointRef: `checkpoint:${ctx.sessionId}:${ctx.inputId}`,
    }
  }

  async cancelTurn(sessionId: string, _ticketId: string): Promise<void> {
    const live = this.sessions.get(sessionId)
    if (live === undefined) return
    if (live.activeTurn !== undefined) {
      live.activeTurn.cancelled = true
      live.activeTurn.cancelReason = 'Cancelled by operator.'
      live.activeTurn.abortController.abort('Cancelled by operator.')
    }
    live.handle.agent.cancel({ kind: 'user' })
  }

  /** Cancel all active worker turns and dispose live worker agent handles. */
  async cancelAll(): Promise<void> {
    const handles = [...this.sessions.values()]
    for (const live of handles) {
      if (live.activeTurn !== undefined) {
        live.activeTurn.cancelled = true
        live.activeTurn.cancelReason = 'Adapter shutdown'
        live.activeTurn.abortController.abort('Adapter shutdown')
      }
      live.handle.agent.cancel({ kind: 'user' })
    }
    for (const live of handles) {
      try {
        await live.handle.dispose()
      } catch {
        // Ignore teardown errors during shutdown.
      }
      this.sessions.delete(live.sessionId)
    }
  }

  /** Dispose all worker handles, bridged providers, and owned Cordis context (if any). */
  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    await this.cancelAll()
    for (const disposeProvider of this.bridgedProviders.values()) {
      try {
        disposeProvider()
      } catch {
        // Ignore provider disposer errors.
      }
    }
    this.bridgedProviders.clear()
    if (this.ownedContext !== undefined) {
      try {
        await this.ownedContext.fiber.dispose()
      } finally {
        this.ownedContext = undefined
      }
    }
    if (this.ephemeralStateDir !== undefined) {
      try {
        rmSync(this.ephemeralStateDir, { recursive: true, force: true })
      } catch {
        // Best-effort temp cleanup.
      }
      this.ephemeralStateDir = undefined
    }
  }

  // ----------------------------------------------------------------- internals

  private async ensureContext(): Promise<Context> {
    if (this.options.sharedContext !== undefined) {
      const targetCtx = this.options.sharedContext as unknown as {
        ameMemory?: MemorySearchable
      }
      if (this.options.memory !== undefined && targetCtx.ameMemory === undefined) {
        targetCtx.ameMemory = this.options.memory
      }
      return this.options.sharedContext
    }
    if (this.ownedContext !== undefined) return this.ownedContext
    if (this.bootPromise !== undefined) return this.bootPromise

    this.bootPromise = (async () => {
      const baseDir = this.options.stateDir ?? (() => {
        const dir = mkdtempSync(join(tmpdir(), 'tzs-worker-sessions-'))
        this.ephemeralStateDir = dir
        return dir
      })()
      const sessionsRoot = join(baseDir, 'sessions')
      mkdirSync(sessionsRoot, { recursive: true })

      const ctx = new Context()
      if (this.options.memory !== undefined) {
        ctx.provide('ameMemory', this.options.memory)
        ctx.provide('ameScopes', (session: import('@tzs/session').Session) => {
          const turn = this.sessions.get(session.id)?.activeTurn
          if (turn === undefined || session.header.ownerKind !== 'superagent-worker') return []
          const workspace = this.options.runStore?.getTicketConfig(turn.ticketId)?.workspaceDir
          if (workspace === undefined || resolve(workspace) !== session.header.cwd) return []
          return [`workspace:${session.header.cwd}`, `session:${session.id}`]
        })
      }
      ctx.provide('contextForge', this.options.contextForge ?? { calibrator: new TokenCalibrator() })
      if (this.options.contextForge !== undefined) {
        ctx.provide('compactionSnapshot', {
          ...createCompactionSnapshotPolicy(this.options.contextForge.calibrator),
          onCommitted: (session: import('@tzs/session').Session) => reconcileContextCheckpoints(ctx, session),
        })
      }

      await ctx.plugin(SessionStore)
      await ctx.plugin(SessionProjectionRegistry)
      await ctx.plugin(sessionPersistenceSqlite, {
        root: sessionsRoot,
        compression: 'none',
        listConcurrency: 2,
        frameEvents: 64,
      })
      if (this.options.llmService === undefined) await ctx.plugin(LlmService)
      else ctx.provide('llm', this.options.llmService)
      await ctx.plugin(SystemPrompt)
      await ctx.plugin(ToolsService)
      await ctx.plugin(nativeToolExecutor)
      await ctx.plugin(TokenMeter)
      await ctx.plugin(AgentRegistry)
      await ctx.plugin(AgentLoop)
      await this.options.configureContext?.(ctx)
      await ctx.plugin(llmRetry)

      this.ownedContext = ctx
      return ctx
    })()

    try {
      return await this.bootPromise
    } finally {
      this.bootPromise = undefined
    }
  }

  private syncProvidersToContext(ctx: Context): void {
    // The shared service already owns its routes, including adapter-only plugin
    // routes. Bridging it to itself would recurse during catalog lookup.
    if (this.options.llmService !== undefined) return
    const port = this.options.llm
    const providersFn = (port as { listProviders?: () => readonly unknown[] }).listProviders
    if (typeof providersFn === 'function') {
      for (const candidate of providersFn.call(port)) {
        if (!isFullProviderAdapter(candidate)) continue
        if (ctx.llm.getProvider(candidate.id) === undefined) {
          const dispose = ctx.llm.registerProvider(candidate)
          this.bridgedProviders.set(candidate.id, dispose)
        }
      }
      return
    }
    const providerIds = new Set<string>(port.listModels().map(m => m.provider))
    for (const providerId of providerIds) {
      this.ensureProviderRegistered(ctx, providerId)
    }
  }

  private ensureProviderRegistered(ctx: Context, providerId: string): void {
    if (this.options.llmService !== undefined) return
    if (ctx.llm.getProvider(providerId) !== undefined) return
    const port = this.options.llm
    const providersFn = (port as { listProviders?: () => readonly unknown[] }).listProviders
    if (typeof providersFn === 'function') {
      const candidate = providersFn.call(port).find(
        p => p !== null && typeof p === 'object' && (p as { id?: unknown }).id === providerId,
      )
      if (isFullProviderAdapter(candidate)) {
        const dispose = ctx.llm.registerProvider(candidate)
        this.bridgedProviders.set(providerId, dispose)
        return
      }
    }
    const bridged = createPortProviderAdapter(providerId, port)
    const dispose = ctx.llm.registerProvider(bridged)
    this.bridgedProviders.set(providerId, dispose)
  }

  private async acquireOrResumeSession(
    runtimeCtx: Context,
    ctx: LaunchTurnContext,
    workspaceRoot: string,
    provider: string,
    model: string,
  ): Promise<LiveWorkerSession> {
    const existing = this.sessions.get(ctx.sessionId)
    if (existing !== undefined) {
      return existing
    }

    const sid = SessionId(ctx.sessionId)
    const persisted = await runtimeCtx.sessionPersistence.stat(sid)

    const handle = persisted !== undefined
      ? await runtimeCtx.agents.resume({
          resumeSessionId: sid,
          agentOptions: { provider, model },
        })
      : await runtimeCtx.agents.create({
          sessionId: sid,
          meta: {
            cwd: workspaceRoot,
            ownerKind: 'superagent-worker',
          },
          agentOptions: { provider, model },
        })

    try {
      reconcileContextCheckpoints(runtimeCtx, handle.agent.session)
    } catch (error: unknown) {
      await handle.dispose()
      throw error
    }
    const live: LiveWorkerSession = {
      handle,
      sessionId: ctx.sessionId,
      ticketId: ctx.ticketId,
      activeTurn: undefined,
    }
    this.sessions.set(ctx.sessionId, live)
    return live
  }

  private buildScopedToolDefinition(
    toolDef: (typeof CODING_TOOL_DEFINITIONS)[number],
    turnState: ActiveTurnState,
  ): ToolDefinition {
    return {
      name: toolDef.name,
      description: toolDef.description ?? toolDef.name,
      parameters: sanitizeSchemaNode(toolDef.parameters) as Record<string, unknown>,
      output: {
        schema: TOOL_OUTPUT_SCHEMA,
        render: (_args, value) => {
          const record = value as { readonly ok: boolean; readonly output: string }
          return [{ type: 'text', text: record.output }]
        },
      },
      execute: async (args, exec) => {
        const callId = String(exec.callId)
        const rawArgs = JSON.stringify(args ?? {})
        turnState.toolCallsRun.push(toolDef.name)

        this.options.runStore?.appendEvent({
          ticketId: turnState.ticketId,
          assignmentId: turnState.assignmentId,
          kind: 'tool-start',
          step: turnState.stepCount,
          payload: {
            callId,
            toolName: toolDef.name,
            argsPreview: rawArgs.slice(0, 300),
            step: turnState.stepCount,
          },
        })

        const combinedSignal = AbortSignal.any([exec.signal, turnState.abortController.signal])
        const result = await turnState.toolExecutor.execute(toolDef.name, rawArgs, {
          signal: combinedSignal,
          allowedTools: turnState.allowedTools,
          approvalRequiredTools: turnState.approvalRequiredTools,
          onCommandOutput: (chunk) => {
            this.options.runStore?.appendEvent({
              ticketId: turnState.ticketId,
              assignmentId: turnState.assignmentId,
              kind: 'tool-output',
              step: turnState.stepCount,
              payload: { callId, toolName: toolDef.name, chunk: chunk.slice(0, 2000) },
            })
          },
        })

        const rawPath = (args as { path?: unknown } | null)?.path
        const path = typeof rawPath === 'string'
          ? deliveryPath(isAbsolute(rawPath) ? relative(turnState.workspaceRoot, rawPath) : rawPath)
          : undefined
        const receipt: ToolReceipt = {
          receiptId: randomUUID(),
          ticketId: turnState.ticketId,
          assignmentId: turnState.assignmentId,
          callId,
          toolName: toolDef.name,
          status: result.status,
          ...(result.errorCode === undefined ? {} : { errorCode: result.errorCode }),
          ...(result.policyId === undefined ? {} : { policyId: result.policyId }),
          ...(result.ruleId === undefined ? {} : { ruleId: result.ruleId }),
          ...(path === undefined ? {} : { path }),
          retryable: false,
          durationMs: result.durationMs,
          at: new Date().toISOString(),
        }
        turnState.toolReceipts.push(receipt)
        if (result.ok && path !== undefined && (toolDef.name === 'write_file' || toolDef.name === 'edit_file')) {
          turnState.changedFiles.add(path)
        }

        this.options.runStore?.appendEvent({
          ticketId: turnState.ticketId,
          assignmentId: turnState.assignmentId,
          kind: 'tool-end',
          step: turnState.stepCount,
          payload: {
            callId,
            toolName: toolDef.name,
            ok: result.ok,
            durationMs: receipt.durationMs,
            receipt,
            outputPreview: result.output.slice(0, 500),
          },
        })

        return {
          ok: result.ok,
          output: result.output,
        }
      },
    }
  }

  private captureAmeEpisode(
    ctx: LaunchTurnContext,
    startSeq: number,
    endSeq: number,
    summary: string,
    turnState: ActiveTurnState,
  ): void {
    const memory = this.options.memory
    if (memory === undefined) return
    try {
      const scope = `workspace:${turnState.workspaceRoot}`
      const excerpt = [
        `Ticket ${ctx.ticketId}: ${summary.slice(0, 800)}`,
        `Tools: ${turnState.toolCallsRun.join(', ') || 'none'}`,
        `Files: ${[...turnState.changedFiles].join(', ') || 'none'}`,
      ].join(' | ')
      const episode = memory.captureEpisode({
        sessionId: ctx.sessionId,
        seqRange: [startSeq, endSeq],
        excerpt,
        scope,
        sourceOutcome: 'ready',
      })
      this.options.enqueueMemoryConsolidate?.(episode.id, scope)
    } catch {
      // Memory capture must never fail an already-completed worker turn.
    }
  }
}
