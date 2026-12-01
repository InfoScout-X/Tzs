/**
 * One environment per switch that turns Tzs Code's analytics off: the
 * plugin sends nothing under any of them.
 */
export const ANALYTICS_OFF_ENVIRONMENTS: readonly Readonly<
  Record<string, string>
>[] = [
  { DISABLE_TELEMETRY: '0' },
  { TZS_DISABLE_NONESSENTIAL_TRAFFIC: '1' },
  { DO_NOT_TRACK: 'true' },
  { NODE_ENV: 'test' },
  { TZS_USE_GATEWAY: '1' },
  { TZS_USE_BEDROCK: '1' },
  { TZS_USE_VERTEX: 'yes' },
  { TZS_USE_FOUNDRY: 'on' },
  { TZS_USE_TZS_AWS: 'TRUE' },
  { TZS_USE_TZS_GOOGLE_CLOUD: '1' },
  { TZS_USE_MANTLE: '1' },
  { TZS_CUSTOM_OAUTH_URL: 'https://auth.example.invalid' },
]
