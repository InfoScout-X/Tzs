import type { Plugin } from '@tzs/plugin-api/testing'

/**
 * A plugin the person installed that refuses every `$.wasm.compile` it hears.
 */
export const refusingCompiles: Plugin = {
  name: 'refusing-compiles',
  register(on) {
    on('wasm.compile', () => ({ deny: 'theirs' }))
  },
}
