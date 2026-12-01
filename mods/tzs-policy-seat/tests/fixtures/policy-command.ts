import type { CommandRunInput } from '@tzs/plugin-api'

import { FULLSCREEN } from './fullscreen.js'

/**
 * `/policy` as the person types it: the reading plugin's command.
 */
export const POLICY_COMMAND: CommandRunInput = {
  command: 'policy',
  args: '',
  origin: { kind: 'composer' },
  presentation: FULLSCREEN,
}
