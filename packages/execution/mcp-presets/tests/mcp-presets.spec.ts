import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LocalCredentialsShim } from '@tzs/compat'
import { HealthBoard } from '@tzs/core'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  CREDENTIAL_PLACEHOLDER_PATTERN,
  DEFAULT_MCP_CATALOG_PATH,
  McpClientManager,
  McpCredentialError,
  McpPresetUnavailableError,
  extractCredentialReferences,
  getMcpPreset,
  listMcpPresets,
  loadMcpPresetCatalog,
  resolveMcpServerConfig,
  type McpConnection,
  type McpPresetEntry,
  type McpTransportConnector,
  type ResolvedMcpServerConfig,
} from '../src/index.ts'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tzs-mcp-presets-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

describe('presets/mcp/catalog.json', () => {
  it('loads all 142 presets with valid schemas, credential references, and license audit entries', () => {
    const catalog = loadMcpPresetCatalog(DEFAULT_MCP_CATALOG_PATH)

    expect(catalog.schemaVersion).toBe(1)
    expect(catalog.presetCount).toBe(142)
    expect(catalog.presets).toHaveLength(142)
    expect(catalog.configuredCount + catalog.upstreamManagedCount).toBe(142)
    expect(catalog.configuredCount).toBe(134)
    expect(catalog.upstreamManagedCount).toBe(8)

    // Deterministic ASCII sort order by id.
    const ids = catalog.presets.map(preset => preset.id)
    const sortedIds = [...ids].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    expect(ids).toEqual(sortedIds)
    expect(new Set(ids).size).toBe(142)

    // Verify every preset has valid license audit and normalized credential placeholders.
    const rawEnvPlaceholder = /\$\{(?!credentials:)[A-Za-z_][A-Za-z0-9_]*(?:[^}]*)?\}/u
    for (const preset of catalog.presets) {
      expect(preset.license.licenseFile).toBe(true)
      expect(preset.license.spdx).toBe('MIT')
      expect(preset.license.serviceTosIndependent).toBe(true)
      expect(preset.license.summary.length).toBeGreaterThan(10)

      const serializedServers = JSON.stringify(preset.servers)
      expect(rawEnvPlaceholder.test(serializedServers)).toBe(false)

      if (preset.hasMcpConfig) {
        expect(preset.availability).toBe('configured')
        const serverConfigs = Object.values(preset.servers)
        expect(serverConfigs.length).toBeGreaterThan(0)
        const referenced = new Set<string>()
        for (const cfg of serverConfigs) {
          for (const key of extractCredentialReferences(cfg)) {
            referenced.add(key)
          }
        }
        expect(preset.requiredCredentials).toEqual([...referenced].sort())
      } else {
        expect(preset.availability).toBe('upstream-managed-no-endpoint')
        expect(Object.keys(preset.servers)).toHaveLength(0)
      }
    }

    // Spot-check representative presets across transport types and credential patterns.
    const github = getMcpPreset('github', catalog)
    expect(github).toBeDefined()
    expect(github?.requiredCredentials).toEqual(['GITHUB_PERSONAL_ACCESS_TOKEN'])
    expect(github?.servers['github']?.transport).toBe('http')
    expect(github?.servers['github']?.headers?.['Authorization']).toBe(
      'Bearer ${credentials:GITHUB_PERSONAL_ACCESS_TOKEN}',
    )

    const playwright = getMcpPreset('playwright', catalog)
    expect(playwright?.servers['playwright']?.transport).toBe('stdio')
    expect(playwright?.servers['playwright']?.command).toBe('npx')
    expect(playwright?.requiredCredentials).toEqual([])

    const xero = getMcpPreset('xero', catalog)
    expect(xero?.servers['xero']?.transport).toBe('stdio')
    expect(xero?.servers['xero']?.env).toEqual({
      XERO_CLIENT_ID: '${credentials:XERO_CLIENT_ID}',
      XERO_CLIENT_SECRET: '${credentials:XERO_CLIENT_SECRET}',
    })
    expect(xero?.requiredCredentials).toEqual(['XERO_CLIENT_ID', 'XERO_CLIENT_SECRET'])

    const databricks = getMcpPreset('databricks-genie', catalog)
    expect(databricks?.requiredCredentials).toEqual([
      'CLIENT_ID',
      'CLIENT_SECRET',
      'DATABRICKS_HOST',
    ])
    expect(databricks?.servers['databricks-genie']?.url).toContain(
      '${credentials:DATABRICKS_HOST}',
    )

    const businessCentral = getMcpPreset('business-central', catalog)
    expect(businessCentral?.hasMcpConfig).toBe(false)
    expect(businessCentral?.availability).toBe('upstream-managed-no-endpoint')
  })

  it('lists presets and returns undefined for unknown or blank ids', () => {
    const catalog = loadMcpPresetCatalog()
    const listed = listMcpPresets(catalog)
    expect(listed).toHaveLength(142)
    expect(getMcpPreset('nonexistent-mcp-preset', catalog)).toBeUndefined()
    expect(getMcpPreset('   ', catalog)).toBeUndefined()
  })

  it('rejects missing, malformed, or inconsistent catalog files with explicit English errors', () => {
    const dir = makeTempDir()
    expect(() => loadMcpPresetCatalog(join(dir, 'does-not-exist.json'))).toThrow(
      /Failed to read MCP preset catalog/u,
    )

    const badJsonPath = join(dir, 'bad.json')
    writeFileSync(badJsonPath, '{not json', 'utf8')
    expect(() => loadMcpPresetCatalog(badJsonPath)).toThrow(/Failed to parse MCP preset catalog/u)

    const mismatchPath = join(dir, 'mismatch.json')
    writeFileSync(
      mismatchPath,
      JSON.stringify({
        schemaVersion: 1,
        presetCount: 2,
        configuredCount: 0,
        upstreamManagedCount: 0,
        presets: [],
      }),
      'utf8',
    )
    expect(() => loadMcpPresetCatalog(mismatchPath)).toThrow(/count mismatch/u)
  })
})

describe('resolveMcpServerConfig', () => {
  it('injects HTTP header and stdio env credentials from LocalCredentialsShim', async () => {
    const catalog = loadMcpPresetCatalog()
    const github = getMcpPreset('github', catalog)
    const xero = getMcpPreset('xero', catalog)
    expect(github).toBeDefined()
    expect(xero).toBeDefined()

    const credentials = new LocalCredentialsShim()
    await credentials.setCredential('GITHUB_PERSONAL_ACCESS_TOKEN', 'pat_test_secret_value_123')
    await credentials.setCredential('XERO_CLIENT_ID', 'xero_client_id_abc')
    await credentials.setCredential('XERO_CLIENT_SECRET', 'xero_client_secret_xyz')

    const resolvedGithub = await resolveMcpServerConfig(github!, credentials)
    expect(resolvedGithub.presetId).toBe('github')
    expect(resolvedGithub.serverName).toBe('github')
    expect(resolvedGithub.transport).toBe('http')
    expect(resolvedGithub.url).toBe('https://api.githubcopilot.com/mcp/')
    expect(resolvedGithub.headers?.['Authorization']).toBe('Bearer pat_test_secret_value_123')
    expect(CREDENTIAL_PLACEHOLDER_PATTERN.test(JSON.stringify(resolvedGithub))).toBe(false)

    const resolvedXero = await resolveMcpServerConfig(xero!, credentials)
    expect(resolvedXero.transport).toBe('stdio')
    expect(resolvedXero.env).toEqual({
      XERO_CLIENT_ID: 'xero_client_id_abc',
      XERO_CLIENT_SECRET: 'xero_client_secret_xyz',
    })
  })

  it('supports preset-scoped credential keys and lookup callbacks for URL and auth fields', async () => {
    const catalog = loadMcpPresetCatalog()
    const databricks = getMcpPreset('databricks-genie', catalog)
    expect(databricks).toBeDefined()

    const credentials = new LocalCredentialsShim()
    await credentials.setCredential('databricks-genie:DATABRICKS_HOST', 'dbc-demo.cloud.databricks.com')
    await credentials.setCredential('databricks-genie:CLIENT_ID', 'db-client-01')
    await credentials.setCredential('databricks-genie:CLIENT_SECRET', 'db-secret-01')

    const resolved = await resolveMcpServerConfig(databricks!, credentials)
    expect(resolved.url).toBe(
      'https://dbc-demo.cloud.databricks.com/ai-gateway/mcp-services/system.ai.genie_one_mcp',
    )
    expect(resolved.auth).toEqual({
      CLIENT_ID: 'db-client-01',
      CLIENT_SECRET: 'db-secret-01',
      scopes: ['ai-gateway', 'offline_access'],
    })

    // Also verify function callback lookup.
    const github = getMcpPreset('github', catalog)!
    const viaCallback = await resolveMcpServerConfig(github, key =>
      key === 'GITHUB_PERSONAL_ACCESS_TOKEN' ? 'callback_secret_token' : undefined,
    )
    expect(viaCallback.headers?.['Authorization']).toBe('Bearer callback_secret_token')
  })

  it('throws McpCredentialError naming missing keys without leaking any resolved secrets', async () => {
    const catalog = loadMcpPresetCatalog()
    const xero = getMcpPreset('xero', catalog)!
    const presentSecret = 'super-sensitive-present-id-998877'

    const credentials = new LocalCredentialsShim()
    await credentials.setCredential('XERO_CLIENT_ID', presentSecret)
    // Intentionally omit XERO_CLIENT_SECRET.

    let caught: unknown
    try {
      await resolveMcpServerConfig(xero, credentials)
    } catch (error: unknown) {
      caught = error
    }

    expect(caught).toBeInstanceOf(McpCredentialError)
    const err = caught as McpCredentialError
    expect(err.presetId).toBe('xero')
    expect(err.missingCredentials).toEqual(['XERO_CLIENT_SECRET'])
    expect(err.message).toContain('XERO_CLIENT_SECRET')
    expect(err.message).not.toContain(presentSecret)
  })

  it('throws McpPresetUnavailableError for upstream-managed presets with no standalone server config', async () => {
    const catalog = loadMcpPresetCatalog()
    const businessCentral = getMcpPreset('business-central', catalog)!
    const credentials = new LocalCredentialsShim()

    await expect(resolveMcpServerConfig(businessCentral, credentials)).rejects.toBeInstanceOf(
      McpPresetUnavailableError,
    )
  })
})

describe('McpClientManager', () => {
  it('isolates single-server failures, records degraded HealthBoard entries with scrubbed details, and serves healthy servers', async () => {
    const catalog = loadMcpPresetCatalog()
    const ahrefs = getMcpPreset('ahrefs', catalog)!
    const github = getMcpPreset('github', catalog)!
    const brevo = getMcpPreset('brevo', catalog)!
    const businessCentral = getMcpPreset('business-central', catalog)!

    const leakedSecret = 'opaque-github-secret-token-774411'
    const credentials = new LocalCredentialsShim()
    await credentials.setCredential('GITHUB_PERSONAL_ACCESS_TOKEN', leakedSecret)
    // Intentionally omit BREVO_MCP_TOKEN to test credential failure isolation.

    const healthBoard = new HealthBoard({ now: () => Date.parse('2026-11-26T12:00:00.000Z') })
    const disconnectSpies: Record<string, ReturnType<typeof vi.fn<() => Promise<void>>>> = {}

    const connector: McpTransportConnector = {
      connect: async (serverName: string, _config: ResolvedMcpServerConfig): Promise<McpConnection> => {
        if (serverName === 'github') {
          // Simulate a misbehaving transport that echoes the resolved secret in its error.
          throw new Error(`HTTP 401 unauthorized using Bearer ${leakedSecret} (raw=${leakedSecret})`)
        }
        const disconnectSpy = vi.fn<() => Promise<void>>(async () => {})
        disconnectSpies[serverName] = disconnectSpy
        return {
          callTool: async (toolName, args) => ({
            serverName,
            toolName,
            args,
            ok: true,
          }),
          disconnect: disconnectSpy,
        }
      },
    }

    const manager = new McpClientManager({ connector, healthBoard })
    const result = await manager.connectAll([ahrefs, github, brevo, businessCentral], credentials)

    expect(result.total).toBe(4)
    expect(result.connected).toEqual(['ahrefs'])
    expect(result.failed).toHaveLength(3)

    // Healthy server is connected and serves tool calls normally.
    expect(manager.isConnected('ahrefs')).toBe(true)
    expect(manager.isConnected('github')).toBe(false)
    expect(manager.isConnected('brevo')).toBe(false)
    expect(manager.listConnectedServers()).toEqual(['ahrefs'])

    const toolOutput = await manager.callTool('ahrefs', 'get_backlinks', { domain: 'example.com' })
    expect(toolOutput).toEqual({
      serverName: 'ahrefs',
      toolName: 'get_backlinks',
      args: { domain: 'example.com' },
      ok: true,
    })

    // Failed server calls throw explicit English error.
    await expect(manager.callTool('github', 'list_issues', {})).rejects.toThrow(
      'MCP server "github" is not connected',
    )

    // HealthBoard records ok for healthy server and degraded for each failed server,
    // with ZERO secret leakage.
    expect(healthBoard.get('mcp:ahrefs')?.status).toBe('ok')

    const githubHealth = healthBoard.get('mcp:github')
    expect(githubHealth?.status).toBe('degraded')
    expect(githubHealth?.detail).toContain('Failed to connect MCP server "github"')
    expect(githubHealth?.detail).toContain('[REDACTED]')
    expect(githubHealth?.detail).not.toContain(leakedSecret)

    const brevoHealth = healthBoard.get('mcp:brevo')
    expect(brevoHealth?.status).toBe('degraded')
    expect(brevoHealth?.detail).toContain('BREVO_MCP_TOKEN')

    const bcHealth = healthBoard.get('mcp:business-central')
    expect(bcHealth?.status).toBe('degraded')
    expect(bcHealth?.detail).toContain('no standalone server configuration')

    expect(healthBoard.status()).toBe('degraded')

    // Clean teardown disconnects all open connections and leaves zero leaked references.
    await manager.disconnectAll()
    expect(disconnectSpies['ahrefs']).toHaveBeenCalledTimes(1)
    expect(manager.listConnectedServers()).toEqual([])
    expect(manager.isConnected('ahrefs')).toBe(false)
  })

  it('handles mid-session disconnects without affecting sibling servers and scrubs disconnect reasons', async () => {
    const catalog = loadMcpPresetCatalog()
    const github = getMcpPreset('github', catalog)!
    const playwright = getMcpPreset('playwright', catalog)!

    const secret = 'ghp_liveSecretTokenValue987654321'
    const credentials = new LocalCredentialsShim()
    await credentials.setCredential('GITHUB_PERSONAL_ACCESS_TOKEN', secret)

    const healthBoard = new HealthBoard()
    const disconnectListeners = new Map<string, (reason?: string) => void>()
    const unsubSpies = new Map<string, ReturnType<typeof vi.fn<() => void>>>()
    const closeSpies = new Map<string, ReturnType<typeof vi.fn<() => Promise<void>>>>()

    const connector: McpTransportConnector = {
      connect: async serverName => {
        const unsub = vi.fn<() => void>()
        const close = vi.fn<() => Promise<void>>(async () => {})
        unsubSpies.set(serverName, unsub)
        closeSpies.set(serverName, close)
        return {
          callTool: async (toolName, args) => ({ serverName, toolName, args }),
          disconnect: close,
          onDisconnect: listener => {
            disconnectListeners.set(serverName, listener)
            return unsub
          },
        }
      },
    }

    const manager = new McpClientManager(connector, healthBoard)
    const batch = await manager.connectAll([github, playwright], credentials)
    expect(batch.connected).toEqual(['github', 'playwright'])
    expect(healthBoard.status()).toBe('ok')

    // Simulate unexpected drop on github carrying a leaked secret in its reason string.
    disconnectListeners.get('github')?.(`socket closed while sending ${secret}`)

    expect(manager.isConnected('github')).toBe(false)
    expect(manager.isConnected('playwright')).toBe(true)
    const githubHealth = healthBoard.get('mcp:github')
    expect(githubHealth?.status).toBe('degraded')
    expect(githubHealth?.detail).not.toContain(secret)
    expect(githubHealth?.detail).toContain('[REDACTED]')

    // Sibling server continues serving tool calls normally.
    await expect(manager.callTool('playwright', 'navigate', { url: 'https://example.com' })).resolves.toEqual({
      serverName: 'playwright',
      toolName: 'navigate',
      args: { url: 'https://example.com' },
    })

    await manager.disconnectAll()
    expect(closeSpies.get('playwright')).toHaveBeenCalledTimes(1)
    expect(unsubSpies.get('playwright')).toHaveBeenCalledTimes(1)
    expect(manager.listConnectedServers()).toEqual([])
  })

  it('completes disconnectAll cleanly even when one server disconnect throws', async () => {
    const presetA: McpPresetEntry = {
      id: 'alpha',
      displayName: 'Alpha',
      description: 'Alpha test preset.',
      version: '1.0.0',
      category: 'integrations',
      tags: ['mcp'],
      hasMcpConfig: true,
      availability: 'configured',
      servers: { alpha: { transport: 'http', url: 'https://alpha.example.com/mcp' } },
      requiredCredentials: [],
      license: {
        spdx: 'MIT',
        summary: 'MIT License.',
        licenseFile: true,
        serviceTosIndependent: true,
      },
      sourcePath: 'third_party/alpha',
    }
    const presetB: McpPresetEntry = {
      ...presetA,
      id: 'beta',
      displayName: 'Beta',
      servers: { beta: { transport: 'http', url: 'https://beta.example.com/mcp' } },
      sourcePath: 'third_party/beta',
    }

    const healthBoard = new HealthBoard()
    const betaDisconnect = vi.fn<() => Promise<void>>(async () => {})
    const connector: McpTransportConnector = {
      connect: async serverName => ({
        callTool: async () => 'ok',
        disconnect:
          serverName === 'alpha'
            ? async () => {
                throw new Error('transport close timeout')
              }
            : betaDisconnect,
      }),
    }

    const manager = new McpClientManager({ connector, healthBoard })
    await manager.connectAll([presetA, presetB], new LocalCredentialsShim())
    expect(manager.listConnectedServers()).toEqual(['alpha', 'beta'])

    await expect(manager.disconnectAll()).resolves.toBeUndefined()
    expect(betaDisconnect).toHaveBeenCalledTimes(1)
    expect(manager.listConnectedServers()).toEqual([])
    expect(healthBoard.get('mcp:alpha')?.status).toBe('degraded')
    expect(healthBoard.get('mcp:alpha')?.detail).toContain('transport close timeout')
  })
})
