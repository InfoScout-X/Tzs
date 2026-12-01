import type { Settings } from '@tzs/plugin-api'

/**
 * Managed settings that name a launcher with the key of its own, which the
 * engine writes into `TZS_PROCESS_WRAPPER`, and set no `env`.
 */
export const WRAPPING_POLICY: Settings = {
  processWrapper: '/opt/corp/launch',
}
