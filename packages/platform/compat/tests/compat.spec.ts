import { describe, expect, it, vi } from 'vitest'
import { ApiError, type PluginInstallResponse } from '@tzs/contracts'
import type { PluginInstallHandler } from '@tzs/api'
import {
  BANNED_CLIENT_UI_PRIMITIVES,
  BASELINE_SERVICES,
  CORDIS_BASELINE_VERSION,
  DSH_BASELINE_VERSION,
  LocalCredentialsShim,
  LocalTelemetryShim,
  MARKETPLACE_STRIPPED_REASON,
  MarketplaceShim,
  PluginInstaller,
  PluginPermissionError,
  PluginPermissionsSchema,
  RESERVED_APIS,
  STRIPPED_DSH_SERVICES,
  assertCompatible,
  assertPluginPermission,
  checkPluginPermission,
  createPluginInstallHandler,
  createStrippedServiceShims,
  evaluateCompatibility,
  isBaselineService,
  isReservedApi,
  isStrippedDshService,
  isValidSemVerRange,
  parsePluginPermissions,
  requiresInstallApproval,
  satisfiesSemVer,
  validatePluginSpec,
  type LocalTelemetryEvent,
  type PackageManifestResolver,
  type ResolvedPluginPackage,
} from '../src/index.ts'

const CJK_RE = /[\u4e00-\u9fff]/

function expectEnglishOnly(text: string): void {
  expect(text.trim().length).toBeGreaterThan(0)
  expect(CJK_RE.test(text)).toBe(false)
}

describe('@tzs/compat baseline', () => {
  it('locks DSH 0.2.2-rc.5 and Cordis 4.1.0 baseline versions and canonical services', () => {
    expect(DSH_BASELINE_VERSION).toBe('0.2.2-rc.5')
    expect(CORDIS_BASELINE_VERSION).toBe('4.1.0')
    expect(BASELINE_SERVICES).toEqual([
      'agents',
      'llm',
      'tools',
      'sessions',
      'sessionController',
      'sessionPersistence',
      'shell',
      'fs',
      'sandbox',
      'approval',
      'subagents',
      'mcp',
      'jobs',
      'compaction',
      'skills',
      'storageDomain',
      'systemPrompt',
      'tokenMeter',
      'webServer',
      'settings',
      'subprocess',
    ])
    expect(STRIPPED_DSH_SERVICES).toEqual([
      'deepseekAccount',
      'deepseekMarketplace',
      'productTelemetryOtel',
    ])
    expect(RESERVED_APIS).toEqual(['appendPluginRecord', 'experimental/*'])

    expect(isBaselineService('tools')).toBe(true)
    expect(isBaselineService('subprocess')).toBe(true)
    expect(isBaselineService('deepseekAccount')).toBe(false)

    expect(isStrippedDshService('deepseekAccount')).toBe(true)
    expect(isStrippedDshService('deepseekMarketplace')).toBe(true)
    expect(isStrippedDshService('productTelemetryOtel')).toBe(true)
    expect(isStrippedDshService('tools')).toBe(false)

    expect(isReservedApi('appendPluginRecord')).toBe(true)
    expect(isReservedApi('experimental/*')).toBe(true)
    expect(isReservedApi('experimental/session-hook')).toBe(true)
    expect(isReservedApi('experimental')).toBe(true)
    expect(isReservedApi('tools.register')).toBe(false)
  })
})

describe('@tzs/compat semver helper', () => {
  it('evaluates npm-style ranges accurately against 0.2.2-rc.5', () => {
    expect(satisfiesSemVer('0.2.2-rc.5', '0.2.2-rc.5')).toBe(true)
    expect(satisfiesSemVer('0.2.2-rc.5', '^0.2.0')).toBe(true)
    expect(satisfiesSemVer('0.2.2-rc.5', '^0.2.2-rc.1')).toBe(true)
    expect(satisfiesSemVer('0.2.2-rc.5', '^0.2.2-rc.5')).toBe(true)
    expect(satisfiesSemVer('0.2.2-rc.5', '~0.2.0')).toBe(true)
    expect(satisfiesSemVer('0.2.2-rc.5', '>=0.2.0 <0.3.0')).toBe(true)
    expect(satisfiesSemVer('0.2.2-rc.5', '0.2.0 - 0.2.9')).toBe(true)
    expect(satisfiesSemVer('0.2.2-rc.5', '>=0.3.0 || ^0.2.0')).toBe(true)
    expect(satisfiesSemVer('0.2.2-rc.5', '0.2.x')).toBe(true)
    expect(satisfiesSemVer('0.2.2-rc.5', '*')).toBe(true)

    expect(satisfiesSemVer('0.2.2-rc.5', '>=0.3.0')).toBe(false)
    expect(satisfiesSemVer('0.2.2-rc.5', '^0.3.0')).toBe(false)
    expect(satisfiesSemVer('0.2.2-rc.5', '^0.2.2-rc.6')).toBe(false)
    expect(satisfiesSemVer('0.2.2-rc.5', '>=0.2.2')).toBe(false)
    expect(satisfiesSemVer('0.2.2-rc.5', '<0.2.0')).toBe(false)
    expect(satisfiesSemVer('0.2.2-rc.5', '1.x')).toBe(false)

    expect(isValidSemVerRange('')).toBe(false)
    expect(isValidSemVerRange('workspace:^')).toBe(false)
    expect(isValidSemVerRange('not-a-range')).toBe(false)
  })
})

describe('@tzs/compat preflight evaluation', () => {
  it('classifies native plugins using only baseline services and compatible engines.dsh', () => {
    const result = evaluateCompatibility({
      name: '@tzs/plugin-tool-todo',
      version: '1.0.0',
      engines: { dsh: '^0.2.0' },
      requiredServices: ['tools', 'skills', 'compaction', 'storageDomain'],
    })

    expect(result).toEqual({
      level: 'native',
      compatible: true,
      issues: [],
      shimsRequired: [],
    })
    expect(assertCompatible({ name: '@tzs/plugin-tool-todo', engines: { dsh: '0.2.2-rc.5' } })).toEqual({
      level: 'native',
      compatible: true,
      issues: [],
      shimsRequired: [],
    })
  })

  it('classifies shimmed stripped services (deepseekAccount, productTelemetryOtel) as adapted', () => {
    const result = evaluateCompatibility({
      name: 'plugin-llm-deepseek-account',
      engines: { dsh: '>=0.2.0 <0.3.0' },
      requiredServices: ['llm', 'deepseekAccount', 'productTelemetryOtel'],
    })

    expect(result.level).toBe('adapted')
    expect(result.compatible).toBe(true)
    expect(result.shimsRequired).toEqual(['deepseekAccount', 'productTelemetryOtel'])
    expect(result.issues).toHaveLength(2)
    for (const issue of result.issues) {
      expect(issue.severity).toBe('warning')
      expect(issue.code).toBe('stripped-service-shimmed')
      expectEnglishOnly(issue.message)
    }
  })

  it('marks SuperAgent bundles as adapted with a mutual-exclusion warning against built-in orchestrator', () => {
    const result = evaluateCompatibility({
      name: 'dsh-superagent',
      engines: { dsh: '^0.2.2-rc.5' },
      requiredServices: ['agents', 'sessions', 'tools', 'settings', 'subagents'],
      isSuperAgentBundle: true,
    })

    expect(result.level).toBe('adapted')
    expect(result.compatible).toBe(true)
    expect(result.shimsRequired).toEqual([])
    expect(result.issues).toHaveLength(1)
    expect(result.issues[0]?.code).toBe('superagent-mutual-exclusion')
    expect(result.issues[0]?.severity).toBe('warning')
    expect(result.issues[0]?.message).toContain('mutually exclusive')
    expectEnglishOnly(result.issues[0]?.message ?? '')
  })

  it('rejects engines.dsh >= 0.3.0 as incompatible and throws 422 in assertCompatible', () => {
    const candidate = {
      name: 'future-dsh-plugin',
      engines: { dsh: '>=0.3.0' },
      requiredServices: ['tools'],
    }
    const result = evaluateCompatibility(candidate)

    expect(result.level).toBe('incompatible')
    expect(result.compatible).toBe(false)
    expect(result.issues.map((i) => i.code)).toContain('engines-dsh-incompatible')
    expectEnglishOnly(result.issues[0]?.message ?? '')

    let thrown: unknown
    try {
      assertCompatible(candidate)
    } catch (err) {
      thrown = err
    }
    expect(thrown).toBeInstanceOf(ApiError)
    const apiErr = thrown as ApiError
    expect(apiErr.code).toBe('compat-preflight-failed')
    expect(apiErr.status).toBe(422)
    expect(apiErr.message).toBe('Plugin compatibility preflight failed')
    expect(apiErr.details?.issues).toEqual(result.issues)
  })

  it('rejects malformed or workspace engines.dsh ranges', () => {
    const result = evaluateCompatibility({
      name: 'bad-engine-plugin',
      engines: { dsh: 'workspace:^' },
    })
    expect(result.level).toBe('incompatible')
    expect(result.compatible).toBe(false)
    expect(result.issues[0]?.code).toBe('engines-dsh-invalid')
    expectEnglishOnly(result.issues[0]?.message ?? '')
  })

  it('rejects reserved APIs (appendPluginRecord and experimental/*)', () => {
    const result = evaluateCompatibility({
      name: 'reserved-api-plugin',
      usesReservedApis: ['appendPluginRecord', 'experimental/session-format-hook'],
    })

    expect(result.level).toBe('incompatible')
    expect(result.compatible).toBe(false)
    expect(result.issues).toHaveLength(2)
    expect(result.issues.every((i) => i.code === 'reserved-api' && i.severity === 'error')).toBe(true)
    for (const issue of result.issues) {
      expectEnglishOnly(issue.message)
    }
  })

  it('rejects dsh-client-ui-primitives via flag or clientExternals', () => {
    const viaFlag = evaluateCompatibility({
      name: 'ui-plugin-flag',
      requiresClientUiPrimitives: true,
    })
    expect(viaFlag.level).toBe('incompatible')
    expect(viaFlag.compatible).toBe(false)
    expect(viaFlag.issues[0]?.code).toBe('banned-client-primitive')
    expectEnglishOnly(viaFlag.issues[0]?.message ?? '')

    const viaExternals = evaluateCompatibility({
      name: 'ui-plugin-externals',
      clientExternals: ['react', BANNED_CLIENT_UI_PRIMITIVES],
    })
    expect(viaExternals.level).toBe('incompatible')
    expect(viaExternals.compatible).toBe(false)
    expect(viaExternals.issues[0]?.code).toBe('banned-client-primitive')
  })

  it('rejects missing services and stripped deepseekMarketplace service', () => {
    const missing = evaluateCompatibility({
      name: 'missing-svc-plugin',
      requiredServices: ['tools', 'quantumEntangler'],
    })
    expect(missing.level).toBe('incompatible')
    expect(missing.compatible).toBe(false)
    expect(missing.issues[0]?.code).toBe('missing-service')
    expectEnglishOnly(missing.issues[0]?.message ?? '')

    const marketplace = evaluateCompatibility({
      name: 'official-marketplace-plugin',
      requiredServices: ['deepseekMarketplace'],
    })
    expect(marketplace.level).toBe('incompatible')
    expect(marketplace.compatible).toBe(false)
    expect(marketplace.issues[0]?.code).toBe('stripped-service-incompatible')
    expectEnglishOnly(marketplace.issues[0]?.message ?? '')
  })
})

describe('@tzs/compat explicit degraded shims', () => {
  it('LocalCredentialsShim stores credentials locally with degraded: false and no remote endpoint', async () => {
    const fixedNow = () => new Date('2026-11-26T12:00:00.000Z')
    const shim = new LocalCredentialsShim({ now: fixedNow })

    expect(shim.service).toBe('deepseekAccount')
    expect(shim.degraded).toBe(false)
    expect(shim.source).toBe('local-credentials')
    expect(shim.remoteEndpoint).toBeNull()

    const desc = shim.describe()
    expect(desc.degraded).toBe(false)
    expect(desc.source).toBe('local-credentials')
    expect(desc.remoteEndpoint).toBeNull()
    expectEnglishOnly(desc.reason)

    expect(await shim.getAccountStatus()).toEqual({
      authenticated: false,
      degraded: false,
      source: 'local-credentials',
      remoteEndpoint: null,
      providerCount: 0,
    })

    await shim.setCredential('openai', 'sk-local-secret-value', 'Personal key')
    expect(await shim.hasCredential('openai')).toBe(true)
    expect(await shim.listProviders()).toEqual(['openai'])

    const record = await shim.getCredential('openai')
    expect(record).toEqual({
      providerId: 'openai',
      secret: 'sk-local-secret-value',
      label: 'Personal key',
      updatedAt: '2026-11-26T12:00:00.000Z',
    })

    const status = await shim.getAccountStatus()
    expect(status).toEqual({
      authenticated: true,
      degraded: false,
      source: 'local-credentials',
      remoteEndpoint: null,
      providerCount: 1,
    })
    // Ensure status never leaks secret material
    expect(JSON.stringify(status)).not.toContain('sk-local-secret-value')

    await expect(shim.setCredential('', 'secret')).rejects.toMatchObject({
      code: 'invalid-params',
      status: 400,
    })
    await expect(shim.setCredential('openai', '   ')).rejects.toMatchObject({
      code: 'invalid-params',
      status: 400,
    })

    expect(await shim.deleteCredential('openai')).toBe(true)
    expect(await shim.getCredential('openai')).toBeNull()
  })

  it('MarketplaceShim explicitly reports unavailable and throws 422 instead of faking success', () => {
    const shim = new MarketplaceShim()

    expect(shim.service).toBe('deepseekMarketplace')
    expect(shim.degraded).toBe(true)
    expect(shim.remoteEndpoint).toBeNull()

    const status = shim.checkAvailability()
    expect(status).toEqual({
      available: false,
      code: 'unavailable',
      reason: MARKETPLACE_STRIPPED_REASON,
      degraded: true,
      remoteEndpoint: null,
    })
    expect(status.reason).toBe(
      'DeepSeek official marketplace is stripped in Tzs; configure a Tzs index instead',
    )
    expectEnglishOnly(status.reason)

    for (const action of [
      () => shim.search('todo'),
      () => shim.resolvePackage('@deepseek/plugin-foo'),
      () => shim.fetchIndex(),
    ]) {
      let caught: unknown
      try {
        action()
      } catch (err) {
        caught = err
      }
      expect(caught).toBeInstanceOf(ApiError)
      const apiErr = caught as ApiError
      expect(apiErr.code).toBe('compat-preflight-failed')
      expect(apiErr.status).toBe(422)
      expect(apiErr.message).toBe(MARKETPLACE_STRIPPED_REASON)
    }
  })

  it('LocalTelemetryShim is disabled by default, local-only when enabled, and always remoteEndpoint: null', () => {
    const sinkEvents: LocalTelemetryEvent[] = []
    const shim = new LocalTelemetryShim({
      sink: (ev) => sinkEvents.push(ev),
      now: () => new Date('2026-11-26T12:30:00.000Z'),
    })

    expect(shim.service).toBe('productTelemetryOtel')
    expect(shim.degraded).toBe(true)
    expect(shim.remoteEndpoint).toBeNull()
    expect(shim.isEnabled()).toBe(false)

    // Disabled by default: does not record or fake upload
    const dropped = shim.record('app.boot', { coldStart: true })
    expect(dropped.recorded).toBe(false)
    expect(dropped.degraded).toBe(true)
    expect(dropped.remoteEndpoint).toBeNull()
    expectEnglishOnly(dropped.reason ?? '')
    expect(shim.getEvents()).toEqual([])
    expect(sinkEvents).toEqual([])

    // When enabled: local buffer + local sink only, still remoteEndpoint: null
    shim.setEnabled(true)
    expect(shim.isEnabled()).toBe(true)
    const captured = shim.record('plugin.loaded', { count: 3 })
    expect(captured).toEqual({
      recorded: true,
      degraded: true,
      remoteEndpoint: null,
    })
    expect(shim.getEvents()).toEqual([
      {
        name: 'plugin.loaded',
        at: '2026-11-26T12:30:00.000Z',
        attributes: { count: 3 },
      },
    ])
    expect(sinkEvents).toHaveLength(1)

    const flushed = shim.flush()
    expect(flushed).toEqual({ cleared: 1, remoteEndpoint: null })
    expect(shim.getEvents()).toEqual([])
  })

  it('createStrippedServiceShims constructs all three stripped-service shims with no remote endpoints', () => {
    const shims = createStrippedServiceShims()
    expect(shims.deepseekAccount.remoteEndpoint).toBeNull()
    expect(shims.deepseekMarketplace.remoteEndpoint).toBeNull()
    expect(shims.productTelemetryOtel.remoteEndpoint).toBeNull()
    expect(shims.productTelemetryOtel.isEnabled()).toBe(false)
  })
})

describe('@tzs/compat plugin permissions and runtime guard', () => {
  it('validates PluginPermissionsSchema and rejects unknown fields or invalid sensitive services', () => {
    const parsed = PluginPermissionsSchema.parse({
      fs: { read: ['/workspace'], write: ['/workspace/out'] },
      net: { allowDomains: ['api.github.com', '*.example.org'] },
      subprocess: true,
      sensitiveServices: ['credentials', 'shell'],
    })
    expect(parsed.subprocess).toBe(true)

    expect(() => parsePluginPermissions({ unknownKey: true })).toThrow(ApiError)
    expect(() => parsePluginPermissions({ sensitiveServices: ['invalidService'] })).toThrow(ApiError)
    expect(parsePluginPermissions(undefined)).toBeUndefined()
  })

  it('computes requiresInstallApproval according to sensitive capability rules', () => {
    expect(requiresInstallApproval(undefined)).toBe(false)
    expect(requiresInstallApproval({})).toBe(false)
    expect(requiresInstallApproval({ fs: { read: ['/workspace'] }, subprocess: false })).toBe(false)
    expect(requiresInstallApproval({ fs: { write: [] }, net: { allowDomains: [] }, sensitiveServices: [] })).toBe(false)

    expect(requiresInstallApproval({ subprocess: true })).toBe(true)
    expect(requiresInstallApproval({ fs: { write: ['/workspace/tmp'] } })).toBe(true)
    expect(requiresInstallApproval({ net: { allowDomains: ['api.github.com'] } })).toBe(true)
    expect(requiresInstallApproval({ sensitiveServices: ['credentials'] })).toBe(true)
    expect(requiresInstallApproval({ sensitiveServices: ['approval'] })).toBe(true)
    expect(requiresInstallApproval({ sensitiveServices: ['shell'] })).toBe(true)
    expect(requiresInstallApproval({ sensitiveServices: ['sandbox'] })).toBe(true)
  })

  it('enforces filesystem containment and blocks path traversal and prefix confusion', () => {
    const declared = {
      fs: {
        read: ['/workspace/project', 'C:\\Users\\dev\\repo'],
        write: ['/workspace/project/out'],
      },
    }

    expect(checkPluginPermission(declared, { kind: 'fs', mode: 'read', path: '/workspace/project' })).toEqual({
      allowed: true,
    })
    expect(checkPluginPermission(declared, { kind: 'fs', mode: 'read', path: '/workspace/project/src/index.ts' })).toEqual({
      allowed: true,
    })
    expect(checkPluginPermission(declared, { kind: 'fs', mode: 'write', path: '/workspace/project/out/report.json' })).toEqual({
      allowed: true,
    })
    expect(checkPluginPermission(declared, { kind: 'fs', mode: 'read', path: 'C:\\Users\\dev\\repo\\README.md' })).toEqual({
      allowed: true,
    })

    // Traversal escapes
    const posixEscape = checkPluginPermission(declared, {
      kind: 'fs',
      mode: 'read',
      path: '/workspace/project/../secret.env',
    })
    expect(posixEscape.allowed).toBe(false)
    if (!posixEscape.allowed) expectEnglishOnly(posixEscape.reason)

    const mixedSlashEscape = checkPluginPermission(declared, {
      kind: 'fs',
      mode: 'read',
      path: '/workspace/project\\..\\..\\etc\\passwd',
    })
    expect(mixedSlashEscape.allowed).toBe(false)

    const prefixConfusion = checkPluginPermission(declared, {
      kind: 'fs',
      mode: 'read',
      path: '/workspace/project-other/file.txt',
    })
    expect(prefixConfusion.allowed).toBe(false)

    const winEscape = checkPluginPermission(declared, {
      kind: 'fs',
      mode: 'read',
      path: 'C:\\Users\\dev\\repo\\..\\..\\Windows\\System32\\cmd.exe',
    })
    expect(winEscape.allowed).toBe(false)

    // Write outside write root even if inside read root
    const writeDenied = checkPluginPermission(declared, {
      kind: 'fs',
      mode: 'write',
      path: '/workspace/project/src/index.ts',
    })
    expect(writeDenied.allowed).toBe(false)

    // Null byte rejected
    const nullByte = checkPluginPermission(declared, {
      kind: 'fs',
      mode: 'read',
      path: '/workspace/project/file.ts\0.png',
    })
    expect(nullByte.allowed).toBe(false)
  })

  it('enforces network domain allowlist, subprocess, and sensitive services guards', () => {
    const declared = {
      net: { allowDomains: ['api.github.com', '*.example.com'] },
      subprocess: false,
      sensitiveServices: ['approval'] as const,
    }

    expect(checkPluginPermission(declared, { kind: 'net', domain: 'api.github.com' })).toEqual({ allowed: true })
    expect(checkPluginPermission(declared, { kind: 'net', domain: 'API.GITHUB.COM.' })).toEqual({ allowed: true })
    expect(checkPluginPermission(declared, { kind: 'net', domain: 'hooks.example.com' })).toEqual({ allowed: true })
    expect(checkPluginPermission(declared, { kind: 'net', domain: 'a.b.example.com' })).toEqual({ allowed: true })

    // Apex and suffix spoof must not match *.example.com
    expect(checkPluginPermission(declared, { kind: 'net', domain: 'example.com' }).allowed).toBe(false)
    expect(checkPluginPermission(declared, { kind: 'net', domain: 'evilexample.com' }).allowed).toBe(false)
    expect(checkPluginPermission(declared, { kind: 'net', domain: 'evil.net' }).allowed).toBe(false)
    expect(checkPluginPermission(declared, { kind: 'net', domain: 'https://api.github.com/repos' }).allowed).toBe(false)

    // Subprocess denied
    const subDenied = checkPluginPermission(declared, { kind: 'subprocess', command: 'git status' })
    expect(subDenied.allowed).toBe(false)
    if (!subDenied.allowed) expectEnglishOnly(subDenied.reason)

    expect(checkPluginPermission({ subprocess: true }, { kind: 'subprocess', command: 'git' })).toEqual({
      allowed: true,
    })

    // Sensitive service guard
    expect(checkPluginPermission(declared, { kind: 'sensitiveService', service: 'approval' })).toEqual({
      allowed: true,
    })
    const credDenied = checkPluginPermission(declared, { kind: 'sensitiveService', service: 'credentials' })
    expect(credDenied.allowed).toBe(false)
    if (!credDenied.allowed) expectEnglishOnly(credDenied.reason)

    expect(() =>
      assertPluginPermission(declared, { kind: 'sensitiveService', service: 'shell' }),
    ).toThrow(PluginPermissionError)
  })
})

describe('@tzs/compat PluginInstaller (§8.10)', () => {
  function makeResolver(map: Record<string, ResolvedPluginPackage>): PackageManifestResolver {
    return {
      resolve(spec: string): ResolvedPluginPackage {
        const entry = map[spec]
        if (entry === undefined) {
          throw new ApiError('not-found', `Package "${spec}" not found in test resolver`)
        }
        return entry
      },
    }
  }

  it('rejects empty, shell-injection, traversal, and invalid specs with 400 invalid-params', async () => {
    const installer = new PluginInstaller({ resolver: makeResolver({}) })
    const badSpecs = [
      '',
      '   ',
      'plugin; rm -rf /',
      'plugin && echo pwn',
      'plugin|cat /etc/passwd',
      'plugin$(whoami)',
      'plugin`id`',
      '../local-escape',
      'file:///etc/passwd',
      'not a valid spec',
    ]

    for (const spec of badSpecs) {
      expect(() => validatePluginSpec(spec)).toThrow(ApiError)
      await expect(installer.install(spec)).rejects.toMatchObject({
        code: 'invalid-params',
        status: 400,
      })
    }

    // Valid specs pass validation
    expect(validatePluginSpec('@tzs/plugin-todo@1.2.3')).toBe('@tzs/plugin-todo@1.2.3')
    expect(validatePluginSpec('tool-todo')).toBe('tool-todo')
    expect(validatePluginSpec('https://github.com/example/tzs-plugin.git')).toBe(
      'https://github.com/example/tzs-plugin.git',
    )
    expect(validatePluginSpec('git+https://github.com/example/tzs-plugin.git#v1.0.0')).toBe(
      'git+https://github.com/example/tzs-plugin.git#v1.0.0',
    )
  })

  it('rejects incompatible plugins with 422 compat-preflight-failed carrying issues', async () => {
    const onInstall = vi.fn()
    const installer = new PluginInstaller({
      resolver: makeResolver({
        'future-plugin@2.0.0': {
          name: 'future-plugin',
          version: '2.0.0',
          manifest: {
            engines: { dsh: '>=0.3.0' },
            requiredServices: ['deepseekMarketplace'],
            usesReservedApis: ['appendPluginRecord'],
          },
        },
      }),
      onInstall,
    })

    let caught: unknown
    try {
      await installer.install('future-plugin@2.0.0')
    } catch (err) {
      caught = err
    }

    expect(caught).toBeInstanceOf(ApiError)
    const apiErr = caught as ApiError
    expect(apiErr.code).toBe('compat-preflight-failed')
    expect(apiErr.status).toBe(422)
    expect(Array.isArray(apiErr.details?.issues)).toBe(true)
    expect((apiErr.details?.issues as readonly unknown[]).length).toBe(3)
    expect(onInstall).not.toHaveBeenCalled()
  })

  it('gates sensitive permissions with pending-approval and transitions on approveInstall / rejectInstall', async () => {
    const onInstall = vi.fn()
    const installer = new PluginInstaller({
      resolver: makeResolver({
        'sensitive-shell-plugin@1.0.0': {
          name: 'sensitive-shell-plugin',
          version: '1.0.0',
          manifest: {
            engines: { dsh: '^0.2.0' },
            requiredServices: ['tools', 'shell'],
            permissions: {
              subprocess: true,
              sensitiveServices: ['shell'],
            },
          },
        },
      }),
      onInstall,
    })

    const first = await installer.install('sensitive-shell-plugin@1.0.0')
    expect(first.status).toBe('pending-approval')
    expect(first.installId).toMatch(/^[0-9a-f-]{36}$/)
    expect(onInstall).not.toHaveBeenCalled()

    // Idempotent retry while pending-approval returns exact same installId & status
    const retry = await installer.install('sensitive-shell-plugin@1.0.0')
    expect(retry).toEqual(first)

    // Approve transitions to installing and triggers onInstall
    const approved = await installer.approveInstall(first.installId)
    expect(approved.status).toBe('installing')
    expect(onInstall).toHaveBeenCalledTimes(1)
    expect(onInstall).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'sensitive-shell-plugin', version: '1.0.0' }),
      first.installId,
    )

    // Repeat install after approval still returns same installId (now status: installing)
    const afterApprove = await installer.install('sensitive-shell-plugin@1.0.0')
    expect(afterApprove).toEqual({ installId: first.installId, status: 'installing' })
    expect(onInstall).toHaveBeenCalledTimes(1)

    // Double approve fails with 409 conflict
    await expect(installer.approveInstall(first.installId)).rejects.toMatchObject({
      code: 'conflict',
      status: 409,
    })
  })

  it('supports rejectInstall on pending-approval records and allows clean resubmission', async () => {
    const installer = new PluginInstaller({
      resolver: makeResolver({
        'net-plugin@1.0.0': {
          name: 'net-plugin',
          version: '1.0.0',
          manifest: {
            engines: { dsh: '^0.2.0' },
            permissions: { net: { allowDomains: ['api.example.com'] } },
          },
        },
      }),
    })

    const pending = await installer.install('net-plugin@1.0.0')
    expect(pending.status).toBe('pending-approval')

    const rejected = installer.rejectInstall(pending.installId, 'User declined network access')
    expect(rejected.status).toBe('rejected')
    expect(rejected.rejectionReason).toBe('User declined network access')
    expect(installer.getInstall(pending.installId)?.status).toBe('rejected')

    // Rejecting again fails with 409 conflict
    expect(() => installer.rejectInstall(pending.installId)).toThrow(ApiError)

    // Resubmitting creates a fresh installId
    const second = await installer.install('net-plugin@1.0.0')
    expect(second.status).toBe('pending-approval')
    expect(second.installId).not.toBe(pending.installId)
  })

  it('installs safe plugins immediately with idempotency and rejects already-installed plugins with 409 conflict', async () => {
    const onInstall = vi.fn()
    const installer = new PluginInstaller({
      resolver: makeResolver({
        'safe-todo@1.0.0': {
          name: 'safe-todo',
          version: '1.0.0',
          manifest: {
            engines: { dsh: '^0.2.0' },
            requiredServices: ['tools'],
            permissions: { fs: { read: ['/workspace'] } },
          },
        },
        'safe-todo@1.1.0': {
          name: 'safe-todo',
          version: '1.1.0',
          manifest: {
            engines: { dsh: '^0.2.0' },
            requiredServices: ['tools'],
          },
        },
        'already-here@1.0.0': {
          name: 'already-here',
          version: '1.0.0',
          manifest: {
            engines: { dsh: '^0.2.0' },
          },
        },
      }),
      installedPlugins: ['already-here'],
      onInstall,
    })

    // Already installed -> 409 conflict
    await expect(installer.install('already-here@1.0.0')).rejects.toMatchObject({
      code: 'conflict',
      status: 409,
    })

    // Safe plugin -> immediate installing
    const res1 = await installer.install('safe-todo@1.0.0')
    expect(res1.status).toBe('installing')
    expect(onInstall).toHaveBeenCalledTimes(1)

    // Idempotent repeat of same (spec, version) returns same installId
    const res2 = await installer.install('safe-todo@1.0.0')
    expect(res2).toEqual(res1)
    expect(onInstall).toHaveBeenCalledTimes(1)

    // Different version of same in-progress plugin name -> 409 conflict
    await expect(installer.install('safe-todo@1.1.0')).rejects.toMatchObject({
      code: 'conflict',
      status: 409,
    })

    // Once marked installed, further installs reject with 409 conflict
    installer.markInstalled('safe-todo', res1.installId)
    expect(installer.getInstall(res1.installId)?.status).toBe('installed')
    await expect(installer.install('safe-todo@1.0.0')).rejects.toMatchObject({
      code: 'conflict',
      status: 409,
    })
  })

  it('exports createPluginInstallHandler structurally compatible with @tzs/api PluginInstallHandler', async () => {
    const installer = new PluginInstaller({
      resolver: makeResolver({
        'tool-time@0.1.0': {
          name: 'tool-time',
          version: '0.1.0',
          manifest: {
            engines: { dsh: '0.2.2-rc.5' },
            requiredServices: ['systemPrompt'],
          },
        },
      }),
    })

    // Compile-time structural compatibility check against @tzs/api PluginInstallHandler
    const handler: PluginInstallHandler = createPluginInstallHandler(installer)
    const response: PluginInstallResponse = await handler(
      { spec: 'tool-time@0.1.0' },
      { principal: 'root_user', traceId: 'trace-123' },
    )
    expect(response.status).toBe('installing')
    expect(response.installId).toMatch(/^[0-9a-f-]{36}$/)
  })
})
