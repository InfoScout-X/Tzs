/**
 * Standalone LLM runtime composition for `@tzs/desktop-host`.
 *
 * Boots a Cordis `Context` with `LlmService` (`ctx.llm`) and mounts BOTH upstream-ported
 * LLM provider plugins together with their persistent account pools:
 * 1. `@tzs/llm-workbuddy`: WorkBuddy CN (`workbuddy`) + Global (`workbuddy-global`)
 *    backed by `WorkBuddyAccountPool` under `<stateDir>/llm/workbuddy`.
 * 2. `@tzs/llm-our-free-model`: 7-lane Our Free Model (`our-free-model`,
 *    `our-free-model-region`, `qoder`, `qodercn`, `trae`, `zcode`) backed by
 *    `ChannelPackAccountPool` + `CredentialVault` under `<stateDir>/llm/our-free-model`.
 *
 * @module @tzs/desktop-host/llm-runtime
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { delimiter, join, resolve } from 'node:path'
import { Context } from '@tzs/cordis'
import LocalAttachmentStore from '@tzs/attachment-local'
import {
  createLlmManagementPort,
  type CredentialSealingHealth,
  type LlmDefaultSelection,
  type LlmManagementPort,
  type SuperAgentDefaultModelView,
} from '@tzs/api'
import { planModelContextBudget } from '@tzs/context-forge'
import { ApiError, type OsSealBackend, type OsSealPolicyMode } from '@tzs/contracts'
import LocalCredentialProvider from '@tzs/credentials-local'
import { resolveOsSealBackend } from '@tzs/credentials-os-seal'
import { CredentialVault, LlmService, type CanonicalEffort } from '@tzs/llm'
import type { ByokProviderAdapter } from '@tzs/llm-providers'
import {
  CHANNEL_PACK_PROVIDERS,
  ChannelPackAccountPool,
  createDefaultOurFreeModelTransports,
  createOurFreeModelPlugin,
  type ChannelPackProviderId,
} from '@tzs/llm-our-free-model'
import {
  TokenRefresher,
  WorkBuddyAccountPool,
  WorkBuddyOAuthFlow,
  createWorkBuddyPlugin,
} from '@tzs/llm-workbuddy'
import { resolvePreferredModel, type AgentRunStore } from '@tzs/worker-runtime'
import { ATTACHMENT_PATH_PREFIX } from './attachment-read.ts'
import { defaultByokAdapters, mountByokRuntime, type ByokRuntime } from './byok-runtime.ts'

/** Options for booting {@link startDesktopLlmRuntime}. */
export interface DesktopLlmRuntimeOptions {
  /** Base host state directory; LLM pools persist under `<stateDir>/llm/`. */
  readonly stateDir: string
  /**
   * Root the attachment store reads from. `LlmService` resolves image attachments through
   * its OWN context (`this.ctx.get('attachments')`), so this tree must mount a store
   * whenever the service is shared with another context — otherwise every image-bearing
   * request fails with `Image attachment storage is unavailable`. Must match the store the
   * Direct Chat tree mounts, or the ids written there cannot be read here.
   */
  readonly spillDir?: string
  /** Optional persistent run store used to read/write default LLM selection. */
  readonly runStore?: AgentRunStore
  /**
   * Directories scanned by `importExistingPools`. Nothing is scanned by default:
   * an operator names the sources explicitly here or through `TZS_IMPORT_POOLS_DIRS`.
   */
  readonly importPoolDirs?: readonly string[]
  readonly sealer?: OsSealBackend
  readonly sealPolicyMode?: OsSealPolicyMode
  readonly byokAdapters?: readonly ByokProviderAdapter[]
  readonly onSealWarning?: (message: string) => void
}

/** Environment variable listing import sources, separated by `path.delimiter`. */
export const IMPORT_POOLS_DIRS_ENV = 'TZS_IMPORT_POOLS_DIRS'

/**
 * Resolve the read-only import sources for `importExistingPools`.
 *
 * Explicit options win over the environment; an absent configuration yields an
 * empty list so the runtime never reaches into an operator's home or a fixed
 * drive on its own.
 */
export function resolveImportPoolDirs(
  configured: readonly string[] | undefined,
  env: NodeJS.ProcessEnv,
): readonly string[] {
  if (configured !== undefined) return configured
  const raw = env[IMPORT_POOLS_DIRS_ENV]
  if (raw === undefined) return []
  return raw.split(delimiter).map(part => part.trim()).filter(part => part.length > 0)
}

/** Running LLM subsystem owned by the desktop Host process. */
export interface DesktopLlmRuntime {
  readonly ctx: Context
  readonly llm: LlmService
  readonly port: LlmManagementPort
  readonly workbuddyCnPool: WorkBuddyAccountPool
  readonly workbuddyGlobalPool: WorkBuddyAccountPool
  readonly channelPackPool: ChannelPackAccountPool
  readonly byok: ByokRuntime
  /** Dispose the Cordis tree and every provider adapter cleanly (idempotent). */
  dispose(): Promise<void>
}

/**
 * Boot the Cordis LLM service and mount WorkBuddy + Our-Free-Model plugins with
 * their persisted multi-account pools.
 *
 * @param options - Runtime configuration specifying the host state directory.
 * @returns Active {@link DesktopLlmRuntime} handle.
 */
export async function startDesktopLlmRuntime(
  options: DesktopLlmRuntimeOptions,
): Promise<DesktopLlmRuntime> {
  const llmRootDir = join(resolve(options.stateDir), 'llm')
  const workbuddyDir = join(llmRootDir, 'workbuddy')
  const ofmDir = join(llmRootDir, 'our-free-model')
  const ofmVaultDir = join(ofmDir, 'vault')
  const sealer = options.sealer ?? await resolveOsSealBackend()
  let available = false
  try {
    available = sealer.kind !== 'unavailable' && await sealer.isAvailable()
  } catch {
    // A bridge can disconnect before the Host is ready.
  }
  const sealPolicyMode = options.sealPolicyMode ?? (available ? 'strict' : 'warn-plaintext')
  const degraded = !available && sealPolicyMode === 'warn-plaintext'
  const sealHealth: CredentialSealingHealth = { backend: sealer.kind, available, policy: sealPolicyMode, degraded }
  const warn = options.onSealWarning ?? (message => { process.emitWarning(message, { code: 'OS_SEAL_UNAVAILABLE' }) })
  if (degraded) warn('Desktop credential sealing is unavailable; plaintext fallback is active')

  const workbuddyCnPool = new WorkBuddyAccountPool({
    region: 'cn',
    stateDir: workbuddyDir,
  })
  const workbuddyGlobalPool = new WorkBuddyAccountPool({
    region: 'global',
    stateDir: workbuddyDir,
  })

  const sealing = { sealer, sealPolicyMode }
  const channelPackVault = new CredentialVault({ baseDir: ofmVaultDir, ...sealing })
  const channelPackPool = new ChannelPackAccountPool({
    stateDir: ofmDir,
    vault: channelPackVault,
  })
  // Recover existing vault credentials if `state.json` has not been created yet,
  // or load persisted accounts/locks/dead-models when present.
  await channelPackPool.bootstrapFromVault()

  const ctx = new Context()
  try {
    await ctx.plugin(LlmService)
    await ctx.plugin(LocalCredentialProvider, { path: join(llmRootDir, '.credentials.yaml'), ...sealing })
    // `LlmService` resolves image bytes through `this.ctx.get('attachments')` when it bridges
    // a provider adapter, so the store has to live in THIS tree. Historically it lived in the
    // Direct Chat tree because Direct Chat owned the service; S18.2 shares one service across
    // trees, which moved the responsibility here.
    if (options.spillDir !== undefined) {
      await ctx.plugin(LocalAttachmentStore, { dshHome: resolve(options.spillDir) })
      ctx.provide('attachmentReadPath', ref => ATTACHMENT_PATH_PREFIX + ref.attachmentId)
    }
    await ctx.plugin(
      createWorkBuddyPlugin({
        stateDir: workbuddyDir,
        cnPool: workbuddyCnPool,
        globalPool: workbuddyGlobalPool,
        tokenRefresher: new TokenRefresher(),
      }),
      {},
    )
    await ctx.plugin(
      createOurFreeModelPlugin({
        pool: channelPackPool,
        transports: createDefaultOurFreeModelTransports(),
      }),
    )
  } catch (error) {
    await ctx.fiber.dispose()
    throw error
  }

  const llm = ctx.get('llm')
  if (llm === undefined) {
    await ctx.fiber.dispose()
    throw new Error('Failed to activate Cordis LlmService in desktop-host runtime')
  }
  let byok: ByokRuntime
  try {
    byok = mountByokRuntime(llm, options.byokAdapters ?? await defaultByokAdapters(ctx.credentials), options.runStore)
  } catch (error) {
    await ctx.fiber.dispose()
    throw error
  }

  const oauthFlow = new WorkBuddyOAuthFlow({
    pools: {
      cn: workbuddyCnPool,
      global: workbuddyGlobalPool,
    },
  })
  const channelPackProviderSet = new Set<string>(CHANNEL_PACK_PROVIDERS)

  const resolveEffectiveDefault = (): LlmDefaultSelection | undefined => {
    const saved = options.runStore?.getDefaultLlmConfig()
    if (saved !== undefined) {
      return {
        provider: saved.provider,
        modelId: saved.modelId,
        ...(saved.reasoningEffort === undefined ? {} : { reasoningEffort: saved.reasoningEffort }),
      }
    }
    const preferred = resolvePreferredModel(llm)
    if (preferred === undefined) return undefined
    return {
      provider: preferred.provider,
      modelId: preferred.model.id,
    }
  }

  let disposed = false
  return {
    ctx,
    llm,
    byok: { ...byok, sealing: () => ({ ...sealHealth }) },
    port: createLlmManagementPort(llm, {
      computeContextProfile: (model) => planModelContextBudget(model),
      startWorkBuddyOAuth: async (region) => {
        return await oauthFlow.startLogin(region)
      },
      pollWorkBuddyOAuth: async (state) => {
        const res = await oauthFlow.pollLogin(state)
        if (!res.done) {
          return { done: false, status: 'pending' }
        }
        if (res.status === 'authenticated') {
          // Refresh live /v3/config catalogs immediately so newly available models (e.g. hy4flash) appear.
          await llm.refreshModels('workbuddy').catch(() => {})
          await llm.refreshModels('workbuddy-global').catch(() => {})
          return {
            done: true,
            status: 'authenticated',
            ...(res.account?.id === undefined ? {} : { accountId: res.account.id }),
            ...(res.credential.nickname === undefined ? {} : { label: res.credential.nickname }),
          }
        }
        return {
          done: true,
          status: res.status,
          error: res.error,
        }
      },
      addChannelPackAccount: async (input) => {
        if (!channelPackProviderSet.has(input.provider)) {
          throw new ApiError(
            'invalid-params',
            `Unsupported channel-pack provider "${input.provider}". Expected one of: ${CHANNEL_PACK_PROVIDERS.join(', ')}`,
            { field: 'provider' },
          )
        }
        const entry = await channelPackPool.addAccount({
          id: input.id,
          provider: input.provider as ChannelPackProviderId,
          ...(input.nickname === undefined ? {} : { nickname: input.nickname }),
          credential: input.credential,
        })
        return {
          id: entry.id,
          provider: entry.provider,
          ...(entry.nickname === undefined ? {} : { nickname: entry.nickname }),
          enabled: entry.enabled,
        }
      },
      removeChannelPackAccount: async (provider, accountId) => {
        if (!channelPackProviderSet.has(provider)) {
          throw new ApiError(
            'invalid-params',
            `Unsupported channel-pack provider "${provider}"`,
            { field: 'provider' },
          )
        }
        return await channelPackPool.removeAccount(accountId, provider as ChannelPackProviderId)
      },
      probePools: async () => {
        await Promise.allSettled([
          llm.refreshModels('workbuddy'),
          llm.refreshModels('workbuddy-global'),
        ])
        const raw = llm.listPoolStatuses()
        const resolvedEntries = await Promise.all(
          Object.entries(raw).map(async ([key, val]) => [key, await Promise.resolve(val)] as const),
        )
        return Object.fromEntries(resolvedEntries)
      },
      importExistingPools: async () => {
        const candidateBases = resolveImportPoolDirs(options.importPoolDirs, process.env)
        let importedWorkBuddy = 0
        let importedChannelPack = 0
        const seenDirs = new Set<string>()
        const collectJsonFiles = (dir: string, depth: number): string[] => {
          if (depth > 3 || !existsSync(dir)) return []
          const files: string[] = []
          try {
            for (const entry of readdirSync(dir, { withFileTypes: true })) {
              const full = join(dir, entry.name)
              if (entry.isDirectory()) {
                if (entry.name === 'node_modules' || entry.name === '.git') continue
                files.push(...collectJsonFiles(full, depth + 1))
              } else if (entry.isFile() && entry.name.endsWith('.json')) {
                files.push(full)
              }
            }
          } catch {
            // ignore inaccessible directories
          }
          return files
        }

        const existingCn = new Set((await workbuddyCnPool.listAccounts()).map((a) => a.id))
        const existingGlobal = new Set((await workbuddyGlobalPool.listAccounts()).map((a) => a.id))

        for (const base of candidateBases) {
          const absBase = resolve(base)
          if (seenDirs.has(absBase) || !existsSync(absBase)) continue
          seenDirs.add(absBase)
          for (const file of collectJsonFiles(absBase, 0)) {
            let parsed: unknown
            try {
              parsed = JSON.parse(readFileSync(file, 'utf8'))
            } catch {
              continue
            }
            if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) continue
            const rec = parsed as Record<string, unknown>

            // 1. Direct WorkBuddy credential JSON or CredentialVault envelope (`{ provider, data: { accessToken, ... } }`)
            const credObj =
              typeof rec['data'] === 'object' && rec['data'] !== null && !Array.isArray(rec['data'])
                ? (rec['data'] as Record<string, unknown>)
                : rec
            const accessToken = typeof credObj['accessToken'] === 'string' ? credObj['accessToken'] : undefined
            const refreshToken = typeof credObj['refreshToken'] === 'string' ? credObj['refreshToken'] : undefined
            const uid = typeof credObj['uid'] === 'string' ? credObj['uid'] : undefined
            const domain = typeof credObj['domain'] === 'string' ? credObj['domain'] : undefined
            if (accessToken && refreshToken && uid) {
              const resolvedDomain = domain ?? 'codebuddy.cn'
              const isGlobal =
                rec['provider'] === 'workbuddy-global' ||
                resolvedDomain.includes('workbuddy.ai') ||
                resolvedDomain.includes('codebuddy.ai')
              const pool = isGlobal ? workbuddyGlobalPool : workbuddyCnPool
              const existingSet = isGlobal ? existingGlobal : existingCn
              try {
                const added = await pool.addAccount({
                  accessToken,
                  refreshToken,
                  expiresAtMs: typeof credObj['expiresAtMs'] === 'number' ? credObj['expiresAtMs'] : 0,
                  domain: resolvedDomain,
                  uid,
                  ...(typeof credObj['nickname'] === 'string' ? { nickname: credObj['nickname'] } : {}),
                  ...(typeof credObj['uin'] === 'string' ? { uin: credObj['uin'] } : {}),
                  ...(typeof credObj['enterpriseId'] === 'string' ? { enterpriseId: credObj['enterpriseId'] } : {}),
                })
                if (!existingSet.has(added.id)) {
                  existingSet.add(added.id)
                  importedWorkBuddy += 1
                }
              } catch {
                // ignore malformed credential
              }
              continue
            }

            // 2. WorkBuddy vault backup format
            if (typeof rec['accounts'] === 'object' && rec['accounts'] !== null && rec['format'] === undefined) {
              try {
                const res = await workbuddyCnPool.importAccounts(JSON.stringify(rec), { respectDismissed: true })
                importedWorkBuddy += res.imported.length
              } catch {
                // not a workbuddy vault backup
              }
            }

            // 3. Our-Free-Model Channel-Pack vault backup format
            if (rec['format'] === 'channel-pack/backup') {
              try {
                const res = await channelPackPool.importBackup(rec)
                importedChannelPack += res.accountsImported
              } catch {
                // ignore incompatible backup
              }
              continue
            }

            // 4. Individual CredentialVault Channel-Pack record (`{ provider: 'qoder'|'qodercn'|'trae'|'zcode', accountId, data }`)
            const provider = typeof rec['provider'] === 'string' ? rec['provider'] : ''
            const accountId = typeof rec['accountId'] === 'string' ? rec['accountId'] : ''
            if (
              channelPackProviderSet.has(provider) &&
              accountId.length > 0 &&
              typeof rec['data'] === 'object' &&
              rec['data'] !== null &&
              !Array.isArray(rec['data'])
            ) {
              try {
                await channelPackPool.addAccount({
                  id: accountId,
                  provider: provider as ChannelPackProviderId,
                  ...(typeof rec['label'] === 'string' ? { nickname: rec['label'] } : {}),
                  credential: rec['data'] as Readonly<Record<string, unknown>>,
                })
                importedChannelPack += 1
              } catch {
                // ignore invalid entry
              }
            }
          }
        }

        await Promise.allSettled([
          llm.refreshModels('workbuddy'),
          llm.refreshModels('workbuddy-global'),
        ])
        const raw = llm.listPoolStatuses()
        const resolvedEntries = await Promise.all(
          Object.entries(raw).map(async ([key, val]) => [key, await Promise.resolve(val)] as const),
        )
        return {
          importedWorkBuddy,
          importedChannelPack,
          pools: Object.fromEntries(resolvedEntries),
        }
      },
      getDefaultModel: () => resolveEffectiveDefault(),
      setDefaultModel: (input) => {
        if (options.runStore !== undefined) {
          options.runStore.setDefaultLlmConfig({
            provider: input.provider,
            modelId: input.modelId,
            ...(input.reasoningEffort === undefined
              ? {}
              : { reasoningEffort: input.reasoningEffort as CanonicalEffort }),
          })
        }
        return input
      },
      getSuperAgentDefaultModel: (): SuperAgentDefaultModelView => {
        const store = options.runStore
        if (store === undefined) return { model: null, source: 'unset' }
        const saved = store.getSuperAgentDefaultLlmConfig()
        if (saved !== undefined) {
          return {
            model: {
              provider: saved.provider,
              modelId: saved.modelId,
              ...(saved.reasoningEffort === undefined ? {} : { reasoningEffort: saved.reasoningEffort }),
            },
            source: saved.migratedFrom === 'direct_chat_default' ? 'legacy_default' : 'superagent_default',
          }
        }
        // Before the first SuperAgent ticket the shared default is only a migration candidate;
        // the GET stays read-only and labels it so the UI can explain the provenance.
        const legacy = resolveEffectiveDefault()
        return { model: legacy ?? null, source: legacy === undefined ? 'unset' : 'legacy_default' }
      },
      setSuperAgentDefaultModel: (input): SuperAgentDefaultModelView => {
        const store = options.runStore
        if (store === undefined) {
          throw new Error('SuperAgent default model persistence is not configured')
        }
        const saved = store.setSuperAgentDefaultLlmConfig({
          provider: input.provider,
          modelId: input.modelId,
          ...(input.reasoningEffort === undefined
            ? {}
            : { reasoningEffort: input.reasoningEffort as CanonicalEffort }),
        })
        return {
          model: {
            provider: saved.provider,
            modelId: saved.modelId,
            ...(saved.reasoningEffort === undefined ? {} : { reasoningEffort: saved.reasoningEffort }),
          },
          source: 'superagent_default',
        }
      },
    }),
    workbuddyCnPool,
    workbuddyGlobalPool,
    channelPackPool,
    async dispose(): Promise<void> {
      if (disposed) return
      disposed = true
      byok.dispose()
      await ctx.fiber.dispose()
    },
  }
}
