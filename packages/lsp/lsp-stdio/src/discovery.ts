/**
 * Auto-discovery of local language servers from `D:\Tools\lsp` and ambient `PATH`.
 * Never spawns a shell; checks known tool bundles and executable extensions directly.
 * @module @tzs/lsp-stdio/discovery
 */

import { existsSync, statSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import type { LspLocalServerConfig } from './index.ts'

/** Default local LSP toolchain directory configured for Tzs on Windows. */
export const DEFAULT_LSP_TOOLS_DIR = 'D:\\Tools\\lsp'

/** Supported language-server probe identifiers. */
export type LspLanguageKey = 'typescript' | 'python' | 'rust' | 'go' | 'java'

/** Options controlling local language-server discovery. */
export interface LspDiscoveryOptions {
  /** Root directory holding shared node-based LSP servers (default `D:\Tools\lsp`). */
  readonly toolsDir?: string
  /** Environment variables map for resolving `TZS_LSP_TOOLS_DIR` and `PATH` (default `process.env`). */
  readonly env?: Readonly<Record<string, string | undefined>>
  /** Platform override (default `process.platform`). */
  readonly platform?: NodeJS.Platform
  /** Node.js executable path used for JS-based LSP entrypoints (default `process.execPath`). */
  readonly nodeExecPath?: string
}

/** One discovered language server ready to pass to `LspStdio`. */
export interface DetectedLspServer {
  readonly id: LspLanguageKey
  readonly source: 'tools-dir' | 'path'
  readonly resolvedPath: string
  readonly config: LspLocalServerConfig
}

/** One language server that could not be located on disk. */
export interface MissingLspLanguage {
  readonly id: LspLanguageKey
  readonly code: 'lsp-server-unavailable'
  readonly extensions: readonly string[]
  readonly hint: string
}

/** Structured summary returned by {@link discoverLocalLspServers}. */
export interface LspDiscoveryResult {
  readonly servers: Record<string, LspLocalServerConfig>
  readonly detected: readonly DetectedLspServer[]
  readonly missing: readonly MissingLspLanguage[]
}

const TS_EXTENSIONS: Record<string, string> = {
  '.ts': 'typescript',
  '.tsx': 'typescriptreact',
  '.mts': 'typescript',
  '.cts': 'typescript',
  '.js': 'javascript',
  '.jsx': 'javascriptreact',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
}

const PY_EXTENSIONS: Record<string, string> = {
  '.py': 'python',
  '.pyi': 'python',
}

const RS_EXTENSIONS: Record<string, string> = {
  '.rs': 'rust',
}

const GO_EXTENSIONS: Record<string, string> = {
  '.go': 'go',
}

const JAVA_EXTENSIONS: Record<string, string> = {
  '.java': 'java',
}

function isFile(filePath: string): boolean {
  try {
    return existsSync(filePath) && statSync(filePath).isFile()
  } catch {
    return false
  }
}

function findOnPath(
  commandName: string,
  env: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform,
): string | undefined {
  const pathValue = env['PATH'] ?? env['Path'] ?? ''
  if (!pathValue) return undefined
  const exts = platform === 'win32'
    ? (env['PATHEXT'] ?? '.EXE;.CMD;.BAT;.COM').split(';').map(e => e.trim().toLowerCase()).filter(Boolean)
    : ['']
  for (const dir of pathValue.split(delimiter)) {
    const trimmed = dir.trim()
    if (!trimmed) continue
    if (isFile(join(trimmed, commandName))) {
      return join(trimmed, commandName)
    }
    for (const ext of exts) {
      if (!ext) continue
      const candidate = join(trimmed, `${commandName}${ext}`)
      if (isFile(candidate)) return candidate
    }
  }
  return undefined
}

/**
 * Discover installed local language servers in `toolsDir` (default `D:\Tools\lsp`) and `PATH`.
 * Missing servers are recorded under `missing` with `lsp-server-unavailable` rather than throwing.
 */
export function discoverLocalLspServers(options: LspDiscoveryOptions = {}): LspDiscoveryResult {
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const toolsDir = options.toolsDir ?? env['TZS_LSP_TOOLS_DIR'] ?? DEFAULT_LSP_TOOLS_DIR
  const nodeExecPath = options.nodeExecPath ?? process.execPath

  const servers: Record<string, LspLocalServerConfig> = {}
  const detected: DetectedLspServer[] = []
  const missing: MissingLspLanguage[] = []

  // 1. TypeScript / JavaScript (`typescript-language-server`)
  const tsCli = join(toolsDir, 'node_modules', 'typescript-language-server', 'lib', 'cli.mjs')
  if (isFile(tsCli)) {
    const config: LspLocalServerConfig = {
      command: nodeExecPath,
      args: [tsCli, '--stdio'],
      extensionToLanguage: { ...TS_EXTENSIONS },
    }
    servers['typescript'] = config
    detected.push({ id: 'typescript', source: 'tools-dir', resolvedPath: tsCli, config })
  } else {
    const onPath = findOnPath('typescript-language-server', env, platform)
    if (onPath) {
      const config: LspLocalServerConfig = {
        command: onPath,
        args: ['--stdio'],
        extensionToLanguage: { ...TS_EXTENSIONS },
      }
      servers['typescript'] = config
      detected.push({ id: 'typescript', source: 'path', resolvedPath: onPath, config })
    } else {
      missing.push({
        id: 'typescript',
        code: 'lsp-server-unavailable',
        extensions: Object.keys(TS_EXTENSIONS),
        hint: `Install typescript-language-server into ${toolsDir} or add it to PATH.`,
      })
    }
  }

  // 2. Python (`pyright`)
  const pyEntry = join(toolsDir, 'node_modules', 'pyright', 'langserver.index.js')
  if (isFile(pyEntry)) {
    const config: LspLocalServerConfig = {
      command: nodeExecPath,
      args: [pyEntry, '--stdio'],
      extensionToLanguage: { ...PY_EXTENSIONS },
    }
    servers['python'] = config
    detected.push({ id: 'python', source: 'tools-dir', resolvedPath: pyEntry, config })
  } else {
    const onPath = findOnPath('pyright-langserver', env, platform)
    if (onPath) {
      const config: LspLocalServerConfig = {
        command: onPath,
        args: ['--stdio'],
        extensionToLanguage: { ...PY_EXTENSIONS },
      }
      servers['python'] = config
      detected.push({ id: 'python', source: 'path', resolvedPath: onPath, config })
    } else {
      missing.push({
        id: 'python',
        code: 'lsp-server-unavailable',
        extensions: Object.keys(PY_EXTENSIONS),
        hint: `Install pyright into ${toolsDir} or add pyright-langserver to PATH.`,
      })
    }
  }

  // 3. Rust (`rust-analyzer`)
  const rustBin = findOnPath('rust-analyzer', env, platform)
  if (rustBin) {
    const config: LspLocalServerConfig = {
      command: rustBin,
      args: [],
      extensionToLanguage: { ...RS_EXTENSIONS },
    }
    servers['rust'] = config
    detected.push({ id: 'rust', source: 'path', resolvedPath: rustBin, config })
  } else {
    missing.push({
      id: 'rust',
      code: 'lsp-server-unavailable',
      extensions: Object.keys(RS_EXTENSIONS),
      hint: 'Install rust-analyzer and ensure it is available on PATH.',
    })
  }

  // 4. Go (`gopls`)
  const goBin = findOnPath('gopls', env, platform)
  if (goBin) {
    const config: LspLocalServerConfig = {
      command: goBin,
      args: ['serve'],
      extensionToLanguage: { ...GO_EXTENSIONS },
    }
    servers['go'] = config
    detected.push({ id: 'go', source: 'path', resolvedPath: goBin, config })
  } else {
    missing.push({
      id: 'go',
      code: 'lsp-server-unavailable',
      extensions: Object.keys(GO_EXTENSIONS),
      hint: 'Install gopls (`go install golang.org/x/tools/gopls@latest`) and add it to PATH.',
    })
  }

  // 5. Java (`jdtls`)
  const jdtlsBundled = join(toolsDir, 'jdtls', 'bin', platform === 'win32' ? 'jdtls.bat' : 'jdtls')
  const jdtlsBundledNoExt = join(toolsDir, 'jdtls', 'bin', 'jdtls')
  const jdtlsToolPath = isFile(jdtlsBundled) ? jdtlsBundled : (isFile(jdtlsBundledNoExt) ? jdtlsBundledNoExt : undefined)
  if (jdtlsToolPath) {
    const config: LspLocalServerConfig = {
      command: jdtlsToolPath,
      args: [],
      extensionToLanguage: { ...JAVA_EXTENSIONS },
    }
    servers['java'] = config
    detected.push({ id: 'java', source: 'tools-dir', resolvedPath: jdtlsToolPath, config })
  } else {
    const onPath = findOnPath('jdtls', env, platform)
    if (onPath) {
      const config: LspLocalServerConfig = {
        command: onPath,
        args: [],
        extensionToLanguage: { ...JAVA_EXTENSIONS },
      }
      servers['java'] = config
      detected.push({ id: 'java', source: 'path', resolvedPath: onPath, config })
    } else {
      missing.push({
        id: 'java',
        code: 'lsp-server-unavailable',
        extensions: Object.keys(JAVA_EXTENSIONS),
        hint: `Install Eclipse JDT.LS into ${join(toolsDir, 'jdtls')} or add jdtls to PATH.`,
      })
    }
  }

  return { servers, detected, missing }
}
