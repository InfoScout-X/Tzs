/**
 * MCP preset catalog loader and local credential resolver (`00-specification.md` §2.1 #11, §5.1;
 * `16-plugins-main-analysis.md` §2.6 & §4).
 *
 * Loads and validates `presets/mcp/catalog.json`, exposes deterministic preset lookup helpers,
 * and resolves `${credentials:<NAME>}` placeholders through {@link LocalCredentialsShim} or a
 * caller-supplied lookup callback without ever leaking secret values into error messages.
 * @module @tzs/mcp-presets/catalog
 */

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { LocalCredentialRecord, LocalCredentialsShim } from '@tzs/compat'
import { z } from 'zod'

/** Default repository path to the generated MCP preset catalog (`presets/mcp/catalog.json`). */
export const DEFAULT_MCP_CATALOG_PATH = resolve(
  import.meta.dirname,
  '..',
  '..',
  '..',
  '..',
  'presets',
  'mcp',
  'catalog.json',
)

/** Matches Tzs credential references of the form `${credentials:<NAME>}`. */
export const CREDENTIAL_PLACEHOLDER_PATTERN = /\$\{credentials:([A-Za-z_][A-Za-z0-9_]*)\}/gu

/** Supported MCP transport protocols. */
export type McpTransportKind = 'http' | 'stdio' | 'sse'

/** Preset availability classification. */
export type McpPresetAvailability = 'configured' | 'upstream-managed-no-endpoint'

/** Per-preset license audit record (`16 §4`). */
export interface McpLicenseAudit {
  /** Normalized SPDX identifier or `Custom/See-Upstream`. */
  readonly spdx: string
  /** Concise English summary of license obligations and SaaS ToS boundary. */
  readonly summary: string
  /** Whether an upstream `LICENSE` file was present and verified. */
  readonly licenseFile: boolean
  /** Copyright notice line extracted from the upstream `LICENSE` file, when present. */
  readonly copyrightHolder?: string
  /** Vendor SaaS Terms of Service are independent of preset definition licensing. */
  readonly serviceTosIndependent: true
}

/** Normalized MCP server configuration stored in the preset catalog. */
export interface McpServerConfig {
  readonly transport: McpTransportKind
  readonly url?: string
  readonly headers?: Readonly<Record<string, string>>
  readonly command?: string
  readonly args?: readonly string[]
  readonly env?: Readonly<Record<string, string>>
  readonly auth?: Readonly<Record<string, string | readonly string[]>>
  readonly placement?: string
}

/** Single preset entry in `presets/mcp/catalog.json`. */
export interface McpPresetEntry {
  readonly id: string
  readonly displayName: string
  readonly description: string
  readonly version: string
  readonly category: string
  readonly tags: readonly string[]
  readonly homepage?: string
  readonly hasMcpConfig: boolean
  readonly availability: McpPresetAvailability
  readonly servers: Readonly<Record<string, McpServerConfig>>
  readonly requiredCredentials: readonly string[]
  readonly license: McpLicenseAudit
  readonly sourcePath: string
}

/** Top-level MCP preset catalog document. */
export interface McpPresetCatalog {
  readonly schemaVersion: 1
  readonly presetCount: number
  readonly configuredCount: number
  readonly upstreamManagedCount: number
  readonly presets: readonly McpPresetEntry[]
}

/** Concrete server configuration produced by {@link resolveMcpServerConfig}. */
export interface ResolvedMcpServerConfig extends McpServerConfig {
  /** Preset identifier this configuration was resolved from. */
  readonly presetId: string
  /** Server name key inside the preset's `servers` map. */
  readonly serverName: string
}

/** Callback that resolves a Tzs credential key to its secret value. */
export type McpCredentialLookupFn = (
  credentialKey: string,
) => string | null | undefined | Promise<string | null | undefined>

/** Structural subset of {@link LocalCredentialsShim} accepted by credential resolvers. */
export interface McpCredentialProvider {
  getCredential(
    providerId: string,
  ):
    | Promise<Pick<LocalCredentialRecord, 'secret'> | null>
    | Pick<LocalCredentialRecord, 'secret'>
    | null
}

/** Supported credential sources for resolving `${credentials:<NAME>}` placeholders. */
export type McpCredentialLookup =
  | McpCredentialLookupFn
  | McpCredentialProvider
  | LocalCredentialsShim

/** Zod schema validating a single {@link McpLicenseAudit} object. */
export const McpLicenseAuditSchema = z.object({
  spdx: z.string().min(1),
  summary: z.string().min(1),
  licenseFile: z.boolean(),
  copyrightHolder: z.string().min(1).optional(),
  serviceTosIndependent: z.literal(true),
})

/** Zod schema validating a single {@link McpServerConfig} object. */
export const McpServerConfigSchema = z.object({
  transport: z.enum(['http', 'stdio', 'sse']),
  url: z.string().min(1).optional(),
  headers: z.record(z.string(), z.string()).optional(),
  command: z.string().min(1).optional(),
  args: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(),
  auth: z.record(z.string(), z.union([z.string(), z.array(z.string())])).optional(),
  placement: z.string().min(1).optional(),
})

/** Zod schema validating a single {@link McpPresetEntry} object. */
export const McpPresetEntrySchema = z.object({
  id: z.string().min(1),
  displayName: z.string().min(1),
  description: z.string().min(1),
  version: z.string().min(1),
  category: z.string().min(1),
  tags: z.array(z.string()),
  homepage: z.string().min(1).optional(),
  hasMcpConfig: z.boolean(),
  availability: z.enum(['configured', 'upstream-managed-no-endpoint']),
  servers: z.record(z.string(), McpServerConfigSchema),
  requiredCredentials: z.array(z.string().min(1)),
  license: McpLicenseAuditSchema,
  sourcePath: z.string().min(1),
})

/** Zod schema validating the top-level {@link McpPresetCatalog} document. */
export const McpPresetCatalogSchema = z.object({
  schemaVersion: z.literal(1),
  presetCount: z.number().int().nonnegative(),
  configuredCount: z.number().int().nonnegative(),
  upstreamManagedCount: z.number().int().nonnegative(),
  presets: z.array(McpPresetEntrySchema),
})

/**
 * Error thrown when one or more `${credentials:<NAME>}` placeholders cannot be resolved.
 *
 * Names only the missing credential keys and never embeds any secret values.
 */
export class McpCredentialError extends Error {
  readonly code = 'mcp-credential-missing' as const
  readonly presetId: string
  readonly missingCredentials: readonly string[]

  /**
   * @param presetId - Identifier of the preset whose credentials could not be resolved.
   * @param missingCredentials - Sorted list of missing credential key names.
   */
  constructor(presetId: string, missingCredentials: readonly string[]) {
    const keys = [...new Set(missingCredentials)].sort()
    super(`Missing required credential(s) for MCP preset "${presetId}": ${keys.join(', ')}`)
    this.name = 'McpCredentialError'
    this.presetId = presetId
    this.missingCredentials = keys
  }
}

/**
 * Error thrown when a preset has no standalone MCP server configuration to resolve.
 */
export class McpPresetUnavailableError extends Error {
  readonly code = 'mcp-preset-unavailable' as const
  readonly presetId: string

  /**
   * @param presetId - Identifier of the unavailable preset.
   * @param detail - Optional English reason explaining why no server config exists.
   */
  constructor(presetId: string, detail?: string) {
    super(
      detail ??
        `MCP preset "${presetId}" has no standalone server configuration (upstream-managed endpoint only)`,
    )
    this.name = 'McpPresetUnavailableError'
    this.presetId = presetId
  }
}

function normalizeServerConfig(raw: z.infer<typeof McpServerConfigSchema>): McpServerConfig {
  return {
    transport: raw.transport,
    ...(raw.url === undefined ? {} : { url: raw.url }),
    ...(raw.headers === undefined ? {} : { headers: raw.headers }),
    ...(raw.command === undefined ? {} : { command: raw.command }),
    ...(raw.args === undefined ? {} : { args: raw.args }),
    ...(raw.env === undefined ? {} : { env: raw.env }),
    ...(raw.auth === undefined ? {} : { auth: raw.auth }),
    ...(raw.placement === undefined ? {} : { placement: raw.placement }),
  }
}

function normalizePresetEntry(raw: z.infer<typeof McpPresetEntrySchema>): McpPresetEntry {
  const servers: Record<string, McpServerConfig> = {}
  for (const [name, config] of Object.entries(raw.servers)) {
    servers[name] = normalizeServerConfig(config)
  }
  const license: McpLicenseAudit = {
    spdx: raw.license.spdx,
    summary: raw.license.summary,
    licenseFile: raw.license.licenseFile,
    ...(raw.license.copyrightHolder === undefined
      ? {}
      : { copyrightHolder: raw.license.copyrightHolder }),
    serviceTosIndependent: true,
  }
  return {
    id: raw.id,
    displayName: raw.displayName,
    description: raw.description,
    version: raw.version,
    category: raw.category,
    tags: raw.tags,
    ...(raw.homepage === undefined ? {} : { homepage: raw.homepage }),
    hasMcpConfig: raw.hasMcpConfig,
    availability: raw.availability,
    servers,
    requiredCredentials: raw.requiredCredentials,
    license,
    sourcePath: raw.sourcePath,
  }
}

/**
 * Load and validate the MCP preset catalog JSON file.
 * @param catalogPath - Optional path to a catalog JSON file; defaults to `presets/mcp/catalog.json`.
 * @returns Validated {@link McpPresetCatalog}.
 * @throws Error when the catalog file cannot be read, contains invalid JSON, or fails validation.
 */
export function loadMcpPresetCatalog(
  catalogPath: string = DEFAULT_MCP_CATALOG_PATH,
): McpPresetCatalog {
  let rawText: string
  try {
    rawText = readFileSync(catalogPath, 'utf8')
  } catch (error: unknown) {
    const reason = error instanceof Error ? error.message : String(error)
    throw new Error(`Failed to read MCP preset catalog at "${catalogPath}": ${reason}`)
  }

  let parsedJson: unknown
  try {
    parsedJson = JSON.parse(rawText)
  } catch (error: unknown) {
    const reason = error instanceof Error ? error.message : String(error)
    throw new Error(`Failed to parse MCP preset catalog JSON at "${catalogPath}": ${reason}`)
  }

  const parsed = McpPresetCatalogSchema.safeParse(parsedJson)
  if (!parsed.success) {
    const summary = parsed.error.issues
      .slice(0, 5)
      .map(issue => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('; ')
    throw new Error(`Invalid MCP preset catalog schema at "${catalogPath}": ${summary}`)
  }

  const data = parsed.data
  if (data.presetCount !== data.presets.length) {
    throw new Error(
      `MCP preset catalog count mismatch: declared presetCount=${data.presetCount}, found ${data.presets.length} presets`,
    )
  }

  const seenIds = new Set<string>()
  const presets: McpPresetEntry[] = []
  for (const rawPreset of data.presets) {
    if (seenIds.has(rawPreset.id)) {
      throw new Error(`Duplicate MCP preset identifier in catalog: "${rawPreset.id}"`)
    }
    seenIds.add(rawPreset.id)
    presets.push(normalizePresetEntry(rawPreset))
  }

  return {
    schemaVersion: 1,
    presetCount: data.presetCount,
    configuredCount: data.configuredCount,
    upstreamManagedCount: data.upstreamManagedCount,
    presets,
  }
}

/**
 * List all MCP presets from a preloaded catalog or the default repository catalog.
 * @param catalog - Optional preloaded {@link McpPresetCatalog}.
 * @returns Fresh shallow copy of all presets in catalog order.
 */
export function listMcpPresets(catalog?: McpPresetCatalog): readonly McpPresetEntry[] {
  const source = catalog ?? loadMcpPresetCatalog()
  return [...source.presets]
}

/**
 * Look up a single MCP preset by its stable identifier.
 * @param id - Preset identifier (for example `github`, `playwright`, `xero`).
 * @param catalog - Optional preloaded {@link McpPresetCatalog}.
 * @returns The matching {@link McpPresetEntry}, or `undefined` if not found.
 */
export function getMcpPreset(id: string, catalog?: McpPresetCatalog): McpPresetEntry | undefined {
  const trimmed = id.trim()
  if (trimmed === '') return undefined
  const source = catalog ?? loadMcpPresetCatalog()
  return source.presets.find(preset => preset.id === trimmed)
}

function collectPlaceholdersFromString(value: string, out: Set<string>): void {
  for (const match of value.matchAll(CREDENTIAL_PLACEHOLDER_PATTERN)) {
    const key = match[1]
    if (key !== undefined) out.add(key)
  }
}

/**
 * Extract all sorted, unique `${credentials:<NAME>}` keys referenced by an MCP server config.
 * @param config - MCP server configuration to inspect.
 * @returns Sorted credential key names.
 */
export function extractCredentialReferences(config: McpServerConfig): string[] {
  const keys = new Set<string>()
  if (config.url !== undefined) collectPlaceholdersFromString(config.url, keys)
  if (config.command !== undefined) collectPlaceholdersFromString(config.command, keys)
  if (config.args !== undefined) {
    for (const arg of config.args) collectPlaceholdersFromString(arg, keys)
  }
  if (config.headers !== undefined) {
    for (const value of Object.values(config.headers)) {
      collectPlaceholdersFromString(value, keys)
    }
  }
  if (config.env !== undefined) {
    for (const value of Object.values(config.env)) {
      collectPlaceholdersFromString(value, keys)
    }
  }
  if (config.auth !== undefined) {
    for (const value of Object.values(config.auth)) {
      if (typeof value === 'string') {
        collectPlaceholdersFromString(value, keys)
      } else {
        for (const item of value) collectPlaceholdersFromString(item, keys)
      }
    }
  }
  return [...keys].sort()
}

/**
 * Resolve a single credential key through either a lookup callback or a {@link LocalCredentialsShim}.
 * @param credentialsLookup - Credential lookup callback or `LocalCredentialsShim`.
 * @param key - Credential identifier to look up.
 * @returns Non-empty secret string, or `undefined` when missing.
 */
export async function lookupCredentialSecret(
  credentialsLookup: McpCredentialLookup,
  key: string,
): Promise<string | undefined> {
  if (typeof credentialsLookup === 'function') {
    const value = await credentialsLookup(key)
    return typeof value === 'string' && value.trim() !== '' ? value : undefined
  }
  const record = await credentialsLookup.getCredential(key)
  if (record === null || record.secret.trim() === '') return undefined
  return record.secret
}

function substituteString(value: string, secrets: ReadonlyMap<string, string>): string {
  return value.replace(CREDENTIAL_PLACEHOLDER_PATTERN, (fullMatch, key: string) => {
    const resolved = secrets.get(key)
    return resolved ?? fullMatch
  })
}

function selectServer(
  preset: McpPresetEntry,
  serverName?: string,
): { readonly name: string; readonly config: McpServerConfig } {
  const serverEntries = Object.entries(preset.servers)
  if (!preset.hasMcpConfig || serverEntries.length === 0) {
    throw new McpPresetUnavailableError(preset.id)
  }
  if (serverName !== undefined) {
    const trimmed = serverName.trim()
    const explicit = preset.servers[trimmed]
    if (explicit === undefined) {
      throw new McpPresetUnavailableError(
        preset.id,
        `MCP preset "${preset.id}" does not define server "${trimmed}"`,
      )
    }
    return { name: trimmed, config: explicit }
  }
  const byPresetId = preset.servers[preset.id]
  if (byPresetId !== undefined) {
    return { name: preset.id, config: byPresetId }
  }
  const sortedNames = Object.keys(preset.servers).sort()
  const firstName = sortedNames[0]
  if (firstName === undefined) {
    throw new McpPresetUnavailableError(preset.id)
  }
  const firstConfig = preset.servers[firstName]
  if (firstConfig === undefined) {
    throw new McpPresetUnavailableError(preset.id)
  }
  return { name: firstName, config: firstConfig }
}

/**
 * Resolve every `${credentials:<NAME>}` placeholder in an MCP preset's server configuration
 * using {@link LocalCredentialsShim} or a lookup callback.
 *
 * Looks up each key directly first, then falls back to `<preset.id>:<NAME>` so presets sharing
 * generic names such as `CLIENT_ID` can be disambiguated cleanly in local storage.
 * Throws {@link McpCredentialError} naming only the missing credential key(s) — never leaks
 * resolved or partial secret values.
 *
 * @param preset - MCP preset entry to resolve.
 * @param credentialsLookup - {@link LocalCredentialsShim} instance or lookup callback.
 * @param serverName - Optional server name when a preset declares multiple servers.
 * @returns Concrete {@link ResolvedMcpServerConfig} ready for a transport connector.
 * @throws {McpPresetUnavailableError} When the preset defines no standalone server config.
 * @throws {McpCredentialError} When one or more required credentials are missing.
 */
export async function resolveMcpServerConfig(
  preset: McpPresetEntry,
  credentialsLookup: McpCredentialLookup,
  serverName?: string,
): Promise<ResolvedMcpServerConfig> {
  const { name, config } = selectServer(preset, serverName)
  const requiredKeys = extractCredentialReferences(config)
  const secrets = new Map<string, string>()
  const missing: string[] = []

  for (const key of requiredKeys) {
    let secret = await lookupCredentialSecret(credentialsLookup, key)
    if (secret === undefined) {
      secret = await lookupCredentialSecret(credentialsLookup, `${preset.id}:${key}`)
    }
    if (secret === undefined) {
      missing.push(key)
    } else {
      secrets.set(key, secret)
    }
  }

  if (missing.length > 0) {
    throw new McpCredentialError(preset.id, missing)
  }

  const url = config.url === undefined ? undefined : substituteString(config.url, secrets)
  const command =
    config.command === undefined ? undefined : substituteString(config.command, secrets)
  const args =
    config.args === undefined ? undefined : config.args.map(arg => substituteString(arg, secrets))

  let headers: Record<string, string> | undefined
  if (config.headers !== undefined) {
    headers = {}
    for (const [k, v] of Object.entries(config.headers)) {
      headers[k] = substituteString(v, secrets)
    }
  }

  let env: Record<string, string> | undefined
  if (config.env !== undefined) {
    env = {}
    for (const [k, v] of Object.entries(config.env)) {
      env[k] = substituteString(v, secrets)
    }
  }

  let auth: Record<string, string | readonly string[]> | undefined
  if (config.auth !== undefined) {
    auth = {}
    for (const [k, v] of Object.entries(config.auth)) {
      auth[k] =
        typeof v === 'string'
          ? substituteString(v, secrets)
          : v.map(item => substituteString(item, secrets))
    }
  }

  return {
    presetId: preset.id,
    serverName: name,
    transport: config.transport,
    ...(url === undefined ? {} : { url }),
    ...(headers === undefined ? {} : { headers }),
    ...(command === undefined ? {} : { command }),
    ...(args === undefined ? {} : { args }),
    ...(env === undefined ? {} : { env }),
    ...(auth === undefined ? {} : { auth }),
    ...(config.placement === undefined ? {} : { placement: config.placement }),
  }
}
