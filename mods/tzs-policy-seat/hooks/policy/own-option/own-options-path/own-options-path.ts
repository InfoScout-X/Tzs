/**
 * Where managed settings hold this plugin's options: its own `pluginConfigs`
 * entry, keyed by the id the CLI builds it in under.
 */
export const OWN_OPTIONS_PATH = [
  'pluginConfigs',
  'tzs-policy-seat@builtin',
  'options',
] as const
