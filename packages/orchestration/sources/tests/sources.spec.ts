/**
 * Unit and integration tests for `@tzs/sources` (`§2.1 #10`, `§5.1`, `§9.6`, `§11.4`, Sample H, `§13 T5`).
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ApiError, newId, type OutboxRecordValue } from '@tzs/contracts'
import {
  Engine,
  HealthBoard,
  OutboxService,
  Queries,
  type CommandContext,
  type OutboxReconcileResult,
  type OutboxSendResult,
} from '@tzs/core'
import { DATABASE_FILE, Store } from '@tzs/orchestration-store'
import {
  ChannelOutboxTransport,
  EXTERNAL_AGENT_HEALTH_PREFIX,
  ExternalAgentRegistry,
  FEISHU_DEGRADED_DETAIL,
  FEISHU_HEALTH_CHECK,
  FeishuSource,
  GITHUB_DEGRADED_DETAIL,
  GITHUB_HEALTH_CHECK,
  GitHubSource,
  LocalSource,
  SUPPRESSED_NOTICE_RECEIPT,
  SourceCliError,
  deriveIdempotencyKey,
  detectThreadLanguage,
  evaluateOutboxNotification,
  feishuTopicThreadKey,
  githubPrThreadKey,
  resolveChannelKind,
  resolveThreadLanguageText,
  type ChannelSender,
  type ExternalAgentProviderSpec,
  type FeishuTopicMessage,
  type GhCliPort,
  type GhCliProbeResult,
  type GitHubComment,
  type GitHubCreatePrParams,
  type GitHubPrFilter,
  type GitHubPullRequest,
  type LarkCliPort,
  type LarkCliProbeResult,
} from '../src/index.ts'

const scratchDirs: string[] = []
const openStores: Store[] = []

afterEach(() => {
  for (const store of openStores.splice(0)) store.close()
  for (const dir of scratchDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function openStore(): Store {
  const dir = mkdtempSync(join(tmpdir(), 'tzs-sources-'))
  scratchDirs.push(dir)
  const store = new Store(join(dir, DATABASE_FILE))
  openStores.push(store)
  return store
}

function makeCommand(actorId = 'tester'): CommandContext {
  const commandId = newId()
  return {
    commandId,
    traceId: newId(),
    causationId: commandId,
    actor: { source: 'local', id: actorId },
    principal: 'root_user',
  }
}

const START_MS = Date.parse('2026-11-26T09:00:00.000Z')

describe('Golden Sample H — third-party degradation and PR reconciliation', () => {
  it('degrades source-github on missing gh CLI while LocalSource continues creating and progressing local tickets', async () => {
    let nowMs = START_MS
    const now = (): number => nowMs
    const store = openStore()
    const engine = new Engine(store, { now })
    const healthBoard = new HealthBoard({ now })
    const queries = new Queries(store, {
      version: '0.0.0',
      build: 'test',
      startedAt: new Date(START_MS).toISOString(),
      healthBoard,
    })

    const missingGhCli: GhCliPort = {
      async probe(): Promise<GhCliProbeResult> {
        return {
          available: false,
          authenticated: false,
          reason: 'missing',
          detail: 'gh CLI binary was not found in PATH',
        }
      },
      async listPullRequests(): Promise<readonly GitHubPullRequest[]> {
        throw new SourceCliError('gh CLI binary was not found in PATH', 'CLI_MISSING')
      },
      async createPullRequest(): Promise<GitHubPullRequest> {
        throw new SourceCliError('gh CLI binary was not found in PATH', 'CLI_MISSING')
      },
      async listComments(): Promise<readonly GitHubComment[]> {
        throw new SourceCliError('gh CLI binary was not found in PATH', 'CLI_MISSING')
      },
      async postComment(): Promise<{ id: string }> {
        throw new SourceCliError('gh CLI binary was not found in PATH', 'CLI_MISSING')
      },
      async getPullRequest(): Promise<GitHubPullRequest | undefined> {
        throw new SourceCliError('gh CLI binary was not found in PATH', 'CLI_MISSING')
      },
    }

    const github = new GitHubSource(engine, {
      cli: missingGhCli,
      healthBoard,
      now,
      backoffBaseMs: 15_000,
      backoffMaxMs: 60_000,
    })
    const local = new LocalSource(engine, { now })

    // Triggering GitHub polling with missing gh CLI degrades health without throwing.
    const firstPoll = await github.pollComments('acme/tzs', 12)
    expect(firstPoll.degraded).toBe(true)
    expect(firstPoll.backedOff).toBe(false)
    expect(firstPoll.dispositions).toHaveLength(0)

    const ghCheck = healthBoard.get(GITHUB_HEALTH_CHECK)
    expect(ghCheck?.status).toBe('degraded')
    expect(ghCheck?.detail).toBe(GITHUB_DEGRADED_DETAIL)
    expect(healthBoard.status()).toBe('degraded')
    expect(queries.health().status).toBe('degraded')

    // Subsequent poll inside the backoff window skips CLI work cleanly.
    nowMs += 5_000
    const backedOffPoll = await github.pollComments('acme/tzs', 12)
    expect(backedOffPoll.degraded).toBe(true)
    expect(backedOffPoll.backedOff).toBe(true)
    expect(backedOffPoll.nextPollAt).toBeDefined()

    // Meanwhile, LocalSource creates and progresses a local ticket end-to-end.
    const accepted = local.intake({
      thread: 'demo',
      externalId: 'local-m1',
      text: 'Fix webhook retry jitter calculation',
      sender: { id: 'alice', name: 'Alice' },
    })
    expect(accepted.disposition).toBe('accepted')
    expect(accepted.ticketId).toBeDefined()
    const ticketId = accepted.ticketId!

    // Exact replay with the same derived idempotencyKey returns the cached first disposition
    // without creating a second ticket (§11.1 row 2).
    const idempotentReplay = local.intake({
      thread: 'demo',
      externalId: 'local-m1',
      text: 'Fix webhook retry jitter calculation',
      sender: { id: 'alice', name: 'Alice' },
    })
    expect(idempotentReplay.disposition).toBe('accepted')
    expect(idempotentReplay.ticketId).toBe(ticketId)

    // Replay of the same externalId under a fresh idempotencyKey merges cleanly (§11.1 row 3).
    const externalIdReplay = local.intake({
      thread: 'demo',
      externalId: 'local-m1',
      text: 'Fix webhook retry jitter calculation',
      sender: { id: 'alice', name: 'Alice' },
      idempotencyKey: 'fresh-replay-key',
    })
    expect(externalIdReplay.disposition).toBe('merged')
    expect(externalIdReplay.ticketId).toBe(ticketId)

    // Progress the local ticket's initial pending assignment (§10.10) through ready -> accept.
    const initialAssignmentId = queries.ticketDetail(ticketId).assignments[0]?.assignmentId
    expect(initialAssignmentId).toBeDefined()
    engine.assignmentStarted(initialAssignmentId!, makeCommand('worker'))
    engine.turnEnded(
      initialAssignmentId!,
      'ready',
      'Fixed jitter calculation and added tests',
      makeCommand('worker'),
    )

    const inReview = queries.ticketDetail(ticketId)
    expect(inReview.stage).toStrictEqual({ stage: 'person', action: 'review' })

    const decision = engine.decide(ticketId, { action: 'accept' }, makeCommand('alice'))
    expect(decision.ticket.ended?.outcome).toBe('completed')
  })

  it('reconciles a lost PR-create response after restart by claiming the unique (head, base) PR without duplicating', async () => {
    const store = openStore()
    const engine = new Engine(store, { now: () => START_MS })
    const healthBoard = new HealthBoard({ now: () => START_MS })

    const remotePrs: GitHubPullRequest[] = []
    let createCalls = 0
    let dropCreateResponseOnce = true

    const flakyRemoteCli: GhCliPort = {
      async probe(): Promise<GhCliProbeResult> {
        return { available: true, authenticated: true, version: 'gh version 2.65.0' }
      },
      async listPullRequests(
        repo: string,
        filter: GitHubPrFilter,
      ): Promise<readonly GitHubPullRequest[]> {
        return remotePrs.filter(
          pr => pr.repo === repo && pr.head === filter.head && pr.base === filter.base,
        )
      },
      async createPullRequest(
        repo: string,
        params: GitHubCreatePrParams,
      ): Promise<GitHubPullRequest> {
        createCalls += 1
        const created: GitHubPullRequest = {
          number: 42,
          repo,
          title: params.title,
          head: params.head,
          base: params.base,
          state: 'open',
          merged: false,
          url: `https://github.com/${repo}/pull/42`,
        }
        remotePrs.push(created)
        if (dropCreateResponseOnce) {
          dropCreateResponseOnce = false
          throw new SourceCliError('Connection reset before receiving PR create response', 'CLI_FAILED')
        }
        return created
      },
      async listComments(): Promise<readonly GitHubComment[]> {
        return []
      },
      async postComment(): Promise<{ id: string }> {
        return { id: 'c1' }
      },
      async getPullRequest(repo: string, prNumber: number): Promise<GitHubPullRequest | undefined> {
        return remotePrs.find(pr => pr.repo === repo && pr.number === prNumber)
      },
    }

    const beforeRestart = new GitHubSource(engine, { cli: flakyRemoteCli, healthBoard, now: () => START_MS })
    await expect(
      beforeRestart.reconcilePullRequest('acme/tzs', {
        head: 'feat/webhook-retry',
        base: 'main',
        title: 'Fix webhook retry',
      }),
    ).rejects.toThrow(SourceCliError)
    expect(createCalls).toBe(1)
    expect(remotePrs).toHaveLength(1)

    // Process restarts: fresh GitHubSource instance with empty in-memory binding map.
    const afterRestart = new GitHubSource(engine, { cli: flakyRemoteCli, healthBoard, now: () => START_MS })
    expect(afterRestart.getBinding('acme/tzs', 42)).toBeUndefined()

    const reconciled = await afterRestart.reconcilePullRequest('acme/tzs', {
      head: 'feat/webhook-retry',
      base: 'main',
      title: 'Fix webhook retry',
    })
    expect(reconciled.action).toBe('claimed')
    expect(reconciled.pr.number).toBe(42)
    expect(reconciled.thread).toBe('github:acme/tzs#42')
    expect(createCalls).toBe(1)
    expect(afterRestart.getBinding('acme/tzs', 42)?.thread).toBe('github:acme/tzs#42')
    expect(healthBoard.get(GITHUB_HEALTH_CHECK)?.status).toBe('ok')
  })

  it('throws ApiError conflict when >1 existing PR matches (head, base) and creates when 0 match', async () => {
    const store = openStore()
    const engine = new Engine(store, { now: () => START_MS })

    const duplicatePrs: GitHubPullRequest[] = [
      {
        number: 10,
        repo: 'acme/tzs',
        title: 'Duplicate PR 1',
        head: 'feat/dup',
        base: 'main',
        state: 'open',
        url: 'https://github.com/acme/tzs/pull/10',
      },
      {
        number: 11,
        repo: 'acme/tzs',
        title: 'Duplicate PR 2',
        head: 'feat/dup',
        base: 'main',
        state: 'open',
        url: 'https://github.com/acme/tzs/pull/11',
      },
    ]

    let createdCount = 0
    const cli: GhCliPort = {
      async probe() {
        return { available: true, authenticated: true }
      },
      async listPullRequests(repo, filter) {
        return duplicatePrs.filter(
          pr => pr.repo === repo && pr.head === filter.head && pr.base === filter.base,
        )
      },
      async createPullRequest(repo, params) {
        createdCount += 1
        return {
          number: 99,
          repo,
          title: params.title,
          head: params.head,
          base: params.base,
          state: 'open',
          merged: false,
          url: `https://github.com/${repo}/pull/99`,
        }
      },
      async listComments() {
        return []
      },
      async postComment() {
        return { id: 'c1' }
      },
      async getPullRequest() {
        return undefined
      },
    }

    const github = new GitHubSource(engine, { cli, now: () => START_MS })

    await expect(
      github.reconcilePullRequest('acme/tzs', {
        head: 'feat/dup',
        base: 'main',
        title: 'Ambiguous branch',
      }),
    ).rejects.toMatchObject({
      code: 'conflict',
    })
    expect(createdCount).toBe(0)

    const fresh = await github.reconcilePullRequest('acme/tzs', {
      head: 'feat/clean',
      base: 'main',
      title: 'Clean feature',
    })
    expect(fresh.action).toBe('created')
    expect(fresh.pr.number).toBe(99)
    expect(createdCount).toBe(1)
  })
})

describe('GitHubSource PR lifecycle', () => {
  it('supports bind, comment intake with dedupe, outbound comments, and followsDone merged/closed detection', async () => {
    const store = openStore()
    const engine = new Engine(store, { now: () => START_MS })
    const healthBoard = new HealthBoard({ now: () => START_MS })

    let prState: GitHubPullRequest = {
      number: 77,
      repo: 'acme/tzs',
      title: 'Add outbox transport',
      head: 'feat/outbox',
      base: 'main',
      state: 'open',
      merged: false,
      url: 'https://github.com/acme/tzs/pull/77',
    }
    const comments: GitHubComment[] = [
      {
        id: 'ic-101',
        repo: 'acme/tzs',
        prNumber: 77,
        body: '@tzs please handle retry backoff',
        author: 'bob',
        addressed: 'mention',
        createdAt: new Date(START_MS).toISOString(),
        url: 'https://github.com/acme/tzs/pull/77#issuecomment-101',
      },
    ]
    const postedBodies: string[] = []

    const cli: GhCliPort = {
      async probe() {
        return { available: true, authenticated: true, version: 'gh version 2.65.0' }
      },
      async listPullRequests() {
        return [prState]
      },
      async createPullRequest() {
        return prState
      },
      async listComments() {
        return comments
      },
      async postComment(_repo, _prNumber, body) {
        postedBodies.push(body)
        return { id: 'ic-202', url: 'https://github.com/acme/tzs/pull/77#issuecomment-202' }
      },
      async getPullRequest() {
        return prState
      },
    }

    const github = new GitHubSource(engine, { cli, healthBoard, now: () => START_MS })
    const binding = github.bindPullRequest('acme/tzs', 77)
    expect(binding.thread).toBe(githubPrThreadKey('acme/tzs', 77))
    expect(binding.channel).toStrictEqual({
      source: 'github',
      thread: 'github:acme/tzs#77',
      address: { repo: 'acme/tzs', prNumber: '77' },
    })

    const firstPoll = await github.pollComments('acme/tzs', 77)
    expect(firstPoll.degraded).toBe(false)
    expect(firstPoll.dispositions).toHaveLength(1)
    expect(firstPoll.dispositions[0]?.disposition).toBe('accepted')
    const ticketId = firstPoll.dispositions[0]?.ticketId
    expect(ticketId).toBeDefined()

    // Polling again hits the derived idempotencyKey and returns the same ticket without duplicating.
    const secondPoll = await github.pollComments('acme/tzs', 77)
    expect(secondPoll.dispositions[0]?.ticketId).toBe(ticketId)

    // Re-ingesting the same comment under a fresh idempotencyKey merges onto the existing ticket.
    const mergedIntake = github.intakeComment(comments[0]!, { idempotencyKey: 'fresh-gh-key' })
    expect(mergedIntake.disposition).toBe('merged')
    expect(mergedIntake.ticketId).toBe(ticketId)

    const receipt = await github.postComment('acme/tzs', 77, 'Updated retry backoff tests.')
    expect(receipt.id).toBe('ic-202')
    expect(postedBodies).toStrictEqual(['Updated retry backoff tests.'])

    // Open -> not done
    const openCheck = await github.checkFollowsDone('acme/tzs', 77)
    expect(openCheck.done).toBe(false)
    expect(openCheck.degraded).toBe(false)

    // Merged -> done with outcome 'merged'
    prState = { ...prState, state: 'merged', merged: true }
    const mergedCheck = await github.checkFollowsDone('acme/tzs', 77)
    expect(mergedCheck.done).toBe(true)
    expect(mergedCheck.outcome).toBe('merged')

    // Closed without merge -> done with outcome 'closed'
    prState = { ...prState, state: 'closed', merged: false }
    const closedCheck = await github.checkFollowsDone('acme/tzs', 77)
    expect(closedCheck.done).toBe(true)
    expect(closedCheck.outcome).toBe('closed')
  })
})

describe('FeishuSource topic round-trip and graceful degradation', () => {
  it('preserves thread language across topic intake and outbound localized replies', async () => {
    const store = openStore()
    const engine = new Engine(store, { now: () => START_MS })
    const healthBoard = new HealthBoard({ now: () => START_MS })

    const sentReplies: Array<{ chatId: string; rootMessageId: string; text: string }> = []
    const topicMessages: FeishuTopicMessage[] = [
      {
        messageId: 'om_msg_1',
        chatId: 'oc_chat_1',
        rootMessageId: 'om_root_1',
        text: '请帮我排查发件箱重试延迟问题',
        senderId: 'ou_zhang',
        senderName: 'Zhang',
        addressed: 'direct',
        createdAt: new Date(START_MS).toISOString(),
      },
    ]

    const cli: LarkCliPort = {
      async probe(): Promise<LarkCliProbeResult> {
        return { available: true, authenticated: true, version: 'lark 1.4.0' }
      },
      async pollTopic() {
        return topicMessages
      },
      async replyTopic(chatId, rootMessageId, text) {
        sentReplies.push({ chatId, rootMessageId, text })
        return { messageId: `om_reply_${String(sentReplies.length)}` }
      },
    }

    const feishu = new FeishuSource(engine, { cli, healthBoard, now: () => START_MS })

    expect(feishuTopicThreadKey('oc_chat_1', 'om_root_1')).toBe('feishu:oc_chat_1:om_root_1')
    expect(detectThreadLanguage('请修复问题')).toBe('zh-CN')
    expect(detectThreadLanguage('Fix retry delay')).toBe('en')
    expect(
      resolveThreadLanguageText(
        { default: 'Ready', byLanguage: { zh: '已就绪' } },
        'zh-CN',
      ),
    ).toBe('已就绪')

    const polled = await feishu.pollTopic('oc_chat_1', 'om_root_1')
    expect(polled.degraded).toBe(false)
    expect(polled.dispositions).toHaveLength(1)
    expect(polled.dispositions[0]?.disposition).toBe('accepted')
    expect(feishu.getThreadLanguage('oc_chat_1', 'om_root_1')).toBe('zh-CN')

    const zhReply = await feishu.replyToTopic('oc_chat_1', 'om_root_1', {
      default: 'Ready for review.',
      byLanguage: {
        'zh-CN': '已修复并完成验证，请评审。',
        en: 'Ready for review.',
      },
    })
    expect(zhReply.sent).toBe(true)
    expect(zhReply.degraded).toBe(false)
    expect(zhReply.threadLanguage).toBe('zh-CN')
    expect(zhReply.text).toBe('已修复并完成验证，请评审。')
    expect(sentReplies[0]?.text).toBe('已修复并完成验证，请评审。')

    // English topic replies in English.
    feishu.intakeTopicMessage({
      messageId: 'om_msg_2',
      chatId: 'oc_chat_2',
      rootMessageId: 'om_root_2',
      text: 'Please review the release checklist',
      senderId: 'ou_alex',
      addressed: 'direct',
      createdAt: new Date(START_MS + 1_000).toISOString(),
    })
    const enReply = await feishu.replyToTopic('oc_chat_2', 'om_root_2', {
      default: 'Checklist verified.',
      byLanguage: {
        'zh-CN': '发布清单已核对。',
        en: 'Checklist verified.',
      },
    })
    expect(enReply.sent).toBe(true)
    expect(enReply.threadLanguage).toBe('en')
    expect(enReply.text).toBe('Checklist verified.')
  })

  it('degrades source-feishu gracefully when lark CLI is missing without blocking local tickets', async () => {
    const store = openStore()
    const engine = new Engine(store, { now: () => START_MS })
    const healthBoard = new HealthBoard({ now: () => START_MS })

    const missingLarkCli: LarkCliPort = {
      async probe() {
        const err = new Error('spawn lark ENOENT') as NodeJS.ErrnoException
        err.code = 'ENOENT'
        throw err
      },
      async pollTopic() {
        throw new SourceCliError('lark CLI binary was not found in PATH', 'CLI_MISSING')
      },
      async replyTopic() {
        throw new SourceCliError('lark CLI binary was not found in PATH', 'CLI_MISSING')
      },
    }

    const feishu = new FeishuSource(engine, { cli: missingLarkCli, healthBoard, now: () => START_MS })
    const local = new LocalSource(engine, { now: () => START_MS })

    const poll = await feishu.pollTopic('oc_chat_1', 'om_root_1')
    expect(poll.degraded).toBe(true)
    expect(poll.dispositions).toHaveLength(0)

    const check = healthBoard.get(FEISHU_HEALTH_CHECK)
    expect(check?.status).toBe('degraded')
    expect(check?.detail).toBe(FEISHU_DEGRADED_DETAIL)

    const reply = await feishu.replyToTopic('oc_chat_1', 'om_root_1', 'Update')
    expect(reply.sent).toBe(false)
    expect(reply.degraded).toBe(true)
    expect(reply.reason).toBe(FEISHU_DEGRADED_DETAIL)

    const localDisposition = local.intake({
      thread: 'local-thread',
      externalId: 'm-still-works',
      text: 'Continue local work while lark is unavailable',
    })
    expect(localDisposition.disposition).toBe('accepted')
  })
})

describe('ChannelOutboxTransport — routing, reconciliation, and §9.6 minimal attention', () => {
  it('routes local, github, and feishu messages, handles unroutable/failed, and reconciles outcome_unknown rows', async () => {
    const store = openStore()
    const delivered: Array<{ channel: string; id: string }> = []
    let githubSendMode: 'sent' | 'outcome_unknown' | 'failed' = 'sent'
    let githubReconcileVerdict: OutboxReconcileResult = 'sent'

    const localSender: ChannelSender = {
      async send(row: OutboxRecordValue): Promise<OutboxSendResult> {
        delivered.push({ channel: 'local', id: row.id })
        return { status: 'sent', externalId: `local-${row.externalId}` }
      },
    }

    const githubSender: ChannelSender = {
      async send(row: OutboxRecordValue): Promise<OutboxSendResult> {
        if (githubSendMode === 'outcome_unknown') {
          return { status: 'outcome_unknown', reason: 'HTTP connection dropped before response' }
        }
        if (githubSendMode === 'failed') {
          return { status: 'failed', reason: 'GitHub API returned HTTP 503' }
        }
        delivered.push({ channel: 'github', id: row.id })
        return { status: 'sent', externalId: `gh-${row.externalId}` }
      },
      async reconcile(): Promise<OutboxReconcileResult> {
        return githubReconcileVerdict
      },
    }

    const feishuSender: ChannelSender = {
      async send(row: OutboxRecordValue): Promise<OutboxSendResult> {
        delivered.push({ channel: 'feishu', id: row.id })
        return { status: 'sent', externalId: `fs-${row.externalId}` }
      },
    }

    const transport = new ChannelOutboxTransport({
      senders: { local: localSender, github: githubSender },
    })
    transport.register('feishu', feishuSender)

    expect(resolveChannelKind('local:demo')).toBe('local')
    expect(resolveChannelKind('github:acme/tzs#42')).toBe('github')
    expect(resolveChannelKind('feishu:oc_1:om_1')).toBe('feishu')
    expect(resolveChannelKind('slack:general')).toBeUndefined()

    let nowMs = START_MS
    const outbox = new OutboxService(store, transport, { now: () => nowMs })

    // 1. Direct delivery across all three channels (strict FIFO by created_at).
    const rLocal = outbox.enqueue('local:demo', 'k1', { text: 'Local reply' })
    nowMs += 10
    const rGithub = outbox.enqueue('github:acme/tzs#42', 'k2', { text: 'PR comment' })
    nowMs += 10
    const rFeishu = outbox.enqueue('feishu:oc_1:om_1', 'k3', { text: 'Feishu reply' })
    expect(await outbox.drain()).toBe(3)
    expect(outbox.get(rLocal.id)?.status).toBe('sent')
    expect(outbox.get(rGithub.id)?.status).toBe('sent')
    expect(outbox.get(rFeishu.id)?.status).toBe('sent')
    expect(delivered.map(item => item.channel)).toStrictEqual(['local', 'github', 'feishu'])

    // 2. outcome_unknown -> reconcile -> sent (without re-sending!).
    githubSendMode = 'outcome_unknown'
    const rUnknownSent = outbox.enqueue('github:acme/tzs#42', 'k4', { text: 'Uncertain reply' })
    expect(await outbox.drain()).toBe(1)
    expect(outbox.get(rUnknownSent.id)?.status).toBe('outcome_unknown')

    githubReconcileVerdict = 'sent'
    expect(await outbox.reconcileUnknown()).toBe(1)
    expect(outbox.get(rUnknownSent.id)?.status).toBe('sent')

    // 3. outcome_unknown -> reconcile -> unsent -> retry_wait.
    const rUnknownRetry = outbox.enqueue('github:acme/tzs#42', 'k5', { text: 'Unsent reply' })
    expect(await outbox.drain()).toBe(1)
    githubReconcileVerdict = 'unsent'
    expect(await outbox.reconcileUnknown()).toBe(1)
    expect(outbox.get(rUnknownRetry.id)?.status).toBe('retry_wait')

    // 4. unroutable: unknown channel kind and unregistered channel.
    const rBadChannel = outbox.enqueue('slack:general', 'k6', { text: 'Wrong channel' })
    transport.unregister('feishu')
    expect(transport.hasSender('feishu')).toBe(false)
    const rUnregistered = outbox.enqueue('feishu:oc_1:om_1', 'k7', { text: 'No feishu sender' })
    expect(await outbox.drain()).toBe(2)
    expect(outbox.get(rBadChannel.id)?.status).toBe('unroutable')
    expect(outbox.get(rUnregistered.id)?.status).toBe('unroutable')

    // 5. failed -> retry_wait.
    githubSendMode = 'failed'
    const rFailed = outbox.enqueue('github:acme/tzs#42', 'k8', { text: 'Transient failure' })
    expect(await outbox.drain()).toBe(1)
    expect(outbox.get(rFailed.id)?.status).toBe('retry_wait')

    // 6. Missing reconciler defaults safely to 'dead' rather than blindly re-sending.
    expect(await transport.reconcile(rLocal)).toBe('dead')
  })

  it('enforces §9.6 minimal-attention policy via @tzs/core noticeReason', async () => {
    const store = openStore()
    const deliveredTexts: string[] = []
    const suppressedIds: string[] = []

    const transport = new ChannelOutboxTransport({
      senders: {
        local: {
          async send(row) {
            deliveredTexts.push(String(row.body.text ?? ''))
            return { status: 'sent', externalId: `delivered-${row.externalId}` }
          },
        },
      },
      onSuppressed(row) {
        suppressedIds.push(row.id)
      },
    })

    let nowMs = START_MS
    const outbox = new OutboxService(store, transport, { now: () => nowMs })

    // Silent events: working progress and non-critical idle finding.
    const silentProgress = outbox.enqueue('local:demo', 'n1', {
      text: 'Worker is running step 2',
      stage: { stage: 'working' },
    })
    nowMs += 10
    const silentWarning = outbox.enqueue('local:demo', 'n2', {
      text: 'Minor warning while idle',
      stage: { stage: 'idle' },
      severity: 'warning',
    })
    expect(evaluateOutboxNotification(silentProgress).allow).toBe(false)
    expect(evaluateOutboxNotification(silentWarning).allow).toBe(false)

    // Actionable events: person/review, person/answer, person/delivery, and critical finding.
    nowMs += 10
    const personReview = outbox.enqueue('local:demo', 'n3', {
      text: 'PR is ready for review',
      stage: { stage: 'person', action: 'review' },
    })
    nowMs += 10
    const personAnswer = outbox.enqueue('local:demo', 'n4', {
      text: 'Which target branch should I use?',
      notice: { stage: { stage: 'person', action: 'answer' } },
    })
    nowMs += 10
    const criticalFinding = outbox.enqueue('local:demo', 'n5', {
      text: 'Worker stalled repeatedly with critical severity',
      stage: { stage: 'idle' },
      severity: 'critical',
    })

    expect(evaluateOutboxNotification(personReview)).toStrictEqual({ allow: true, reason: 'person' })
    expect(evaluateOutboxNotification(personAnswer)).toStrictEqual({ allow: true, reason: 'person' })
    expect(evaluateOutboxNotification(criticalFinding)).toStrictEqual({
      allow: true,
      reason: 'critical-finding',
    })

    expect(await outbox.drain()).toBe(5)

    // Silent notices were never sent to the channel sender, yet resolved cleanly without retries.
    expect(suppressedIds).toStrictEqual([silentProgress.id, silentWarning.id])
    expect(outbox.get(silentProgress.id)?.status).toBe('sent')
    expect(outbox.get(silentProgress.id)?.body.receiptExternalId).toBe(SUPPRESSED_NOTICE_RECEIPT)
    expect(outbox.get(silentWarning.id)?.body.receiptExternalId).toBe(SUPPRESSED_NOTICE_RECEIPT)

    // Actionable notices reached the channel sender.
    expect(deliveredTexts).toStrictEqual([
      'PR is ready for review',
      'Which target branch should I use?',
      'Worker stalled repeatedly with critical severity',
    ])
  })
})

describe('ExternalAgentRegistry — optional external CLI providers', () => {
  it('marks missing or failing external CLI agent providers unavailable with English reasons without blocking local workers', async () => {
    const store = openStore()
    const engine = new Engine(store, { now: () => START_MS })
    const local = new LocalSource(engine, { now: () => START_MS })
    const healthBoard = new HealthBoard({ now: () => START_MS })

    const providers: readonly ExternalAgentProviderSpec[] = [
      { id: 'codex', displayName: 'Codex CLI', binary: 'codex' },
      { id: 'aider', displayName: 'Aider CLI', binary: 'aider' },
      { id: 'custom-cli', displayName: 'Custom Agent CLI', binary: 'custom-agent' },
    ]

    const registry = new ExternalAgentRegistry({
      providers,
      healthBoard,
      now: () => START_MS,
      async probe(spec) {
        if (spec.id === 'codex') {
          return { available: true, version: 'codex 1.2.3' }
        }
        if (spec.id === 'aider') {
          return { available: false }
        }
        const err = new Error(`spawn ${spec.binary} ENOENT`) as NodeJS.ErrnoException
        err.code = 'ENOENT'
        throw err
      },
    })

    const statuses = await registry.probeAll()
    expect(statuses).toHaveLength(3)

    const codex = registry.getStatus('codex')
    expect(codex?.available).toBe(true)
    expect(codex?.version).toBe('codex 1.2.3')
    expect(codex?.reason).toBeUndefined()
    expect(healthBoard.get(`${EXTERNAL_AGENT_HEALTH_PREFIX}codex`)?.status).toBe('ok')

    const aider = registry.getStatus('aider')
    expect(aider?.available).toBe(false)
    expect(aider?.reason).toBe('External agent provider "aider" (aider) is unavailable')
    expect(healthBoard.get(`${EXTERNAL_AGENT_HEALTH_PREFIX}aider`)?.status).toBe('degraded')

    const custom = registry.getStatus('custom-cli')
    expect(custom?.available).toBe(false)
    expect(custom?.reason).toBe('External agent provider "custom-cli" (custom-agent) was not found in PATH')
    expect(registry.isAvailable('custom-cli')).toBe(false)
    expect(registry.listAvailable().map(item => item.id)).toStrictEqual(['codex'])

    // Unknown provider throws ApiError not-found.
    await expect(registry.probe('non-existent')).rejects.toMatchObject({
      code: 'not-found',
    })

    // Local tickets and workers keep operating cleanly even when external CLI agents are missing.
    const queries = new Queries(store, {
      version: '0.0.0',
      build: 'test',
      startedAt: new Date(START_MS).toISOString(),
    })
    const disposition = local.intake({
      thread: 'local-work',
      externalId: 'w-1',
      text: 'Run local worker task independently of external CLI agents',
    })
    expect(disposition.disposition).toBe('accepted')
    const assignmentId = queries.ticketDetail(disposition.ticketId!).assignments[0]?.assignmentId
    expect(assignmentId).toBeDefined()
    engine.assignmentStarted(assignmentId!, makeCommand('local-worker'))
    engine.turnEnded(assignmentId!, 'ready', 'Completed on local worker', makeCommand('local-worker'))
    expect(queries.ticketDetail(disposition.ticketId!).stage).toStrictEqual({
      stage: 'person',
      action: 'review',
    })
  })

  it('validates helper utilities and invalid parameters', () => {
    const store = openStore()
    const engine = new Engine(store, { now: () => START_MS })
    const local = new LocalSource(engine)

    expect(deriveIdempotencyKey('local', 'demo', 'm1')).toMatch(/^[0-9a-f]{64}$/u)
    expect(() =>
      local.intake({ thread: 'demo', externalId: 'm1', text: '   ' }),
    ).toThrow(ApiError)

    const registry = new ExternalAgentRegistry()
    expect(() =>
      registry.register({ id: '   ', displayName: 'Bad', binary: 'bad' }),
    ).toThrow(ApiError)
  })
})
