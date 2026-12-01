import type { FsAncestor, On } from '@tzs/plugin-api'

import { startedOf } from './started-of.js'
import type { Started } from './types'

/**
 * A project whose walks up from the working directory find the given files,
 * one list per set of names, its session starting untouched (startedOf);
 * each walk's first name is kept in `walks`.
 *
 * @param on the test's `on`
 * @param agents what a walk for AGENTS.md and .tzs/AGENTS.md finds
 * @param tzs what a walk for TZS.md, .tzs/TZS.md and
 * TZS.local.md finds
 * @returns the toasts, lines and walks the plugins raised, in order
 */
export function projectOf(
  on: On,
  agents: readonly FsAncestor[],
  tzs: readonly FsAncestor[],
): Started {
  const started = startedOf(on)

  on('fs.ancestors', ($, e) => {
    started.walks.push(e.names[0] ?? '')

    return { value: e.names.includes('AGENTS.md') ? agents : tzs }
  })

  return started
}
