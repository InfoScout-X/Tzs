/**
 * Comprehensive unit and integration tests for `@tzs/llm-workbuddy`.
 */

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@tzs/cordis'
import { HealthBoard } from '@tzs/core'
import {
  LlmService,
  normalizeReasoningEffort,
  type LlmStreamChunk,
} from '@tzs/llm'
import {
  CHANNEL_RESCUE_RUNGS,
  CONTEXT_OVERFLOW_MARKER,
  DailyAutoCheckin,
  FALLBACK_WORKBUDDY_CN_MODELS,
  FALLBACK_WORKBUDDY_GLOBAL_MODELS,
  KNOWN_LIVE_WORKBUDDY_MODELS,
  MODEL_BUSY_COOLDOWN_MS,
  NATIVE_MODALITY_BY_MODEL_ID,
  NO_COST,
  OAUTH_LOGIN_TIMEOUT_SECONDS,
  POOL_UNKNOWN_COOLDOWN_MS,
  REFUSES_OFF_MODEL_IDS,
  ROUTER_MODEL_IDS,
  TOKEN_REFRESH_MARGIN_MS,
  TokenRefresher,
  WORKBUDDY_MEDIA_MODELS_CN,
  WORKBUDDY_MEDIA_MODELS_GLOBAL,
  WORKBUDDY_MODEL_IDENTITY,
  WORKBUDDY_PROVIDER_CN,
  WORKBUDDY_PROVIDER_GLOBAL,
  WorkBuddyAccountPool,
  WorkBuddyAdapterError,
  WorkBuddyCatalog,
  WorkBuddyOAuthFlow,
  WorkBuddyProviderAdapter,
  applyContextBudgets,
  buildWorkBuddyChatPayload,
  createContextRescue,
  createWorkBuddyPlugin,
  exclusionOf,
  fallbackModelsFor,
  mediaModelsFor,
  mergePoolProbe,
  parseMediaModels,
  parseUpstreamModels,
  parseUpstreamResetAt,
  pickFreeModel,
  probeRequestBody,
  rankPool,
  readPoolProbes,
  summarizeCreditPackages,
  type ChannelRescueRung,
  type WorkBuddyCredential,
  type WorkBuddyPoolMember,
  type WorkBuddyPoolProbe,
} from '../src/index.ts'

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'tzs-workbuddy-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true })
    }
  }
})

function makeCredential(overrides: Partial<WorkBuddyCredential> = {}): WorkBuddyCredential {
  return {
    accessToken: overrides.accessToken ?? 'wb_access_token_1',
    refreshToken: overrides.refreshToken ?? 'wb_refresh_token_1',
    expiresAtMs: overrides.expiresAtMs ?? Date.now() + 60 * 60_000,
    domain: overrides.domain ?? 'codebuddy.cn',
    uid: overrides.uid ?? 'uid-001',
    ...(overrides.nickname === undefined ? { nickname: 'Account One' } : { nickname: overrides.nickname }),
    ...(overrides.uin === undefined ? {} : { uin: overrides.uin }),
    ...(overrides.enterpriseId === undefined ? {} : { enterpriseId: overrides.enterpriseId }),
    ...(overrides.refreshExpiresAtMs === undefined ? {} : { refreshExpiresAtMs: overrides.refreshExpiresAtMs }),
  }
}

function makeSseResponse(frames: readonly (Record<string, unknown> | '[DONE]')[]): Response {
  const encoder = new TextEncoder()
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of frames) {
        const line = frame === '[DONE]'
          ? 'data: [DONE]\n\n'
          : `data: ${JSON.stringify(frame)}\n\n`
        controller.enqueue(encoder.encode(line))
      }
      controller.close()
    },
  })
  return new Response(stream, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  })
}

function makeJsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  })
}

describe('WorkBuddy Model Catalog (CN + Global + Live + Media)', () => {
  it('ships exact 11 CN and 19 Global fallback models with shared identity, NO_COST, caching, and quirks', () => {
    expect(FALLBACK_WORKBUDDY_CN_MODELS.map(m => m.id)).toEqual([
      'hy3',
      'glm-5v-turbo',
      'glm-5.3',
      'glm-5.2',
      'glm-5.1',
      'minimax-m3',
      'kimi-k3-1',
      'kimi-k2.7',
      'kimi-k2.6',
      'deepseek-v4-flash',
      'deepseek-v4-pro',
    ])
    expect(FALLBACK_WORKBUDDY_CN_MODELS).toHaveLength(11)

    expect(FALLBACK_WORKBUDDY_GLOBAL_MODELS.map(m => m.id)).toEqual([
      'fast-model',
      'balanced-model',
      'primary-model',
      'deep-model',
      'deepseek-v4.1-flash',
      'gpt-6-astra',
      'hy4-preview',
      'hy3',
      'gpt-5.6-sol',
      'gpt-5.6-terra',
      'gpt-5.6-luna',
      'gpt-5.5',
      'gpt-5.4',
      'gpt-5.3-codex',
      'gemini-3.5-flash',
      'glm-5.3',
      'glm-5.2',
      'kimi-k3',
      'kimi-k2.6',
    ])
    expect(FALLBACK_WORKBUDDY_GLOBAL_MODELS).toHaveLength(19)

    for (const model of fallbackModelsFor('cn')) {
      expect(model.provider).toBe(WORKBUDDY_PROVIDER_CN)
      expect(model.modelIdentity).toBe(WORKBUDDY_MODEL_IDENTITY)
      expect(model.pricing).toEqual(NO_COST)
      expect(model.pricing.creditMultiplier).toBeUndefined()
      expect(model.caching).toEqual({
        mode: 'implicit-prefix',
        accounting: 'inclusive',
        perAccountIsolated: true,
      })
      expect(model.quirks).toMatchObject({
        disallowDeveloperRole: true,
        requireSystemHead: true,
        singleRequestThrottleTokens: 25_000,
        dsmlRecovery: true,
        requiresStreamIncludeUsage: true,
      })
    }

    for (const model of fallbackModelsFor('global')) {
      expect(model.provider).toBe(WORKBUDDY_PROVIDER_GLOBAL)
      expect(model.modelIdentity).toBe(WORKBUDDY_MODEL_IDENTITY)
      expect(model.pricing).toEqual(NO_COST)
    }

    // Absent creditMultiplier is NEVER treated as free.
    expect(pickFreeModel(FALLBACK_WORKBUDDY_CN_MODELS)).toBeUndefined()
    expect(pickFreeModel(FALLBACK_WORKBUDDY_GLOBAL_MODELS)).toBeUndefined()
  })

  it('includes all 6 known live models, unstableCache on minimax-m3.1-flash, hidden wb-lite, and media descriptors', () => {
    expect(KNOWN_LIVE_WORKBUDDY_MODELS.map(m => m.id)).toEqual([
      'deepseek-v4.1-flash-sg',
      'glm-5.3-flash',
      'minimax-m3.1-flash',
      'space-bunny',
      'wb-lite',
      'step-5-preview',
    ])

    const minimaxFlash = KNOWN_LIVE_WORKBUDDY_MODELS.find(m => m.id === 'minimax-m3.1-flash')
    expect(minimaxFlash?.caching.unstableCache).toBe(true)
    expect(minimaxFlash?.vision).toBe(true)

    const wbLite = KNOWN_LIVE_WORKBUDDY_MODELS.find(m => m.id === 'wb-lite')
    expect(wbLite?.isHidden).toBe(true)
    expect(wbLite?.pricing.creditMultiplier).toBe(0)
    expect(pickFreeModel(KNOWN_LIVE_WORKBUDDY_MODELS)?.id).toBe('wb-lite')

    expect(WORKBUDDY_MEDIA_MODELS_CN.map(m => m.id)).toEqual([
      'hunyuan-image-alpha',
      'hunyuan-image-alpha-edit',
      'kling-video-v3',
      'minimax-video-h3',
    ])
    expect(WORKBUDDY_MEDIA_MODELS_GLOBAL.map(m => m.id)).toEqual([
      'hy-image-3.5',
      'kling-video-v3',
    ])
    expect(mediaModelsFor('cn')).toHaveLength(4)
    expect(mediaModelsFor('global')).toHaveLength(2)
  })

  it('enforces hard REFUSES_OFF_MODEL_IDS wall (all 9 models) even when upstream claims canDisableThinking: true', () => {
    expect(REFUSES_OFF_MODEL_IDS.size).toBe(9)
    const upstreamPayload = {
      data: {
        models: [
          ...[...REFUSES_OFF_MODEL_IDS].map(id => ({
            id,
            name: id,
            maxInputTokens: 256_000,
            maxOutputTokens: 64_000,
            credits: 'x0.50 credits',
            supportsImages: true,
            reasoning: {
              supportedEfforts: ['off', 'low', 'medium', 'high'],
              defaultEffort: 'medium',
              canDisableThinking: true,
            },
          })),
          {
            id: 'glm-5.3',
            name: 'GLM-5.3',
            maxInputTokens: 1_000_000,
            maxOutputTokens: 48_000,
            credits: 'x0.69 credits',
            supportsImages: true,
            reasoning: { effort: 'high' },
          },
          {
            id: 'minimax-m3.1-flash',
            name: 'MiniMax-M3.1-Flash',
            maxInputTokens: 512_000,
            maxOutputTokens: 128_000,
            credits: 'x0.00 credits',
            supportsImages: true,
          },
          {
            id: 'wb-lite',
            name: 'WB-Lite',
            maxInputTokens: 128_000,
            maxOutputTokens: 16_000,
            credits: 'x0.00 credits',
          },
          {
            id: 'auto',
            name: 'Auto',
            maxInputTokens: 1_000_000,
            maxOutputTokens: 64_000,
          },
          {
            id: 'default-model',
            name: 'Auto',
            maxInputTokens: 1_000_000,
            maxOutputTokens: 64_000,
          },
          {
            id: 'hunyuan-image-alpha',
            name: 'Hunyuan Image Alpha',
            tags: ['text-to-image'],
          },
        ],
        agents: [
          {
            name: 'cli',
            models: [
              'auto',
              'default-model',
              ...REFUSES_OFF_MODEL_IDS,
              'glm-5.3',
              'minimax-m3.1-flash',
              'wb-lite',
            ],
          },
        ],
      },
    }

    const parsed = parseUpstreamModels(upstreamPayload, 'global', {
      contextBudgets: {
        'glm-5.3': 200_000,
        'minimax-m3.1-flash': 2_000_000, // above native -> no-op
      },
    })

    // ROUTER_MODEL_IDS dropped cleanly.
    expect(ROUTER_MODEL_IDS.has('auto')).toBe(true)
    expect(ROUTER_MODEL_IDS.has('default-model')).toBe(true)
    expect(parsed.some(m => m.id === 'auto' || m.id === 'default-model')).toBe(false)

    // Every REFUSES_OFF_MODEL_IDS model has canDisable: false & alwaysThinkingFactor: 2.
    for (const id of REFUSES_OFF_MODEL_IDS) {
      const model = parsed.find(m => m.id === id)
      expect(model).toBeDefined()
      expect(model?.reasoning.canDisable).toBe(false)
      expect(model?.reasoning.alwaysThinkingFactor).toBe(2)
      expect(model?.reasoning.efforts.includes('off')).toBe(false)
      if (model !== undefined) {
        const normalized = normalizeReasoningEffort('off', model, 'compaction')
        expect(normalized.effort).not.toBe('off')
        expect(normalized.wirePayload).not.toEqual({ reasoning_effort: 'none' })
      }
    }

    // Native modality prevents documented text-only glm-5.3 from becoming vision: true.
    const glm53 = parsed.find(m => m.id === 'glm-5.3')
    expect(NATIVE_MODALITY_BY_MODEL_ID['glm-5.3']).toBe('text')
    expect(glm53?.vision).toBe(false)
    expect(glm53?.contextWindow).toBe(200_000)
    expect(glm53?.pricing.creditMultiplier).toBe(0.69)

    // Context budget above native is clamped by Math.min(native, budget).
    const mm31 = parsed.find(m => m.id === 'minimax-m3.1-flash')
    expect(mm31?.contextWindow).toBe(512_000)
    expect(mm31?.caching.unstableCache).toBe(true)
    expect(mm31?.isFree).toBe(true)

    const wbLite = parsed.find(m => m.id === 'wb-lite')
    expect(wbLite?.isHidden).toBe(true)

    // Media parser extracts image/video models separately.
    const media = parseMediaModels(upstreamPayload, 'cn')
    expect(media).toEqual([
      {
        id: 'hunyuan-image-alpha',
        displayName: 'Hunyuan Image Alpha',
        region: 'cn',
        tags: ['text-to-image'],
      },
    ])

    // applyContextBudgets caps down and never raises.
    const capped = applyContextBudgets(FALLBACK_WORKBUDDY_CN_MODELS, { hy3: 100_000, 'glm-5.3': 5_000_000 })
    expect(capped.find(m => m.id === 'hy3')?.contextWindow).toBe(100_000)
    expect(capped.find(m => m.id === 'glm-5.3')?.contextWindow).toBe(1_000_000)
  })
})

describe('Account Pool: 8-step rankPool, Probe Healing, Cooldowns, and Session Pinning', () => {
  it('enforces all 8 deterministic rankPool ordering steps (expiring credits beat manual order)', () => {
    const nowMs = Date.UTC(2026, 9, 15, 12, 0, 0)
    const in1Day = nowMs + 24 * 60 * 60_000
    const in2Days = nowMs + 2 * 24 * 60 * 60_000

    const members: WorkBuddyPoolMember[] = [
      // Excluded (rate-limited within cooldown) -> must rank last
      {
        account: { id: 'acc-excluded', accountName: 'Excluded' },
        credits: { total: 999_999, expiringSoon: 500, nearestExpiryMs: in1Day },
        probe: { outcome: 'rate-limited', atMs: nowMs - 60_000 },
        tokenExpiresAtMs: nowMs + 9_000_000,
      },
      // Manual #1 but NO expiring credits -> beaten by any account with expiringSoon > 0
      {
        account: { id: 'acc-manual-first', accountName: 'Manual 1' },
        credits: { total: 50_000, expiringSoon: 0 },
        tokenExpiresAtMs: nowMs + 1_000_000,
      },
      // Expiring in 2 days, manual #2 (not in order list) -> beats non-expiring manual #1
      {
        account: { id: 'acc-exp-2d-big', accountName: 'Exp 2d Big' },
        credits: { total: 200, expiringSoon: 200, nearestExpiryMs: in2Days },
        tokenExpiresAtMs: nowMs + 1_000_000,
      },
      // Expiring in 1 day, small amount -> beats 2d expiring via step 4 (earliest nearestExpiryMs)
      {
        account: { id: 'acc-exp-1d-small', accountName: 'Exp 1d Small' },
        credits: { total: 50, expiringSoon: 50, nearestExpiryMs: in1Day },
        tokenExpiresAtMs: nowMs + 1_000_000,
      },
      // Expiring in 1 day, larger amount -> beats acc-exp-1d-small via step 5 (largest expiringSoon)
      {
        account: { id: 'acc-exp-1d-large', accountName: 'Exp 1d Large' },
        credits: { total: 150, expiringSoon: 150, nearestExpiryMs: in1Day },
        tokenExpiresAtMs: nowMs + 1_000_000,
      },
      // Non-expiring ties: step 6 (total credits)
      {
        account: { id: 'acc-rich', accountName: 'Rich' },
        credits: { total: 10_000, expiringSoon: 0 },
        tokenExpiresAtMs: nowMs + 100_000,
      },
      // Non-expiring ties: step 7 (freshest tokenExpiresAtMs)
      {
        account: { id: 'acc-tie-stale', accountName: 'Tie Stale' },
        credits: { total: 1_000, expiringSoon: 0 },
        tokenExpiresAtMs: nowMs + 100_000,
      },
      {
        account: { id: 'acc-tie-fresh-b', accountName: 'Tie Fresh B' },
        credits: { total: 1_000, expiringSoon: 0 },
        tokenExpiresAtMs: nowMs + 500_000,
      },
      // Step 8: lexicographic account.id tie-breaker
      {
        account: { id: 'acc-tie-fresh-a', accountName: 'Tie Fresh A' },
        credits: { total: 1_000, expiringSoon: 0 },
        tokenExpiresAtMs: nowMs + 500_000,
      },
    ]

    const ranked = rankPool(members, undefined, {
      nowMs,
      orderAccountIds: ['acc-manual-first'],
    })

    expect(ranked.map(r => r.account.id)).toEqual([
      'acc-exp-1d-large',
      'acc-exp-1d-small',
      'acc-exp-2d-big',
      'acc-manual-first',
      'acc-rich',
      'acc-tie-fresh-a',
      'acc-tie-fresh-b',
      'acc-tie-stale',
      'acc-excluded',
    ])
    expect(ranked[ranked.length - 1]?.excludedBy).toBe('rate-limited')
  })

  it('handles cooldown recovery, permanent exclusions, mergePoolProbe rules, and CN/EN 6004 reset healing', async () => {
    const t0 = Date.UTC(2026, 9, 16, 1, 0, 0)

    // Usable outcomes
    expect(exclusionOf(undefined, t0)).toBeUndefined()
    expect(exclusionOf({ outcome: 'ok', atMs: t0 }, t0)).toBeUndefined()
    expect(exclusionOf({ outcome: 'policy-rejected', atMs: t0 }, t0)).toBeUndefined()
    expect(exclusionOf({ outcome: 'channel-rejected', atMs: t0 }, t0)).toBeUndefined()

    // Cooldown-recoverable outcomes
    expect(exclusionOf({ outcome: 'model-busy', atMs: t0 }, t0 + MODEL_BUSY_COOLDOWN_MS - 1)).toBe('model-busy')
    expect(exclusionOf({ outcome: 'model-busy', atMs: t0 }, t0 + MODEL_BUSY_COOLDOWN_MS)).toBeUndefined()
    expect(exclusionOf({ outcome: 'rate-limited', atMs: t0 }, t0 + POOL_UNKNOWN_COOLDOWN_MS - 1)).toBe('rate-limited')
    expect(exclusionOf({ outcome: 'rate-limited', atMs: t0 }, t0 + POOL_UNKNOWN_COOLDOWN_MS)).toBeUndefined()

    // Permanent exclusions never recover with time
    const farFuture = t0 + 365 * 24 * 60 * 60_000
    expect(exclusionOf({ outcome: 'credential-rejected', atMs: t0 }, farFuture)).toBe('credential-rejected')
    expect(exclusionOf({ outcome: 'account-restricted', atMs: t0 }, farFuture)).toBe('account-restricted')
    expect(exclusionOf({ outcome: 'not-found', atMs: t0 }, farFuture)).toBe('not-found')

    // CN and EN 6004 reset timestamp parsing (independent of local timezone)
    const cnReset = parseUpstreamResetAt(
      '您的使用量已超出频率限制，将在 2026-09-30 02:30:30 UTC+8 重置，您也可以切换其他模型继续使用。',
    )
    expect(cnReset).toBe(Date.UTC(2026, 8, 29, 18, 30, 30))

    const enReset = parseUpstreamResetAt(
      'usage exceeds frequency limit, your usage will reset at 2026-10-16 11:34:04 UTC+8, switch models.',
    )
    expect(enReset).toBe(Date.UTC(2026, 9, 16, 3, 34, 4))

    // mergePoolProbe: preserves future retryAtMs & accountName, strips retryAtMs on ok, NEVER inherits modelId
    const existing: WorkBuddyPoolProbe = {
      outcome: 'out-of-credit',
      atMs: t0,
      retryAtMs: t0 + 10_000_000,
      accountName: 'Alice',
      modelId: 'glm-5.3',
    }
    const mergedFail = mergePoolProbe(existing, {
      outcome: 'unavailable',
      atMs: t0 + 1_000,
      source: 'live-request',
    })
    expect(mergedFail.retryAtMs).toBe(t0 + 10_000_000)
    expect(mergedFail.accountName).toBe('Alice')
    expect(mergedFail.modelId).toBeUndefined()

    const mergedOk = mergePoolProbe(existing, {
      outcome: 'ok',
      atMs: t0 + 2_000,
      retryAtMs: t0 + 99_999_999, // bogus Retry-After on 200 must be stripped!
      modelId: 'wb-lite',
    })
    expect(mergedOk.retryAtMs).toBeUndefined()
    expect(mergedOk.accountName).toBe('Alice')
    expect(mergedOk.modelId).toBe('wb-lite')

    // Read-time healing of stored probe file
    const dir = await makeTempDir()
    const storePath = join(dir, '.workbuddy-pool.cn.json')
    await writeFile(
      storePath,
      JSON.stringify({
        version: 1,
        probes: {
          a1: {
            outcome: 'rate-limited',
            atMs: t0,
            message: 'usage exceeds frequency limit, your usage will reset at 2026-10-16 11:34:04 UTC+8',
          },
          a2: {
            outcome: 'ok',
            atMs: t0,
            retryAtMs: t0 + 8 * 24 * 60 * 60_000,
          },
        },
      }),
      'utf8',
    )
    const healed = await readPoolProbes(storePath)
    expect(healed['a1']?.retryAtMs).toBe(Date.UTC(2026, 9, 16, 3, 34, 4))
    expect(healed['a2']?.retryAtMs).toBeUndefined()
  })

  it('never persists status: 0 transport failures, supports session pinning, serial probing, and vault backup/import', async () => {
    const dir = await makeTempDir()
    let nowMs = Date.UTC(2026, 9, 16, 12, 0, 0)
    const pool = new WorkBuddyAccountPool({
      region: 'cn',
      stateDir: dir,
      sessionPinning: true,
      now: () => nowMs,
    })

    const accA = await pool.addAccount(makeCredential({ uid: 'u-a', nickname: 'Alpha', accessToken: 'tok-a' }))
    const accB = await pool.addAccount(makeCredential({ uid: 'u-b', nickname: 'Beta', accessToken: 'tok-b' }))

    // Verify 24-hex vault account IDs
    expect(accA.id).toMatch(/^[0-9a-f]{24}$/)
    expect(accB.id).toMatch(/^[0-9a-f]{24}$/)

    // Give Alpha more credits initially -> selected and pinned for session-1
    pool.updateCreditsSnapshot(accA.id, summarizeCreditPackages([{ amount: 1000 }], nowMs), nowMs)
    pool.updateCreditsSnapshot(accB.id, summarizeCreditPackages([{ amount: 500 }], nowMs), nowMs)

    const pick1 = await pool.selectAccount('session-1')
    expect(pick1?.account.id).toBe(accA.id)
    expect(pick1?.pinned).toBe(false)

    // Even when Beta receives more credits, session-1 stays pinned to healthy Alpha to preserve prefix cache!
    pool.updateCreditsSnapshot(accB.id, summarizeCreditPackages([{ amount: 9000 }], nowMs), nowMs)
    const pick2 = await pool.selectAccount('session-1')
    expect(pick2?.account.id).toBe(accA.id)
    expect(pick2?.pinned).toBe(true)

    // status: 0 transport timeout MUST NOT be persisted or unpin Alpha
    const persistedTransport = await pool.recordProbe(
      accA.id,
      { outcome: 'unavailable', atMs: nowMs, message: 'ETIMEDOUT' },
      { status: 0 },
    )
    expect(persistedTransport).toBe(false)
    expect(await readPoolProbes(pool.probeStorePath)).toEqual({})
    expect(pool.getPinnedAccountId('session-1')).toBe(accA.id)

    // Failing over from Alpha unpins Alpha and pins Beta
    const failoverPick = await pool.selectFailoverAccount([accA.id], 'session-1')
    expect(failoverPick?.account.id).toBe(accB.id)
    expect(pool.getPinnedAccountId('session-1')).toBe(accB.id)

    // Serial probe sends 25K payload with leading system message and skips persisting status: 0
    const probedBodies: string[] = []
    const gaps: number[] = []
    const rows = await pool.probeAllSerial({
      modelId: 'glm-5.3',
      gapMs: 400,
      wait: async (ms) => {
        gaps.push(ms)
      },
      probeChat: async (cred, bodyJson) => {
        probedBodies.push(bodyJson)
        if (cred.uid === 'u-a') {
          return { ok: true, status: 200, retryAfter: null }
        }
        return { ok: false, status: 0, retryAfter: null, body: 'socket timeout' }
      },
    })
    expect(rows).toHaveLength(2)
    expect(gaps).toEqual([400])
    const parsedProbe = JSON.parse(probedBodies[0] ?? '{}') as {
      messages?: { role?: string; content?: string }[]
      max_tokens?: number
      stream?: boolean
    }
    expect(parsedProbe.messages?.[0]?.role).toBe('system')
    expect(parsedProbe.max_tokens).toBe(1)
    expect(parsedProbe.stream).toBe(true)
    expect(probeRequestBody('glm-5.3').length).toBeGreaterThan(100_000)

    const storedAfterProbe = await readPoolProbes(pool.probeStorePath)
    expect(storedAfterProbe[accA.id]?.outcome).toBe('ok')
    expect(storedAfterProbe[accB.id]).toBeUndefined() // status: 0 NOT persisted

    // Vault export / remove with dismissal / import preserves tombstone
    const backup = await pool.exportAccounts()
    expect(backup.accounts).toHaveLength(2)

    await pool.removeAccount(accA.id, 'User removed')
    const reimport = await pool.importAccounts(backup, { respectDismissed: true })
    expect(reimport.skippedDismissed).toEqual([accA.id])
    expect(reimport.skippedExisting).toEqual([accB.id])

    const status = await pool.status(nowMs)
    expect(status.memberCount).toBe(1)
    expect(JSON.stringify(status)).not.toContain('tok-b')

    nowMs += 1_000
  })
})

describe('WorkBuddyProviderAdapter: Failover, 11128 Rescue Ladder, 11115 Context Overflow, DSML, HealthBoard', () => {
  it('fails over pre-stream on 402/6004/401, persists failures, and never fails over mid-stream', async () => {
    const dir = await makeTempDir()
    const pool = new WorkBuddyAccountPool({ region: 'cn', stateDir: dir })
    const a1 = await pool.addAccount(makeCredential({ uid: 'u1', nickname: 'A1', accessToken: 'tok-1' }))
    const a2 = await pool.addAccount(makeCredential({ uid: 'u2', nickname: 'A2', accessToken: 'tok-2' }))
    const a3 = await pool.addAccount(makeCredential({ uid: 'u3', nickname: 'A3', accessToken: 'tok-3' }))
    const a4 = await pool.addAccount(makeCredential({ uid: 'u4', nickname: 'A4', accessToken: 'tok-4' }))
    pool.setOrder([a1.id, a2.id, a3.id, a4.id])

    const healthBoard = new HealthBoard()
    const failoverEvents: string[] = []
    let callCount = 0

    const fetchMock: typeof fetch = async (_input, init) => {
      callCount += 1
      const auth = new Headers(init?.headers).get('Authorization')
      if (auth === 'Bearer tok-1') {
        return makeJsonResponse(402, { code: 14018, msg: 'Credits exhausted' })
      }
      if (auth === 'Bearer tok-2') {
        return makeJsonResponse(429, {
          code: 6004,
          msg: 'usage exceeds frequency limit, your usage will reset at 2026-10-16 11:34:04 UTC+8',
        })
      }
      if (auth === 'Bearer tok-3') {
        return makeJsonResponse(401, { code: 6020, msg: 'Invalid token' })
      }
      return makeSseResponse([
        { choices: [{ delta: { content: 'Hello from A4!' }, finish_reason: null }] },
        {
          choices: [{ delta: {}, finish_reason: 'stop' }],
          usage: {
            prompt_tokens: 100,
            completion_tokens: 10,
            prompt_tokens_details: { cached_tokens: 40 },
          },
        },
        '[DONE]',
      ])
    }

    const adapter = new WorkBuddyProviderAdapter({
      region: 'cn',
      pool,
      healthBoard,
      fetchImpl: fetchMock,
      failoverGapMs: 0,
      onFailover: (from, to, kind) => {
        failoverEvents.push(`${from}->${to}:${kind}`)
      },
    })

    const result = await adapter.complete({
      model: 'glm-5.3',
      messages: [{ role: 'user', content: 'Hi' }],
      metadata: { sessionId: 'sess-failover' },
    })

    expect(callCount).toBe(4)
    expect(result.text).toBe('Hello from A4!')
    expect(result.usage.inputTokens).toBe(60)
    expect(result.usage.cacheReadTokens).toBe(40)
    expect(failoverEvents).toHaveLength(3)
    expect(healthBoard.get('llm:workbuddy')?.status).toBe('ok')

    // All three failed accounts were recorded in the runtime probe store.
    const probes = await readPoolProbes(pool.probeStorePath)
    expect(probes[a1.id]?.outcome).toBe('out-of-credit')
    expect(probes[a2.id]?.outcome).toBe('rate-limited')
    expect(probes[a2.id]?.retryAtMs).toBe(Date.UTC(2026, 9, 16, 3, 34, 4))
    expect(probes[a3.id]?.outcome).toBe('credential-rejected')

    // Mid-stream error MUST NOT trigger account failover!
    const a5 = await pool.addAccount(makeCredential({ uid: 'u5', nickname: 'A5', accessToken: 'tok-5' }))
    pool.setOrder([a4.id, a5.id])
    let midStreamAttempts = 0
    const midStreamAdapter = new WorkBuddyProviderAdapter({
      region: 'cn',
      pool,
      failoverGapMs: 0,
      fetchImpl: async () => {
        midStreamAttempts += 1
        const encoder = new TextEncoder()
        let emittedFirst = false
        const brokenStream = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (!emittedFirst) {
              emittedFirst = true
              controller.enqueue(
                encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Partial ' } }] })}\n\n`),
              )
              return
            }
            controller.error(new Error('Upstream TCP reset mid-stream'))
          },
        })
        return new Response(brokenStream, { status: 200 })
      },
    })

    const chunks: LlmStreamChunk[] = []
    await expect(async () => {
      for await (const chunk of midStreamAdapter.stream({
        model: 'glm-5.3',
        messages: [{ role: 'user', content: 'Stream me' }],
      })) {
        chunks.push(chunk)
      }
    }).rejects.toThrow('Upstream TCP reset mid-stream')
    expect(midStreamAttempts).toBe(1) // Never failed over mid-stream!
    expect(chunks).toEqual([{ type: 'text-delta', text: 'Partial ' }])
  })

  it('runs the 3-rung 11128 channel-gate rescue ladder on the SAME account with zero failover', async () => {
    const dir = await makeTempDir()
    const pool = new WorkBuddyAccountPool({ region: 'cn', stateDir: dir })
    const a1 = await pool.addAccount(makeCredential({ uid: 'u1', accessToken: 'tok-1' }))
    const a2 = await pool.addAccount(makeCredential({ uid: 'u2', accessToken: 'tok-2' }))
    pool.setOrder([a1.id, a2.id])

    const usedAuths: string[] = []
    const observedRungs: ChannelRescueRung[] = []
    const sentBodies: string[] = []

    const adapter = new WorkBuddyProviderAdapter({
      region: 'cn',
      pool,
      failoverGapMs: 0,
      onChannelRescue: (rung) => {
        observedRungs.push(rung)
      },
      fetchImpl: async (_input, init) => {
        usedAuths.push(new Headers(init?.headers).get('Authorization') ?? '')
        const body = typeof init?.body === 'string' ? init.body : ''
        sentBodies.push(body)
        // Reject initial attempt + rung 1 (neutral-head) + rung 2 (sparse-neutralize); accept rung 3 (dense-neutralize).
        if (sentBodies.length < 4) {
          return makeJsonResponse(400, {
            code: 11128,
            msg: 'Illegal API invocation from an unapproved channel',
          })
        }
        return makeSseResponse([
          { choices: [{ delta: { content: 'Rescued on dense rung!' }, finish_reason: 'stop' }] },
          '[DONE]',
        ])
      },
    })

    const result = await adapter.complete({
      model: 'glm-5.3',
      messages: [
        { role: 'system', content: 'Custom Agent System Prompt. Follow carefully.' },
        { role: 'user', content: 'Hello' },
      ],
    })

    expect(result.text).toBe('Rescued on dense rung!')
    expect(observedRungs).toEqual([...CHANNEL_RESCUE_RUNGS])
    // Every attempt stayed on Account 1 (zero failover to Account 2).
    expect(usedAuths).toEqual(['Bearer tok-1', 'Bearer tok-1', 'Bearer tok-1', 'Bearer tok-1'])
    // Account 1 was NOT benched in the pool store.
    expect(await readPoolProbes(pool.probeStorePath)).toEqual({})
  })

  it('detects 11115 context overflow without failover or benching and supports chunked ContextRescue', async () => {
    const dir = await makeTempDir()
    const pool = new WorkBuddyAccountPool({ region: 'cn', stateDir: dir })
    const a1 = await pool.addAccount(makeCredential({ uid: 'u1', accessToken: 'tok-1' }))
    const a2 = await pool.addAccount(makeCredential({ uid: 'u2', accessToken: 'tok-2' }))
    pool.setOrder([a1.id, a2.id])

    let attempts = 0
    const adapter = new WorkBuddyProviderAdapter({
      region: 'cn',
      pool,
      failoverGapMs: 0,
      fetchImpl: async () => {
        attempts += 1
        return makeJsonResponse(400, {
          code: 11115,
          msg: '本次输入加上历史对话超过了模型上限',
        })
      },
    })

    let caught: unknown
    try {
      await adapter.complete({
        model: 'glm-5.3',
        messages: [{ role: 'user', content: 'Very long history' }],
      })
    } catch (error: unknown) {
      caught = error
    }

    expect(caught).toBeInstanceOf(WorkBuddyAdapterError)
    const err = caught as WorkBuddyAdapterError
    expect(err.kind).toBe('context_overflow')
    expect(err.providerCode).toBe(11115)
    expect(err.message).toContain(CONTEXT_OVERFLOW_MARKER)
    expect(attempts).toBe(1) // NO failover
    expect(await readPoolProbes(pool.probeStorePath)).toEqual({}) // NO benching

    // Verify chunked ContextRescue folds 35% chunks until <= 60% target.
    let currentNodes = [
      { seq: 1, tokens: 30_000 },
      { seq: 2, tokens: 30_000 },
      { seq: 3, tokens: 30_000 },
      { seq: 4, tokens: 30_000 },
      { seq: 5, tokens: 10_000 },
    ]
    const foldedRanges: [number, number][] = []
    const rescue = createContextRescue(() => ({
      meter: {
        measure: () => ({
          totalTokens: currentNodes.reduce((sum, n) => sum + n.tokens, 0),
          nodes: currentNodes,
        }),
      },
      compaction: {
        compactRegion: async (start, end) => {
          foldedRanges.push([start, end])
          currentNodes = [
            { seq: end, tokens: 5_000 },
            ...currentNodes.filter(n => n.seq > end),
          ]
        },
      },
      agents: {
        get: (id) => (id === 'sess-overflow' ? { session: { id } } : undefined),
      },
    }))

    const rescued = await rescue.rescue('sess-overflow', 100_000)
    expect(rescued).toBe(true)
    expect(foldedRanges.length).toBeGreaterThanOrEqual(2)
    expect(currentNodes.reduce((sum, n) => sum + n.tokens, 0)).toBeLessThanOrEqual(60_000)
  })

  it('recovers streamed DSML tool calls and retries once on an empty-DSML-only turn', async () => {
    const dir = await makeTempDir()
    const pool = new WorkBuddyAccountPool({ region: 'cn', stateDir: dir })
    await pool.addAccount(makeCredential({ uid: 'u1', accessToken: 'tok-1' }))

    // Case 1: Valid full-width DSML split across chunks
    const dsmlPayload =
      'Checking file.\n'
      + '<\uFF5CDSML\uFF5Cfunction_calls>'
      + '<\uFF5CDSML\uFF5Cinvoke name="read_file">'
      + '<\uFF5CDSML\uFF5Cparameter name="path" string="true">src/index.ts</\uFF5CDSML\uFF5Cparameter>'
      + '</\uFF5CDSML\uFF5Cinvoke>'
      + '</\uFF5CDSML\uFF5Cfunction_calls>'

    const adapter1 = new WorkBuddyProviderAdapter({
      region: 'cn',
      pool,
      failoverGapMs: 0,
      fetchImpl: async () => {
        const frames: (Record<string, unknown> | '[DONE]')[] = []
        for (let i = 0; i < dsmlPayload.length; i += 7) {
          frames.push({ choices: [{ delta: { content: dsmlPayload.slice(i, i + 7) } }] })
        }
        frames.push({ choices: [{ delta: {}, finish_reason: 'stop' }] })
        frames.push('[DONE]')
        return makeSseResponse(frames)
      },
    })

    const res1 = await adapter1.complete({
      model: 'glm-5.3',
      messages: [{ role: 'user', content: 'Read src/index.ts' }],
      tools: [
        {
          name: 'read_file',
          parameters: { type: 'object', properties: { path: { type: 'string' } } },
        },
      ],
    })
    expect(res1.text).toBe('Checking file.\n')
    expect(res1.toolCalls).toEqual([
      {
        type: 'tool-call',
        id: 'dsml_call_1',
        name: 'read_file',
        arguments: JSON.stringify({ path: 'src/index.ts' }),
      },
    ])
    expect(res1.finishReason).toBe('tool-calls')

    // Case 2: Empty-DSML-only turn (!delivered && residueSeen) triggers single retry
    let emptyDsmlCalls = 0
    const adapter2 = new WorkBuddyProviderAdapter({
      region: 'cn',
      pool,
      failoverGapMs: 0,
      fetchImpl: async () => {
        emptyDsmlCalls += 1
        if (emptyDsmlCalls === 1) {
          return makeSseResponse([
            { choices: [{ delta: { content: '<\uFF5CDSML\uFF5Cfunction_calls>   </\uFF5CDSML\uFF5Cfunction_calls>' } }] },
            { choices: [{ delta: {}, finish_reason: 'stop' }] },
            '[DONE]',
          ])
        }
        return makeSseResponse([
          { choices: [{ delta: { content: 'Recovered clean response after empty DSML retry' } }] },
          { choices: [{ delta: {}, finish_reason: 'stop' }] },
          '[DONE]',
        ])
      },
    })

    const res2 = await adapter2.complete({
      model: 'glm-5.3',
      messages: [{ role: 'user', content: 'Retry test' }],
      tools: [{ name: 'read_file', parameters: { type: 'object' } }],
    })
    expect(emptyDsmlCalls).toBe(2)
    expect(res2.text).toBe('Recovered clean response after empty DSML retry')

    // Verify wire payload enforces stream: true, stream_options.include_usage, and system head.
    const model = new WorkBuddyCatalog('global').resolve('deepseek-v4.1-flash')
    expect(model).toBeDefined()
    if (model !== undefined) {
      const { payload } = buildWorkBuddyChatPayload(
        {
          model: 'deepseek-v4.1-flash',
          messages: [{ role: 'user', content: 'Hello' }],
          reasoningEffort: 'off',
        },
        model,
      )
      expect(payload['stream']).toBe(true)
      expect(payload['stream_options']).toEqual({ include_usage: true })
      expect(payload['reasoning_effort']).toBe('low') // REFUSES_OFF_MODEL_IDS clamped!
      const wireMessages = payload['messages'] as { role: string }[]
      expect(wireMessages[0]?.role).toBe('system')
    }
  })
})

describe('Auth: QR OAuth, Single-Flight TokenRefresher, DailyAutoCheckin, and Cordis Plugin', () => {
  it('completes QR OAuth start/poll, saves token to pool vault, and expires after 600s', async () => {
    const dir = await makeTempDir()
    let nowMs = Date.UTC(2026, 10, 1, 8, 0, 0)
    const pool = new WorkBuddyAccountPool({ region: 'cn', stateDir: dir, now: () => nowMs })

    let tokenReady = false
    const fetchMock: typeof fetch = async (input) => {
      const url = String(input)
      if (url.includes('/auth/state')) {
        return makeJsonResponse(200, {
          code: 0,
          data: {
            state: 'qr-state-123',
            authUrl: 'https://www.codebuddy.cn/login?state=qr-state-123',
          },
        })
      }
      if (url.includes('/auth/token')) {
        if (!tokenReady) {
          return makeJsonResponse(200, { code: 1001, msg: 'pending scan' })
        }
        return makeJsonResponse(200, {
          code: 0,
          data: {
            accessToken: 'qr-access-token',
            refreshToken: 'qr-refresh-token',
            expiresIn: 3600,
            domain: 'codebuddy.cn',
          },
        })
      }
      if (url.includes('/account')) {
        return makeJsonResponse(200, {
          code: 0,
          data: {
            uid: 'qr-uid-99',
            nickname: 'QR User',
          },
        })
      }
      return makeJsonResponse(404, { msg: 'not found' })
    }

    const oauth = new WorkBuddyOAuthFlow({
      fetchImpl: fetchMock,
      now: () => nowMs,
      pools: { cn: pool },
    })

    const started = await oauth.startLogin('cn')
    expect(started.state).toBe('qr-state-123')
    expect(started.authUrl).toBe('https://www.codebuddy.cn/login?state=qr-state-123')
    expect(started.expiresInSeconds).toBe(OAUTH_LOGIN_TIMEOUT_SECONDS)

    const pending = await oauth.pollLogin(started.state, { region: 'cn' })
    expect(pending).toEqual({ done: false, status: 'pending' })

    tokenReady = true
    const done = await oauth.pollLogin(started.state, { region: 'cn' })
    expect(done.done).toBe(true)
    expect(done.status).toBe('authenticated')
    if (done.status === 'authenticated') {
      expect(done.credential.uid).toBe('qr-uid-99')
      expect(done.credential.nickname).toBe('QR User')
      expect(done.account).toBeDefined()
      if (done.account !== undefined) {
        const stored = await pool.getCredential(done.account.id)
        expect(stored?.accessToken).toBe('qr-access-token')
      }
    }

    // 600s TTL expiry
    const started2 = await oauth.startLogin('cn')
    nowMs += (OAUTH_LOGIN_TIMEOUT_SECONDS + 1) * 1_000
    const expired = await oauth.pollLogin(started2.state)
    expect(expired.done).toBe(true)
    expect(expired.status).toBe('expired')
  })

  it('deduplicates concurrent refreshes per accountId and falls back when >30s remain on error', async () => {
    const dir = await makeTempDir()
    const nowMs = Date.UTC(2026, 10, 1, 9, 0, 0)
    const pool = new WorkBuddyAccountPool({ region: 'cn', stateDir: dir, now: () => nowMs })
    const expiringCred = makeCredential({
      uid: 'refresh-u1',
      accessToken: 'old-tok',
      refreshToken: 'ref-tok',
      expiresAtMs: nowMs + TOKEN_REFRESH_MARGIN_MS - 10_000, // inside 5-min margin, >30s left
    })
    const account = await pool.addAccount(expiringCred)

    let refreshCalls = 0
    const refresher = new TokenRefresher({
      now: () => nowMs,
      pool,
      refreshFn: async (cred) => {
        refreshCalls += 1
        await new Promise(resolve => setTimeout(resolve, 15))
        return {
          ...cred,
          accessToken: `new-tok-${String(refreshCalls)}`,
          expiresAtMs: nowMs + 60 * 60_000,
        }
      },
    })

    // 5 concurrent callers share 1 single-flight refresh.
    const results = await Promise.all([
      refresher.ensureFresh(account.id, expiringCred),
      refresher.ensureFresh(account.id, expiringCred),
      refresher.ensureFresh(account.id, expiringCred),
      refresher.ensureFresh(account.id, expiringCred),
      refresher.ensureFresh(account.id, expiringCred),
    ])
    expect(refreshCalls).toBe(1)
    for (const res of results) {
      expect(res.accessToken).toBe('new-tok-1')
    }
    expect((await pool.getCredential(account.id))?.accessToken).toBe('new-tok-1')

    // On transient refresh error with >30s remaining, falls back to existing credential.
    const failingRefresher = new TokenRefresher({
      now: () => nowMs,
      refreshFn: async () => {
        throw new Error('upstream 503')
      },
    })
    const fallback = await failingRefresher.ensureFresh(account.id, expiringCred)
    expect(fallback.accessToken).toBe('old-tok')

    // On error with <=30s remaining, throws WorkBuddyAuthError.
    const nearlyDead = { ...expiringCred, expiresAtMs: nowMs + 10_000 }
    await expect(failingRefresher.ensureFresh(account.id, nearlyDead)).rejects.toThrow(
      'WorkBuddy token refresh failed',
    )
  })

  it('runs CN-only DailyAutoCheckin idempotently, skips enterprise accounts, and persists last check-in date', async () => {
    const dir = await makeTempDir()
    const nowMs = Date.UTC(2026, 10, 2, 10, 0, 0)
    const cnPool = new WorkBuddyAccountPool({ region: 'cn', stateDir: dir, now: () => nowMs })
    const globalPool = new WorkBuddyAccountPool({ region: 'global', stateDir: dir, now: () => nowMs })

    const consumerNew = await cnPool.addAccount(makeCredential({ uid: 'c-new', nickname: 'Consumer New' }))
    const consumerDone = await cnPool.addAccount(makeCredential({ uid: 'c-done', nickname: 'Consumer Already' }))
    const enterpriseAcc = await cnPool.addAccount(
      makeCredential({ uid: 'ent-1', nickname: 'Enterprise User', enterpriseId: 'ent-org-42' }),
    )
    await globalPool.addAccount(makeCredential({ uid: 'g-1', domain: 'workbuddy.ai' }))

    const claimSpy = vi.fn(async (_cred: WorkBuddyCredential) => ({ credit: 20, streakDays: 5 }))
    const statusSpy = vi.fn(async (cred: WorkBuddyCredential) => ({
      active: true,
      todayCheckedIn: cred.uid === 'c-done',
    }))

    const checkin = new DailyAutoCheckin({
      stateDir: dir,
      now: () => nowMs,
      gapMs: 0,
      fetchCheckinStatus: statusSpy,
      claimDailyCheckin: claimSpy,
    })

    // Global pool is unsupported -> zero network calls.
    const globalRes = await checkin.run(globalPool)
    expect(globalRes.supported).toBe(false)
    expect(statusSpy).not.toHaveBeenCalled()

    // CN pool: claims c-new, marks c-done as already (no claim!), skips enterpriseAcc.
    const firstRun = await checkin.run(cnPool)
    expect(firstRun.supported).toBe(true)
    expect(firstRun.total).toBe(2)
    expect(firstRun.done).toBe(2)
    expect(firstRun.pending).toBe(0)
    expect(firstRun.rows.find(r => r.accountId === consumerNew.id)?.status).toBe('claimed')
    expect(firstRun.rows.find(r => r.accountId === consumerDone.id)?.status).toBe('already')
    expect(firstRun.rows.find(r => r.accountId === enterpriseAcc.id)?.status).toBe('skipped')
    expect(claimSpy).toHaveBeenCalledTimes(1)

    // Persisted state records today's date; second run same day performs zero extra upstream calls.
    const persistedRaw = await readFile(checkin.storePath, 'utf8')
    expect(persistedRaw).toContain('"lastCheckinDate"')
    const secondRun = await checkin.run(cnPool)
    expect(secondRun.done).toBe(2)
    expect(statusSpy).toHaveBeenCalledTimes(2)
    expect(claimSpy).toHaveBeenCalledTimes(1)
  })

  it('mounts and unloads Cordis plugin cleanly with zero provider or HealthBoard leaks', async () => {
    const dir = await makeTempDir()
    const healthBoard = new HealthBoard()
    const ctx = new Context()

    const llmFiber = await ctx.plugin(LlmService)
    const plugin = createWorkBuddyPlugin({
      stateDir: dir,
      healthBoard,
      failoverGapMs: 0,
    })
    expect(plugin.name).toBe('tzs-llm-workbuddy')
    expect(plugin.inject).toEqual(['llm'])

    const fiber = await ctx.plugin(plugin, {})

    // Both CN and Global providers registered cleanly.
    expect(ctx.llm.getProvider(WORKBUDDY_PROVIDER_CN)).toBeDefined()
    expect(ctx.llm.getProvider(WORKBUDDY_PROVIDER_GLOBAL)).toBeDefined()
    expect(ctx.llm.listModels({ provider: WORKBUDDY_PROVIDER_CN })).toHaveLength(11)
    expect(ctx.llm.listModels({ provider: WORKBUDDY_PROVIDER_GLOBAL })).toHaveLength(19)

    // Report health, then dispose plugin fiber -> zero leaks!
    healthBoard.report(`llm:${WORKBUDDY_PROVIDER_CN}`, 'ok', 'Ready')
    healthBoard.report(`llm:${WORKBUDDY_PROVIDER_GLOBAL}`, 'ok', 'Ready')
    expect(healthBoard.checks()).toHaveLength(2)

    await fiber.dispose()

    expect(ctx.llm.getProvider(WORKBUDDY_PROVIDER_CN)).toBeUndefined()
    expect(ctx.llm.getProvider(WORKBUDDY_PROVIDER_GLOBAL)).toBeUndefined()
    expect(ctx.llm.listProviders()).toHaveLength(0)
    expect(healthBoard.checks()).toHaveLength(0)

    await llmFiber.dispose()
  })

  it('bounds sessionPins via LRU, prunes abandoned OAuth sessions, and refuses fallback on permanent 401 refresh rejection', async () => {
    const dir = await makeTempDir()
    let nowMs = Date.parse('2026-11-26T12:00:00.000Z')
    const pool = new WorkBuddyAccountPool({
      region: 'cn',
      stateDir: dir,
      maxPinnedSessions: 2,
      now: () => nowMs,
    })
    await pool.addAccount({
      accessToken: 'tok-lru-1',
      refreshToken: 'ref-lru-1',
      expiresAtMs: nowMs + 3_600_000,
      domain: 'codebuddy.cn',
      uid: 'uid-lru-1',
    })

    await pool.selectAccount('sess-a')
    await pool.selectAccount('sess-b')
    await pool.selectAccount('sess-c')
    expect(pool.getPinnedAccountId('sess-a')).toBeUndefined()
    expect(pool.getPinnedAccountId('sess-b')).toBeDefined()
    expect(pool.getPinnedAccountId('sess-c')).toBeDefined()

    // OAuth abandoned session cleanup on subsequent startLogin().
    let stateSeq = 0
    const oauth = new WorkBuddyOAuthFlow({
      now: () => nowMs,
      timeoutSeconds: 60,
      fetchImpl: async () => {
        stateSeq += 1
        return new Response(
          JSON.stringify({ code: 0, data: { state: `st-${String(stateSeq)}`, authUrl: 'https://www.codebuddy.cn/login' } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      },
    })
    await oauth.startLogin('cn')
    expect(oauth.activeSessionCount).toBe(1)
    nowMs += 120_000
    await oauth.startLogin('cn')
    expect(oauth.activeSessionCount).toBe(1)

    // Permanent HTTP 401 refresh rejection MUST NOT fall back to the existing token even when >30s remain.
    const refresher = new TokenRefresher({
      now: () => nowMs,
      fetchImpl: async () => new Response(JSON.stringify({ code: 6020, msg: 'revoked' }), { status: 401 }),
    })
    await expect(
      refresher.ensureFresh('acct-revoked', {
        accessToken: 'tok-about-to-expire',
        refreshToken: 'ref-revoked',
        expiresAtMs: nowMs + 120_000, // 2 minutes remaining (<5m margin, >30s fallback window)
        domain: 'codebuddy.cn',
        uid: 'uid-revoked',
      }),
    ).rejects.toMatchObject({ code: 'WORKBUDDY_TOKEN_REFRESH_FAILED', permanent: true })
  })
})
