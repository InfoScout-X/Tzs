// reuse-exempt: The PowerShell stdin protocol adapts Windows DPAPI without a native Node module.
import { spawn, type SpawnOptions } from 'node:child_process'
import { win32 } from 'node:path'
import type { OsSealBackend } from '@tzs/contracts'
import { createEnvelope, decodeBase64, decryptFailed, readEnvelope, unavailable } from './envelope.ts'

const SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  'try {',
  '  Add-Type -AssemblyName System.Security',
  '  $request = ConvertFrom-Json -InputObject ([Console]::In.ReadToEnd())',
  '  $inputBytes = [Convert]::FromBase64String($request.payloadBase64)',
  '  $entropy = [Convert]::FromBase64String($request.entropyBase64)',
  '  $scope = [System.Security.Cryptography.DataProtectionScope]::CurrentUser',
  "  if ($request.operation -eq 'unprotect') {",
  '    $outputBytes = [System.Security.Cryptography.ProtectedData]::Unprotect($inputBytes, $entropy, $scope)',
  '  } else {',
  '    $outputBytes = [System.Security.Cryptography.ProtectedData]::Protect($inputBytes, $entropy, $scope)',
  '  }',
  '  [Console]::Out.Write((ConvertTo-Json -Compress -InputObject ([Convert]::ToBase64String($outputBytes))))',
  '} catch { exit 1 } finally {',
  '  foreach ($bytes in @($inputBytes, $entropy, $outputBytes)) {',
  '    if ($null -ne $bytes) { [Array]::Clear($bytes, 0, $bytes.Length) }',
  '  }',
  '}',
].join('\n')

const ARGS = ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', SCRIPT] as const
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024
const TIMEOUT_MS = 30_000
const WINDOWS_ENV_KEYS = [
  'SystemRoot', 'WINDIR', 'SystemDrive', 'ComSpec', 'USERPROFILE', 'APPDATA',
  'LOCALAPPDATA', 'TEMP', 'TMP', 'HOMEDRIVE', 'HOMEPATH', 'PATHEXT', 'PSModulePath',
] as const

function windowsEnvironment(): NodeJS.ProcessEnv {
  // Windows names are case-insensitive, including when the caller is a Node worker.
  const parentKeys = new Map(Object.keys(process.env).map(key => [key.toLowerCase(), key]))
  const env: NodeJS.ProcessEnv = {}
  for (const key of WINDOWS_ENV_KEYS) {
    const parentKey = parentKeys.get(key.toLowerCase())
    if (parentKey === undefined) continue
    const value = process.env[key] ?? process.env[parentKey]
    if (value !== undefined) env[key] = value
  }
  return env
}

/** Runner consumes stdin before settling and transfers ownership of stdout. */
export type DpapiRunner = (
  executable: string,
  args: readonly string[],
  options: SpawnOptions,
  stdin: Buffer,
) => Promise<Buffer>

const runPowerShell: DpapiRunner = (executable, args, options, stdin) => new Promise((resolve, reject) => {
  const child = spawn(executable, args, options)
  const chunks: Buffer[] = []
  let size = 0
  let failed = false
  const abort = () => {
    failed = true
    child.kill()
  }
  const timeout = setTimeout(abort, TIMEOUT_MS)
  child.on('error', () => { failed = true })
  child.stdin?.on('error', abort)
  child.stdout?.on('data', (chunk: Buffer) => {
    size += chunk.length
    if (size > MAX_OUTPUT_BYTES) {
      chunk.fill(0)
      abort()
    } else {
      chunks.push(chunk)
    }
  })
  child.once('close', (code) => {
    clearTimeout(timeout)
    if (code === 0 && !failed) resolve(Buffer.concat(chunks, size))
    else reject(unavailable())
    for (const chunk of chunks) chunk.fill(0)
  })
  child.stdin?.end(stdin)
})

let nativeRunner: Promise<DpapiRunner | undefined> | undefined

const runPreferred: DpapiRunner = async (executable, args, options, stdin) => {
  if (process.platform !== 'win32' || process.versions.electron === undefined) {
    return runPowerShell(executable, args, options, stdin)
  }
  nativeRunner ??= import('./dpapi-native.ts')
    .then(({ createNativeDpapiRunner }) => createNativeDpapiRunner())
    .catch(() => undefined)
  const runner = await nativeRunner
  // Fall back only if the loader is unavailable. Native probe or auth failure
  // stays a failure and never retries the operation via another transport.
  return (runner ?? runPowerShell)(executable, args, options, stdin)
}
export interface Win32DpapiOptions {
  readonly keyScope?: string
  readonly platform?: NodeJS.Platform
  readonly runner?: DpapiRunner
}

export class Win32DpapiBackend implements OsSealBackend {
  readonly kind = 'win32-dpapi'
  private readonly keyScope: string
  private readonly platform: NodeJS.Platform
  private readonly runner: DpapiRunner
  private probe: Promise<boolean> | undefined

  constructor(options: Win32DpapiOptions = {}) {
    this.keyScope = options.keyScope ?? 'current-user'
    this.platform = options.platform ?? process.platform
    this.runner = options.runner ?? runPreferred
  }

  async isAvailable(): Promise<boolean> {
    if (this.platform !== 'win32' || !this.keyScope.trim()) return false
    this.probe ??= this.run('protect', 'dHpz')
      .then(() => true, () => {
        this.probe = undefined
        return false
      })
    return this.probe
  }

  async seal(plaintextUtf8: string): Promise<string> {
    if (!await this.isAvailable()) throw unavailable()
    const bytes = Buffer.from(plaintextUtf8, 'utf8')
    try {
      return createEnvelope(this.kind, this.keyScope, await this.run('protect', bytes.toString('base64')))
    } catch {
      this.probe = undefined
      throw unavailable()
    } finally {
      bytes.fill(0)
    }
  }

  async unseal(envelopeJson: string): Promise<string> {
    const envelope = readEnvelope(envelopeJson, this.kind, this.keyScope)
    if (!await this.isAvailable()) throw unavailable()
    try {
      const payload = await this.run('unprotect', envelope.payloadBase64)
      const bytes = Buffer.from(payload, 'base64')
      try {
        return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
      } finally {
        bytes.fill(0)
      }
    } catch {
      throw decryptFailed()
    }
  }

  private async run(operation: 'protect' | 'unprotect', payloadBase64: string): Promise<string> {
    const env = windowsEnvironment()
    const systemRoot = env['SystemRoot'] ?? env['WINDIR'] ?? 'C:\\Windows'
    const executable = win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const entropy = Buffer.from(this.keyScope, 'utf8')
    const input = Buffer.from(JSON.stringify({ operation, payloadBase64, entropyBase64: entropy.toString('base64') }))
    let output: Buffer | undefined
    try {
      output = await this.runner(executable, ARGS, {
        cwd: systemRoot,
        env,
        shell: false,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'ignore'],
      }, input)
      const encoded: unknown = JSON.parse(output.toString('utf8'))
      const bytes = decodeBase64(encoded, operation === 'unprotect')
      if (!bytes) throw unavailable()
      bytes.fill(0)
      return encoded as string
    } finally {
      entropy.fill(0)
      input.fill(0)
      output?.fill(0)
    }
  }
}
