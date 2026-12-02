/**
 * Select built-in tool execution for every Agent in the mounting scope.
 * @module
 * @deprecated Mount @tzs/tool-executor-native or @tzs/tool-executor-ptc directly.
 */

import type { Context } from '@tzs/cordis'
import z from '@tzs/schemastery'
import * as NativeToolExecutor from '@tzs/tool-executor-native'
import * as PtcToolExecutor from '@tzs/tool-executor-ptc'

/** Cordis plugin name. */
export const name = 'tool-presentation'

/**
 * Native selection does not require a program runtime; the PTC child waits
 * for its runtime before registering an executor in this scope.
 */
export const inject = ['tools']

/**
 * Plugin config.
 * @deprecated Select the native or PTC executor plugin directly instead of configuring a mode.
 */
export interface Config {
  /**
   * The form this agent's model sees. `native` sends every visible schema,
   * `ptc` sends only `run_code` plus a generated SDK.
   * Required rather than defaulted: the deployment default is what a preset
   * without this row already gets, so an omitted value would mean the row was
   * composed for nothing.
   */
  mode: 'native' | 'ptc'
}

/**
 * Runtime schema.
 * @deprecated Select the native or PTC executor plugin directly instead of configuring a mode.
 */
export const Config: z<Config> = z.object({
  mode: z.union(['native', 'ptc'] as const).required(),
})

/**
 * Declare the tool presentation for every agent this composition covers.
 * @param ctx - the mounting composition's scope context (a preset's standing scope).
 * @param config - the selected presentation.
 * @deprecated Mount @tzs/tool-executor-native or @tzs/tool-executor-ptc directly.
 */
export function apply(ctx: Context, config: Config): void {
  ctx.plugin(config.mode === 'native' ? NativeToolExecutor : PtcToolExecutor)
}

/**
 * The turn report model — the three fixed blocks and the `shortcut:` ledger.
 *
 * Not deprecated: the executor selection above is legacy, but the report is the
 * live contract between a finished turn and whatever renders it.
 */
export {
  EMPTY_WORK_REPORT,
  buildWorkReport,
  isValidationTool,
  parseWorkReportBlocks,
  type WorkReport,
  type WorkReportInput,
  type WorkReportShortcut,
} from './report.ts'
