import type { Settings } from '@tzs/plugin-api'

import { ENABLING_GUARD } from './enabling-guard.js'

/**
 * Each way managed settings name the test's `guard` as the organization's.
 */
export const NAMING_GUARD: readonly (readonly [string, Settings])[] = [
  ['enabled', ENABLING_GUARD],
  [
    'enabled by a version list',
    { enabledPlugins: { 'guard@tzs-plugin-test': ['^1.0.0'] } },
  ],
  [
    'enabled in another letter case',
    { enabledPlugins: { 'Guard@Tzs-Plugin-Test': true } },
  ],
  ['only prepended', { prependPlugins: ['guard@tzs-plugin-test'] }],
  ['only appended', { appendPlugins: ['guard@tzs-plugin-test'] }],
  [
    'listed in another letter case, among entries that are no id',
    { prependPlugins: 'guard', appendPlugins: [1, 'GUARD@tzs-plugin-test'] },
  ],
]
