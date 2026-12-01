/**
 * The launcher's ownership of the orchestration state directory.
 *
 * <p>The Host is the only process allowed to hold this directory: `openStateDirectory` takes the
 * single-Host lock before touching the file, so a second Host — a stray window, a leftover
 * process, a restart racing its predecessor — fails at open instead of writing to the same
 * database. Providing the opened handle as a service keeps that ownership visible to plugins
 * rather than leaving an ambient global for them to reach through.
 * @module @tzs/cli/state-service
 */

import type { Context } from '@tzs/cordis'
import type { OpenedState } from '@tzs/orchestration-store'

declare module '@tzs/cordis' {
  interface Context {
    /**
     * The opened orchestration state directory. Present only while the launcher holds it; a
     * plugin that needs it declares `inject: ['orchestratorState']` so the Loader keeps the
     * plugin pending until the directory is open, instead of observing a half-initialised Host.
     */
    orchestratorState: OpenedState
  }
}

/**
 * Publishes an opened state directory as the `orchestratorState` service.
 * @param ctx - host context the service is provided on.
 * @param opened - the locked state directory this Host owns.
 */
export function provideStateDirectory(ctx: Context, opened: OpenedState): void {
  ctx.provide('orchestratorState', opened)
}
