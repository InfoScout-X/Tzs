/**
 * Browser-safe subagent projection and control vocabulary.
 *
 * The Host face carries the control verbs; a Client only needs the shapes it
 * renders and the request types those verbs transport, so this subpath is what
 * keeps the browser bundle off the Host entry.
 *
 * @module @tzs/subagent/client
 */

export type * from './control-types.ts'
export type { SubagentCatalogEntry, SubagentIdentityProjection, SubagentTimingProjection } from './projection-types.ts'
