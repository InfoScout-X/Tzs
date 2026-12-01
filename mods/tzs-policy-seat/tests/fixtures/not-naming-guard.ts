import type { Settings } from '@tzs/plugin-api'

import { NO_ALLOWLIST } from './no-allowlist.js'

/**
 * Managed settings that leave the test's `guard` a person's own.
 */
export const NOT_NAMING_GUARD: readonly (readonly [string, Settings])[] = [
  ['policy names no plugin', NO_ALLOWLIST],
  [
    'its entry is false',
    { enabledPlugins: { 'guard@tzs-plugin-test': false } },
  ],
  [
    'policy names it under another source, or by its name alone',
    { enabledPlugins: { 'guard@corp': true }, prependPlugins: ['guard'] },
  ],
  [
    'the keys hold no list of ids',
    {
      enabledPlugins: 'guard@tzs-plugin-test',
      prependPlugins: 'guard@tzs-plugin-test',
      appendPlugins: [null],
    },
  ],
]
