/**
 * Durable record of external plugins that failed to activate on startup.
 *
 * The Loader keeps `state: 'failed'` and `lastError` in memory, and the Host
 * writes the same reason to stderr — which the Shell used to discard. This file
 * makes the reason survive on disk so a bare `exit 1` or a restarted Shell can
 * still explain what refused to load.
 */

import { appendFileSync, mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'

/** File name under the Host state directory. */
export const PLUGIN_FAILURE_LOG = 'plugin-failures.jsonl'

/**
 * Append one failure line to `<stateDir>/plugin-failures.jsonl`.
 * @param stateDir - Host state directory.
 * @param pluginId - the external plugin that failed.
 * @param message - the load error's message.
 */
export function recordPluginFailure(stateDir: string, pluginId: string, message: string): void {
  try {
    const dir = resolve(stateDir)
    mkdirSync(dir, { recursive: true })
    appendFileSync(join(dir, PLUGIN_FAILURE_LOG), `${JSON.stringify({ at: new Date().toISOString(), pluginId, message })}\n`, 'utf8')
  } catch {
    // Diagnostics are best-effort: a read-only state directory must not fail the boot.
  }
}
