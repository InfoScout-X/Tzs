// 复用形态: F5 | 来源: agent-autoloop-main/plugins/feishu/channel.ts:62-233 (MIT)
import { createHash } from 'node:crypto'
import type { AutoloopCardKind } from '@tzs/contracts'

export interface FeishuCard {
  readonly id: string
  readonly version: number
  readonly kind: AutoloopCardKind
  readonly state: 'open' | 'decided' | 'done' | 'closed'
  readonly title: string
  readonly text: string
  readonly options: readonly string[]
  readonly recommend?: number | null
  readonly fyi?: boolean
  readonly ref: string | null
  readonly choice?: number | null
  readonly answer?: string | null
  readonly result?: string | null
}

export interface FeishuCardAction {
  readonly cardId: string
  readonly by: string
  readonly ref: string
  readonly choice?: number
  readonly text?: string
}

const plain = (content: string) => ({ tag: 'plain_text', content })

export function renderFeishuCardV2(card: FeishuCard) {
  const state = card.fyi ? 'closed' : card.state
  const notice = card.kind === 'notice'
  const selected = card.choice == null ? card.answer : card.options[card.choice]
  const result = state === 'decided' ? `已记录：${selected ?? ''}。等待处理。`
    : state === 'done' ? `已处理${selected ? `：${selected}` : ''}。${card.result ?? ''}`
      : state === 'closed' ? card.result ?? (card.fyi ? null : '已结案') : null
  const options = state === 'open' && !notice ? card.options.map((label, choice) => ({
    tag: 'interactive_container', width: 'fill', has_border: true,
    border_color: choice === card.recommend ? 'blue' : 'grey', corner_radius: '8px',
    padding: '8px 12px 8px 12px',
    behaviors: [{ type: 'callback', value: { card: card.id, choice } }],
    elements: [{ tag: 'div', text: plain(label) }],
  })) : []
  const form = {
    tag: 'form',
    name: `${notice ? 'handling_note' : 'ask_text'}_${card.id}`,
    elements: [
      {
        tag: 'input', name: 'note', input_type: 'multiline_text', rows: 2, auto_resize: true,
        max_length: 1_000, label: plain(notice ? '处理说明（可不填）' : '填写自由回答'), label_position: 'top',
      },
      {
        tag: 'button', name: `${notice ? 'handling_note' : 'ask_text'}_submit_${card.id}`,
        form_action_type: 'submit', type: notice ? 'primary' : 'default',
        text: plain(notice ? '记录并结案' : '提交文字'),
      },
    ],
  }
  return {
    schema: '2.0',
    config: { update_multi: true, enable_forward: false },
    header: { title: plain(card.title), template: state === 'open' ? 'blue' : state === 'closed' ? 'grey' : 'green' },
    body: {
      elements: [
        ...(card.text ? [{ tag: 'markdown', content: card.text }] : []),
        ...options,
        ...(state === 'open' ? [form] : []),
        ...(result ? [{ tag: 'div', text: plain(result) }] : []),
        ...(notice && card.answer ? [{ tag: 'div', text: plain(`处理说明：${card.answer}`) }] : []),
      ],
    },
  }
}

function object(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === 'string') {
    try { value = JSON.parse(value) as unknown } catch { return undefined }
  }
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

/** Extracts the identifier without giving an unverified callback authority to answer a card. */
export function feishuCallbackCardId(raw: unknown): string | undefined {
  const event = object(raw)
  const actionName = event?.['action_name']
  if (typeof actionName === 'string' && actionName !== '') {
    return /^(?:ask_text|handling_note)_submit_([A-Za-z0-9_-]{1,100})$/u.exec(actionName)?.[1]
  }
  const id = object(event?.['action_value'])?.['card']
  return typeof id === 'string' && /^[A-Za-z0-9_-]{1,100}$/u.test(id) ? id : undefined
}

export function parseFeishuCardCallback(
  raw: unknown, card: FeishuCard, answerers: readonly string[], expectedChatId?: string,
): FeishuCardAction | null {
  const event = object(raw)
  const operator = event?.['operator_id']
  if (event === undefined || typeof operator !== 'string' || !answerers.includes(operator)
    || card.state !== 'open' || card.fyi || card.ref === null || event['message_id'] !== card.ref
    || (expectedChatId !== undefined && event['chat_id'] !== expectedChatId)
    || feishuCallbackCardId(event) !== card.id) return null
  const action = { cardId: card.id, by: operator, ref: card.ref }
  const name = event['action_name']
  if (typeof name === 'string' && name !== '') {
    const note = object(event['form_value'])?.['note']
    const text = typeof note === 'string' ? note.trim() : ''
    if (text.length > 1_000) return null
    if (card.kind === 'notice' && name === `handling_note_submit_${card.id}`) {
      return { ...action, choice: 0, ...(text === '' ? {} : { text }) }
    }
    return card.kind === 'ask' && name === `ask_text_submit_${card.id}` && text !== '' ? { ...action, text } : null
  }
  const choice = object(event['action_value'])?.['choice']
  return card.kind === 'ask' && typeof choice === 'number' && Number.isInteger(choice)
    && choice >= 0 && choice < card.options.length ? { ...action, choice } : null
}

export interface FeishuCardCliPort {
  sendCardMessage(userId: string, content: string, idempotencyKey: string): Promise<string>
  sendChatCardMessage?(chatId: string, content: string, idempotencyKey: string): Promise<string>
  patchCardMessage(messageId: string, content: string): Promise<void>
}

/** A string preserves the legacy user recipient; an explicit object selects a conversation. */
export type FeishuCardRecipient = string | { readonly chatId: string; readonly deliveryScope?: string }

export async function deliverFeishuCard(port: FeishuCardCliPort, recipient: FeishuCardRecipient, card: FeishuCard): Promise<string> {
  const content = JSON.stringify(renderFeishuCardV2(card))
  if (card.ref === null) {
    const key = 'tzs-card-' + card.id
    if (typeof recipient === 'string') return port.sendCardMessage(recipient, content, key)
    if (port.sendChatCardMessage === undefined) throw new Error('Feishu port does not support a chat recipient')
    // Feishu deduplicates this key across conversations. Card IDs are local to an Autoloop store.
    const scopedKey = 'tzs-chat-' + createHash('sha256')
      .update(JSON.stringify([recipient.chatId, recipient.deliveryScope ?? '', card.id]))
      .digest('hex').slice(0, 36)
    return port.sendChatCardMessage(recipient.chatId, content, scopedKey)
  }
  try {
    await port.patchCardMessage(card.ref, content)
    return card.ref
  } catch (error) {
    if (typeof recipient !== 'string' || (card.state === 'open' && !card.fyi) || (error instanceof Error && 'code' in error
      && error.code === 'FEISHU_AUTH_REQUIRED')) throw error
    return port.sendCardMessage(recipient, content, `tzs-card-${card.id}-v${String(card.version)}`)
  }
}
