import type { SessionStartInput } from '@tzs/plugin-api'

/**
 * The session as it starts: a person at the prompt in the checkout.
 */
export const STARTED: SessionStartInput = {
  cwd: '/work',
  surface: 'terminal',
  isInteractive: true,
}
