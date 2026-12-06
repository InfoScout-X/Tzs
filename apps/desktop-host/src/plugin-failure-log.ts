/**
 * Durable record of external plugins that failed to activate — or misbehaved
 * asynchronously after activation.
 *
 * The Loader keeps `state: 'failed'` and `lastError` in memory, and the Host
 * writes the same reason to stderr — which the Shell used to discard. This file
 * makes the reason survive on disk so a bare `exit 1` or a restarted Shell can
 * still explain what refused to load. The process guard below covers the other
 * half: a plugin promise that rejects after `apply()` returned used to reach
 * Node's default handler and take the whole Host down.
 */

import { appendFileSync, mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'

/** File name under the Host state directory. */
export const PLUGIN_FAILURE_LOG = 'plugin-failures.jsonl'

/** Render any thrown value (Error, string, rejection reason) as one diagnostic line. */
export function describePluginFailure(reason: unknown): string {
  if (reason instanceof Error) return reason.stack ?? `${reason.name}: ${reason.message}`
  if (typeof reason === 'string') return reason
  try {
    return JSON.stringify(reason)
  } catch {
    return String(reason)
  }
}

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

/**
 * Keep a plugin's late asynchronous failure from terminating the Host.
 *
 * `apply()` returning does not end a plugin's lifetime: timers, providers and
 * account refreshers keep running, and a rejected promise in one of them reaches
 * Node's default `unhandledRejection` behaviour (exit 1). Once at least one
 * external plugin is enabled, the Host answers both channels with a durable line
 * instead of dying; the plugin surface that raised it is already degraded, and
 * every other plugin plus the desktop stays up.
 *
 * @param stateDir - Host state directory the failure is recorded under.
 * @returns disposer removing both listeners (tests and shutdown).
 */
export function installExternalPluginProcessGuard(stateDir: string): () => void {
  const report = (kind: string, reason: unknown): void => {
    const message = describePluginFailure(reason)
    try {
      process.stderr.write(`tzs-desktop-host: external plugin ${kind}: ${message}\n`)
    } catch {
      // stderr can be closed while the Shell is tearing down; the file still gets the record.
    }
    recordPluginFailure(stateDir, 'external-plugin', `${kind}: ${message}`)
  }
  const onRejection = (reason: unknown): void => { report('unhandled rejection', reason) }
  const onException = (error: unknown): void => { report('uncaught exception', error) }
  process.on('unhandledRejection', onRejection)
  process.on('uncaughtException', onException)
  return () => {
    process.off('unhandledRejection', onRejection)
    process.off('uncaughtException', onException)
  }
}
