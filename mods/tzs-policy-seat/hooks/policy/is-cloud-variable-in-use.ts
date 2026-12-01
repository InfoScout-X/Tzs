import type { EngineInterface } from '@tzs/plugin-api'

import { CLOUD_VARIABLES } from './cloud-variables.js'

const ON = /^\s*(1|true|yes|on)\s*$/i

/**
 * Whether a variable is one of a cloud the session runs on: a switch of that
 * cloud is on, read as the engine reads it, or cannot be read. Tzs's
 * switch is a base URL that is set.
 *
 * @param $ the calling hook's
 * @param name the variable a plugin would set or unset
 * @returns true when a model request may depend on it
 */
export function isCloudVariableInUse(
  $: EngineInterface,
  name: string,
): Promise<boolean> {
  const isOf = (cloud: keyof typeof CLOUD_VARIABLES) =>
    CLOUD_VARIABLES[cloud].some(pattern => pattern.test(name.toUpperCase()))

  return Promise.all([
    isOf('tzs') && $.env.get('TZS_LLM_BASE_URL'),
    isOf('aws') && $.env.get('TZS_USE_TZS_AWS'),
    isOf('aws') && $.env.get('TZS_USE_BEDROCK'),
    isOf('aws') && $.env.get('TZS_USE_MANTLE'),
    isOf('google') && $.env.get('TZS_USE_TZS_GOOGLE_CLOUD'),
    isOf('google') && $.env.get('TZS_USE_VERTEX'),
    isOf('azure') && $.env.get('TZS_USE_FOUNDRY'),
  ]).then(
    ([baseUrl, ...switches]) =>
      Boolean(baseUrl) || switches.some(value => ON.test(value || '')),
    () => true,
  )
}
