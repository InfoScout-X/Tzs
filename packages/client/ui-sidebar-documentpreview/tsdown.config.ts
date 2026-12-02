/**
 * 复用形态: F2 | 来源: packages/client/tsdown.client.ts:469
 *
 * PRE-05: see `tests/inline-rolldown-runtime.ts` for why the shared rolldown runtime chunk
 * has to be folded back into its consumers. The transform lives next to its spec because the
 * client program lists package test directories only, and importing this config from the
 * spec would drag `packages/client/tsdown.client.ts` into that program (TS6307).
 */
import { Rolldown, type TsdownPlugin, type UserConfig } from 'tsdown'
import { staticLinked } from '../tsdown.client.ts'
import { inlineRolldownRuntimeChunk } from './tests/inline-rolldown-runtime.ts'

export const inlineRolldownRuntime: TsdownPlugin = {
  name: 'tzs-inline-rolldown-runtime',
  generateBundle(_options, bundle) {
    inlineRolldownRuntimeChunk(bundle as never, Rolldown.RUNTIME_MODULE_ID)
  },
}

const base = staticLinked(import.meta.dirname, ['lib/types/client/index.js', 'lib/types/index.js'])

export default (inlineConfig: { env?: Record<string, string | undefined> }): UserConfig[] =>
  base(inlineConfig).map(config =>
    config.name?.endsWith('/client') === true ? { ...config, plugins: [config.plugins, inlineRolldownRuntime] } : config)
