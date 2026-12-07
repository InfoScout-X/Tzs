// reuse-exempt: Desktop Host owns Autoloop leases, dispatch, and the Feishu callback listener.
import { execFile } from 'node:child_process'
import { mkdir, readFile, rm } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { withFileLock } from '@tzs/atomic-write'
import { AutoloopKernel, type AutoloopRule } from '@tzs/autoloop-kernel'
import { ApiError } from '@tzs/contracts'
import type { V03ManagementPort } from '@tzs/api'
import { NodeLarkCliPort, deliverFeishuCard, feishuCallbackCardId, parseFeishuCardCallback } from '@tzs/sources'
import { buildSanitizedChildEnv } from '@tzs/worker-runtime'

type Job = ReturnType<AutoloopKernel['prepareRun']>
export type AutoloopDispatch = (
  job: Job, signal: AbortSignal,
) => Promise<{ readonly sessionId: string; readonly output: string }>

type AutoloopFeishuConfig = {
  readonly enabled?: boolean
  readonly larkCliPath?: string
  readonly answerers: readonly string[]
  readonly briefSources?: string
} & ({ readonly userId: string; readonly chatId?: never } | { readonly chatId: string; readonly userId?: never })

export interface AutoloopHostConfig {
  readonly enabled?: boolean
  readonly workspaceDir: string
  readonly rules?: readonly AutoloopRule[]
  readonly feishu?: AutoloopFeishuConfig
}

type Feishu = Pick<NodeLarkCliPort, 'watchCardActions' | 'sendCardMessage' | 'patchCardMessage'> & Partial<Pick<NodeLarkCliPort, 'sendChatCardMessage'>>

export interface HostedAutoloop extends NonNullable<V03ManagementPort['autoloop']> {
  status(): Partial<ReturnType<AutoloopKernel['snapshot']>> & { readonly feishu: 'off' | 'listening' | 'unavailable' }
  close(): Promise<void>
}

const leaseMs = 60_000
const runTimeoutMs = 5 * 60_000
const exec = promisify(execFile)

export async function readAutoloopConfig(file: string): Promise<AutoloopHostConfig> {
  const parsed: unknown = JSON.parse(await readFile(file, 'utf8'))
  if (typeof parsed !== 'object' || parsed === null || !('workspaceDir' in parsed) || typeof parsed.workspaceDir !== 'string') {
    throw new Error('Autoloop configuration requires workspaceDir')
  }
  const config = parsed as AutoloopHostConfig
  if (config.enabled !== undefined && typeof config.enabled !== 'boolean') throw new Error('Invalid Autoloop enabled flag')
  if (config.rules !== undefined && !Array.isArray(config.rules)) throw new Error('Autoloop rules must be an array')
  const feishu = config.feishu
  if (feishu !== undefined) {
    const validChatId = (value: unknown): value is string =>
      typeof value === 'string' && value === value.trim() && /^oc_[A-Za-z0-9_-]{1,125}$/u.test(value)
    if (typeof feishu !== 'object' || feishu === null || Array.isArray(feishu)
      || !(typeof feishu.userId === 'string' && feishu.chatId === undefined
        || validChatId(feishu.chatId) && feishu.userId === undefined)
      || (feishu.enabled !== undefined && typeof feishu.enabled !== 'boolean')
      || (feishu.larkCliPath !== undefined && typeof feishu.larkCliPath !== 'string')
      || !Array.isArray(feishu.answerers) || feishu.answerers.some(id => typeof id !== 'string')
      || (feishu.briefSources !== undefined && typeof feishu.briefSources !== 'string')) {
      throw new Error('Autoloop Feishu configuration requires exactly one of userId or chatId and an answerer list')
    }
  }
  const base = dirname(resolve(file))
  return {
    ...config,
    workspaceDir: resolve(base, config.workspaceDir),
    ...(feishu?.briefSources === undefined ? {} : {
      feishu: { ...feishu, briefSources: resolve(base, feishu.briefSources) },
    }),
  }
}

export async function startAutoloop(
  stateDir: string,
  recipeDir: string,
  config: AutoloopHostConfig | undefined,
  dispatch: AutoloopDispatch,
  log: (message: string) => void,
  feishuPort?: Feishu,
  resolveCardBinary?: () => Promise<string>,
): Promise<HostedAutoloop> {
  const enabled = config?.enabled !== false
  const feishu = enabled && config?.feishu?.enabled !== false ? config?.feishu : undefined
  const briefSources = feishu?.briefSources
  const rules = !enabled ? [] : config?.rules ?? (briefSources === undefined ? [] : (
    JSON.parse(await readFile(join(recipeDir, 'rules.json'), 'utf8')) as { readonly rules: readonly AutoloopRule[] }
  ).rules)
  let feishuStatus: 'off' | 'listening' | 'unavailable' = feishu === undefined ? 'off' : 'unavailable'
  const port = config === undefined || feishu === undefined ? undefined
    : feishuPort ?? new NodeLarkCliPort({
        ...(resolveCardBinary === undefined ? { cwd: config.workspaceDir } : { resolveCardBinary }),
        onCardListenerState: ready => { feishuStatus = ready ? 'listening' : 'unavailable' },
      })
  const kernel = new AutoloopKernel(stateDir, { rules, leaseMs, answerers: ['root_user', 'admin', ...(feishu?.answerers ?? [])] })
  const lifetime = new AbortController()
  let callbacks: Promise<void> | undefined
  if (port !== undefined && feishu !== undefined) {
    await mkdir(stateDir, { recursive: true, mode: 0o700 })
    const started = Promise.withResolvers<void>()
    callbacks = withFileLock(join(stateDir, 'autoloop-feishu'), async () => {
      started.resolve()
      while (!lifetime.signal.aborted) {
        if (feishuPort !== undefined) feishuStatus = 'listening'
        try {
          for await (const payload of port.watchCardActions(lifetime.signal)) {
            const id = feishuCallbackCardId(payload)
            const card = id === undefined ? undefined : kernel.getCard(id)
            if (card === undefined) continue
            const answer = parseFeishuCardCallback(payload, card, feishu.answerers, feishu.chatId)
            if (answer !== null) kernel.answerCard(answer.cardId, answer)
          }
        } catch {
          // Hold the listener lock during recovery so a CLI cannot also subscribe.
        }
        if (lifetime.signal.aborted) break
        feishuStatus = 'unavailable'
        log('Autoloop Feishu callback listener is unavailable')
        await delay(10_000, undefined, { signal: lifetime.signal, ref: false }).catch(() => {})
      }
    }, { waitMs: 0, signal: lifetime.signal }).catch((error: unknown) => {
      if (!lifetime.signal.aborted) {
        feishuStatus = 'unavailable'
        if (error instanceof Error && 'code' in error && error.code === 'FILE_LOCK_TIMEOUT') {
          started.reject(new ApiError('conflict', 'Another Host or CLI owns the Feishu callback listener'))
          return
        }
        log('Autoloop Feishu callback listener is unavailable')
      }
      started.resolve()
    })
    try {
      await started.promise
    } catch (error) {
      lifetime.abort()
      await callbacks
      kernel.close()
      throw error
    }
  }

  let active: Promise<void> | undefined
  let closed = false
  const processRun = async () => {
    kernel.tick()
    for (const card of kernel.pendingDeliveries()) {
      if (lifetime.signal.aborted) return
      try {
        if (feishu !== undefined && (port === undefined || feishuStatus !== 'listening')) continue
        const ref = feishu === undefined || port === undefined ? card.ref ?? `local:${card.id}`
          : await deliverFeishuCard(port, feishu.chatId === undefined ? feishu.userId : { chatId: feishu.chatId, deliveryScope: resolve(stateDir) }, card)
        kernel.recordDelivery(card.id, card.version, ref)
      } catch {
        kernel.retryDelivery(card.id, card.version)
      }
    }
    if (lifetime.signal.aborted) return
    const run = kernel.claimNext()
    if (run?.claim == null) return
    const claim = run.claim
    const lost = new AbortController()
    const signal = AbortSignal.any([lifetime.signal, lost.signal, AbortSignal.timeout(runTimeoutMs)])
    const timer = setInterval(() => {
      if (!kernel.renewClaim(run.id, claim)) lost.abort()
    }, leaseMs / 3)
    timer.unref()
    let contextPath: string | undefined
    try {
      const job = kernel.prepareRun(run.id, claim)
      contextPath = job.contextPath
      let result = run.agent === 'brief-collector' && briefSources !== undefined && config !== undefined
        ? { sessionId: job.sessionId ?? run.id, output: (await exec(process.execPath,
            [join(recipeDir, 'collect.ts'), briefSources, job.contextPath],
            { cwd: config.workspaceDir, env: buildSanitizedChildEnv(), signal, maxBuffer: 64 * 1024, windowsHide: true })).stdout }
        : await dispatch(job, signal)
      let revision = 0
      while (!signal.aborted) {
        const outcome = kernel.submitReceipt(run.id, claim, result.sessionId, result.output, revision)
        if (outcome.action !== 'repair') break
        revision = outcome.revision
        result = await dispatch({ ...job, sessionId: outcome.sessionId, prompt: outcome.prompt }, signal)
      }
    } catch {
      if (!lost.signal.aborted) kernel.reportConnectionError(run.id, claim)
    } finally {
      clearInterval(timer)
      if (contextPath !== undefined) await rm(dirname(contextPath), { recursive: true, force: true })
    }
  }
  const wake = (): void => {
    if (!enabled || closed || active !== undefined) return
    active = processRun().catch(() => log('Autoloop processing failed')).finally(() => { active = undefined })
  }
  const tick = setInterval(wake, 1_000)
  tick.unref()
  wake()
  return {
    status: () => ({ ...kernel.snapshot(), feishu: feishuStatus }),
    why: id => {
      const result = kernel.why(id)
      if (result === undefined) throw new ApiError('not-found', 'Autoloop run not found')
      return result
    },
    wakeups: rule => kernel.wakeups(rule),
    mutate(input, actor) {
      if (!enabled) throw new ApiError('conflict', 'Autoloop is disabled')
      if (input.action === 'answer') {
        const card = kernel.getCard(input.cardId)
        if (card?.ref == null) throw new ApiError('not-found', 'Autoloop card has not been delivered')
        const { choice, text } = input
        if (!kernel.answerCard(card.id, { by: actor, ref: card.ref,
          ...(choice === undefined ? {} : { choice }), ...(text === undefined ? {} : { text }) })) {
          throw new ApiError('conflict', 'Autoloop card no longer accepts this answer')
        }
        wake()
        return { accepted: true }
      }
      if (!rules.some(rule => rule.name === input.rule)) throw new ApiError('not-found', 'Autoloop rule not found')
      if (input.action === 'pause') return { paused: kernel.pauseRule(input.rule) }
      if (input.action === 'resume') return { skipped: kernel.resumeRule(input.rule) }
      const launched = kernel.replaySkipped(input.rule, input.since)
      wake()
      return { launched }
    },
    async close() {
      if (closed) return
      closed = true
      clearInterval(tick)
      lifetime.abort()
      await Promise.all([active, callbacks])
      kernel.close()
    },
  }
}
