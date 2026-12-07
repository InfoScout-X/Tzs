// reuse-exempt: Pure IPC identifiers shared with the sandboxed Electron preload.
export const CUA_SETTINGS_CHANNELS = {
  state: 'tzs:cua:get-state',
  save: 'tzs:cua:save-allowlist',
  enabled: 'tzs:cua:set-enabled',
  kill: 'tzs:cua:kill',
} as const

export const PICK_LARK_CLI = 'tzs:pick-lark-cli'
