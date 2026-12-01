/**
 * Isolated Goldfish zero-history read-only review dispatcher (`00-specification-v3.md` §2.1 #9/#10, §7.4).
 *
 * Enforces {@link assertGoldfishIsolation} before spawning a fresh isolated child agent
 * with zero inherited conversation turns, read-only tool restrictions, monotonic
 * `tools.guard` denial, and pinned `'read-only'` sandbox policy when `@tzs/sandbox-policy` is composed.
 * @module @tzs/subagent/goldfish
 */

import { randomUUID } from 'node:crypto'
import type { Context } from '@tzs/cordis'
import type { Agent, AgentOptions } from '@tzs/agent'
import type { ContentBlock, MessageId } from '@tzs/llm'
import { SessionId } from '@tzs/session'
import type { ObjectJsonSchema, ToolRestriction } from '@tzs/tools'
import { GOLDFISH_ISOLATION_VIOLATED, assertGoldfishIsolation } from '@tzs/skills'
import type { SubagentActivation } from './types.ts'

/**
 * Default mutating tool names excluded from strictly read-only Goldfish review subagents.
 * Callers may supply an explicit `allowedTools` allowlist for even tighter confinement.
 */
export const GOLDFISH_MUTATING_TOOLS: readonly string[] = Object.freeze([
  'write_file',
  'create_file',
  'edit_file',
  'str_replace_editor',
  'apply_patch',
  'patch',
  'delete_file',
  'bash',
  'bash_persistent',
  'pwsh',
  'pwsh_persistent',
  'run_code',
  'jobs_start',
  'jobs_stop',
  'subagent',
  'team_task_create',
  'team_task_update',
  'schedule_create',
  'schedule_delete',
])

/** Options for {@link dispatchGoldfishReview}. */
export interface GoldfishReviewDispatchOptions {
  /** Subagent backend name on `ctx.subagents` (must be fresh / zero-history, default `'spawn'`). */
  readonly provider?: string
  /** Reviewer persona identifier (e.g. `'security-reviewer'`, `'spec-reviewer'`). */
  readonly persona?: string
  /** Optional persona system-prompt instructions injected into the isolated child. */
  readonly personaPrompt?: string
  /** Task label persisted in the parent's subagent catalog. */
  readonly label?: string
  /** Optional model-facing name under the tree. */
  readonly name?: string
  /** Independent prompt given to the reviewer; child has zero prior parent history. */
  readonly prompt: ContentBlock[]
  /** Delivery mode (default `'caller'`). */
  readonly delivery?: 'parent' | 'caller'
  /** Optional preset override (must be read-only compatible). */
  readonly agentPreset?: string
  /** Optional model/provider overrides forwarded to `startActivation`. */
  readonly agentOptions?: AgentOptions
  /** Optional working directory override. */
  readonly cwd?: string
  /** Optional maximum delegation depth (defaults to `1`). */
  readonly maxDepth?: number
  /** Optional structured JSON output schema. */
  readonly outputSchema?: ObjectJsonSchema
  /** Explicit allowlist of read-only tools visible inside the Goldfish reviewer. */
  readonly allowedTools?: readonly string[]
  /** Additional tool names to deny alongside {@link GOLDFISH_MUTATING_TOOLS}. */
  readonly denyTools?: readonly string[]
  /** Explicit override for testing isolation violations; defaults to `true`. */
  readonly isolatedSubagent?: boolean
  /** Explicit override for testing isolation violations; defaults to provider inheritance check. */
  readonly priorConversationTurns?: number
  /** Explicit override for testing isolation violations; defaults to `true`. */
  readonly readOnly?: boolean
  /** Cancellation signal for startup and execution. */
  readonly signal: AbortSignal
}

/**
 * Dispatch an isolated, zero-history, strictly read-only Goldfish review subagent.
 *
 * Always checks {@link assertGoldfishIsolation} first so any same-context,
 * forked-history (`inheritsParentContext === true` or `priorConversationTurns > 0`),
 * or writable invocation rejects loudly with `GoldfishIsolationError`
 * (`code: 'goldfish-isolation-violated'`).
 */
export async function dispatchGoldfishReview(
  ctx: Context,
  parent: Agent,
  options: GoldfishReviewDispatchOptions,
): Promise<SubagentActivation & { readonly messageId: MessageId }> {
  const providerName = options.provider ?? 'spawn'
  const provider = ctx.subagents.getProvider(providerName)
  const inferredPriorTurns = options.priorConversationTurns
    ?? (provider?.inheritsParentContext === true ? 1 : 0)

  assertGoldfishIsolation({
    isolatedSubagent: options.isolatedSubagent ?? true,
    priorConversationTurns: inferredPriorTurns,
    readOnly: options.readOnly ?? true,
    ...(options.persona === undefined ? {} : { persona: options.persona }),
  })

  const childId = SessionId(randomUUID())
  const denySet = new Set<string>([...GOLDFISH_MUTATING_TOOLS, ...(options.denyTools ?? [])])
  const allowSet = options.allowedTools === undefined ? undefined : new Set<string>(options.allowedTools)

  const disposeListener = ctx.on('agent/created', ({ agent }) => {
    if (agent.id !== childId) return
    disposeListener()
    const visibleDeny = [...denySet].filter(toolName => agent.ctx.tools.get(toolName) !== undefined)
    const visibleAllow = allowSet === undefined
      ? undefined
      : [...allowSet].filter(toolName => agent.ctx.tools.get(toolName) !== undefined)
    const restriction: ToolRestriction | undefined = visibleAllow !== undefined
      ? { allow: visibleAllow, ...(visibleDeny.length > 0 ? { deny: visibleDeny } : {}) }
      : (visibleDeny.length > 0 ? { deny: visibleDeny } : undefined)
    if (restriction !== undefined) {
      agent.ctx.tools.restrict(restriction)
    }
    agent.ctx.tools.guard((exec) => {
      if (denySet.has(exec.name) || (allowSet !== undefined && !allowSet.has(exec.name))) {
        return {
          reason: 'Goldfish isolated review is strictly read-only.',
          info: { name: 'GoldfishIsolationError', code: GOLDFISH_ISOLATION_VIOLATED },
        }
      }
      return undefined
    })
    if (agent.ctx.get('sandboxPolicy') !== undefined) {
      agent.session.append('sandbox/mode', { mode: 'read-only', source: 'delegation' })
    }
    if (options.personaPrompt !== undefined && options.personaPrompt.trim().length > 0) {
      agent.ctx.systemPrompt.section({
        name: 'goldfish:persona',
        order: agent.ctx.systemPrompt.getSectionOrder('DEPLOYMENT_PERSONA_PREFIX'),
        text: options.personaPrompt,
      })
    }
  })

  try {
    return await ctx.subagents.startActivation({
      provider: providerName,
      parent,
      childId,
      label: options.label ?? (options.persona ? `goldfish-review:${options.persona}` : 'goldfish-review'),
      ...(options.name === undefined ? {} : { name: options.name }),
      prompt: options.prompt,
      delivery: options.delivery ?? 'caller',
      signal: options.signal,
      maxDepth: options.maxDepth ?? 1,
      ...(options.agentPreset === undefined ? {} : { agentPreset: options.agentPreset }),
      ...(options.agentOptions === undefined ? {} : { agentOptions: options.agentOptions }),
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      ...(options.outputSchema === undefined ? {} : { outputSchema: options.outputSchema }),
    })
  } finally {
    disposeListener()
  }
}
