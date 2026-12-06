// 复用形态: F4 | 来源: packages/api/gateway/tests/capabilities.client.spec.ts 的可用性负/正例
import { describe, expect, it } from 'vitest'
import type { Context } from '@tzs/cordis'
import { AgentPresetSectionController } from '../src/client/section-store.ts'
import { isUnavailableRefusal, readRoster } from '../src/client/settings-store.ts'

describe('Agent preset availability', () => {
  it.each(['gateway/invocation-unavailable', 'gateway/service-unavailable'])(
    'reads %s as the capability being declared unavailable, not as a failed read',
    async (code) => {
      const remote = { agentPresets: { list: async () => ({ ok: false, error: { code, message: 'no request was sent' } }) } }
      const section = new AgentPresetSectionController({ remote } as unknown as Context)
      await section.load()
      // The gateway's own sentence is kept as the placeholder's detail line.
      expect(section.store.getSnapshot()).toMatchObject({ status: 'unavailable', error: 'no request was sent' })
    },
  )
  it('keeps a read that reached the Host and failed as an error', async () => {
    const remote = { agentPresets: { list: async () => ({ ok: false, error: { code: 'gateway/internal', message: 'boom' } }) } }
    const section = new AgentPresetSectionController({ remote } as unknown as Context)
    await section.load()
    expect(section.store.getSnapshot()).toMatchObject({ status: 'error', error: 'boom' })
  })
  it('leaves a genuinely empty roster ready', async () => {
    const remote = { agentPresets: { list: async () => ({ ok: true, value: { presets: [] } }) } }
    const section = new AgentPresetSectionController({ remote } as unknown as Context)
    await section.load()
    expect(section.store.getSnapshot()).toMatchObject({ status: 'ready', error: null, rows: [] })
  })
})

describe('readRoster classification', () => {
  it('marks only the two declared codes unavailable', async () => {
    const unavailable = { agentPresets: { list: async () => ({ ok: false, error: { code: 'gateway/invocation-unavailable', message: 'x' } }) } }
    const failed = { agentPresets: { list: async () => ({ ok: false, error: { code: 'gateway/transport', message: 'y' } }) } }
    expect(await readRoster({ remote: unavailable } as unknown as Context)).toMatchObject({ ok: false, unavailable: true })
    expect(await readRoster({ remote: failed } as unknown as Context)).toMatchObject({ ok: false, unavailable: false })
  })

  it('classifies by code only', () => {
    expect(isUnavailableRefusal('gateway/invocation-unavailable')).toBe(true)
    expect(isUnavailableRefusal('gateway/service-unavailable')).toBe(true)
    expect(isUnavailableRefusal('gateway/internal')).toBe(false)
    expect(isUnavailableRefusal(undefined)).toBe(false)
  })
})
