// reuse-exempt: Shell-specific CUA settings and native-confirmation boundary.
import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { parseDesktopAllowlist } from '@tzs/desktop-cua/src/allowlist.ts'

export { CUA_SETTINGS_CHANNELS } from './desktop-settings-channels.ts'

export interface CuaSettingsRule {
  readonly windowTitle: string
  readonly processName: string
  readonly executablePath?: string
}

export interface CuaSettingsState {
  readonly supported: boolean
  readonly enabled: boolean
  readonly hotkeyRegistered: boolean
  readonly rules: readonly CuaSettingsRule[]
  readonly status: 'armed' | 'off' | 'hotkey-conflict'
  readonly lastKillAt: string | null
}

export interface CuaSettingsApi {
  getState(): Promise<CuaSettingsState>
  saveAllowlist(rules: readonly CuaSettingsRule[]): Promise<CuaSettingsState>
  setEnabled(enabled: boolean): Promise<CuaSettingsState>
  kill(): Promise<CuaSettingsState>
}

export function requireCuaSettingsSender(trusted: boolean): void {
  if (!trusted) throw new Error('桌面控制仅供受信任主窗口使用 / Untrusted CUA settings sender')
}

type Confirm = (kind: 'save' | 'enable', rules: readonly CuaSettingsRule[]) => Promise<boolean>

export function createCuaSettingsActions(options: {
  supported: boolean
  path: string
  snapshot: () => Pick<CuaSettingsState, 'enabled' | 'hotkeyRegistered' | 'status' | 'lastKillAt'>
  enable: (path: string, sha256: string) => Promise<void>
  kill: () => Promise<void>
}) {
  let changing = false
  let epoch = 0
  const managed = (raw: unknown): readonly CuaSettingsRule[] => {
    const rules = parseDesktopAllowlist(raw)
    return rules.map(({ windowTitle, processName, executablePath, windowHandle }) => {
      if (windowHandle !== undefined) throw new Error('设置页仅支持标题与进程名 / Settings require title and process name')
      return { windowTitle, processName, ...(executablePath === undefined ? {} : { executablePath }) }
    })
  }
  const readPolicy = (): { rules: readonly CuaSettingsRule[]; sha256: string } => {
    const stat = lstatSync(options.path, { throwIfNoEntry: false })
    if (stat === undefined) return { rules: [], sha256: '' }
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 512 * 1024) throw new Error('Invalid CUA policy file')
    const bytes = readFileSync(options.path)
    if (bytes.length > 512 * 1024) throw new Error('Invalid CUA policy file')
    return { rules: managed(JSON.parse(bytes.toString('utf8'))), sha256: createHash('sha256').update(bytes).digest('hex') }
  }
  const state = (): CuaSettingsState => {
    let rules: readonly CuaSettingsRule[] = []
    if (options.supported) {
      try { rules = readPolicy().rules } catch { /* invalid policy is never armed */ }
    }
    return { supported: options.supported, ...options.snapshot(), rules }
  }
  const change = async (operation: () => Promise<void>): Promise<CuaSettingsState> => {
    if (!options.supported) throw new Error('此平台不支持桌面控制 / CUA is unavailable on this platform')
    if (changing) throw new Error('另一个设置操作正在进行 / Another CUA settings change is in progress')
    changing = true
    try {
      await operation()
      return state()
    } finally {
      changing = false
    }
  }
  const mustConfirm = async (confirm: Confirm, kind: 'save' | 'enable', rules: readonly CuaSettingsRule[]) => {
    const previous = epoch
    if (!await confirm(kind, rules) || previous !== epoch) throw new Error('未确认修改 / Change not confirmed')
  }
  return {
    state,
    save: (raw: unknown, confirm: Confirm): Promise<CuaSettingsState> => change(async () => {
      const rules = managed(raw)
      await mustConfirm(confirm, 'save', rules)
      if (options.snapshot().enabled) await options.kill()
      const temporary = join(dirname(options.path), 'cua-allowlist-' + randomUUID() + '.tmp')
      try {
        writeFileSync(temporary, JSON.stringify(rules) + '\n', { flag: 'wx', encoding: 'utf8', mode: 0o600 })
        renameSync(temporary, options.path)
      } catch {
        try { unlinkSync(temporary) } catch { /* temporary file may not have been created */ }
        throw new Error('无法保存桌面控制白名单 / Could not save the CUA allowlist')
      }
    }),
    setEnabled: (enabled: unknown, confirm: Confirm): Promise<CuaSettingsState> => {
      if (enabled === false) return stop()
      return change(async () => {
        if (enabled !== true) throw new Error('Invalid CUA setting')
        if (options.snapshot().enabled) return
        const { rules, sha256 } = readPolicy()
        if (rules.length === 0) throw new Error('请先保存白名单 / Save the CUA allowlist first')
        await mustConfirm(confirm, 'enable', rules)
        await options.enable(options.path, sha256)
      })
    },
    kill: stop,
    invalidate: () => { epoch += 1 },
  }

  async function stop(): Promise<CuaSettingsState> {
    // Emergency requests must never wait behind a native confirmation.
    epoch += 1
    await options.kill()
    return state()
  }
}
