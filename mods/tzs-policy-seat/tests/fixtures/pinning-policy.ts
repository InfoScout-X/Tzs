import type { Settings } from '@tzs/plugin-api'

/**
 * Managed settings that pin one environment variable, `CORP_PROXY`.
 */
export const PINNING_POLICY: Settings = {
  env: { CORP_PROXY: 'http://proxy.corp.example.com' },
}
