// reuse-exempt: The Host adapts the S28 mod to Cordis tool dispatch and its existing person approval UI.
import { lstat, readFile, realpath } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { mountModHooks, type ModEntry, type ModRegistrar } from '@tzs/compat'
import type { Context } from '@tzs/cordis'
import { V03_ERROR_CODES } from '@tzs/contracts'
import {
  evaluateTaintPolicy, fingerprintAction, SessionTaintTracker, toolOutputSource, workspaceRelativePath, workspaceToolPath,
} from '@tzs/taint-guard'
import type { PostToolDecision, PreToolDecision, ToolExecution } from '@tzs/tools'

export interface TaintRuntime {
  readonly tracker: SessionTaintTracker
  mount(
    context: Context, sessionId: string, workspace: string, turnId: string, freshOwnerInput: boolean,
    approve: (exec: ToolExecution) => Promise<boolean>,
  ): Promise<() => void>
}

function fields(value: unknown): Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null ? value as Readonly<Record<string, unknown>> : {}
}

export async function loadTaintRuntime(root: string, log: (message: string) => void): Promise<TaintRuntime> {
  const tracker = new SessionTaintTracker()
  let entry: ModEntry | undefined
  try {
    const loaded = await import(pathToFileURL(join(root, 'hooks', 'register.ts')).href) as {
      registerTaintGuardHooks?: (on: ModRegistrar, tracker: SessionTaintTracker) => void
    }
    if (loaded.registerTaintGuardHooks !== undefined) {
      const register = loaded.registerTaintGuardHooks
      entry = { id: 'tzs-taint-guard', root, register: on => register(on, tracker) }
    }
  } catch {
    log('Taint guard mod was unavailable during Host startup')
  }
  return createTaintRuntime(tracker, entry, log)
}

export function createTaintRuntime(
  tracker: SessionTaintTracker, entry: ModEntry | undefined, log: (message: string) => void,
): TaintRuntime {
  const info = { name: 'TaintPolicy', code: V03_ERROR_CODES.E26 }
  const blocked = (reason = 'External content blocks this action'): PreToolDecision =>
    ({ kind: 'deny', reason, info })
  return {
    tracker,
    async mount(context, sessionId, workspace, turnId, freshOwnerInput, approve) {
      const projectRoot = await realpath(workspace)
      const contained = async (path: string) => {
        const requested = resolve(projectRoot, path)
        if (workspaceRelativePath(requested, projectRoot) === undefined) return undefined
        const actual = await realpath(requested).catch(() => undefined)
        return actual === undefined || workspaceRelativePath(actual, projectRoot) === undefined ? undefined : actual
      }
      const verified = async (exec: ToolExecution) => {
        const path = workspaceToolPath({ tool: exec.name, input: exec.arguments })
        if (path === undefined) return false
        const absolute = resolve(projectRoot, path)
        const actual = await contained(path)
        if (actual === undefined || workspaceRelativePath(absolute, projectRoot) !== workspaceRelativePath(actual, projectRoot)) return false
        const info = await lstat(absolute).catch(() => undefined)
        return info?.isSymbolicLink() === false
      }
      const mount = mountModHooks(context, entry === undefined ? [] : [entry], {
        settings: { read: async () => undefined, write: async () => {}, remove: async () => {}, keys: async () => [] },
        workspaceGuard: { resolve: async (_base, path) => await contained(path) },
        process: { run: async () => { throw new Error('Process execution is unavailable to the taint mod') } },
        readText: async absolute => await readFile(absolute, 'utf8'),
        sessionId: async () => sessionId,
        projectRoot,
        async stat(path) {
          const actual = await contained(path)
          if (actual === undefined) return undefined
          const meta = await lstat(resolve(projectRoot, path))
          return { realPath: actual, isLink: meta.isSymbolicLink(),
            kind: meta.isFile() ? 'file' : meta.isDirectory() ? 'directory' : 'other' }
        },
        log,
      })
      await mount.dispatch('turn.start', { turnId, text: freshOwnerInput ? 'owner' : '' }, () => {
        if (entry !== undefined) return
        tracker.startTurn(sessionId, turnId, freshOwnerInput)
        if (freshOwnerInput) tracker.recordOwnerInput(sessionId)
      })
      const pre = context.on('tools/pre-execute', async (exec, next): Promise<PreToolDecision> => {
        const downstream = await next()
        if (downstream.kind === 'deny' || downstream.kind === 'cancel') return downstream
        // CUA binds its approval to the verified target and exact action in its own controller.
        if (exec.name === 'desktop_cua') return downstream
        const payload = { tool: exec.name, input: exec.arguments, tool_use_id: String(exec.callId), approver: 'person' }
        const decide = async () => fields(await mount.dispatch('tool.check', payload, async () => {
          if (entry !== undefined || !tracker.hasUntrustedTaint(sessionId)) return { decision: 'allow' }
          const policy = evaluateTaintPolicy(payload, {
            labels: tracker.labels(sessionId), workspaceRoot: projectRoot, workspacePathVerified: await verified(exec),
            consumeApproval: fingerprint => tracker.consumeOneTimeApproval(sessionId, fingerprint),
          })
          return { decision: policy.decision === 'require-approval' ? 'ask' : policy.decision }
        }))
        const verdict = await decide()
        if (verdict['decision'] === 'allow') return downstream
        if (verdict['decision'] === 'ask' && await approve(exec)) {
          exec.signal.throwIfAborted()
          tracker.grantOneTimeApproval(sessionId, fingerprintAction(payload))
          if ((await decide())['decision'] === 'allow') return downstream
        }
        return blocked(typeof verdict['reason'] === 'string' ? verdict['reason'] : undefined)
      })
      const post = context.on('tools/post-execute', async (exec, result, next): Promise<PostToolDecision> => {
        const downstream = await next()
        if (downstream.kind === 'block') return downstream
        const payload = {
          session_id: sessionId, cwd: projectRoot, tool_name: exec.name, tool_input: exec.arguments,
          ...(result.isError ? { error: result.error.message, is_interrupt: exec.signal.aborted }
            : { tool_response: downstream.content ?? downstream.value ?? result.content }),
        }
        const reply = fields(await mount.dispatch(
          result.isError ? 'classic.PostToolUseFailure' : 'classic.PostToolUse', payload, async () => {
            if (entry !== undefined || exec.signal.aborted) return {}
            const source = toolOutputSource({ tool: exec.name, input: exec.arguments }, await verified(exec))
            const text = result.isError ? result.error.message : JSON.stringify(downstream.content ?? downstream.value ?? result.content)
            const tagged = tracker.ingest(sessionId, source.origin, text, source)
            if (tagged.label.trustLevel !== 'untrusted-external') return {}
            return result.isError ? { block: tagged.text } : { updatedToolOutput: tagged.text }
          },
        ))
        if (typeof reply['block'] === 'string') return { kind: 'block', feedback: [{ type: 'text', text: reply['block'] }], info }
        const text = reply['updatedMCPToolOutput'] ?? reply['updatedToolOutput']
        if (typeof text !== 'string') return downstream
        return { kind: 'accept', content: [{ type: 'text', text }],
          ...(downstream.additionalContexts === undefined ? {} : { additionalContexts: downstream.additionalContexts }) }
      })
      return () => { pre(); post(); mount.dispose() }
    },
  }
}

/** The worker has no interactive tool prompt. An ask cannot be settled by a background job. */
export function mountWorkerTaint(context: Context, taint: TaintRuntime): void {
  const mounts = new Map<string, { turn: number; release: () => void }>()
  context.on('agent/pre-step', async ({ agent, turn, signal }, next) => {
    const { session } = agent
    const workspace = session.header.cwd
    if (workspace !== undefined && mounts.get(session.id)?.turn !== turn) {
      mounts.get(session.id)?.release()
      signal.throwIfAborted()
      const release = await taint.mount(agent.ctx, session.id, workspace, String(turn), false, async () => false)
      mounts.set(session.id, { turn, release })
    }
    return await next()
  })
  context.on('agent/disposed', ({ agent }) => {
    const id = agent.session.id
    mounts.get(id)?.release()
    mounts.delete(id)
    taint.tracker.releaseSession(id)
  })
  context.effect(() => () => {
    for (const [id, mount] of mounts) {
      mount.release()
      taint.tracker.releaseSession(id)
    }
    mounts.clear()
  }, 'Host taint guard worker lifecycle')
}
