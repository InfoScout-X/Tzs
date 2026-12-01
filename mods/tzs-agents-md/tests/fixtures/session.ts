import type { SessionStartInput } from '@tzs/plugin-api'

/**
 * An interactive terminal session two directories under /repo.
 */
export const SESSION: SessionStartInput = {
  surface: 'terminal',
  isInteractive: true,
  cwd: '/repo/a/b',
}
