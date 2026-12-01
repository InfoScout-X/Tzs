import type { Plugin } from '@tzs/plugin-api/testing'

/**
 * A plugin the person installed that hears the verdict beneath it on
 * `tool.check`, then refuses the call whatever it heard.
 */
export const tightening: Plugin = {
  name: 'strict',
  register(on) {
    on('tool.check', async ($, e, next) => {
      await next(e)

      return { decision: 'deny', reason: 'echo is refused here' }
    })
  },
}
