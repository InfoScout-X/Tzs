// 复用形态: F4 | 来源: packages/api/gateway/tests/capabilities.client.spec.ts 的可用性负/正例
import { describe, expect, it } from 'vitest'
import type { Context } from '@tzs/cordis'
import { AgentPresetSectionController } from '../src/client/section-store.ts'

describe('Agent preset availability', () => {
  it.each(['gateway/invocation-unavailable', 'gateway/service-unavailable'])(
    'shows %s as unavailable rather than pretending the roster is empty',
    async (code) => {
      const remote = { agentPresets: { list: async () => ({ ok: false, error: { code, message: 'not mounted' } }) } }
      const section = new AgentPresetSectionController({ remote } as unknown as Context)
      await section.load()
      expect(section.store.getSnapshot()).toMatchObject({ status: 'error', error: 'not mounted' })
    },
  )
  it('leaves a genuinely empty roster ready', async () => {
    const remote = { agentPresets: { list: async () => ({ ok: true, value: { presets: [] } }) } }
    const section = new AgentPresetSectionController({ remote } as unknown as Context)
    await section.load()
    expect(section.store.getSnapshot()).toMatchObject({ status: 'ready', error: null, rows: [] })
  })
})
