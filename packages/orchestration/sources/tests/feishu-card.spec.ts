import { expect, it, vi } from 'vitest'
import { deliverFeishuCard, parseFeishuCardCallback, renderFeishuCardV2, type FeishuCard } from '../src/feishu-card.ts'
import { FeishuAuthorizationError } from '../src/feishu.ts'

const ask: FeishuCard = {
  id: '1-2', version: 1, kind: 'ask', state: 'open', title: 'Choose', text: '**Details**',
  options: ['No', 'Yes'], recommend: 1, ref: 'om_1',
}

it('renders an FYI notification with a grey header and no interaction', () => {
  const card = renderFeishuCardV2({
    id: '1-2', version: 1, kind: 'notice', state: 'closed',
    title: 'Notice', text: 'Read only', options: [], fyi: true, ref: null,
  })
  expect(card.schema).toBe('2.0')
  expect(card.header.template).toBe('grey')
  expect(JSON.stringify(card)).not.toMatch(/form_action_type|callback/)
})

it('renders wrapped choices, the recommended border, and both multiline forms', () => {
  const askBody = renderFeishuCardV2(ask).body.elements
  expect(askBody).toContainEqual(expect.objectContaining({
    tag: 'interactive_container', border_color: 'blue', width: 'fill',
    behaviors: [{ type: 'callback', value: { card: ask.id, choice: 1 } }],
  }))
  expect(JSON.stringify(askBody)).toContain('ask_text_submit_1-2')
  const notice = renderFeishuCardV2({ ...ask, kind: 'notice' })
  expect(JSON.stringify(notice.body)).toContain('handling_note_submit_1-2')
  expect(JSON.stringify(notice.body)).toContain('multiline_text')
  for (const state of ['decided', 'done'] as const) {
    const settled = renderFeishuCardV2({ ...ask, state, choice: 1, result: 'Completed' })
    expect(settled.header.template).toBe('green')
    expect(JSON.stringify(settled.body)).toContain('Yes')
    expect(JSON.stringify(settled.body)).not.toMatch(/form_action_type|callback/u)
  }
})

it('requires an allowed operator and exact current message, and validates the specific form', () => {
  const callback = { operator_id: 'ou_owner', message_id: 'om_1', action_value: { card: ask.id, choice: 1 } }
  expect(parseFeishuCardCallback(callback, ask, ['ou_owner'])).toMatchObject({ choice: 1, ref: 'om_1' })
  expect(parseFeishuCardCallback(callback, ask, [])).toBeNull()
  expect(parseFeishuCardCallback({ ...callback, operator_id: 'ou_other' }, ask, ['ou_owner'])).toBeNull()
  expect(parseFeishuCardCallback({ ...callback, message_id: 'om_old' }, ask, ['ou_owner'])).toBeNull()
  expect(parseFeishuCardCallback(callback, { ...ask, state: 'decided' }, ['ou_owner'])).toBeNull()
  const form = {
    operator_id: 'ou_owner', message_id: ask.ref,
    action_name: 'ask_text_submit_1-2', form_value: JSON.stringify({ note: '  自由回答  ' }),
  }
  expect(parseFeishuCardCallback(form, ask, ['ou_owner'])).toMatchObject({ text: '自由回答' })
  expect(parseFeishuCardCallback(form, { ...ask, kind: 'notice' }, ['ou_owner'])).toBeNull()
  expect(parseFeishuCardCallback({ ...form, form_value: 'broken' }, ask, ['ou_owner'])).toBeNull()
})

it('uses stable create and versioned fallback keys and never duplicates an open card', async () => {
  const port = {
    sendCardMessage: vi.fn(async (_user: string, _content: string, key: string) => key),
    patchCardMessage: vi.fn(async (_ref: string, _content: string) => { throw new Error('cannot update') }),
  }
  await expect(deliverFeishuCard(port, 'owner', { ...ask, ref: null })).resolves.toBe('tzs-card-1-2')
  await expect(deliverFeishuCard(port, 'owner', ask)).rejects.toThrow('cannot update')
  await expect(deliverFeishuCard(port, 'owner', { ...ask, state: 'done', version: 3 })).resolves.toBe('tzs-card-1-2-v3')
  expect(port.sendCardMessage).toHaveBeenCalledTimes(2)
  port.patchCardMessage.mockRejectedValueOnce(new FeishuAuthorizationError())
  await expect(deliverFeishuCard(port, 'owner', { ...ask, state: 'done', version: 4 }))
    .rejects.toMatchObject({ code: 'FEISHU_AUTH_REQUIRED' })
  expect(port.sendCardMessage).toHaveBeenCalledTimes(2)
})
