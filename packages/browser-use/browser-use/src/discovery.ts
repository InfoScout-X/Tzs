/**
 * Local Chromium / Chrome / Edge browser executable discovery for `@tzs/browser-use`.
 * Never launches a shell; probes explicit configuration, OS install paths, and `PATH`.
 * @module @tzs/browser-use/discovery
 */

import { existsSync, statSync } from 'node:fs'
import { delimiter, join } from 'node:path'

/** Supported local browser channels probed during discovery. */
export type BrowserChannel = 'custom' | 'chrome' | 'edge' | 'chromium'

/** Options controlling local browser executable probing. */
export interface BrowserDiscoveryOptions {
  /** Ambient environment variables (defaults to `process.env`). */
  readonly env?: Readonly<Record<string, string | undefined>>
  /** Platform override (defaults to `process.platform`). */
  readonly platform?: NodeJS.Platform
  /** Additional candidate paths checked before default OS locations. */
  readonly extraCandidates?: readonly string[]
  /** Skip searching `env.PATH` when `true` (useful for deterministic negative tests). */
  readonly skipPathLookup?: boolean
  /** Skip default OS install paths when `true` (useful for deterministic negative tests). */
  readonly skipDefaultCandidates?: boolean
}

/** Structured outcome returned by {@link discoverBrowserExecutable}. */
export type BrowserDiscoveryResult =
  | {
      readonly available: true
      readonly executablePath: string
      readonly channel: BrowserChannel
    }
  | {
      readonly available: false
      readonly code: 'browser-driver-unavailable'
      readonly reason: string
      readonly checkedPaths: readonly string[]
    }

/**
 * Standard system-wide Chrome and Edge executable paths, resolved from the platform
 * environment's `ProgramFiles` / `ProgramFiles(x86)` rather than a fixed drive letter.
 */
export function defaultWindowsBrowserCandidates(
  env: Readonly<Record<string, string | undefined>>,
): readonly {
  readonly path: string
  readonly channel: Exclude<BrowserChannel, 'custom'>
}[] {
  const roots = [env['ProgramFiles'], env['ProgramFiles(x86)']]
  const candidates: Array<{ path: string; channel: Exclude<BrowserChannel, 'custom'> }> = []
  for (const root of roots) {
    const trimmed = root?.trim()
    if (!trimmed) continue
    candidates.push(
      { path: join(trimmed, 'Google', 'Chrome', 'Application', 'chrome.exe'), channel: 'chrome' },
      { path: join(trimmed, 'Microsoft', 'Edge', 'Application', 'msedge.exe'), channel: 'edge' },
    )
  }
  return candidates
}

const POSIX_BROWSER_CANDIDATES: readonly {
  readonly path: string
  readonly channel: Exclude<BrowserChannel, 'custom'>
}[] = [
  { path: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', channel: 'chrome' },
  { path: '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge', channel: 'edge' },
  { path: '/Applications/Chromium.app/Contents/MacOS/Chromium', channel: 'chromium' },
  { path: '/usr/bin/google-chrome', channel: 'chrome' },
  { path: '/usr/bin/microsoft-edge', channel: 'edge' },
  { path: '/usr/bin/chromium', channel: 'chromium' },
  { path: '/usr/bin/chromium-browser', channel: 'chromium' },
]

const PATH_BROWSER_BINARIES: readonly {
  readonly names: readonly string[]
  readonly channel: Exclude<BrowserChannel, 'custom'>
}[] = [
  { names: ['chrome.exe', 'google-chrome', 'chrome'], channel: 'chrome' },
  { names: ['msedge.exe', 'microsoft-edge', 'msedge'], channel: 'edge' },
  { names: ['chromium.exe', 'chromium', 'chromium-browser'], channel: 'chromium' },
]

function isExistingFile(filePath: string): boolean {
  try {
    return existsSync(filePath) && statSync(filePath).isFile()
  } catch {
    return false
  }
}

function inferChannel(filePath: string): BrowserChannel {
  const lower = filePath.toLowerCase()
  if (lower.includes('edge') || lower.endsWith('msedge.exe')) return 'edge'
  if (lower.includes('chromium')) return 'chromium'
  if (lower.includes('chrome')) return 'chrome'
  return 'custom'
}

/**
 * Locate an installed Chrome, Edge, or Chromium browser executable without spawning processes.
 * Checks `env.TZS_BROWSER_EXECUTABLE` first, then `extraCandidates`, then OS install paths, then `PATH`.
 */
export function discoverBrowserExecutable(options: BrowserDiscoveryOptions = {}): BrowserDiscoveryResult {
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const checkedPaths: string[] = []
  const candidates: Array<{ path: string; channel: BrowserChannel }> = []

  const envExecutable = env['TZS_BROWSER_EXECUTABLE']?.trim()
  if (envExecutable) {
    candidates.push({ path: envExecutable, channel: 'custom' })
  }

  for (const extra of options.extraCandidates ?? []) {
    const trimmed = extra.trim()
    if (trimmed) {
      candidates.push({ path: trimmed, channel: inferChannel(trimmed) })
    }
  }

  if (!options.skipDefaultCandidates) {
    if (platform === 'win32') {
      for (const candidate of defaultWindowsBrowserCandidates(env)) {
        candidates.push(candidate)
      }
      const localAppData = env['LOCALAPPDATA']?.trim()
      if (localAppData) {
        candidates.push(
          { path: join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe'), channel: 'chrome' },
          { path: join(localAppData, 'Microsoft', 'Edge', 'Application', 'msedge.exe'), channel: 'edge' },
          { path: join(localAppData, 'Chromium', 'Application', 'chrome.exe'), channel: 'chromium' },
        )
      }
    } else {
      for (const candidate of POSIX_BROWSER_CANDIDATES) {
        candidates.push(candidate)
      }
    }
  }

  if (!options.skipPathLookup) {
    const pathValue = env['PATH'] ?? env['Path'] ?? ''
    for (const dir of pathValue.split(delimiter)) {
      const trimmedDir = dir.trim()
      if (!trimmedDir) continue
      for (const binary of PATH_BROWSER_BINARIES) {
        for (const name of binary.names) {
          candidates.push({ path: join(trimmedDir, name), channel: binary.channel })
        }
      }
    }
  }

  const seen = new Set<string>()
  for (const candidate of candidates) {
    if (seen.has(candidate.path)) continue
    seen.add(candidate.path)
    checkedPaths.push(candidate.path)
    if (isExistingFile(candidate.path)) {
      return {
        available: true,
        executablePath: candidate.path,
        channel: candidate.channel,
      }
    }
  }

  return {
    available: false,
    code: 'browser-driver-unavailable',
    reason: 'No Chrome, Edge, or Chromium browser executable was found. Set TZS_BROWSER_EXECUTABLE or install Chrome/Edge.',
    checkedPaths,
  }
}
