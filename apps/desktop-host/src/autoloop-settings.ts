// reuse-exempt: The Desktop Host owns the managed Autoloop schema and listener handoff.
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { constants, createReadStream } from 'node:fs'
import { access, lstat, readFile, realpath, rm, stat } from 'node:fs/promises'
import { delimiter, isAbsolute, join, parse, resolve } from 'node:path'
import { promisify } from 'node:util'
import { writeFileAtomic } from '@tzs/atomic-write'
import { cronClock, type AutoloopRule } from '@tzs/autoloop-kernel'
import { ApiError, invalidParams } from '@tzs/contracts'
import { readAutoloopConfig, startAutoloop, type AutoloopDispatch, type AutoloopHostConfig, type HostedAutoloop } from './autoloop-runtime.ts'

type FeishuStatus = 'off' | 'listening' | 'unavailable'
type Rule = Pick<AutoloopRule, 'name' | 'prompt' | 'when'> & { readonly enabled: boolean }
type MissingCli = 'missing' | 'unapproved' | 'invalid'
export interface LarkCliApproval { readonly path: string; readonly sha256: string }
interface Probe {
  readonly available: boolean
  readonly version?: string
  readonly eventConsume: boolean
  readonly authenticated: boolean
  readonly reason?: MissingCli | 'unsupported' | 'unauthenticated'
}
interface Config {
  readonly enabled: boolean
  readonly workspaceDir: string
  readonly feishu: {
    readonly enabled: boolean
    readonly userId: string
    readonly answerers: readonly string[]
    readonly larkCliPath?: string
  }
  readonly rules: readonly Rule[]
}
interface ConfigView {
  readonly config: Config
  readonly feishu: FeishuStatus
  readonly probe: Probe | null
  readonly readOnly: boolean
}

const MAX_CONFIG_BYTES = 256 * 1024
const exec = promisify(execFile)

function record(input: unknown, allowed: readonly string[], field: string): Record<string, unknown> {
  if (input === null || typeof input !== 'object' || Array.isArray(input)
    || Object.keys(input).some(key => !allowed.includes(key))) invalidParams(field, 'Unexpected configuration fields')
  return input as Record<string, unknown>
}
function bool(input: unknown, field: string): boolean {
  if (typeof input !== 'boolean') invalidParams(field, 'Expected a boolean')
  return input
}
function nonempty(input: unknown, field: string, max: number): string {
  if (typeof input !== 'string' || input.trim() === '' || input.length > max || input.includes('\0')) {
    invalidParams(field, 'Expected a nonempty string within the length limit')
  }
  return input
}
function localPath(input: unknown, field: string): string {
  const value = nonempty(input, field, 4096)
  if (!isAbsolute(value) || value !== value.trim() || /^[\\/]{2}/u.test(value)
    || /[\u0000-\u001F\u007F]/u.test(value)
    || (process.platform === 'win32' && (!/^[A-Za-z]:[\\/]/u.test(value) || /[:*?"<>|]/u.test(value.slice(2))))) {
    invalidParams(field, 'Expected a local absolute path')
  }
  return resolve(value)
}
function openId(value: unknown, field: string): string {
  if (typeof value !== 'string' || !/^ou_[A-Za-z0-9_-]{1,125}$/u.test(value)) invalidParams(field, 'Expected a Feishu open_id')
  return value
}
function ruleKey(value: unknown, field: string): string {
  if (typeof value !== 'string' || !/^[\p{L}\p{N}_ -]{1,80}$/u.test(value) || value.trim() !== value || value === '') {
    invalidParams(field, 'Expected a name using letters, numbers, spaces, hyphens, or underscores')
  }
  return value
}

export function parseManagedAutoloopConfig(input: unknown): Config {
  const { enabled, workspaceDir, feishu, rules } = record(input, ['enabled', 'workspaceDir', 'feishu', 'rules'], 'config')
  const { enabled: feishuOn, userId, answerers, larkCliPath } = record(feishu,
    ['enabled', 'userId', 'answerers', 'larkCliPath'], 'feishu')
  const feishuEnabled = bool(feishuOn, 'feishu.enabled')
  const recipient = !feishuEnabled && userId === '' ? '' : openId(userId, 'feishu.userId')
  if (!Array.isArray(answerers) || answerers.length > 64) invalidParams('feishu.answerers', 'Expected at most 64 open_ids')
  const ids = answerers.map(value => openId(value, 'feishu.answerers'))
  if (new Set(ids).size !== ids.length) invalidParams('feishu.answerers', 'Duplicate open_id')
  if (!Array.isArray(rules) || rules.length > 64) invalidParams('rules', 'Expected at most 64 rules')
  const names = new Set<string>()
  const parsedRules = rules.map(item => {
    const entry = record(item, ['name', 'enabled', 'prompt', 'when'], 'rules')
    const name = ruleKey(entry['name'], 'rules.name')
    if (names.has(name)) invalidParams('rules.name', 'Duplicate rule name')
    names.add(name)
    const rawWhen = record(entry['when'], ['cron', 'timeZone', 'source', 'type'], 'rules.when')
    let when: Rule['when']
    if ('cron' in rawWhen || 'timeZone' in rawWhen) {
      if ('source' in rawWhen || 'type' in rawWhen) invalidParams('rules.when', 'Choose a schedule or an event')
      const cron = nonempty(rawWhen['cron'], 'rules.when.cron', 160)
      const timeZone = nonempty(rawWhen['timeZone'], 'rules.when.timeZone', 128)
      try { cronClock(cron, timeZone) } catch { invalidParams('rules.when.cron', 'Expected a valid five-field cron and IANA time zone') }
      when = { cron, timeZone }
    } else {
      const source = ruleKey(rawWhen['source'], 'rules.when.source')
      // Event types commonly contain dots (e.g. issue.comment).
      const type = nonempty(rawWhen['type'], 'rules.when.type', 128)
      if (type !== type.trim() || !/^[\w.-]+$/u.test(type)) invalidParams('rules.when.type', 'Invalid event type')
      when = { source, type }
    }
    return { name, enabled: bool(entry['enabled'], 'rules.enabled'), prompt: nonempty(entry['prompt'], 'rules.prompt', 8_192), when }
  })
  const active = bool(enabled, 'enabled')
  const config = {
    enabled: active, workspaceDir: workspaceDir === '' && !active ? '' : localPath(workspaceDir, 'workspaceDir'),
    feishu: { enabled: feishuEnabled, userId: recipient, answerers: ids,
      ...(larkCliPath === undefined ? {} : { larkCliPath: localPath(larkCliPath, 'feishu.larkCliPath') }) },
    rules: parsedRules,
  }
  if (Buffer.byteLength(JSON.stringify(config)) > MAX_CONFIG_BYTES) invalidParams('config', 'Configuration is too large')
  return config
}

function isWindowsExecutable(path: string): boolean {
  return process.platform !== 'win32' || /\.exe$/iu.test(path)
}

function samePath(a: string, b: string): boolean {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

type BinaryResolution = { readonly binary: string } | { readonly reason: MissingCli }

async function resolveLarkCli(selected: string | undefined, approval: LarkCliApproval | undefined): Promise<BinaryResolution> {
  if (selected !== undefined) {
    if (!isWindowsExecutable(selected)) return { reason: 'invalid' }
    if (approval === undefined || !samePath(selected, approval.path)) return { reason: 'unapproved' }
    try {
      const canonical = await realpath(selected)
      if (!samePath(selected, canonical) || !isWindowsExecutable(canonical) || !(await stat(canonical)).isFile()) return { reason: 'invalid' }
      const hash = createHash('sha256')
      for await (const chunk of createReadStream(canonical)) hash.update(chunk as Buffer)
      if (hash.digest('hex') !== approval.sha256.toLowerCase()) return { reason: 'unapproved' }
      await access(canonical, constants.X_OK)
      return { binary: canonical }
    } catch { return { reason: 'missing' } }
  }
  const executable = process.platform === 'win32' ? 'lark-cli.exe' : 'lark-cli'
  for (const raw of (process.env['PATH'] ?? '').split(delimiter)) {
    // Never search the assigned workspace, a relative PATH entry, or the current directory.
    const dir = raw.replace(/^"(.*)"$/u, '$1')
    if (!isAbsolute(dir) || /^[\\/]{2}/u.test(dir)) continue
    const candidate = join(dir, executable)
    try {
      const binary = await realpath(candidate)
      if (!isWindowsExecutable(binary) || /^[\\/]{2}/u.test(binary) || !(await stat(binary)).isFile()) continue
      await access(binary, constants.X_OK)
      return { binary }
    } catch { /* Try the next absolute PATH entry. */ }
  }
  return { reason: 'missing' }
}

type CliResolver = () => Promise<BinaryResolution>

function probeOutput(binary: string, args: string[]) {
  return exec(binary, args, {
    cwd: parse(binary).dir, encoding: 'utf8', timeout: 4_000, maxBuffer: 64 * 1024, windowsHide: true,
  }).then(({ stdout }) => stdout, () => undefined)
}

function botAuthenticated(stdout: string | undefined): boolean {
  if (stdout === undefined) return false
  try {
    // This is only local CLI identity availability, not remote connection authentication.
    const data = JSON.parse(stdout) as { identities?: { bot?: { available?: unknown } } }
    return data.identities?.bot?.available === true
  } catch { return false }
}

async function probeCli(resolveCli: CliResolver): Promise<Probe> {
  const executable = await resolveCli()
  if ('reason' in executable) {
    return { available: false, eventConsume: false, authenticated: false, reason: executable.reason }
  }
  const versionOutput = await probeOutput(executable.binary, ['--version'])
  const version = /^(?:lark-cli(?: version)?\s+)?v?(\d{1,6}\.\d{1,6}\.\d{1,6}(?:-[0-9A-Za-z.-]{1,40})?)\s*$/iu.exec(versionOutput?.trim() ?? '')?.[1]
  if (version === undefined) return { available: false, eventConsume: false, authenticated: false, reason: 'invalid' }
  // Revalidate the approved binary at every spawn and use fixed read-only arguments.
  const invoke = async (args: string[]) => {
    const current = await resolveCli()
    return 'binary' in current && samePath(current.binary, executable.binary) ? probeOutput(current.binary, args) : undefined
  }
  const [help, auth] = await Promise.all([invoke(['event', 'consume', '--help']), invoke(['auth', 'status', '--json'])])
  const eventConsume = /^\s*lark-cli event consume\s+/mu.test(help ?? '')
  const authenticated = botAuthenticated(auth)
  return {
    available: true, version, eventConsume, authenticated,
    ...(!eventConsume ? { reason: 'unsupported' as const } : !authenticated ? { reason: 'unauthenticated' as const } : {}),
  }
}

function defaultConfig(): Config {
  return { enabled: false, workspaceDir: '', feishu: { enabled: false, userId: '', answerers: [] }, rules: [] }
}

function runtimeConfig(config: Config): AutoloopHostConfig {
  return {
    enabled: config.enabled, workspaceDir: config.workspaceDir,
    rules: config.rules.filter(rule => rule.enabled).map(({ name, prompt, when }) => ({ name, prompt, when, agent: 'desktop-autoloop' })),
    ...(config.feishu.enabled ? { feishu: { userId: config.feishu.userId, answerers: config.feishu.answerers,
      ...(config.feishu.larkCliPath === undefined ? {} : { larkCliPath: config.feishu.larkCliPath }) } } : {}),
  }
}

export async function createAutoloopSettings(
  stateDir: string, recipeDir: string, explicitConfig: string | undefined,
  dispatch: (workspaceDir: string) => AutoloopDispatch, log: (message: string) => void,
  approval: () => LarkCliApproval | undefined,
): Promise<HostedAutoloop & { refreshCliApproval(): void }> {
  const file = join(stateDir, 'autoloop-config.json')
  const explicit = explicitConfig === undefined ? undefined : await readAutoloopConfig(explicitConfig)
  let stored: Config | undefined
  if (explicitConfig === undefined) {
    try {
      const info = await lstat(file)
      if (!info.isFile() || info.size > MAX_CONFIG_BYTES) throw new Error('Invalid Autoloop configuration file')
      const parsed = parseManagedAutoloopConfig(JSON.parse(await readFile(file, 'utf8')))
      if (parsed.enabled && !await workspaceExists(parsed.workspaceDir)) throw new Error('Invalid Autoloop workspace')
      stored = parsed
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException | null)?.code !== 'ENOENT') log('Stored Autoloop settings are invalid; automation remains disabled')
    }
  }

  const readOnly = explicit !== undefined
  const legacyView: Config | undefined = explicit === undefined ? undefined : {
    enabled: explicit.enabled !== false, workspaceDir: explicit.workspaceDir,
    feishu: { enabled: explicit.feishu !== undefined && explicit.feishu.enabled !== false,
      userId: explicit.feishu?.userId ?? '', answerers: explicit.feishu?.answerers ?? [],
      ...(explicit.feishu?.larkCliPath === undefined ? {} : { larkCliPath: explicit.feishu.larkCliPath }) },
    rules: explicit.rules?.map(({ name, prompt, when }) => ({ name, prompt, when, enabled: true })) ?? [],
  }
  const selected = () => legacyView ?? stored ?? defaultConfig()
  const resolver = (path: string | undefined): CliResolver => () => resolveLarkCli(path, approval())
  const start = async (config: Config) => {
    const runtime = explicit ?? runtimeConfig(config)
    const cli = resolver(config.feishu.larkCliPath)
    return startAutoloop(stateDir, recipeDir, runtime, dispatch(runtime.workspaceDir), log, undefined, async () => {
      const picked = await cli()
      if ('reason' in picked) throw new Error('Feishu CLI is unavailable')
      return picked.binary
    })
  }
  let startupFailed = false
  let active: HostedAutoloop | undefined
  try { active = await start(selected()) }
  catch (error) {
    if (readOnly) throw error
    startupFailed = true
    log('Managed Autoloop could not start; it remains disarmed until settings are reapplied')
    active = await start(defaultConfig())
  }
  let operations = Promise.resolve()
  let closed = false
  let cached: { path: string | undefined; expires: number; value: Promise<Probe> } | undefined
  const queue = <T>(operation: () => Promise<T>): Promise<T> => {
    const result = operations.then(operation)
    operations = result.then(() => {}, () => {})
    return result
  }
  const probe = (path: string | undefined, refresh = false): Promise<Probe> => {
    if (cached?.path === path && cached !== undefined && (!refresh || cached.expires === Infinity) && Date.now() < cached.expires) return cached.value
    const work = { path, expires: Infinity, value: probeCli(resolver(path)) }
    cached = work
    void work.value.then(() => { work.expires = Date.now() + 15_000 }, () => { work.expires = 0 })
    return work.value
  }
  const status = () => {
    const snapshot = active?.status()
    return { ...snapshot, feishu: startupFailed && selected().enabled && selected().feishu.enabled
      ? 'unavailable' as const : snapshot?.feishu ?? 'off' as const }
  }
  const view = async (): Promise<ConfigView> => {
    const config = selected()
    const path = config.feishu.larkCliPath
    const result = cached !== undefined && cached.path === path ? await cached.value
      : config.enabled && config.feishu.enabled ? await probe(path) : null
    return { config, feishu: status().feishu, readOnly, probe: result }
  }
  const current = () => {
    if (active === undefined || closed) throw new ApiError('conflict', 'Autoloop runtime is restarting')
    return active
  }

  return {
    status, why: id => current().why(id), wakeups: rule => current().wakeups(rule),
    mutate: (input, actor) => current().mutate(input, actor),
    settings: {
      get: view,
      probe: async input => {
        const body = record(input, ['larkCliPath'], 'probe')
        const path = body['larkCliPath'] === undefined ? undefined : localPath(body['larkCliPath'], 'larkCliPath')
        return probe(path, true)
      },
      put: async input => {
        const next = parseManagedAutoloopConfig(input)
        await queue(async () => {
          if (readOnly) throw new ApiError('conflict', 'Autoloop is using an explicit command-line configuration')
          if (next.enabled && !await workspaceExists(next.workspaceDir)) invalidParams('workspaceDir', 'Workspace must be an existing local directory')
          if (next.enabled && next.feishu.enabled && next.feishu.larkCliPath !== undefined) {
            const cli = await resolver(next.feishu.larkCliPath)()
            if ('reason' in cli) invalidParams('feishu.larkCliPath', 'Select and approve this executable in the desktop Shell first')
          }
          const before = stored
          const previous = current()
          await writeFileAtomic(file, serialize(next), { mode: 0o600, dirMode: 0o700 })
          active = undefined
          try {
            await previous.close()
            active = await start(next)
            stored = next
            startupFailed = false
          } catch (error) {
            if (before === undefined) await rm(file, { force: true })
            else await writeFileAtomic(file, serialize(before), { mode: 0o600, dirMode: 0o700 })
            try { active = await start(selected()); startupFailed = false }
            catch {
              startupFailed = true
              log('Autoloop could not restore its previous runtime')
              active = await start(defaultConfig())
            }
            throw error
          }
        })
        return view()
      },
    },
    refreshCliApproval() {
      cached = undefined
      const config = selected()
      const chosen = config.feishu.larkCliPath
      const pin = approval()
      if (chosen === undefined || pin === undefined || !samePath(chosen, pin.path)
        || !config.enabled || !config.feishu.enabled || status().feishu !== 'unavailable') return
      // A late Shell pin can arrive after the existing watch loop entered reconnect backoff.
      void queue(async () => {
        if (closed || selected().feishu.larkCliPath !== chosen || status().feishu === 'listening') return
        const previous = active
        active = undefined
        await previous?.close()
        try { active = await start(selected()); startupFailed = false }
        catch {
          startupFailed = true
          active = await start(defaultConfig())
          log('Autoloop could not reload the approved Feishu CLI')
        }
      }).catch(() => log('Autoloop could not reload the approved Feishu CLI'))
    },
    close() {
      return queue(async () => {
        if (closed) return
        closed = true
        await active?.close()
        active = undefined
      })
    },
  }
}

async function workspaceExists(path: string): Promise<boolean> {
  try { return !/^[\\/]{2}/u.test(await realpath(path)) && (await stat(path)).isDirectory() }
  catch { return false }
}

function serialize(config: Config): string {
  return JSON.stringify(config) + '\n'
}
