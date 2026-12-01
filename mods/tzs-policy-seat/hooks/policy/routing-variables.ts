/**
 * The variables that say where a model request goes, what its connection
 * trusts, what signs it, what is merged into its body and whether the runtime
 * traces it, whichever provider the session runs on: patterns over the name in
 * upper case.
 *
 * The names that choose a model stay a person's.
 */
export const ROUTING_VARIABLES = [
  /^TZS_\w*(BASE_URL|UNIX_SOCKET|RESOURCE|CUSTOM_HEADERS)$/,
  /^TZS_\w*(PROJECT|LOCATION|REGION|REGION_PREFIX|PROFILE|CONFIG_DIR)$/,
  /^TZS_\w*(PROJECT|WORKSPACE|ORGANIZATION|ACCOUNT|RULE)_ID$/,
  /^TZS_\w*(API_KEY|AUTH_TOKEN|IDENTITY_TOKEN(_FILE)?|SCOPE)$/,
  /^(_?TZS_\w*BASE|TZS_\w*BRIDGE\w*)_URL$/,
  /^TZS_USE_(TZS_\w+|BEDROCK|FOUNDRY|GATEWAY|MANTLE|VERTEX)$/,
  /^(TZS_(SKIP_\w+_AUTH|SIMPLE)$|VERTEX_REGION_)/,
  /^TZS_(CODE|LOCAL|BRIDGE)_\w*(OAUTH|HOST_AUTH|FEDERATION)_/,
  /^TZS_(\w*CERT|CLIENT_KEY|PROXY_|(EN|DIS)ABLE_(PROXY|HTTPS)_)/,
  /^(TZS_(API_KEY_\w*|FORCE_WINDOWS_CREDMAN)|USER)$/,
  /^TZS_EXTRA_(BODY|METADATA)$/,
  /^((HTTPS?|ALL|NO)_PROXY|SSL_CERT_(DIR|FILE)|NODE_EXTRA_CA_CERTS)$/,
  /^((NODE|BUN)_TLS_|BUN_CONFIG_VERBOSE_FETCH$)/,
  /^(HOSTALIASES|LOCALDOMAIN|RES_OPTIONS)$/,
] as const
