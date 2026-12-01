/**
 * `07 §5` DSH plugin compatibility conformance suite.
 *
 * Verifies:
 * 1. Real Cordis `Context` plugin activation, volatile hot config update without restart,
 *    full unload with zero leaked services/timers/listeners, and V6 `UNLOADING`/`DISPOSED`
 *    `ctx.effect` rejection (`§10.1`).
 * 2. Representative DSH plugin compatibility profiles (`07 §3`): native plugins, adapted
 *    SuperAgent bundle with mutual-exclusion warning, and `422` incompatible rejections.
 * 3. Explicit degradation contracts for all three stripped-service shims
 *    (`LocalCredentialsShim`, `MarketplaceShim`, `LocalTelemetryShim`).
 * @module @tzs/compat/tests/plugin-lifecycle.conformance
 */

import { afterEach, describe, expect, it } from 'vitest'
import {
  Context,
  CordisError,
  FiberState,
  Service,
  type Plugin,
  type Volatile,
} from '@tzs/cordis'
import { updateVolatile } from '@tzs/cosmokit'
import Schema from '@tzs/schemastery'
import { ApiError } from '@tzs/contracts'
import {
  BANNED_CLIENT_UI_PRIMITIVES,
  LocalCredentialsShim,
  LocalTelemetryShim,
  MARKETPLACE_STRIPPED_REASON,
  MarketplaceShim,
  PluginInstaller,
  assertCompatible,
  createStrippedServiceShims,
  evaluateCompatibility,
  type CompatCandidate,
  type LocalTelemetryEvent,
  type ResolvedPluginPackage,
} from '../src/index.ts'

declare module '@tzs/cordis' {
  interface Context {
    conformanceProbe: ConformanceProbeService
    deepseekAccountShim: LocalCredentialsShim
    deepseekMarketplaceShim: MarketplaceShim
    productTelemetryOtelShim: LocalTelemetryShim
  }
  interface Events {
    'conformance/ping'(payload: string): void
  }
}

interface ProbeConfig {
  readonly label: Volatile<string>
  readonly intervalMs: number
}

let nextInstanceId = 0

class ConformanceProbeService extends Service {
  readonly instanceId: number
  ticks = 0
  readonly received: string[] = []
  unloadingEffectError: unknown

  constructor(
    ctx: Context,
    private readonly config: ProbeConfig,
  ) {
    super(ctx, 'conformanceProbe')
    nextInstanceId += 1
    this.instanceId = nextInstanceId

    ctx.on('internal/update', (nextConfig: ProbeConfig) => {
      updateVolatile(this.config.label, nextConfig.label)
      // Do not call `next()` — commits volatile config in-place without restarting the fiber.
    })

    ctx.effect(() => {
      const handle = setInterval(() => {
        this.ticks += 1
      }, config.intervalMs)
      return () => {
        clearInterval(handle)
        // V6 hardening (`§10.1`): registering a new effect during UNLOADING must throw INACTIVE_EFFECT.
        try {
          ctx.effect(() => () => {}, 'forbidden-during-unloading')
        } catch (error: unknown) {
          this.unloadingEffectError = error
        }
      }
    }, 'conformance-probe:interval')

    ctx.on('conformance/ping', (payload: string) => {
      this.received.push(`${this.config.label.get()}:${payload}`)
    })
  }

  get label(): string {
    return this.config.label.get()
  }
}

const CJK_RE = /[\u4e00-\u9fff]/u
const liveContexts: Context[] = []

afterEach(async () => {
  for (const ctx of liveContexts.splice(0)) {
    await ctx.fiber.dispose()
  }
})

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

describe('07 §5 Cordis plugin lifecycle, volatile update, and zero-leak unload conformance', () => {
  it('activates service/timer/listener, applies volatile config update without restart, unloads with 0 leaks, and enforces V6 unloading guard', async () => {
    const ctx = new Context()
    liveContexts.push(ctx)

    let applyCount = 0
    const probeSchema = Schema.object({
      label: Schema.string().default('initial').volatile(),
      intervalMs: Schema.natural().min(5).default(15),
    })

    const probePlugin: Plugin.Object<ProbeConfig> = {
      name: 'conformance-probe-plugin',
      Config: probeSchema as unknown as NonNullable<Plugin.Base<ProbeConfig>['Config']>,
      apply(pluginCtx, config) {
        applyCount += 1
        new ConformanceProbeService(pluginCtx, config)
      },
    }

    // 1. Activate plugin and verify service, interval timer, and event listener are live.
    const fiber = await ctx.plugin(probePlugin, { label: 'initial', intervalMs: 15 } as unknown as ProbeConfig)
    expect(fiber.state).toBe(FiberState.ACTIVE)
    expect(applyCount).toBe(1)

    const service = ctx.get('conformanceProbe')
    expect(service).toBeDefined()
    expect(service?.label).toBe('initial')

    await sleep(55)
    expect(service!.ticks).toBeGreaterThanOrEqual(2)

    ctx.emit('conformance/ping', 'hello')
    expect(service?.received).toStrictEqual(['initial:hello'])

    // 2. Volatile config update commits live without restarting the fiber.
    await fiber.update({ label: 'hot-updated', intervalMs: 15 })
    expect(fiber.state).toBe(FiberState.ACTIVE)
    expect(applyCount).toBe(1)
    expect(ctx.get('conformanceProbe')?.instanceId).toBe(service?.instanceId)
    expect(service?.label).toBe('hot-updated')

    ctx.emit('conformance/ping', 'after-hot-update')
    expect(service?.received).toStrictEqual(['initial:hello', 'hot-updated:after-hot-update'])

    // 3. Full unload tears down service, interval timer, and event listener with zero leaks.
    await fiber.dispose()
    expect(fiber.state).toBe(FiberState.DISPOSED)
    expect(ctx.get('conformanceProbe')).toBeUndefined()
    expect(fiber.getEffects()).toStrictEqual([])

    // V6 hardening: effect registration during UNLOADING was rejected with INACTIVE_EFFECT.
    expect(service?.unloadingEffectError).toBeInstanceOf(CordisError)
    expect((service?.unloadingEffectError as CordisError).code).toBe('INACTIVE_EFFECT')

    // V6 hardening: effect registration after DISPOSED is also rejected with INACTIVE_EFFECT.
    let postDisposeError: unknown
    try {
      fiber.ctx.effect(() => () => {}, 'forbidden-after-dispose')
    } catch (error: unknown) {
      postDisposeError = error
    }
    expect(postDisposeError).toBeInstanceOf(CordisError)
    expect((postDisposeError as CordisError).code).toBe('INACTIVE_EFFECT')

    // Zero leaked timer ticks after unload.
    const ticksAtDispose = service!.ticks
    await sleep(60)
    expect(service?.ticks).toBe(ticksAtDispose)

    // Zero leaked event listener callbacks after unload.
    const receivedAtDispose = service!.received.length
    ctx.emit('conformance/ping', 'must-not-deliver')
    expect(service?.received.length).toBe(receivedAtDispose)
  })
})

describe('07 §3 & §5 representative DSH plugin compatibility profiles', () => {
  const nativeProfiles: readonly CompatCandidate[] = [
    {
      name: 'tool-todo',
      version: '0.2.2',
      engines: { dsh: '^0.2.0' },
      requiredServices: ['tools', 'storageDomain'],
    },
    {
      name: 'compaction-basic',
      version: '0.2.2',
      engines: { dsh: '^0.2.0' },
      requiredServices: ['compaction', 'tokenMeter', 'sessions'],
    },
    {
      name: 'session-title-llm',
      version: '0.2.2',
      engines: { dsh: '^0.2.0' },
      requiredServices: ['llm', 'sessions', 'sessionPersistence'],
    },
    {
      name: 'tool-subagent',
      version: '0.2.2',
      engines: { dsh: '^0.2.2-rc.5' },
      requiredServices: ['tools', 'subagents', 'sessions'],
    },
    {
      name: 'mcp-client',
      version: '0.2.2',
      engines: { dsh: '>=0.2.0 <0.3.0' },
      requiredServices: ['mcp', 'tools', 'subprocess'],
    },
  ]

  it.each(nativeProfiles)('classifies $name as native compatible with zero issues', (candidate) => {
    const evaluated = evaluateCompatibility(candidate)
    expect(evaluated).toStrictEqual({
      level: 'native',
      compatible: true,
      issues: [],
      shimsRequired: [],
    })
    expect(assertCompatible(candidate)).toStrictEqual(evaluated)
  })

  it('classifies dsh-superagent as adapted with explicit English mutual-exclusion warning', () => {
    const candidate: CompatCandidate = {
      name: 'dsh-superagent',
      version: '0.2.2-rc.5',
      engines: { dsh: '^0.2.2-rc.5' },
      requiredServices: [
        'agents',
        'sessions',
        'sessionController',
        'sessionPersistence',
        'tools',
        'subagents',
        'settings',
        'webServer',
      ],
      isSuperAgentBundle: true,
    }
    const result = evaluateCompatibility(candidate)
    expect(result.level).toBe('adapted')
    expect(result.compatible).toBe(true)
    expect(result.issues).toHaveLength(1)
    expect(result.issues[0]?.code).toBe('superagent-mutual-exclusion')
    expect(result.issues[0]?.severity).toBe('warning')
    expect(result.issues[0]?.message).toContain('mutually exclusive')
    expect(CJK_RE.test(result.issues[0]?.message ?? '')).toBe(false)
    expect(assertCompatible(candidate)).toStrictEqual(result)
  })

  it('rejects engines.dsh >= 0.3.0, appendPluginRecord, and dsh-client-ui-primitives as incompatible (422) in preflight and PluginInstaller', async () => {
    const incompatibleCases: readonly {
      readonly spec: string
      readonly expectedCode: string
      readonly pkg: ResolvedPluginPackage
    }[] = [
      {
        spec: 'future-dsh-plugin@0.3.0',
        expectedCode: 'engines-dsh-incompatible',
        pkg: {
          name: 'future-dsh-plugin',
          version: '0.3.0',
          manifest: {
            engines: { dsh: '>=0.3.0' },
            requiredServices: ['tools'],
          },
        },
      },
      {
        spec: 'experimental-record-plugin@1.0.0',
        expectedCode: 'reserved-api',
        pkg: {
          name: 'experimental-record-plugin',
          version: '1.0.0',
          manifest: {
            engines: { dsh: '^0.2.0' },
            requiredServices: ['sessionPersistence'],
            usesReservedApis: ['appendPluginRecord'],
          },
        },
      },
      {
        spec: 'legacy-ui-primitives-plugin@1.0.0',
        expectedCode: 'banned-client-primitive',
        pkg: {
          name: 'legacy-ui-primitives-plugin',
          version: '1.0.0',
          manifest: {
            engines: { dsh: '^0.2.0' },
            requiresClientUiPrimitives: true,
            dsh: { client: { external: [BANNED_CLIENT_UI_PRIMITIVES] } },
          },
        },
      },
    ]

    const packages = new Map(incompatibleCases.map((entry) => [entry.spec, entry.pkg]))
    const installer = new PluginInstaller({
      resolver: {
        resolve(spec: string): ResolvedPluginPackage {
          const found = packages.get(spec)
          if (found === undefined) {
            throw new ApiError('not-found', `Unknown test package ${spec}`)
          }
          return found
        },
      },
    })

    for (const testCase of incompatibleCases) {
      let caught: unknown
      try {
        await installer.install(testCase.spec)
      } catch (error: unknown) {
        caught = error
      }
      expect(caught).toBeInstanceOf(ApiError)
      const apiErr = caught as ApiError
      expect(apiErr.status).toBe(422)
      expect(apiErr.code).toBe('compat-preflight-failed')
      const issues = apiErr.details?.['issues'] as readonly { code: string; message: string }[]
      expect(issues.some((issue) => issue.code === testCase.expectedCode)).toBe(true)
      for (const issue of issues) {
        expect(CJK_RE.test(issue.message)).toBe(false)
      }
    }
  })
})

describe('07 §2 & §5 explicit degradation of stripped-service shims', () => {
  it('verifies LocalCredentialsShim, MarketplaceShim, and LocalTelemetryShim declare explicit local/unavailable semantics and mount/unmount cleanly on Cordis', async () => {
    const capturedTelemetry: LocalTelemetryEvent[] = []
    const shims = createStrippedServiceShims({
      credentials: { now: () => new Date('2026-11-26T14:00:00.000Z') },
      telemetry: {
        sink: (event) => capturedTelemetry.push(event),
        now: () => new Date('2026-11-26T14:00:00.000Z'),
      },
    })

    // 1. LocalCredentialsShim: local-only replacement, degraded: false, remoteEndpoint: null.
    expect(shims.deepseekAccount).toBeInstanceOf(LocalCredentialsShim)
    expect(shims.deepseekAccount.describe()).toMatchObject({
      service: 'deepseekAccount',
      degraded: false,
      source: 'local-credentials',
      remoteEndpoint: null,
    })
    await shims.deepseekAccount.setCredential('local-provider', 'secret-token-value', 'Local Key')
    const accountStatus = await shims.deepseekAccount.getAccountStatus()
    expect(accountStatus).toStrictEqual({
      authenticated: true,
      degraded: false,
      source: 'local-credentials',
      remoteEndpoint: null,
      providerCount: 1,
    })
    expect(JSON.stringify(accountStatus)).not.toContain('secret-token-value')

    // 2. MarketplaceShim: explicit unavailable status + 422 on all active methods (never fakes success).
    expect(shims.deepseekMarketplace).toBeInstanceOf(MarketplaceShim)
    const availability = shims.deepseekMarketplace.checkAvailability()
    expect(availability).toStrictEqual({
      available: false,
      code: 'unavailable',
      reason: MARKETPLACE_STRIPPED_REASON,
      degraded: true,
      remoteEndpoint: null,
    })
    expect(CJK_RE.test(availability.reason)).toBe(false)

    for (const op of [
      () => shims.deepseekMarketplace.search('todo'),
      () => shims.deepseekMarketplace.resolvePackage('tool-todo'),
      () => shims.deepseekMarketplace.fetchIndex(),
    ]) {
      let caught: unknown
      try {
        op()
      } catch (error: unknown) {
        caught = error
      }
      expect(caught).toBeInstanceOf(ApiError)
      expect((caught as ApiError).status).toBe(422)
      expect((caught as ApiError).code).toBe('compat-preflight-failed')
    }

    // 3. LocalTelemetryShim: disabled by default, local-only when enabled, always remoteEndpoint: null.
    expect(shims.productTelemetryOtel).toBeInstanceOf(LocalTelemetryShim)
    expect(shims.productTelemetryOtel.isEnabled()).toBe(false)
    const dropped = shims.productTelemetryOtel.record('conformance.disabled', { ok: true })
    expect(dropped).toMatchObject({
      recorded: false,
      degraded: true,
      remoteEndpoint: null,
    })
    expect(capturedTelemetry).toHaveLength(0)

    shims.productTelemetryOtel.setEnabled(true)
    const recorded = shims.productTelemetryOtel.record('conformance.enabled', { count: 1 })
    expect(recorded).toStrictEqual({
      recorded: true,
      degraded: true,
      remoteEndpoint: null,
    })
    expect(capturedTelemetry).toHaveLength(1)
    expect(shims.productTelemetryOtel.flush()).toStrictEqual({ cleared: 1, remoteEndpoint: null })

    // 4. Mount all three shims on a real Cordis Context and verify clean unregistration on unload.
    const ctx = new Context()
    liveContexts.push(ctx)
    const shimPlugin: Plugin.Object = {
      name: 'stripped-service-shims',
      apply(pluginCtx) {
        pluginCtx.provide('deepseekAccountShim', shims.deepseekAccount)
        pluginCtx.provide('deepseekMarketplaceShim', shims.deepseekMarketplace)
        pluginCtx.provide('productTelemetryOtelShim', shims.productTelemetryOtel)
      },
    }
    const fiber = await ctx.plugin(shimPlugin)
    expect(ctx.get('deepseekAccountShim')).toBe(shims.deepseekAccount)
    expect(ctx.get('deepseekMarketplaceShim')).toBe(shims.deepseekMarketplace)
    expect(ctx.get('productTelemetryOtelShim')).toBe(shims.productTelemetryOtel)

    await fiber.dispose()
    expect(ctx.get('deepseekAccountShim')).toBeUndefined()
    expect(ctx.get('deepseekMarketplaceShim')).toBeUndefined()
    expect(ctx.get('productTelemetryOtelShim')).toBeUndefined()
  })
})
