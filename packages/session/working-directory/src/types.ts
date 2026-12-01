/**
 * Import-free type declarations of the `workingDirectory` Session projection, for Client programs that read it.
 * @module @tzs/working-directory/types
 */

import type {} from '@tzs/session-projection/types'

declare module '@tzs/session-projection/types' {
  interface SessionProjectionMap {
    /** Recorded directory of the Session for observations, or null when none is recorded. */
    workingDirectory: string | null
  }
}
