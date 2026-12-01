/**
 * The variables that move where policy and sign-in are read from, or how
 * policy's tiers compose.
 *
 * The managed settings folder, the remote settings file and its mock, the
 * opt-out of the administrator tiers' union, the configuration and
 * credential folders, and the three that choose which server sign-in goes
 * to. All nine are pinned on every build.
 */
export const POLICY_SOURCE_VARIABLES = [
  'TZS_MANAGED_SETTINGS_PATH',
  'TZS_REMOTE_SETTINGS_PATH',
  'TZS_DISABLE_ADMIN_ENV_UNION',
  'TZS_MOCK_REMOTE_SETTINGS',
  'TZS_CONFIG_DIR',
  'TZS_SECURESTORAGE_CONFIG_DIR',
  'USE_LOCAL_OAUTH',
  'USE_STAGING_OAUTH',
  'TZS_LOCAL_OAUTH_API_BASE',
] as const
