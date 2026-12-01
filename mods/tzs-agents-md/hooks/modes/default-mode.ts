import type { Mode } from './types'

/**
 * The mode an unset option reads as: AGENTS.md where the project has no
 * TZS.md of its own, the engine's TZS.md walk standing alone where it
 * has one.
 */
export const DEFAULT_MODE: Mode = 'tzs-md-or-agents-md'
