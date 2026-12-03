/**
 * Generate `THIRD_PARTY_NOTICES.md` from the workspace manifests: every
 * external dependency a workspace `package.json` declares, plus every package
 * source-vendored under `vendor/` and registered upstream adaptations. The
 * workspace must be installed for npm metadata. `--check` verifies the committed
 * artifact without rewriting it, which is what the CI gate runs.
 */

import { existsSync, globSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { parse as parseYaml } from 'yaml'

const root = resolve(import.meta.dirname, '..')
const OUT = 'THIRD_PARTY_NOTICES.md'

/** Dependency sections whose packages a consumer resolves at runtime. */
const RUNTIME_KINDS = ['dependencies', 'optionalDependencies'] as const
/** Every section that names an external package this file must disclose. */
const ALL_KINDS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'] as const

/**
 * Manifests that never reach a user. Only the repository root qualifies: it
 * holds gates and generators, and no shipped artifact imports from it. Every
 * other workspace member is either a bundled package or a vendored library, so
 * a runtime declaration anywhere else is distribution-relevant.
 */
const DEV_ONLY_MANIFESTS: readonly string[] = ['package.json']

/** The `package.json` fields this generator reads. */
export interface Manifest {
  name?: string
  version?: string
  license?: string
  repository?: string | { url?: string }
  homepage?: string
  dependencies?: Record<string, string>
  devDependencies?: Record<string, string>
  optionalDependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
}

/** One disclosed external npm dependency. */
interface ExternalDep {
  name: string
  license: string
  repo: string
  /** True when a shipped workspace consumer resolves it at runtime. */
  runtime: boolean
}

/** Read and parse a workspace-relative `package.json`. */
function readManifest(rel: string): Manifest {
  return JSON.parse(readFileSync(resolve(root, rel), 'utf8')) as Manifest
}

/**
 * Manifest globs derived from the workspace declarations rather than listed
 * here, so a new member area is read the day it is declared.
 * @param rootMembers - member globs from `pnpm-workspace.yaml`.
 * @returns one glob per manifest-bearing location, repository-relative.
 */
export function manifestPatterns(rootMembers: readonly string[]): string[] {
  return ['package.json', ...rootMembers.map(member => `${member}/package.json`)]
}

/** The `packages:` member globs declared by one pnpm workspace file. */
function workspaceMembers(rel: string): string[] {
  const declared = (parseYaml(readFileSync(resolve(root, rel), 'utf8')) as { packages?: unknown }).packages
  if (!Array.isArray(declared) || declared.length === 0) {
    throw new Error(`gen-third-party-notices: ${rel} declares no workspace members; the manifest set cannot be derived.`)
  }
  return declared.map(member => String(member))
}

/**
 * Every workspace manifest, keyed by repository-relative path, plus the set of
 * workspace package names. Paths are normalized to `/` at ingestion: Node's
 * `fs.globSync` returns OS-native separators, and dev-area matching compares
 * `/`-suffixed prefixes, so Windows backslashes would quietly tier the root
 * manifest as runtime.
 * @returns the manifests plus every workspace package name.
 */
function loadWorkspaceManifests(): { manifests: Map<string, Manifest>; names: Set<string> } {
  const manifests = new Map<string, Manifest>()
  const names = new Set<string>()
  for (const pattern of manifestPatterns(workspaceMembers('pnpm-workspace.yaml'))) {
    for (const path of globSync(pattern, { cwd: root })) {
      const normalized = path.replaceAll('\\', '/')
      const manifest = readManifest(normalized)
      manifests.set(normalized, manifest)
      if (manifest.name !== undefined) names.add(manifest.name)
    }
  }
  if (manifests.size < 10) {
    throw new Error(`gen-third-party-notices: only ${manifests.size} workspace manifests found; the glob set is stale.`)
  }
  return { manifests, names }
}

/** Normalize a manifest repository/homepage value to a browsable https URL. */
function normalizeRepo(raw: string | undefined): string | undefined {
  if (raw === undefined || raw === '') return undefined
  let url = raw
    .replace(/^git\+ssh:\/\/git@/, 'https://')
    .replace(/^git\+/, '')
    .replace(/^git@([^:]+):/, 'https://$1/')
    .replace(/^git:\/\//, 'https://')
    .replace(/^github:/, 'https://github.com/')
    .replace(/\.git$/, '')
  if (!url.startsWith('http')) url = `https://github.com/${url}`
  return url
}

/**
 * Resolve one installed external package's manifest. A package linked into the
 * declaring workspace wins over the root copy, because that link is the copy
 * the consumer actually resolves.
 * @param name - external package identity.
 * @param manifests - workspace manifests to search for the declaring member.
 * @returns the installed manifest, or `undefined` when nothing is installed.
 */
function installedManifest(name: string, manifests: Map<string, Manifest>): Manifest | undefined {
  for (const [path, manifest] of manifests) {
    if (!ALL_KINDS.some(kind => name in (manifest[kind] ?? {}))) continue
    const linked = resolve(root, dirname(path), 'node_modules', name, 'package.json')
    if (existsSync(linked)) return JSON.parse(readFileSync(linked, 'utf8')) as Manifest
  }
  const direct = resolve(root, 'node_modules', name, 'package.json')
  if (existsSync(direct)) return JSON.parse(readFileSync(direct, 'utf8')) as Manifest
  return undefined
}

/** License and repository URL for an installed external package. */
function installedMetadata(name: string, manifests: Map<string, Manifest>): { license: string; repo: string } {
  const manifest = installedManifest(name, manifests)
  const license = manifest?.license
  const rawRepo = typeof manifest?.repository === 'string' ? manifest.repository : manifest?.repository?.url ?? manifest?.homepage
  const repo = normalizeRepo(rawRepo)
  if (license === undefined || repo === undefined) {
    throw new Error(`gen-third-party-notices: cannot resolve ${license === undefined ? 'license' : 'repository'} for ${name}; run \`pnpm install\`.`)
  }
  return { license, repo }
}

/**
 * Tier every external dependency the workspace declares.
 * @param manifests - workspace manifests keyed by repository-relative path.
 * @param names - every workspace package name, which never counts as external.
 * @returns each external package mapped to whether it is a runtime dependency.
 */
export function tierExternalDeps(manifests: Map<string, Manifest>, names: Set<string>): Map<string, boolean> {
  const tiers = new Map<string, boolean>()
  for (const [path, manifest] of manifests) {
    const devOnly = DEV_ONLY_MANIFESTS.includes(path)
    for (const kind of ALL_KINDS) {
      for (const [dep, range] of Object.entries(manifest[kind] ?? {})) {
        if (names.has(dep) || range.startsWith('workspace:') || range.startsWith('link:')) continue
        const runtime = !devOnly && (RUNTIME_KINDS as readonly string[]).includes(kind)
        tiers.set(dep, (tiers.get(dep) ?? false) || runtime)
      }
    }
  }
  return tiers
}

/** A vendored package row parsed out of the `vendor/README.md` manifest table. */
export interface VendoredRow {
  npmName: string
  /** The name this package carries upstream; MIT attribution names the fork's origin, not our scope. */
  upstreamName: string
  upstream: string
}

/**
 * Parse the vendored-package manifest table out of `vendor/README.md`.
 * @param text - the complete `vendor/README.md` contents.
 * @returns one row per manifest-table entry, in table order.
 */
export function parseVendoredRows(text: string): VendoredRow[] {
  const rows: VendoredRow[] = []
  // `\r?\n`: a checkout with CRLF endings must not silently empty this table, because an empty
  // table turns every vendored package into a hard "no manifest-table row" error.
  for (const line of text.split(/\r?\n/u)) {
    const match = /^\| `\S+\/` \| `([^`]+)` \| `([^`]+)` \| \S+ \| (https:\/\/\S+?)(?: \([^)]*\))? \| `[0-9a-f]+` \|$/u.exec(line)
    if (match === null) continue
    const [, npmName, upstreamName, upstream] = match
    if (npmName === undefined || upstreamName === undefined || upstream === undefined) continue
    rows.push({ npmName, upstreamName, upstream })
  }
  return rows
}

/**
 * Parse the vendored manifest table and confirm it accounts for every vendored
 * directory. The `vendor/` tree, not the table, is the set that must be
 * disclosed, so a row that stops matching the table format is a hard error
 * rather than a package that quietly vanishes from the notices.
 * @returns one row per vendored directory, each verified MIT-licensed.
 */
function collectVendored(): (VendoredRow & { sourceDirectory: string })[] {
  const rows = parseVendoredRows(readFileSync(resolve(root, 'vendor/README.md'), 'utf8'))
  const onDisk = new Map<string, string>()
  for (const entry of readdirSync(resolve(root, 'vendor'), { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const manifest = readManifest(`vendor/${entry.name}/package.json`)
    if (manifest.name !== undefined) onDisk.set(manifest.name, entry.name)
  }
  const missing = [...onDisk.keys()].filter(name => !rows.some(row => row.npmName === name))
  if (missing.length > 0) {
    throw new Error(`gen-third-party-notices: vendor/README.md has no manifest-table row for ${missing.join(', ')}; its table format changed or the sync is incomplete.`)
  }
  return rows.map((row) => {
    const dir = onDisk.get(row.npmName)
    if (dir === undefined) throw new Error(`gen-third-party-notices: vendored package ${row.npmName} from vendor/README.md has no vendor/ directory.`)
    const license = readManifest(`vendor/${dir}/package.json`).license
    if (license !== 'MIT') {
      throw new Error(`gen-third-party-notices: vendored ${row.npmName} declares license ${JSON.stringify(license)}; the vendored section assumes MIT throughout.`)
    }
    return { ...row, sourceDirectory: `vendor/${dir}` }
  })
}

/** SPDX identifiers this project may ship without further review. */
const PERMISSIVE_LICENSES = new Set(['MIT', 'MIT-CMU', 'ISC', 'BSD-2-Clause', 'BSD-3-Clause', 'Apache-2.0', '0BSD', 'Unlicense', 'CC0-1.0', 'BlueOak-1.0.0', 'Python-2.0', 'PSF-2.0'])

/**
 * Whether a declared license expression grants terms this project may ship
 * under. `OR` needs one permissive alternative because the consumer chooses;
 * `AND` needs all of them because every obligation applies. Anything that is
 * not a recognized permissive identifier — copyleft, an exception clause, or a
 * license this list has never seen — evaluates false, so an unfamiliar
 * expression fails closed rather than passing on a partial match.
 * @param license - the license expression from the package manifest.
 * @returns true when the expression's obligations are all permissive.
 */
export function isPermissive(license: string): boolean {
  // Some npm manifests use a slash for a choice despite SPDX requiring `OR`.
  const expression = license.replace(/\s*\/\s*/gu, ' OR ').replace(/[()]/gu, ' ').trim()
  if (expression === '') return false
  return expression.split(/\s+OR\s+/iu).some(alternative =>
    alternative.split(/\s+AND\s+/iu).every(term => PERMISSIVE_LICENSES.has(term.trim())))
}

/**
 * Reject unapproved non-permissive licenses on installed runtime code.
 * @param dependencies - disclosed runtime package identities and licenses.
 * @throws When a runtime package has no permissive license.
 */
export function assertRuntimeLicenses(dependencies: readonly { name: string; license: string }[]): void {
  const rejected = dependencies.filter(dep => !isPermissive(dep.license))
  if (rejected.length > 0) {
    throw new Error(`gen-third-party-notices: runtime ${rejected.map(dep => `${dep.name} (${dep.license})`).join(', ')} is not a permissive license; review the terms and record the decision before regenerating.`)
  }
}

/** Render one npm dependency table. */
function renderNpmTable(deps: readonly ExternalDep[]): string {
  const lines = ['| Package | License |', '| --- | --- |']
  for (const dep of deps) lines.push(`| [\`${dep.name}\`](${dep.repo}) | ${dep.license} |`)
  return lines.join('\n')
}

/**
 * Render the complete notices document.
 * @returns the exact bytes `THIRD_PARTY_NOTICES.md` must hold.
 */
export function render(): string {
  const { manifests, names } = loadWorkspaceManifests()
  const external = [...tierExternalDeps(manifests, names)]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, runtime]) => ({ name, ...installedMetadata(name, manifests), runtime }))
  const runtime = external.filter(dep => dep.runtime)
  const dev = external.filter(dep => !dep.runtime)
  const vendored = collectVendored()
  const autoloopLicense = readFileSync(resolve(root, 'packages/orchestration/autoloop-kernel/LICENSE'), 'utf8').replace(/\r\n/gu, '\n').trimEnd()
  const synapseLicense = readFileSync(resolve(root, 'packages/session-query/session-paged-reader/LICENSE'), 'utf8').replace(/\r\n/gu, '\n').trimEnd()
  assertRuntimeLicenses(runtime)

  return `<!-- Generated by scripts/gen-third-party-notices.ts — do not edit by hand.
     Run \`pnpm run gen-third-party-notices\` to regenerate. -->

# Third-Party Notices

Tzs is licensed under [MIT](LICENSE). It depends on the third-party software listed below. Each project remains under its own license; nothing in this file changes those terms.

This file lists workspace direct dependencies, vendored packages and registered upstream adaptations. It is generated by \`scripts/gen-third-party-notices.ts\`, and \`pnpm run verify:third-party-notices\` fails when the committed bytes go stale. The complete npm transitive closure, with exact pinned versions, is recorded in [\`pnpm-lock.yaml\`](pnpm-lock.yaml).

## Vendored source (\`vendor/\`)

The Cordis plugin framework and its foundation libraries are source-vendored into this repository rather than consumed from npm, and republished under the \`@deepseek-ai\` scope. All are MIT-licensed; each directory preserves its upstream \`LICENSE\` file. Exact upstream commits and local modifications are recorded in [\`vendor/README.md\`](vendor/README.md).

| Package | Upstream name | Source | License |
| --- | --- | --- | --- |
${vendored.map(row => `| \`${row.npmName}\` | \`${row.upstreamName}\` | [${row.sourceDirectory}](${row.sourceDirectory}/) | MIT |`).join('\n')}

## Upstream source adaptations

### agent-autoloop

The AutoLoop kernel, Feishu card adapter and brief recipe, and state backup code include adaptations under the following upstream terms.

\`\`\`text
${autoloopLicense}
\`\`\`

### dsh-synapse

The paged session reader and session branch map include adaptations under the following upstream terms.

\`\`\`text
${synapseLicense}
\`\`\`

## Runtime npm dependencies

External packages installed for runtime use, resolved while a shipped package loads, or embedded in a distributed Host bundle. This tier covers every plugin a user can mount from \`cordis.yml\`, not only what the launcher loads by default.

${renderNpmTable(runtime)}

## Development-only npm dependencies

External packages directly declared for development, tests, types, or tooling, without a runtime installation or distribution inside any artifact. A package here may still be pulled in transitively by a runtime dependency; \`pnpm-lock.yaml\` is the authority on that full closure.

${renderNpmTable(dev)}
`
}

/**
 * CLI entry: default writes the notices, `--check` fails when the committed
 * copy is stale. Guarded behind an entry-point check so importing this module
 * for tests neither regenerates the file nor calls `process.exit`.
 */
async function main(): Promise<void> {
  const content = render()
  if (process.argv.includes('--check')) {
    let committed: string | null = null
    try {
      committed = readFileSync(resolve(root, OUT), 'utf8')
    } catch {
      // Only ENOENT (never generated) is expected here; a present-but-unreadable
      // file has the same remedy, so both fall through to the stale report.
      committed = null
    }
    if (committed === content) {
      console.log(`gen-third-party-notices: ${OUT} is up to date.`)
      process.exit(0)
    }
    console.error(`gen-third-party-notices: ${OUT} is stale. Run \`pnpm run gen-third-party-notices\` and commit ${OUT}.`)
    process.exit(1)
  }
  writeFileSync(resolve(root, OUT), content)
  console.log(`gen-third-party-notices: wrote ${OUT}.`)
}

if (import.meta.main) await main()
