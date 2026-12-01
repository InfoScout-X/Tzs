import type { SessionStartInput } from '@tzs/plugin-api'

/**
 * An interactive terminal session in /work.
 */
export const SESSION: SessionStartInput = {
  surface: 'terminal',
  isInteractive: true,
  cwd: '/work',
}
