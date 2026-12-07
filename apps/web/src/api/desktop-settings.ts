// reuse-exempt: Contracts for Tzs-specific desktop settings.
export interface AutoloopRule {
  name: string
  enabled: boolean
  prompt: string
  when: { cron: string; timeZone: string } | { source: string; type: string }
}
export interface AutoloopConfig {
  enabled: boolean
  workspaceDir: string
  feishu: { enabled: boolean; userId: string; answerers: string[]; larkCliPath?: string }
  rules: AutoloopRule[]
}
export interface FeishuProbe {
  available: boolean
  version?: string
  eventConsume: boolean
  authenticated: boolean
  reason?: 'missing' | 'unapproved' | 'invalid' | 'unsupported' | 'unauthenticated'
}
export interface AutoloopSettingsView {
  config: AutoloopConfig
  feishu: 'off' | 'listening' | 'unavailable'
  probe: FeishuProbe | null
  readOnly: boolean
}
export interface CuaSettingsRule {
  windowTitle: string
  processName: string
  executablePath?: string
}
export interface CuaSettingsState {
  supported: boolean
  enabled: boolean
  hotkeyRegistered: boolean
  rules: readonly CuaSettingsRule[]
  status: 'armed' | 'off' | 'hotkey-conflict'
  lastKillAt: string | null
}
export interface CuaSettingsBridge {
  getState(): Promise<CuaSettingsState>
  saveAllowlist(rules: readonly CuaSettingsRule[]): Promise<CuaSettingsState>
  setEnabled(enabled: boolean): Promise<CuaSettingsState>
  kill(): Promise<CuaSettingsState>
}
export function desktopCua(): CuaSettingsBridge | undefined {
  if (typeof window === 'undefined') return undefined
  const cua = (window as Window & { dshDesktop?: { cua?: Partial<CuaSettingsBridge> } }).dshDesktop?.cua
  if (!cua?.getState || !cua.saveAllowlist || !cua.setEnabled || !cua.kill) return undefined
  return cua as CuaSettingsBridge
}
