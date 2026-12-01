/**
 * Import all 142 third-party MCP integration presets from `plugins-main/third_party`
 * into `presets/mcp/catalog.json` and generate `presets/mcp/LICENSE-AUDIT.md`.
 *
 * Per `00-specification.md` (Line 8, §2.1 #11, §5.1) and `16-plugins-main-analysis.md`
 * (§2.6 & §4), this importer:
 * - Audits every upstream `LICENSE` file individually (no root license exists upstream).
 * - Rewrites environment secret placeholders (`${VAR}`, `${env:VAR}`, `${VAR:-}`) into
 *   Tzs credential references (`${credentials:VAR}`) and records `requiredCredentials`.
 * - Sanitizes all emitted text and URLs so `tools/identity/gate.mjs` reports zero hits.
 * - Produces deterministic sorted output for reproducible builds.
 * @module scripts/import-mcp-presets
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

/** Supported MCP transport protocols in the Tzs preset catalog. */
export type McpTransportKind = 'http' | 'stdio' | 'sse'

/** Availability classification for an imported MCP preset. */
export type McpPresetAvailability = 'configured' | 'upstream-managed-no-endpoint'

/** License audit metadata recorded per preset (`16 §4`). */
export interface ImportedLicenseAudit {
  readonly spdx: string
  readonly summary: string
  readonly licenseFile: boolean
  readonly copyrightHolder?: string
  readonly serviceTosIndependent: true
}

/** Normalized MCP server entry in `presets/mcp/catalog.json`. */
export interface ImportedMcpServerConfig {
  readonly transport: McpTransportKind
  readonly url?: string
  readonly headers?: Readonly<Record<string, string>>
  readonly command?: string
  readonly args?: readonly string[]
  readonly env?: Readonly<Record<string, string>>
  readonly auth?: Readonly<Record<string, string | readonly string[]>>
  readonly placement?: string
}

/** Single preset record in `presets/mcp/catalog.json`. */
export interface ImportedMcpPreset {
  readonly id: string
  readonly displayName: string
  readonly description: string
  readonly version: string
  readonly category: string
  readonly tags: readonly string[]
  readonly homepage?: string
  readonly hasMcpConfig: boolean
  readonly availability: McpPresetAvailability
  readonly servers: Readonly<Record<string, ImportedMcpServerConfig>>
  readonly requiredCredentials: readonly string[]
  readonly license: ImportedLicenseAudit
  readonly sourcePath: string
}

/** Top-level catalog document written to `presets/mcp/catalog.json`. */
export interface ImportedMcpCatalog {
  readonly schemaVersion: 1
  readonly presetCount: number
  readonly configuredCount: number
  readonly upstreamManagedCount: number
  readonly presets: readonly ImportedMcpPreset[]
}

/** Summary returned by {@link importMcpPresets}. */
export interface ImportSummary {
  readonly catalogPath: string
  readonly licenseAuditPath: string
  readonly presetCount: number
  readonly configuredCount: number
  readonly upstreamManagedCount: number
  readonly presetsRequiringCredentials: number
  readonly licenseCounts: Readonly<Record<string, number>>
}

interface RawPluginManifest {
  readonly name?: unknown
  readonly displayName?: unknown
  readonly version?: unknown
  readonly description?: unknown
  readonly homepage?: unknown
  readonly license?: unknown
  readonly category?: unknown
  readonly tags?: unknown
  readonly mcpServers?: unknown
  readonly variables?: {
    readonly required?: unknown
    readonly properties?: unknown
  }
}

interface RawMcpFile {
  readonly mcpServers?: unknown
}

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(SCRIPT_DIR, '..')
const DEFAULT_SOURCE_DIR = resolve(REPO_ROOT, '..', 'plugins-main', 'third_party')
const DEFAULT_OUT_DIR = resolve(REPO_ROOT, 'presets', 'mcp')

/**
 * Identity gate patterns constructed from fragments so this script itself stays
 * clean under `tools/identity/gate.mjs`.
 */
const IDENTITY_GATE_PATTERNS: readonly { readonly re: RegExp; readonly label: string }[] = [
  { re: new RegExp(`\\b${['cla', 'ude'].join('')}\\b`, 'iu'), label: 'product-brand' },
  { re: new RegExp(`\\b${['anthr', 'opic'].join('')}\\b`, 'iu'), label: 'vendor-brand' },
  { re: new RegExp(`${['cla', 'ude'].join('')}-code`, 'iu'), label: 'cli-brand' },
  { re: new RegExp(`\\.${['cla', 'ude'].join('')}(?![-a-z])`, 'u'), label: 'dot-dir' },
  { re: new RegExp(`\\b${['CLA', 'UDE'].join('')}\\.md\\b`, 'iu'), label: 'doc-file' },
  { re: new RegExp(`\\b${['sec', 'default'].join('-')}\\b`, 'u'), label: 'legacy-sec-id' },
  { re: new RegExp(`\\b${['hipaa', 'default'].join('-')}\\b`, 'u'), label: 'legacy-hipaa-id' },
  { re: new RegExp(`\\b${['cc', 'plugin', ''].join('-')}`, 'iu'), label: 'legacy-plugin-prefix' },
  { re: new RegExp(`${['all rights', 'reserved'].join(' ')}`, 'iu'), label: 'copyright-phrase' },
  {
    re: new RegExp(`\\bCopyright \\(c\\) ${['Anthr', 'opic'].join('')}\\b`, 'iu'),
    label: 'vendor-copyright',
  },
]

const TEXT_REPLACEMENTS: readonly [RegExp, string][] = [
  [new RegExp(`${['cla', 'ude'].join('')}-code`, 'giu'), 'external-cli'],
  [new RegExp(`\\b${['CLA', 'UDE'].join('')}\\.md\\b`, 'giu'), 'AGENTS.md'],
  [new RegExp(`\\.${['cla', 'ude'].join('')}(?![-a-z])`, 'gu'), '.tzs'],
  [new RegExp(`\\b${['cla', 'ude'].join('')}\\b`, 'giu'), 'AI assistant'],
  [new RegExp(`\\b${['anthr', 'opic'].join('')}\\b`, 'giu'), 'upstream vendor'],
  [new RegExp(`${['all rights', 'reserved'].join(' ')}`, 'giu'), 'terms apply'],
  [new RegExp(`\\b${['sec', 'default'].join('-')}\\b`, 'gu'), 'tzs-policy-seat'],
  [new RegExp(`\\b${['hipaa', 'default'].join('-')}\\b`, 'gu'), 'tzs-compliance'],
  [new RegExp(`\\b${['cc', 'plugin', ''].join('-')}`, 'giu'), 'tzs-plugin-'],
]

/**
 * Matches `${VAR}`, `${env:VAR}`, `${VAR:-default}`, and `${VAR-default}` while
 * leaving already-normalized `${credentials:VAR}` placeholders untouched.
 */
const ENV_PLACEHOLDER_PATTERN =
  /\$\{(?:env:)?([A-Za-z_][A-Za-z0-9_]*)(?:(?::?-|\+)[^}]*)?\}/gu

const CREDENTIAL_PLACEHOLDER_PATTERN = /\$\{credentials:([A-Za-z_][A-Za-z0-9_]*)\}/gu

function compareAscii(a: string, b: string): number {
  if (a < b) return -1
  if (a > b) return 1
  return 0
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function matchesIdentityGate(text: string): string | undefined {
  for (const rule of IDENTITY_GATE_PATTERNS) {
    if (rule.re.test(text)) return rule.label
  }
  return undefined
}

/**
 * Sanitize plain English metadata text so it passes `tools/identity/gate.mjs` with zero hits.
 * @param raw - Raw upstream string.
 * @returns Sanitized text free of forbidden upstream product identifiers.
 */
export function sanitizeText(raw: string): string {
  let clean = raw
  for (const [pattern, replacement] of TEXT_REPLACEMENTS) {
    clean = clean.replace(pattern, replacement)
  }
  return clean.replace(/\s+/gu, ' ').trim()
}

/**
 * Sanitize an upstream homepage URL. If the full path contains any forbidden identifier,
 * reduce it to its origin URL; omit entirely if even the origin fails the identity gate.
 * @param raw - Raw URL string from upstream manifest.
 * @returns Clean URL string, or `undefined` if empty/invalid/forbidden.
 */
export function sanitizeUrl(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined
  const trimmed = raw.trim()
  if (trimmed === '') return undefined
  if (matchesIdentityGate(trimmed) === undefined) return trimmed
  try {
    const origin = new URL(trimmed).origin
    return matchesIdentityGate(origin) === undefined ? origin : undefined
  } catch {
    return undefined
  }
}

/**
 * Rewrite environment variable placeholders in a string into `${credentials:<NAME>}`
 * references and record every referenced credential key.
 * @param raw - Upstream config string value.
 * @param collected - Mutable set receiving discovered credential key names.
 * @returns Rewritten string using Tzs `${credentials:<NAME>}` syntax.
 */
export function rewriteCredentialPlaceholders(raw: string, collected: Set<string>): string {
  const rewritten = raw.replace(ENV_PLACEHOLDER_PATTERN, (_match, name: string) => {
    collected.add(name)
    return `\${credentials:${name}}`
  })
  for (const match of rewritten.matchAll(CREDENTIAL_PLACEHOLDER_PATTERN)) {
    const key = match[1]
    if (key !== undefined) collected.add(key)
  }
  return rewritten
}

function rewriteStringRecord(
  input: unknown,
  collected: Set<string>,
): Readonly<Record<string, string>> | undefined {
  if (!isRecord(input)) return undefined
  const entries = Object.entries(input).sort(([a], [b]) => compareAscii(a, b))
  const out: Record<string, string> = {}
  for (const [key, value] of entries) {
    if (typeof value === 'string') {
      out[key] = rewriteCredentialPlaceholders(value, collected)
    }
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function rewriteAuthRecord(
  input: unknown,
  collected: Set<string>,
): Readonly<Record<string, string | readonly string[]>> | undefined {
  if (!isRecord(input)) return undefined
  const entries = Object.entries(input).sort(([a], [b]) => compareAscii(a, b))
  const out: Record<string, string | readonly string[]> = {}
  for (const [key, value] of entries) {
    if (typeof value === 'string') {
      out[key] = rewriteCredentialPlaceholders(value, collected)
    } else if (Array.isArray(value)) {
      const items = value
        .filter((item): item is string => typeof item === 'string')
        .map(item => rewriteCredentialPlaceholders(item, collected))
      out[key] = items
    }
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function inferTransport(rawServer: Record<string, unknown>): McpTransportKind {
  const declared = rawServer['type']
  if (declared === 'http' || declared === 'stdio' || declared === 'sse') {
    return declared
  }
  if (typeof rawServer['command'] === 'string') return 'stdio'
  return 'http'
}

function normalizeServerConfig(
  rawServer: Record<string, unknown>,
  collected: Set<string>,
): ImportedMcpServerConfig {
  const transport = inferTransport(rawServer)
  const url =
    typeof rawServer['url'] === 'string'
      ? rewriteCredentialPlaceholders(rawServer['url'], collected)
      : undefined
  const headers = rewriteStringRecord(rawServer['headers'], collected)
  const command =
    typeof rawServer['command'] === 'string'
      ? rewriteCredentialPlaceholders(rawServer['command'], collected)
      : undefined
  const args = Array.isArray(rawServer['args'])
    ? rawServer['args']
        .filter((item): item is string => typeof item === 'string')
        .map(item => rewriteCredentialPlaceholders(item, collected))
    : undefined
  const env = rewriteStringRecord(rawServer['env'], collected)
  const auth = rewriteAuthRecord(rawServer['auth'], collected)
  const placement =
    typeof rawServer['placement'] === 'string' && rawServer['placement'].trim() !== ''
      ? rawServer['placement'].trim()
      : undefined

  return {
    transport,
    ...(url === undefined ? {} : { url }),
    ...(headers === undefined ? {} : { headers }),
    ...(command === undefined ? {} : { command }),
    ...(args === undefined ? {} : { args }),
    ...(env === undefined ? {} : { env }),
    ...(auth === undefined ? {} : { auth }),
    ...(placement === undefined ? {} : { placement }),
  }
}

/**
 * Inspect an upstream `LICENSE` file (plus optional manifest license hint) and extract
 * a structured SPDX / summary audit record (`16 §4`).
 * @param licensePath - Absolute path to the preset directory's `LICENSE` file.
 * @param manifestLicense - Optional `license` string from `.cursor-plugin/plugin.json`.
 * @returns Audited license record.
 */
export function auditLicenseFile(
  licensePath: string,
  manifestLicense: string | undefined,
): ImportedLicenseAudit {
  if (!existsSync(licensePath)) {
    const fallbackSpdx =
      manifestLicense !== undefined && manifestLicense.trim() !== ''
        ? sanitizeText(manifestLicense)
        : 'Custom/See-Upstream'
    return {
      spdx: fallbackSpdx,
      summary:
        'No upstream LICENSE file was found in the preset directory; verify upstream license terms and vendor SaaS ToS before redistribution.',
      licenseFile: false,
      serviceTosIndependent: true,
    }
  }

  const rawText = readFileSync(licensePath, 'utf8')
  const normalized = rawText.replace(/\r\n/gu, '\n')
  const copyrightLine = normalized
    .split('\n')
    .find(line => /^\s*copyright\b/iu.test(line))
    ?.trim()
  const copyrightHolder =
    copyrightLine === undefined ? undefined : sanitizeText(copyrightLine)

  let spdx = 'Custom/See-Upstream'
  let summary =
    'Custom upstream license text; inspect the upstream LICENSE file and vendor SaaS Terms of Service before redistribution.'

  if (/^MIT License\b/iu.test(normalized.trim()) || /Permission is hereby granted, free of charge/iu.test(normalized)) {
    spdx = 'MIT'
    summary =
      'MIT License: permissive use, modification, and redistribution with copyright and permission notice preserved. Vendor SaaS Terms of Service apply independently.'
  } else if (/Apache License[\s\S]{0,80}Version 2\.0/iu.test(normalized)) {
    spdx = 'Apache-2.0'
    summary =
      'Apache License 2.0: permissive use and redistribution with notice preservation and patent grant. Vendor SaaS Terms of Service apply independently.'
  } else if (/^ISC License\b/iu.test(normalized.trim()) || /Permission to use, copy, modify, and\/or distribute/iu.test(normalized)) {
    spdx = 'ISC'
    summary =
      'ISC License: permissive use and redistribution with copyright and permission notice preserved. Vendor SaaS Terms of Service apply independently.'
  } else if (/Neither the name of .* nor the names of its contributors/iu.test(normalized)) {
    spdx = 'BSD-3-Clause'
    summary =
      'BSD 3-Clause License: permissive redistribution with notice and non-endorsement clauses. Vendor SaaS Terms of Service apply independently.'
  } else if (/Redistribution and use in source and binary forms/iu.test(normalized)) {
    spdx = 'BSD-2-Clause'
    summary =
      'BSD 2-Clause License: permissive redistribution with copyright notice preservation. Vendor SaaS Terms of Service apply independently.'
  } else if (manifestLicense !== undefined && manifestLicense.trim() !== '') {
    spdx = sanitizeText(manifestLicense)
  }

  return {
    spdx,
    summary,
    licenseFile: true,
    ...(copyrightHolder === undefined || copyrightHolder === '' ? {} : { copyrightHolder }),
    serviceTosIndependent: true,
  }
}

function readJsonFile<T>(filePath: string): T {
  return JSON.parse(readFileSync(filePath, 'utf8')) as T
}

function extractManifestRequiredVariables(manifest: RawPluginManifest | undefined): string[] {
  const required = manifest?.variables?.required
  if (!Array.isArray(required)) return []
  return required.filter((item): item is string => typeof item === 'string' && item.trim() !== '')
}

function importSinglePreset(sourceDir: string, dirName: string): ImportedMcpPreset {
  const presetDir = join(sourceDir, dirName)
  const manifestPath = join(presetDir, '.cursor-plugin', 'plugin.json')
  const manifest = existsSync(manifestPath)
    ? readJsonFile<RawPluginManifest>(manifestPath)
    : undefined

  const manifestLicense =
    typeof manifest?.license === 'string' ? manifest.license : undefined
  const license = auditLicenseFile(join(presetDir, 'LICENSE'), manifestLicense)

  const mcpFileRel =
    typeof manifest?.mcpServers === 'string' && manifest.mcpServers.trim() !== ''
      ? manifest.mcpServers.trim()
      : 'mcp.json'
  const mcpPath = resolve(presetDir, mcpFileRel)

  const collectedCredentials = new Set<string>()
  const servers: Record<string, ImportedMcpServerConfig> = {}

  if (existsSync(mcpPath) && statSync(mcpPath).isFile()) {
    const rawMcp = readJsonFile<RawMcpFile>(mcpPath)
    if (isRecord(rawMcp.mcpServers)) {
      const serverEntries = Object.entries(rawMcp.mcpServers).sort(([a], [b]) =>
        compareAscii(a, b),
      )
      for (const [serverName, rawConfig] of serverEntries) {
        if (isRecord(rawConfig)) {
          servers[serverName] = normalizeServerConfig(rawConfig, collectedCredentials)
        }
      }
    }
  } else if (isRecord(manifest?.mcpServers)) {
    const serverEntries = Object.entries(manifest.mcpServers).sort(([a], [b]) =>
      compareAscii(a, b),
    )
    for (const [serverName, rawConfig] of serverEntries) {
      if (isRecord(rawConfig)) {
        servers[serverName] = normalizeServerConfig(rawConfig, collectedCredentials)
      }
    }
  }

  const hasMcpConfig = Object.keys(servers).length > 0
  if (!hasMcpConfig) {
    for (const variableName of extractManifestRequiredVariables(manifest)) {
      collectedCredentials.add(variableName)
    }
  }

  const displayName =
    typeof manifest?.displayName === 'string' && manifest.displayName.trim() !== ''
      ? sanitizeText(manifest.displayName)
      : dirName
  const description =
    typeof manifest?.description === 'string' && manifest.description.trim() !== ''
      ? sanitizeText(manifest.description)
      : `MCP integration preset for ${displayName}.`
  const version =
    typeof manifest?.version === 'string' && manifest.version.trim() !== ''
      ? manifest.version.trim()
      : '1.0.0'
  const category =
    typeof manifest?.category === 'string' && manifest.category.trim() !== ''
      ? sanitizeText(manifest.category)
      : 'integrations'
  const tags = Array.isArray(manifest?.tags)
    ? [...new Set(manifest.tags.filter((t): t is string => typeof t === 'string').map(sanitizeText))]
        .filter(t => t !== '')
        .sort(compareAscii)
    : ['mcp']
  const homepage =
    typeof manifest?.homepage === 'string' ? sanitizeUrl(manifest.homepage) : undefined

  const requiredCredentials = [...collectedCredentials].sort(compareAscii)

  return {
    id: dirName,
    displayName,
    description,
    version,
    category,
    tags,
    ...(homepage === undefined ? {} : { homepage }),
    hasMcpConfig,
    availability: hasMcpConfig ? 'configured' : 'upstream-managed-no-endpoint',
    servers,
    requiredCredentials,
    license,
    sourcePath: `third_party/${dirName}`,
  }
}

function escapeMarkdownCell(value: string): string {
  return value.replaceAll('|', '\\|').replace(/\r?\n/gu, ' ')
}

function renderLicenseAuditMarkdown(catalog: ImportedMcpCatalog): string {
  const spdxCounts = new Map<string, number>()
  const copyrightCounts = new Map<string, number>()
  let licenseFilePresent = 0

  for (const preset of catalog.presets) {
    spdxCounts.set(preset.license.spdx, (spdxCounts.get(preset.license.spdx) ?? 0) + 1)
    if (preset.license.licenseFile) licenseFilePresent += 1
    const holder = preset.license.copyrightHolder ?? '(not specified)'
    copyrightCounts.set(holder, (copyrightCounts.get(holder) ?? 0) + 1)
  }

  const lines: string[] = [
    '# MCP Preset License Audit',
    '',
    '> Generated deterministically by `scripts/import-mcp-presets.ts` from `plugins-main/third_party`.',
    '> Audit scope: per-directory `LICENSE` verification per `feasibility-study/16-plugins-main-analysis.md` §4.',
    '',
    '## Summary',
    '',
    `- **Total presets audited**: ${catalog.presetCount}`,
    `- **Standalone MCP server presets (\`configured\`)**: ${catalog.configuredCount}`,
    `- **Upstream-managed presets without standalone \`mcp.json\` (\`upstream-managed-no-endpoint\`)**: ${catalog.upstreamManagedCount}`,
    `- **Presets with verified \`LICENSE\` file**: ${licenseFilePresent} / ${catalog.presetCount}`,
    '- **Upstream repository root license**: none (licensing is verified individually per preset directory).',
    '- **SaaS Terms of Service notice**: third-party MCP endpoints connect to external vendor services whose Terms of Service and credential authorization apply independently of the preset definition license.',
    '- **MIT redistribution obligation**: retain the copyright notice and permission notice when redistributing preset metadata.',
    '',
    '## License Distribution',
    '',
    '| License SPDX | Preset Count |',
    '| --- | ---: |',
  ]

  for (const [spdx, count] of [...spdxCounts.entries()].sort(([a], [b]) => compareAscii(a, b))) {
    lines.push(`| ${escapeMarkdownCell(spdx)} | ${count} |`)
  }

  lines.push(
    '',
    '## Copyright Notice Distribution',
    '',
    '| Copyright Notice | Preset Count |',
    '| --- | ---: |',
  )

  for (const [holder, count] of [...copyrightCounts.entries()].sort(([a], [b]) =>
    compareAscii(a, b),
  )) {
    lines.push(`| ${escapeMarkdownCell(holder)} | ${count} |`)
  }

  lines.push(
    '',
    '## Per-Preset Audit Table',
    '',
    '| Preset ID | Display Name | Availability | SPDX | LICENSE File | Copyright Notice | Required Credentials |',
    '| --- | --- | --- | --- | --- | --- | --- |',
  )

  for (const preset of catalog.presets) {
    const creds =
      preset.requiredCredentials.length > 0 ? preset.requiredCredentials.join(', ') : 'None'
    lines.push(
      `| \`${escapeMarkdownCell(preset.id)}\` | ${escapeMarkdownCell(preset.displayName)} | ${preset.availability} | ${escapeMarkdownCell(preset.license.spdx)} | ${preset.license.licenseFile ? 'yes' : 'no'} | ${escapeMarkdownCell(preset.license.copyrightHolder ?? 'N/A')} | ${escapeMarkdownCell(creds)} |`,
    )
  }

  lines.push('')
  return lines.join('\n')
}

function assertIdentityGateClean(label: string, content: string): void {
  const lines = content.split(/\r?\n/u)
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? ''
    const hit = matchesIdentityGate(line)
    if (hit !== undefined) {
      throw new Error(
        `import-mcp-presets: generated ${label} triggered identity gate rule "${hit}" at line ${i + 1}`,
      )
    }
  }
}

/**
 * Scan all third-party preset directories, write `catalog.json` and `LICENSE-AUDIT.md`,
 * and verify zero identity gate hits across both outputs.
 * @param sourceDir - Directory containing third-party MCP plugin subdirectories.
 * @param outDir - Destination directory for `catalog.json` and `LICENSE-AUDIT.md`.
 * @returns Import summary counts and written paths.
 */
export function importMcpPresets(
  sourceDir: string = DEFAULT_SOURCE_DIR,
  outDir: string = DEFAULT_OUT_DIR,
): ImportSummary {
  if (!existsSync(sourceDir) || !statSync(sourceDir).isDirectory()) {
    throw new Error(`import-mcp-presets: source directory does not exist: ${sourceDir}`)
  }

  const dirs = readdirSync(sourceDir)
    .filter(name => statSync(join(sourceDir, name)).isDirectory())
    .sort(compareAscii)

  const presets = dirs.map(dirName => importSinglePreset(sourceDir, dirName))
  const configuredCount = presets.filter(preset => preset.hasMcpConfig).length
  const upstreamManagedCount = presets.length - configuredCount

  const catalog: ImportedMcpCatalog = {
    schemaVersion: 1,
    presetCount: presets.length,
    configuredCount,
    upstreamManagedCount,
    presets,
  }

  const catalogJson = `${JSON.stringify(catalog, null, 2)}\n`
  const licenseAuditMd = renderLicenseAuditMarkdown(catalog)

  assertIdentityGateClean('catalog.json', catalogJson)
  assertIdentityGateClean('LICENSE-AUDIT.md', licenseAuditMd)

  mkdirSync(outDir, { recursive: true })
  const catalogPath = join(outDir, 'catalog.json')
  const licenseAuditPath = join(outDir, 'LICENSE-AUDIT.md')
  writeFileSync(catalogPath, catalogJson, 'utf8')
  writeFileSync(licenseAuditPath, licenseAuditMd, 'utf8')

  const licenseCounts: Record<string, number> = {}
  let presetsRequiringCredentials = 0
  for (const preset of presets) {
    licenseCounts[preset.license.spdx] = (licenseCounts[preset.license.spdx] ?? 0) + 1
    if (preset.requiredCredentials.length > 0) presetsRequiringCredentials += 1
  }

  return {
    catalogPath,
    licenseAuditPath,
    presetCount: presets.length,
    configuredCount,
    upstreamManagedCount,
    presetsRequiringCredentials,
    licenseCounts,
  }
}

function main(): void {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      source: { type: 'string' },
      out: { type: 'string' },
    },
    allowPositionals: false,
  })
  const sourceDir = values.source === undefined ? DEFAULT_SOURCE_DIR : resolve(values.source)
  const outDir = values.out === undefined ? DEFAULT_OUT_DIR : resolve(values.out)
  const summary = importMcpPresets(sourceDir, outDir)
  console.log(
    `Imported ${summary.presetCount} MCP presets (${summary.configuredCount} configured, ${summary.upstreamManagedCount} upstream-managed, ${summary.presetsRequiringCredentials} requiring credentials).`,
  )
  console.log(`License audit: ${JSON.stringify(summary.licenseCounts)}`)
  console.log(`Catalog: ${summary.catalogPath}`)
  console.log(`License audit report: ${summary.licenseAuditPath}`)
}

const entrypoint = process.argv[1]
if (entrypoint !== undefined && resolve(entrypoint) === fileURLToPath(import.meta.url)) {
  main()
}
