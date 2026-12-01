/**
 * Local filesystem manifest resolver for `§8.10 POST /plugins/install`.
 *
 * Reads plugin manifests strictly as static JSON metadata without executing any plugin code,
 * allowing compatibility preflight (`@tzs/compat`) and permission approval gates to inspect
 * candidate packages before installation begins.
 * @module @tzs/desktop-host/plugin-resolver
 */

import { access, readFile } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'
import { ApiError } from '@tzs/contracts'
import type {
  InstallablePluginManifest,
  PackageManifestResolver,
  ResolvedPluginPackage,
} from '@tzs/compat'

/** Parsed name and optional version extracted from a validated npm/git plugin specifier. */
export interface ParsedPluginSpec {
  readonly name: string
  readonly version: string
}

/**
 * Parse a validated plugin specifier into a package name and fallback version.
 * @param spec - validated npm package specifier or git URL.
 * @returns parsed name and version.
 */
export function parsePluginSpecifier(spec: string): ParsedPluginSpec {
  if (spec.includes('://')) {
    const parsed = new URL(spec)
    const segment = parsed.pathname
      .split('/')
      .filter((part) => part !== '')
      .at(-1)
      ?.replace(/\.git$/u, '')
    const name = segment !== undefined && segment !== '' ? segment : parsed.hostname
    const version = parsed.hash !== '' ? parsed.hash.slice(1) : '0.0.0'
    return { name, version }
  }

  // Scoped npm package: `@scope/pkg` or `@scope/pkg@1.2.3`
  if (spec.startsWith('@')) {
    const slashIndex = spec.indexOf('/')
    const versionIndex = spec.indexOf('@', slashIndex + 1)
    if (versionIndex > slashIndex) {
      return {
        name: spec.slice(0, versionIndex),
        version: spec.slice(versionIndex + 1),
      }
    }
    return { name: spec, version: '0.0.0' }
  }

  // Unscoped npm package: `pkg` or `pkg@1.2.3`
  const versionIndex = spec.indexOf('@')
  if (versionIndex > 0) {
    return {
      name: spec.slice(0, versionIndex),
      version: spec.slice(versionIndex + 1),
    }
  }
  return { name: spec, version: '0.0.0' }
}

/** Ensure `candidate` stays strictly within `baseDir` after path resolution. */
function isWithinDirectory(baseDir: string, candidate: string): boolean {
  const resolvedBase = resolve(baseDir)
  const resolvedCandidate = resolve(candidate)
  return resolvedCandidate === resolvedBase || resolvedCandidate.startsWith(`${resolvedBase}${sep}`)
}

/** Map a package name or specifier into a flat filename-safe token. */
function toSafeFilename(value: string): string {
  return value.replaceAll('/', '__').replaceAll(':', '_')
}

/**
 * Resolve plugin package manifests from local staging directories without executing code (`§8.10`).
 *
 * Search order across configured directories:
 * 1. `<dir>/<safe-spec>.json`
 * 2. `<dir>/<safe-name>.json`
 * 3. `<dir>/<name>/package.json`
 */
export class LocalManifestResolver implements PackageManifestResolver {
  private readonly directories: readonly string[]

  /**
   * Create a resolver reading static manifest JSON files from one or more directories.
   * @param directories - ordered list of directories to search for staged plugin manifests.
   */
  constructor(directories: readonly string[]) {
    this.directories = directories.map((dir) => resolve(dir))
  }

  /**
   * Resolve static package metadata for `spec`.
   * @param spec - validated plugin specifier.
   * @returns package identity and manifest inspected by `@tzs/compat` preflight.
   * @throws ApiError `invalid-params` when a discovered manifest file is malformed JSON.
   * @throws ApiError `not-found` when no local manifest exists for `spec`.
   */
  async resolve(spec: string): Promise<ResolvedPluginPackage> {
    const parsed = parsePluginSpecifier(spec)
    const candidateFiles: string[] = []

    for (const dir of this.directories) {
      const paths = [
        join(dir, `${toSafeFilename(spec)}.json`),
        join(dir, `${toSafeFilename(parsed.name)}.json`),
        join(dir, parsed.name, 'package.json'),
      ]
      for (const path of paths) {
        if (isWithinDirectory(dir, path)) {
          candidateFiles.push(path)
        }
      }
    }

    for (const manifestPath of candidateFiles) {
      try {
        await access(manifestPath)
      } catch {
        continue
      }
      return await readManifestFile(manifestPath, parsed)
    }

    throw new ApiError(
      'not-found',
      `Plugin manifest for "${spec}" was not found in local manifest directories`,
      { spec },
    )
  }
}

async function readManifestFile(
  manifestPath: string,
  fallback: ParsedPluginSpec,
): Promise<ResolvedPluginPackage> {
  let raw: unknown
  try {
    raw = JSON.parse(await readFile(manifestPath, 'utf8')) as unknown
  } catch {
    throw new ApiError(
      'invalid-params',
      `Plugin manifest at "${manifestPath}" is not valid JSON`,
      { field: 'manifest' },
    )
  }

  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new ApiError(
      'invalid-params',
      `Plugin manifest at "${manifestPath}" must be a JSON object`,
      { field: 'manifest' },
    )
  }

  const manifest = raw as InstallablePluginManifest
  const name = typeof manifest.name === 'string' && manifest.name.trim() !== ''
    ? manifest.name.trim()
    : fallback.name
  const version = typeof manifest.version === 'string' && manifest.version.trim() !== ''
    ? manifest.version.trim()
    : fallback.version

  return { name, version, manifest }
}
