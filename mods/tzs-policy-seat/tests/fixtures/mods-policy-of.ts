import type { Settings } from '@tzs/plugin-api'

/**
 * Managed settings holding `allowManagedModsOnly` at the value given, where
 * an administrator writes it: the built-in's own `pluginConfigs` entry.
 *
 * @param value what the option is set to
 * @returns the managed settings
 */
export const modsPolicyOf = (value: boolean | number | string): Settings => ({
  pluginConfigs: {
    'tzs-policy-seat@builtin': {
      options: { allowManagedModsOnly: value },
    },
  },
})
