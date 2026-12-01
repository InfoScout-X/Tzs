import type { SessionMessage } from '@tzs/plugin-api'

/**
 * A prompt the person typed, as the transcript holds it.
 *
 * @param text the prompt
 * @returns the message
 */
export const promptOf = (text: string): SessionMessage => ({
  role: 'user',
  text,
  toolUses: [],
})
