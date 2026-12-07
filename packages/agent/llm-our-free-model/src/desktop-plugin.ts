// reuse-exempt: Compose the existing OFM Cordis adapter, sealed vault, and account pool.
import { join } from 'node:path'
import type { OsSealBackend, OsSealPolicyMode } from '@tzs/contracts'
import { CredentialVault } from '@tzs/llm'
import { createOurFreeModelPlugin } from './adapter.ts'
import { createDefaultOurFreeModelTransports } from './http-transport.ts'
import { ChannelPackAccountPool } from './pool.ts'

export interface DesktopOurFreeModelOptions {
  readonly llmRootDir: string
  readonly sealer: OsSealBackend
  readonly sealPolicyMode: OsSealPolicyMode
}

export async function createDesktopOurFreeModelPlugin(options: DesktopOurFreeModelOptions) {
  const { llmRootDir, sealer, sealPolicyMode } = options
  const stateDir = join(llmRootDir, 'our-free-model')
  const vault = new CredentialVault({ baseDir: join(stateDir, 'vault'), sealer, sealPolicyMode })
  const pool = new ChannelPackAccountPool({ stateDir, vault })
  await pool.bootstrapFromVault()
  return {
    pool,
    plugin: createOurFreeModelPlugin({ pool, transports: createDefaultOurFreeModelTransports() }),
  }
}

export const providerPlugin = {
  settingsNs: 'llm-our-free-model',
  activate: createDesktopOurFreeModelPlugin,
}
