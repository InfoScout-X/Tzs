/**
 * Production {@link WorkerSessionAdapter} implementing the autonomous multi-turn
 * Coding Agent loop (`ctx.llm` + `@tzs/context-forge` + `@tzs/ame-memory` +
 * workspace-confined engineering tools).
 *
 * Supports switching freely across every registered LLM source (WorkBuddy CN/Global
 * and Our-Free-Model / Channel-Pack) while prioritizing WorkBuddy's `hy4flash` /
 * `hy4-flash` / `hy4-preview` models by default when no explicit override is set.
 * @module @tzs/worker-runtime/coding-agent
 */

import { randomUUID } from 'node:crypto'
import type { AmeMemoryStore } from '@tzs/ame-memory'
import {
  TokenCalibrator,
  buildContextForModel,
  compactForOverflow,
  type ContextCandidate,
} from '@tzs/context-forge'
import {
  classifyLlmError,
  type CanonicalEffort,
  type LlmContentPart,
  type LlmMessage,
  type LlmRequest,
  type LlmStreamChunk,
  type LlmToolCallPart,
  type ModelDescriptor,
  type NormalizedTokenUsage,
} from '@tzs/llm'
import { recordModelUsage } from '@tzs/context-forge'
import { redactSecrets } from '@tzs/outbound-guard'
import type { AgentRunStore, DefaultLlmConfig } from './run-store.ts'
import type {
  LaunchTurnContext,
  SteerContext,
  SteerReceipt,
  WorkerSessionAdapter,
  WorkerTurnResult,
} from './runtime.ts'
import { CodingToolExecutor, inspectWorkspaceGit } from './tools/index.ts'

/** Minimal LLM dispatch surface required by {@link CodingAgentSessionAdapter}. */
export interface CodingAgentLlmPort {
  listProviders(): readonly { readonly id: string }[]
  listModels(filter?: { readonly provider?: string; readonly includeHidden?: boolean }): readonly ModelDescriptor[]
  resolveModel(provider: string, modelId: string): ModelDescriptor | undefined
  stream(provider: string, request: LlmRequest, signal?: AbortSignal): AsyncIterable<LlmStreamChunk>
}

/** Resolved provider + model descriptor pair. */
export interface ResolvedLlmSelection {
  readonly provider: string
  readonly model: ModelDescriptor
}

/** Options accepted by {@link CodingAgentSessionAdapter}. */
export interface CodingAgentSessionAdapterOptions {
  /** LLM registry or Cordis `LlmService` instance (`ctx.llm`). */
  readonly llm: CodingAgentLlmPort
  /** Standalone SQLite run-log and execution config store. */
  readonly runStore: AgentRunStore
  /** Optional AME persistent memory store for cross-session recall & episode capture. */
  readonly memory?: AmeMemoryStore
  /** Optional callback to enqueue `memory-consolidate` effect after episode capture. */
  readonly enqueueMemoryConsolidate?: (episodeId: string, scope: string) => void
  /** Optional shared M7 TokenCalibrator across turns. */
  readonly calibrator?: TokenCalibrator
  /** Fallback workspace directory when a ticket has no bound workspace. */
  readonly defaultWorkspaceDir?: string
  /** Default step limit per turn (defaults to 24). */
  readonly defaultMaxSteps?: number
  /** Optional extra local toolchain directories passed to `run_command`. */
  readonly extraToolchainDirs?: readonly string[]
  /** Optional lookup returning the full trigger prompt text for `triggerId`. */
  readonly resolveOriginPrompt?: (triggerId: string) => string | undefined
}

interface ActiveCodingSession {
  readonly sessionId: string
  readonly ticketId: string
  readonly assignmentId: string
  readonly abortController: AbortController
  readonly steerQueue: string[]
}

const DEFAULT_MAX_STEPS = 24
const MAX_SUMMARY_CHARS = 1_500
const MEMORY_CONTEXT_BUDGET = 2_000

const WORKBUDDY_HY4_FLASH_PATTERNS: readonly RegExp[] = [
  /^hy4[-_]?flash$/iu,
  /^hy4.*flash/iu,
  /^hunyuan[-_]?4.*flash/iu,
]

function findMatchingModel(
  models: readonly ModelDescriptor[],
  patterns: readonly RegExp[],
): ModelDescriptor | undefined {
  for (const pattern of patterns) {
    const match = models.find((model) => pattern.test(model.id))
    if (match !== undefined) return match
  }
  return undefined
}

/**
 * Resolve exactly one `(provider, model)` selection, without falling back to any other model.
 *
 * Workers must use this: a deleted or unauthorized snapshot model has to fail the run
 * instead of silently continuing on a different model (`§8.4`).
 * @param llm - LLM registry/service surface.
 * @param selection - the bound provider/model pair.
 * @returns the resolved selection, or `undefined` when that exact model is unavailable.
 */
export function resolveExactModel(
  llm: Pick<CodingAgentLlmPort, 'listModels' | 'resolveModel'>,
  selection: Pick<DefaultLlmConfig, 'provider' | 'modelId'>,
): ResolvedLlmSelection | undefined {
  const direct = llm.resolveModel(selection.provider, selection.modelId)
  if (direct !== undefined) {
    return { provider: selection.provider, model: direct }
  }
  // Support alias normalization for `hy4flash` <-> `hy4-flash` on WorkBuddy routes.
  if (selection.provider === 'workbuddy' || selection.provider === 'workbuddy-global') {
    const providerModels = llm.listModels({ provider: selection.provider, includeHidden: false })
    if (/^hy4[-_]?flash$/iu.test(selection.modelId)) {
      const hy4Flash = findMatchingModel(providerModels, WORKBUDDY_HY4_FLASH_PATTERNS)
      if (hy4Flash !== undefined) return { provider: selection.provider, model: hy4Flash }
    }
  }
  return undefined
}

/**
 * Resolve the preferred LLM `(provider, model)` selection across all registered sources.
 *
 * Resolution priority:
 * 1. Explicit `override` (ticket binding or user default) when resolvable.
 * 2. WorkBuddy CN (`workbuddy`) `hy4flash` / `hy4-flash` (when present in live/static catalog).
 * 3. WorkBuddy Global (`workbuddy-global`) `hy4flash` / `hy4-flash` / `hy4-preview`.
 * 4. WorkBuddy CN (`workbuddy`) `deepseek-v4-flash` / `hy3` / first available CN model.
 * 5. First available non-hidden model from any registered provider (`our-free-model`, `qoder`,
 *    `qodercn`, `trae`, `zcode`, etc.).
 *
 * @param llm - LLM registry/service surface.
 * @param override - Optional explicit `{ provider, modelId }` preference.
 * @returns Resolved `{ provider, model }` or `undefined` if no models are registered.
 */
export function resolvePreferredModel(
  llm: Pick<CodingAgentLlmPort, 'listModels' | 'resolveModel'>,
  override?: Pick<DefaultLlmConfig, 'provider' | 'modelId'>,
): ResolvedLlmSelection | undefined {
  if (override !== undefined) {
    const exact = resolveExactModel(llm, override)
    if (exact !== undefined) return exact
  }

  const wbCnModels = llm.listModels({ provider: 'workbuddy', includeHidden: false })
  const cnHy4Flash = findMatchingModel(wbCnModels, WORKBUDDY_HY4_FLASH_PATTERNS)
  if (cnHy4Flash !== undefined) {
    return { provider: 'workbuddy', model: cnHy4Flash }
  }

  const wbGlobalModels = llm.listModels({ provider: 'workbuddy-global', includeHidden: false })
  const globalHy4Flash = findMatchingModel(wbGlobalModels, WORKBUDDY_HY4_FLASH_PATTERNS)
  if (globalHy4Flash !== undefined) {
    return { provider: 'workbuddy-global', model: globalHy4Flash }
  }

  const globalHy4Preview = wbGlobalModels.find((m) => m.id === 'hy4-preview')
  if (globalHy4Preview !== undefined) {
    return { provider: 'workbuddy-global', model: globalHy4Preview }
  }

  const cnFallback =
    wbCnModels.find((m) => m.id === 'deepseek-v4-flash')
    ?? wbCnModels.find((m) => m.id === 'hy3')
    ?? wbCnModels[0]
  if (cnFallback !== undefined) {
    return { provider: 'workbuddy', model: cnFallback }
  }

  const anyModel = llm.listModels({ includeHidden: false })[0]
  if (anyModel !== undefined) {
    return { provider: anyModel.provider, model: anyModel }
  }
  return undefined
}

function buildSystemPrompt(
  workspaceDir: string,
  allowedToolNames: readonly string[],
  recoveryNote?: string,
): string {
  const lines: string[] = [
    'You are Tzs, a local-first autonomous software engineering agent.',
    `Active workspace root: ${workspaceDir}`,
    `Available tools: ${allowedToolNames.join(', ') || '(none)'}`,
    '',
    'Operating rules:',
    '1. Inspect files before editing; prefer edit_file for surgical changes and write_file for new files.',
    '2. Never assume code compiles or passes tests: run the project build/test commands (e.g. mvn test, gradle build, npm run build) via run_command to verify every change.',
    '3. Keep all file paths strictly within the workspace root.',
    '4. When all work is verified, call git_status_diff if applicable and respond with a concise, factual summary of changes and verification outcomes without calling more tools.',
  ]
  if (recoveryNote !== undefined && recoveryNote.trim().length > 0) {
    lines.push('', `Crash recovery note: ${recoveryNote.trim()}`)
  }
  return lines.join('\n')
}

function buildInitialUserPrompt(
  context: LaunchTurnContext,
  originPrompt?: string,
): string {
  const title = context.ticket.title
  const parts: string[] = [`Task: ${title}`]
  if (originPrompt !== undefined && originPrompt.trim().length > 0 && originPrompt.trim() !== title.trim()) {
    parts.push('', 'Details:', originPrompt.trim())
  }
  if (context.ticket.answers !== undefined && context.ticket.answers.length > 0) {
    parts.push('', 'Previous answers:', ...context.ticket.answers.map((ans) => `- ${ans}`))
  }
  if (context.inputs.length > 0) {
    const extra = context.inputs
      .map((item) => item.text?.trim() ?? '')
      .filter((text) => text.length > 0)
    if (extra.length > 0) {
      parts.push('', 'Additional operator instructions:', ...extra.map((line) => `- ${line}`))
    }
  }
  return parts.join('\n')
}

function summarizeCompactionChunk(
  sessionId: string,
  chunk: readonly LlmMessage[],
  round: number,
): Record<string, unknown> {
  const snippets: string[] = []
  for (const msg of chunk) {
    const text =
      typeof msg.content === 'string'
        ? msg.content
        : msg.content
            .map((part) => {
              if (part.type === 'text') return part.text
              if (part.type === 'tool-call') return `[tool-call ${part.name}]`
              if (part.type === 'tool-result') {
                return typeof part.content === 'string'
                  ? `[tool-result ${part.name ?? part.toolCallId}: ${part.content.slice(0, 160)}]`
                  : `[tool-result ${part.name ?? part.toolCallId}]`
              }
              return ''
            })
            .filter((item) => item.length > 0)
            .join(' ')
    const compact = text.replace(/\s+/gu, ' ').trim().slice(0, 220)
    if (compact.length > 0) {
      snippets.push(`${msg.role}: ${compact}`)
    }
  }
  const summary = `Compacted ${String(chunk.length)} earlier turn(s) in round ${String(round)}: ${snippets.slice(0, 6).join(' | ') || 'prior context compacted'}`
  const keyFacts = snippets.length > 0
    ? snippets.slice(0, 6)
    : [`Compacted ${String(chunk.length)} earlier message(s) in round ${String(round)}`]
  return {
    schemaVersion: 1,
    summary,
    keyFacts,
    openQuestions: [],
    evidenceRefs: [{ sessionId, seqStart: 0, seqEnd: Math.max(0, chunk.length - 1) }],
    tokenCount: Math.max(1, Math.ceil(summary.length / 4)),
  }
}

function toSummary(text: string): string {
  const clean = redactSecrets(text).trim()
  if (clean.length === 0) return 'Completed worker turn.'
  return clean.length > MAX_SUMMARY_CHARS ? `${clean.slice(0, MAX_SUMMARY_CHARS)}...` : clean
}

function buildAssistantMessage(text: string, toolCalls: readonly LlmToolCallPart[]): LlmMessage {
  const parts: LlmContentPart[] = []
  if (text.length > 0) {
    parts.push({ type: 'text', text })
  }
  for (const call of toolCalls) {
    parts.push(call)
  }
  if (parts.length === 1 && parts[0]?.type === 'text') {
    return { role: 'assistant', content: text }
  }
  return { role: 'assistant', content: parts }
}

/**
 * Autonomous multi-turn coding agent session adapter wired into {@link WorkerRuntime}.
 */
export class CodingAgentSessionAdapter implements WorkerSessionAdapter {
  private readonly llm: CodingAgentLlmPort
  private readonly runStore: AgentRunStore
  private readonly memory: AmeMemoryStore | undefined
  private readonly enqueueMemoryConsolidate: ((episodeId: string, scope: string) => void) | undefined
  private readonly calibrator: TokenCalibrator
  private readonly defaultWorkspaceDir: string | undefined
  private readonly defaultMaxSteps: number
  private readonly extraToolchainDirs: readonly string[] | undefined
  private readonly resolveOriginPrompt: ((triggerId: string) => string | undefined) | undefined
  private readonly activeSessions = new Map<string, ActiveCodingSession>()

  constructor(options: CodingAgentSessionAdapterOptions) {
    this.llm = options.llm
    this.runStore = options.runStore
    this.memory = options.memory
    this.enqueueMemoryConsolidate = options.enqueueMemoryConsolidate
    this.calibrator = options.calibrator ?? new TokenCalibrator()
    this.defaultWorkspaceDir = options.defaultWorkspaceDir
    this.defaultMaxSteps = options.defaultMaxSteps ?? DEFAULT_MAX_STEPS
    this.extraToolchainDirs = options.extraToolchainDirs
    this.resolveOriginPrompt = options.resolveOriginPrompt
  }

  hasLiveSession(sessionId: string): boolean {
    return this.activeSessions.has(sessionId)
  }

  async steer(context: SteerContext): Promise<SteerReceipt> {
    const session = this.activeSessions.get(context.sessionId)
    if (session === undefined) {
      throw new Error(`No active coding session ${context.sessionId} to deliver steer input`)
    }
    const text = context.text.trim()
    if (text.length > 0) {
      session.steerQueue.push(text)
    }
    const hostMessageId = `steer-${randomUUID()}`
    this.runStore.appendEvent({
      ticketId: context.ticketId,
      assignmentId: context.assignmentId,
      kind: 'steer-received',
      step: 0,
      payload: {
        inputId: context.inputId,
        hostMessageId,
        text,
      },
    })
    return {
      hostMessageId,
      consumed: true,
      applied: true,
      checkpointRef: `checkpoint:${hostMessageId}`,
    }
  }

  async cancelTurn(sessionId: string): Promise<void> {
    const session = this.activeSessions.get(sessionId)
    if (session !== undefined && !session.abortController.signal.aborted) {
      session.abortController.abort(new Error('Cancelled by operator'))
    }
  }

  /** Cancel every currently running coding session (invoked on graceful host shutdown). */
  async cancelAll(): Promise<void> {
    for (const session of this.activeSessions.values()) {
      if (!session.abortController.signal.aborted) {
        session.abortController.abort(new Error('Host shutting down'))
      }
    }
  }

  async launchTurn(context: LaunchTurnContext): Promise<WorkerTurnResult> {
    const ticketConfig = this.runStore.getTicketConfig(context.ticketId)
    const workspaceDir =
      ticketConfig?.workspaceDir
      ?? context.ticket.execution?.directory
      ?? this.defaultWorkspaceDir

    if (workspaceDir === undefined || workspaceDir.trim().length === 0) {
      const reason = 'No workspace directory is bound to this ticket. Create the task with workspaceDir.'
      this.runStore.appendEvent({
        ticketId: context.ticketId,
        assignmentId: context.assignmentId,
        kind: 'run-failed',
        step: 0,
        payload: { error: reason },
      })
      return { report: 'failed', summary: reason }
    }

    // The ticket's own snapshot is the only model source: no shared default fallback, and no
    // substitution when the snapshot model has been deleted or lost permission (`§8.4`).
    const snapshot = this.runStore.getTicketModelSnapshot(context.ticketId)
    const resolved = snapshot === undefined
      ? undefined
      : resolveExactModel(this.llm, snapshot)
    if (snapshot === undefined || resolved === undefined) {
      const errorCode = snapshot === undefined ? 'MODEL_NOT_BOUND' : 'MODEL_ROUTE_INVALID'
      const reason = snapshot === undefined
        ? 'No model snapshot is bound to this ticket. Create the task again so a SuperAgent model is bound.'
        : `Bound model ${snapshot.provider} · ${snapshot.modelId} is unavailable. The run was not switched to another model.`
      this.runStore.appendEvent({
        ticketId: context.ticketId,
        assignmentId: context.assignmentId,
        kind: 'run-failed',
        step: 0,
        payload: {
          error: reason,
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
      return { report: 'failed', summary: reason }
    }

    const toolExecutor = new CodingToolExecutor(workspaceDir, {
      ...(this.extraToolchainDirs === undefined ? {} : { extraToolchainDirs: this.extraToolchainDirs }),
    })
    try {
      await toolExecutor.guard.ensureRoot()
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      this.runStore.appendEvent({
        ticketId: context.ticketId,
        assignmentId: context.assignmentId,
        kind: 'run-failed',
        step: 0,
        payload: { error: reason },
      })
      return { report: 'failed', summary: reason }
    }

    const allowedTools = new Set(context.toolSurface)
    const toolDefs = toolExecutor.definitions(context.toolSurface)
    const maxSteps = ticketConfig?.maxSteps ?? this.defaultMaxSteps
    const requestedEffort: CanonicalEffort | undefined = snapshot.reasoningEffort

    const abortController = new AbortController()
    const session: ActiveCodingSession = {
      sessionId: context.sessionId,
      ticketId: context.ticketId,
      assignmentId: context.assignmentId,
      abortController,
      steerQueue: [],
    }
    this.activeSessions.set(context.sessionId, session)

    this.runStore.appendEvent({
      ticketId: context.ticketId,
      assignmentId: context.assignmentId,
      kind: 'run-started',
      step: 0,
      payload: {
        workspaceDir,
        provider: resolved.provider,
        modelId: resolved.model.id,
        modelSource: snapshot.source,
        boundAt: snapshot.boundAt,
        ...(requestedEffort === undefined ? {} : { reasoningEffort: requestedEffort }),
        maxSteps,
        tools: toolDefs.map((t) => t.name),
      },
    })

    const originPrompt = this.resolveOriginPrompt?.(context.ticket.origin.triggerId)
    const initialUserPrompt = buildInitialUserPrompt(context, originPrompt)
    const memoryCandidates = this.loadMemoryCandidates(initialUserPrompt, workspaceDir)
    const staticSystemPrompt = buildSystemPrompt(
      workspaceDir,
      toolDefs.map((t) => t.name),
      context.recoveryNote,
    )

    let conversationMessages: LlmMessage[] = [
      { role: 'user', content: initialUserPrompt },
    ]
    let lastAssistantText = ''
    let totalPromptTokens = 0
    let totalOutputTokens = 0
    let executedSteps = 0

    try {
      for (let step = 1; step <= maxSteps; step += 1) {
        context.onActivity?.()
        if (abortController.signal.aborted) {
          this.runStore.appendEvent({
            ticketId: context.ticketId,
            assignmentId: context.assignmentId,
            kind: 'run-cancelled',
            step,
            payload: { reason: 'Cancelled before step execution' },
          })
          return { report: 'dropped', summary: 'Worker turn cancelled by operator.' }
        }

        // Drain operator steer messages before invoking the model.
        if (session.steerQueue.length > 0) {
          const steered = session.steerQueue.splice(0)
          conversationMessages = [
            ...conversationMessages,
            {
              role: 'user',
              content: steered.map((msg) => `[Operator steer]: ${msg}`).join('\n'),
            },
          ]
        }

        executedSteps = step
        this.runStore.appendEvent({
          ticketId: context.ticketId,
          assignmentId: context.assignmentId,
          kind: 'step-started',
          step,
          payload: { provider: resolved.provider, modelId: resolved.model.id },
        })

        const turnResult = await this.invokeModelWithOverflowRescue({
          context,
          step,
          provider: resolved.provider,
          model: resolved.model,
          staticSystemPrompt,
          memoryCandidates,
          conversationMessages,
          tools: toolDefs,
          ...(requestedEffort === undefined ? {} : { requestedEffort }),
          signal: abortController.signal,
        })

        conversationMessages = turnResult.updatedHistory
        if (turnResult.usage !== undefined) {
          totalPromptTokens += turnResult.usage.totalPromptTokens
          totalOutputTokens += turnResult.usage.outputTokens
        }
        if (turnResult.text.trim().length > 0) {
          lastAssistantText = turnResult.text
        }

        if (abortController.signal.aborted) {
          this.runStore.appendEvent({
            ticketId: context.ticketId,
            assignmentId: context.assignmentId,
            kind: 'run-cancelled',
            step,
            payload: { reason: 'Cancelled during model response' },
          })
          return { report: 'dropped', summary: 'Worker turn cancelled by operator.' }
        }

        // No tool calls -> model has finished its work.
        if (turnResult.toolCalls.length === 0) {
          const gitSnapshot = await inspectWorkspaceGit(toolExecutor.guard)
          const finalSummary = toSummary(lastAssistantText)
          this.captureMemoryEpisode(context, workspaceDir, finalSummary, 'completed', executedSteps)
          this.runStore.appendEvent({
            ticketId: context.ticketId,
            assignmentId: context.assignmentId,
            kind: 'run-finished',
            step,
            payload: {
              report: 'ready',
              summary: finalSummary,
              steps: executedSteps,
              usage: { totalPromptTokens, totalOutputTokens },
              git: gitSnapshot,
            },
          })
          return {
            report: 'ready',
            summary: finalSummary,
          }
        }

        // Append assistant tool-call turn and execute each tool call sequentially.
        const assistantMsg = buildAssistantMessage(turnResult.text, turnResult.toolCalls)
        const nextMessages: LlmMessage[] = [...conversationMessages, assistantMsg]

        for (const call of turnResult.toolCalls) {
          if (abortController.signal.aborted) {
            this.runStore.appendEvent({
              ticketId: context.ticketId,
              assignmentId: context.assignmentId,
              kind: 'run-cancelled',
              step,
              payload: { reason: 'Cancelled during tool execution' },
            })
            return { report: 'dropped', summary: 'Worker turn cancelled by operator.' }
          }

          this.runStore.appendEvent({
            ticketId: context.ticketId,
            assignmentId: context.assignmentId,
            kind: 'tool-start',
            step,
            payload: {
              toolCallId: call.id,
              toolName: call.name,
              arguments: call.arguments.slice(0, 2_000),
            },
          })

          const toolResult = await toolExecutor.execute(call.name, call.arguments, {
            signal: abortController.signal,
            allowedTools,
            onCommandOutput: (stream, text) => {
              if (text.length === 0) return
              this.runStore.appendEvent({
                ticketId: context.ticketId,
                assignmentId: context.assignmentId,
                kind: 'tool-output',
                step,
                payload: {
                  toolCallId: call.id,
                  toolName: call.name,
                  stream,
                  text: text.slice(0, 4_000),
                },
              })
            },
          })

          this.runStore.appendEvent({
            ticketId: context.ticketId,
            assignmentId: context.assignmentId,
            kind: 'tool-end',
            step,
            payload: {
              toolCallId: call.id,
              toolName: call.name,
              ok: toolResult.ok,
              durationMs: toolResult.durationMs,
              outputPreview: toolResult.output.slice(0, 4_000),
              ...(toolResult.error === undefined ? {} : { error: toolResult.error }),
            },
          })

          nextMessages.push({
            role: 'tool',
            toolCallId: call.id,
            name: call.name,
            content: [
              {
                type: 'tool-result',
                toolCallId: call.id,
                name: call.name,
                content: toolResult.output,
                isError: !toolResult.ok,
              },
            ],
          })
        }

        conversationMessages = nextMessages
      }

      // Step limit reached: hand back cleanly for operator decision to continue or accept.
      const gitSnapshot = await inspectWorkspaceGit(toolExecutor.guard)
      const limitSummary = toSummary(
        lastAssistantText || `Reached maximum step limit (${String(maxSteps)}) without final completion.`,
      )
      this.captureMemoryEpisode(context, workspaceDir, limitSummary, 'progress', executedSteps)
      this.runStore.appendEvent({
        ticketId: context.ticketId,
        assignmentId: context.assignmentId,
        kind: 'run-finished',
        step: executedSteps,
        payload: {
          report: 'waiting',
          summary: limitSummary,
          steps: executedSteps,
          usage: { totalPromptTokens, totalOutputTokens },
          git: gitSnapshot,
        },
      })
      return {
        report: 'waiting',
        summary: limitSummary,
        ask: {
          question: `Reached step limit (${String(maxSteps)}). Reply to continue or accept the current changes.`,
        },
      }
    } catch (error) {
      if (abortController.signal.aborted) {
        this.runStore.appendEvent({
          ticketId: context.ticketId,
          assignmentId: context.assignmentId,
          kind: 'run-cancelled',
          step: executedSteps,
          payload: { reason: 'Aborted by operator' },
        })
        return { report: 'dropped', summary: 'Worker turn cancelled by operator.' }
      }
      const message = redactSecrets(error instanceof Error ? error.message : String(error))
      this.captureMemoryEpisode(context, workspaceDir, `Failed: ${message}`, 'failed', executedSteps)
      this.runStore.appendEvent({
        ticketId: context.ticketId,
        assignmentId: context.assignmentId,
        kind: 'run-failed',
        step: executedSteps,
        payload: { error: message },
      })
      return {
        report: 'failed',
        summary: toSummary(`Coding agent failed: ${message}`),
      }
    } finally {
      if (this.activeSessions.get(context.sessionId) === session) {
        this.activeSessions.delete(context.sessionId)
      }
    }
  }

  private loadMemoryCandidates(query: string, scope: string): ContextCandidate[] {
    if (this.memory === undefined) return []
    try {
      const snippets = this.memory.selectForContext({
        q: query.slice(0, 200),
        scope,
        maxTokens: MEMORY_CONTEXT_BUDGET,
        enabled: true,
      })
      return snippets.map((snippet, index) => ({
        id: `memory:${snippet.memoryId}`,
        source: 'memory',
        category: 'memory',
        content: snippet.text,
        relevance: Math.max(0.5, 1 - index * 0.05),
      }))
    } catch {
      return []
    }
  }

  private captureMemoryEpisode(
    context: LaunchTurnContext,
    scope: string,
    summary: string,
    outcome: 'completed' | 'failed' | 'progress',
    steps: number,
  ): void {
    if (this.memory === undefined) return
    try {
      const episode = this.memory.captureEpisode({
        sessionId: context.sessionId,
        seqRange: [0, Math.max(0, steps)],
        excerpt: `${context.ticket.title}: ${summary}`.slice(0, 3_800),
        scope,
        sourceOutcome: outcome,
      })
      this.enqueueMemoryConsolidate?.(episode.id, scope)
    } catch {
      // Episode persistence errors must never fail a completed coding run.
    }
  }

  private async invokeModelWithOverflowRescue(params: {
    readonly context: LaunchTurnContext
    readonly step: number
    readonly provider: string
    readonly model: ModelDescriptor
    readonly staticSystemPrompt: string
    readonly memoryCandidates: readonly ContextCandidate[]
    readonly conversationMessages: readonly LlmMessage[]
    readonly tools: readonly import('@tzs/llm').LlmToolDefinition[]
    readonly requestedEffort?: CanonicalEffort
    readonly signal: AbortSignal
  }): Promise<{
    readonly text: string
    readonly reasoningText: string
    readonly toolCalls: readonly LlmToolCallPart[]
    readonly usage?: NormalizedTokenUsage
    readonly updatedHistory: LlmMessage[]
  }> {
    let history: LlmMessage[] = [...params.conversationMessages]

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const built = buildContextForModel({
        sessionId: params.context.sessionId,
        model: params.model,
        candidates: params.memoryCandidates,
        staticSystemPrompts: [params.staticSystemPrompt],
        conversationMessages: history,
        tools: params.tools,
        ...(params.tools.length > 0 ? { toolChoice: 'auto' as const } : {}),
        ...(params.requestedEffort === undefined ? {} : { requestedEffort: params.requestedEffort }),
        calibrator: this.calibrator,
      })

      this.runStore.appendEvent({
        ticketId: params.context.ticketId,
        assignmentId: params.context.assignmentId,
        kind: 'context-usage',
        step: params.step,
        payload: {
          estimatedPromptTokens: built.estimatedPromptTokens,
          contextWindow: params.model.contextWindow,
          maxOutputTokens: built.maxOutputTokens,
        },
      })

      const request: LlmRequest = {
        model: params.model.id,
        messages: built.messages,
        ...(built.toolConfig.tools !== undefined ? { tools: built.toolConfig.tools } : {}),
        ...(built.toolConfig.toolChoice !== undefined ? { toolChoice: built.toolConfig.toolChoice } : {}),
        maxOutputTokens: built.maxOutputTokens,
        reasoningEffort: built.reasoning.effort,
        stream: true,
        metadata: {
          sessionId: params.context.sessionId,
          ticketId: params.context.ticketId,
          assignmentId: params.context.assignmentId,
        },
      }

      try {
        const streamed = await this.consumeStream(params.provider, request, params.context, params.step, params.signal)
        if (streamed.usage !== undefined) {
          recordModelUsage({
            calibrator: this.calibrator,
            model: params.model,
            rawUsage: {
              prompt_tokens: streamed.usage.totalPromptTokens,
              completion_tokens: streamed.usage.outputTokens,
              cached_tokens: streamed.usage.cacheReadTokens,
              cache_creation_input_tokens: streamed.usage.cacheWriteTokens,
              reasoning_tokens: streamed.usage.reasoningTokens,
            },
            estimatedPromptTokens: built.estimatedPromptTokens,
            profile: built.dominantContentProfile,
          })
        }
        return {
          ...streamed,
          updatedHistory: history,
        }
      } catch (error) {
        if (params.signal.aborted) throw error
        const disposition = classifyLlmError({
          message: error instanceof Error ? error.message : String(error),
          status: (error as { readonly status?: number } | null)?.status,
          providerCode: (error as { readonly providerCode?: number } | null)?.providerCode,
        })
        if (attempt === 0 && disposition.kind === 'context_overflow') {
          let compacted = await compactForOverflow({
            model: params.model,
            messages: history,
            triggerError: error,
            calibrator: this.calibrator,
            summarizer: (req) => summarizeCompactionChunk(params.context.sessionId, req.chunk, req.round),
          })
          // If upstream rejected with overflow despite our local heuristic estimating below
          // targetTokens (e.g. CJK/code underestimation or hidden gateway prompt), retry
          // compaction using the observed prompt size as a tighter serving ceiling so M5
          // chunked compaction still folds older history safely.
          if (!compacted.compacted && compacted.status === 'already-within-target' && history.length > 2) {
            const observedCeiling = Math.max(
              params.model.wireOverheadTokens + 64,
              Math.floor(compacted.initialTokens * 1.2) + params.model.wireOverheadTokens,
            )
            compacted = await compactForOverflow({
              model: {
                ...params.model,
                realServingCeiling: Math.min(params.model.contextWindow, observedCeiling),
              },
              messages: history,
              triggerError: error,
              calibrator: this.calibrator,
              targetFraction: 0.2,
              chunkFraction: 0.5,
              preserveRecentMessages: 1,
              summarizer: (req) => summarizeCompactionChunk(params.context.sessionId, req.chunk, req.round),
            })
          }
          if (compacted.compacted) {
            history = [...compacted.messages]
            this.runStore.appendEvent({
              ticketId: params.context.ticketId,
              assignmentId: params.context.assignmentId,
              kind: 'compaction',
              step: params.step,
              payload: {
                status: compacted.status,
                initialTokens: compacted.initialTokens,
                finalTokens: compacted.finalTokens,
                roundsExecuted: compacted.roundsExecuted,
              },
            })
            continue
          }
        }
        throw error
      }
    }

    throw new Error('Exhausted overflow compaction retries')
  }

  private async consumeStream(
    provider: string,
    request: LlmRequest,
    context: LaunchTurnContext,
    step: number,
    signal: AbortSignal,
  ): Promise<{
    readonly text: string
    readonly reasoningText: string
    readonly toolCalls: readonly LlmToolCallPart[]
    readonly usage?: NormalizedTokenUsage
  }> {
    let text = ''
    let reasoningText = ''
    let pendingTextChunk = ''
    let pendingReasoningChunk = ''
    let usage: NormalizedTokenUsage | undefined
    const toolCallsById = new Map<string, { id: string; name: string; arguments: string }>()
    const toolCallOrder: string[] = []

    const flushReasoningChunk = (): void => {
      if (pendingReasoningChunk.length === 0) return
      const toSend = pendingReasoningChunk
      pendingReasoningChunk = ''
      this.runStore.appendEvent({
        ticketId: context.ticketId,
        assignmentId: context.assignmentId,
        kind: 'reasoning-delta',
        step,
        payload: { text: toSend },
      })
    }

    const flushTextChunk = (): void => {
      if (pendingTextChunk.length === 0) return
      const toSend = pendingTextChunk
      pendingTextChunk = ''
      this.runStore.appendEvent({
        ticketId: context.ticketId,
        assignmentId: context.assignmentId,
        kind: 'text-delta',
        step,
        payload: { text: toSend },
      })
    }

    for await (const chunk of this.llm.stream(provider, request, signal)) {
      switch (chunk.type) {
        case 'text-delta': {
          flushReasoningChunk()
          text += chunk.text
          pendingTextChunk += chunk.text
          if (pendingTextChunk.length >= 120 || pendingTextChunk.includes('\n')) {
            flushTextChunk()
          }
          break
        }
        case 'reasoning-delta': {
          reasoningText += chunk.text
          pendingReasoningChunk += chunk.text
          if (pendingReasoningChunk.length >= 120 || pendingReasoningChunk.includes('\n')) {
            flushReasoningChunk()
          }
          break
        }
        case 'tool-call': {
          flushReasoningChunk()
          flushTextChunk()
          if (!toolCallsById.has(chunk.id)) {
            toolCallOrder.push(chunk.id)
          }
          toolCallsById.set(chunk.id, {
            id: chunk.id,
            name: chunk.name,
            arguments: chunk.arguments,
          })
          break
        }
        case 'tool-call-delta': {
          flushReasoningChunk()
          flushTextChunk()
          let existing = toolCallsById.get(chunk.id)
          if (existing === undefined) {
            existing = { id: chunk.id, name: chunk.name ?? '', arguments: '' }
            toolCallsById.set(chunk.id, existing)
            toolCallOrder.push(chunk.id)
          }
          if (chunk.name !== undefined && chunk.name.length > 0) {
            existing.name = chunk.name
          }
          existing.arguments += chunk.argumentsDelta
          break
        }
        case 'usage': {
          usage = chunk.usage
          break
        }
        case 'finish': {
          if (chunk.usage !== undefined) {
            usage = chunk.usage
          }
          break
        }
        case 'error': {
          flushReasoningChunk()
          flushTextChunk()
          throw chunk.error instanceof Error ? chunk.error : new Error(String(chunk.error))
        }
      }
    }

    flushReasoningChunk()
    flushTextChunk()
    const toolCalls: LlmToolCallPart[] = toolCallOrder
      .map((id) => toolCallsById.get(id))
      .filter((entry): entry is { id: string; name: string; arguments: string } => entry !== undefined && entry.name.length > 0)
      .map((entry) => ({
        type: 'tool-call',
        id: entry.id,
        name: entry.name,
        arguments: entry.arguments,
      }))

    return {
      text,
      reasoningText,
      toolCalls,
      ...(usage === undefined ? {} : { usage }),
    }
  }
}
