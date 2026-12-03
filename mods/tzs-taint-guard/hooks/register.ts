// 复用形态: F5 | 来源: Orchestration-Engineering/openai-agents-js-main/packages/agents-core/src/runner/guardrails.ts:171-234 (MIT)
import type { EngineInterface, On } from '@tzs/plugin-api'

import {
  evaluateTaintPolicy, SessionTaintTracker, toolKey, toolOutputSource, workspaceRelativePath, workspaceToolPath,
  type TaintAction,
} from '@tzs/taint-guard'

const taintCheckFailure = () => ({ decision: 'deny', reason: 'E26 TAINT_POLICY_BLOCKED: taint check failed' } as const)
const toolOutputFailure = () => ({ block: 'E26 TAINT_POLICY_BLOCKED: failed to classify tool output' })
const toolErrorFailure = () => ({ block: 'E26 TAINT_POLICY_BLOCKED: failed to classify tool error' })

function agentScope(sessionId: string, agentId?: string): string {
  return agentId === undefined ? sessionId : JSON.stringify([sessionId, agentId])
}

async function workspacePathVerified($: EngineInterface, action: TaintAction, root: string): Promise<boolean> {
  const path = workspaceToolPath(action)
  if (path === undefined) return false
  const relative = workspaceRelativePath(path, root)
  if (relative === undefined) return false
  const [base, target] = await Promise.all([
    $.fs.stat(root, { resolve: true }),
    $.fs.stat(path, { resolve: true }),
  ]).catch(() => [])
  if (base?.realPath === undefined || target?.realPath === undefined || target.isLink) return false
  const actual = workspaceRelativePath(target.realPath, base.realPath)
  const windows = /^[a-z]:|^[/\\]{2}/iu.test(root)
  if (actual === undefined || (windows ? actual.toLowerCase() !== relative.toLowerCase() : actual !== relative)) return false
  // Grep can read credentials in a tree. Allow an exact regular file, and let
  // the host handle file enumeration tools whose results only name paths.
  return !['read', 'grep', 'searchfiles'].includes(toolKey(action.tool)) || target.kind === 'file'
}

function resultText(result: unknown): string {
  return typeof result === 'string' ? result : JSON.stringify(result) ?? ''
}

export function register(on: On): void {
  registerTaintGuardHooks(on, new SessionTaintTracker())
}

/** The host can share this tracker with non-tool ingress such as channel events. */
export function registerTaintGuardHooks(on: On, tracker: SessionTaintTracker): void {
  const delegates = new Map<string, Set<string>>()

  function link(sessionId: string, agentId: string, parentId?: string): void {
    const child = agentScope(sessionId, agentId)
    tracker.inheritFromParent(agentScope(sessionId, parentId), child)
    let children = delegates.get(sessionId)
    if (children === undefined) delegates.set(sessionId, children = new Set())
    children.add(child)
  }

  on('turn.start', async ($, event, next) => {
    const sessionId = await $.session.id()
    // A delegated prompt or continuation carries the prior conversation.
    if (event.agentId === undefined) {
      tracker.startTurn(sessionId, event.turnId, event.text !== '')
      if (event.text !== '') tracker.recordOwnerInput(sessionId)
    }
    return next(event)
  })

  on('agent.spawn', async ($, event, next) => {
    const sessionId = await $.session.id()
    const result = await next(event)
    if (result.agentId !== undefined) link(sessionId, result.agentId, event.parentAgentId)
    return result
  })

  on('session.end', async ($, event, next) => {
    const sessionId = await $.session.id()
    for (const child of delegates.get(sessionId) ?? []) tracker.releaseSession(child)
    delegates.delete(sessionId)
    tracker.releaseSession(sessionId)
    return next(event)
  })

  const check = on('tool.check', async ($, event, next) => {
    try {
      const verdict = await next(event)
      if (verdict.decision === 'deny') return verdict
      if (event.ceiling === 'deny') return { decision: 'deny', reason: 'This action is blocked by managed policy.' }
      const sessionId = await $.session.id()
      const scope = agentScope(sessionId, event.agentId)
      if (event.agentId !== undefined && !delegates.get(sessionId)?.has(scope)) {
        // A child can begin before the spawning hook has returned.
        const agents = await $.agent.list()
        const lineage = []
        const seen = new Set<string>()
        for (let id: string | undefined = event.agentId; id !== undefined;) {
          const agent = agents.find(entry => entry.id === id)
          if (agent === undefined || seen.has(id)) {
            return { decision: 'deny', reason: 'E26 TAINT_POLICY_BLOCKED: missing delegation lineage' }
          }
          lineage.unshift(agent)
          seen.add(id)
          id = agent.parentId
        }
        for (const agent of lineage) link(sessionId, agent.id, agent.parentId)
      }
      if (!tracker.hasUntrustedTaint(scope)) return verdict

      const workspaceRoot = await $.session.cwd()
      const action = { tool: event.tool, input: event.input }
      const verified = await workspacePathVerified($, action, workspaceRoot)
      const decision = evaluateTaintPolicy(action, {
        labels: tracker.labels(scope),
        workspaceRoot,
        workspacePathVerified: verified,
        ...(event.tool_use_id === undefined ? {} : {
          consumeApproval: fingerprint => tracker.consumeOneTimeApproval(scope, fingerprint),
        }),
      })
      if (decision.decision === 'allow') return verdict
      const evidence = tracker.labels(scope).filter(label => decision.labelIds.includes(label.id))
        .map(label => [label.origin, label.id, ...label.matchedPatterns].join('/')).join(', ')
      const reason = 'E26 TAINT_POLICY_BLOCKED: external content (' + evidence + ')'
      // A generic host callback is not proof of a human approval. Hosts can
      // grant the exact fingerprint after recording an explicit confirmation.
      if (decision.decision === 'deny' || event.approver !== 'person' || event.tool_use_id === undefined) {
        return { decision: 'deny', reason }
      }
      return { decision: 'ask', reason }
    } catch {
      return taintCheckFailure()
    }
  })
  if (typeof check?.catch === 'function') check.catch(taintCheckFailure)

  const post = on('classic.PostToolUse', async ($, event, next) => {
    try {
      const outcome = await next(event)
      if (outcome.block !== undefined || outcome.preventContinuation) return outcome
      const action = { tool: event.tool_name, input: event.tool_input }
      const verified = await workspacePathVerified($, action, event.cwd)
      const source = toolOutputSource(action, verified)
      const text = resultText(outcome.updatedMCPToolOutput ?? outcome.updatedToolOutput ?? event.tool_response)
      const tagged = tracker.ingest(agentScope(event.session_id, event.agent_id), source.origin, text, source)
      if (tagged.label.trustLevel !== 'untrusted-external') return outcome
      const { updatedToolOutput: _tool, updatedMCPToolOutput: _mcp, ...rest } = outcome
      return event.mcp_server !== undefined || event.tool_name.startsWith('mcp__')
        ? { ...rest, updatedMCPToolOutput: tagged.text }
        : { ...rest, updatedToolOutput: tagged.text }
    } catch {
      return toolOutputFailure()
    }
  })
  if (typeof post?.catch === 'function') post.catch(toolOutputFailure)

  const postFailure = on('classic.PostToolUseFailure', async ($, event, next) => {
    try {
      const outcome = await next(event)
      if (event.is_interrupt || outcome.block !== undefined || outcome.preventContinuation) return outcome
      const action = { tool: event.tool_name, input: event.tool_input }
      const source = toolOutputSource(action, await workspacePathVerified($, action, event.cwd))
      const tagged = tracker.ingest(agentScope(event.session_id, event.agent_id), source.origin, event.error, source)
      return tagged.label.trustLevel === 'untrusted-external' ? { ...outcome, block: tagged.text } : outcome
    } catch {
      return toolErrorFailure()
    }
  })
  if (typeof postFailure?.catch === 'function') postFailure.catch(toolErrorFailure)
}
