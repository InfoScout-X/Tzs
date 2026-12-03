import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { AutoloopKernel, type AutoloopRule } from '../../../../packages/orchestration/autoloop-kernel/src/index.ts'
import { deliverFeishuCard, parseFeishuCardCallback } from '../../../../packages/orchestration/sources/src/feishu-card.ts'
import { NodeLarkCliPort } from '../../../../packages/orchestration/sources/src/feishu.ts'
import { collectBrief, type BriefContext } from '../collect.ts'

const fake = fileURLToPath(new URL('./fake-lark.mjs', import.meta.url))
const config = JSON.parse(readFileSync(new URL('../rules.json', import.meta.url), 'utf8')) as { rules: AutoloopRule[] }
const fence = (value: unknown): string => '```agent-autoloop\n' + JSON.stringify(value) + '\n```'
const owner = 'ou_owner'
const sources = {
  reportRule: '周报', reportUsers: ['ou_colleague'],
  tables: [{ name: '业务跟进', baseToken: 'test-base', tableId: 'test-table', fields: ['status'] }],
}

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'tzs-brief-'))
  return {
    directory, binary: process.execPath, args: [fake], sources,
    set(mode: string, callback?: unknown) {
      writeFileSync(join(directory, 'fake-state.json'), JSON.stringify({ mode, callback }))
    },
    files() { return readdirSync(directory).filter(name => name.startsWith('weekly-input-')) },
    close() { rmSync(directory, { recursive: true, force: true, maxRetries: 3 }) },
  }
}

it('runs sample O through a fake lark-cli, user recovery, snapshot release and notice close', async () => {
  const work = fixture()
  let now = Date.parse('2026-11-29T09:59:00Z')
  const kernel = new AutoloopKernel(work.directory, { rules: config.rules, now: () => now, answerers: [owner] })
  const port = new NodeLarkCliPort({ cardBinary: work.binary, cardArgs: work.args, cwd: work.directory })
  const claim = () => {
    const run = kernel.claimNext()
    if (run?.claim == null) throw new Error('Expected a claim')
    const job = kernel.prepareRun(run.id, run.claim)
    return { id: run.id, token: run.claim, job, context: JSON.parse(readFileSync(job.contextPath, 'utf8')) as BriefContext }
  }
  try {
    now += 61_000
    work.set('read-auth')
    const first = claim()
    const blocked = await collectBrief({ ...work, context: first.context })
    expect(blocked).toMatchObject({ summary: 'FEISHU_AUTH_REQUIRED', ask: [{ recommend: 0 }] })
    expect(work.files()).toEqual([])
    expect(kernel.submitReceipt(first.id, first.token, 'collector-session', fence(blocked))).toMatchObject({ state: 'done' })
    expect(kernel.claimNext()).toBeNull()
    const ask = kernel.pendingDeliveries()[0]
    if (ask === undefined) throw new Error('Expected recovery ask')
    const sent = await deliverFeishuCard(port, owner, ask)
    expect(sent).toBe(`om_tzs-card-${ask.id}`)
    expect(kernel.recordDelivery(ask.id, ask.version, sent)).toBe(true)
    const callback = { operator_id: owner, message_id: sent, action_value: JSON.stringify({ card: ask.id, choice: 0 }) }
    work.set('changed-rev', callback)
    const controller = new AbortController()
    const events = port.watchCardActions(controller.signal)
    try {
      const streamed = await events.next()
      const delivered = kernel.getCard(ask.id)
      if (delivered === undefined) throw new Error('Expected delivered ask')
      const action = parseFeishuCardCallback(streamed.value as unknown, delivered, [owner])
      expect(action).not.toBeNull()
      if (action === null) throw new Error('Expected authorized callback')
      expect(kernel.answerCard(action.cardId, action)).toBe(true)
      expect(kernel.answerCard(action.cardId, action)).toBe(false)
    } finally {
      controller.abort()
      await events.return(undefined)
    }
    const resumed = claim()
    expect(resumed.job.sessionId).toBe('collector-session')
    await expect(collectBrief({ ...work, context: resumed.context })).rejects.toThrow(/manifest.rev changed/u)
    expect(work.files()).toEqual([])
    expect(Object.values(kernel.snapshot().events).some(event => event.type === 'brief.ready')).toBe(false)
    kernel.submitReceipt(resumed.id, resumed.token, 'collector-session', fence({ outcome: 'failed' }))
    now += 5_000
    const retry = claim()
    work.set('ok')
    const collected = await collectBrief({ ...work, context: retry.context })
    const event = 'events' in collected ? collected.events?.[0] : undefined
    if (event === undefined) throw new Error('Expected brief.ready')
    const file = `weekly-input-${event.id}.json`
    expect(work.files()).toEqual([file])
    const snapshot = JSON.parse(readFileSync(join(work.directory, file), 'utf8')) as { id: string; until: string; reports: unknown[]; tables: unknown[] }
    expect(snapshot).toMatchObject({
      id: event.id, until: '2026-11-29T10:00:00.000Z',
      tables: [{ records: [{ id: 'record-a' }, { id: 'record-b' }] }],
    })
    expect(snapshot.reports).toHaveLength(2)
    if (process.platform !== 'win32') expect(statSync(join(work.directory, file)).mode & 0o777).toBe(0o600)
    kernel.submitReceipt(retry.id, retry.token, 'collector-session', fence(collected))
    const summary = claim()
    expect(kernel.getRun(summary.id)?.agent).toBe('brief-summary')
    expect(kernel.why(summary.id)?.events[0]?.hops).toBe(1)
    kernel.submitReceipt(summary.id, summary.token, 'summary-session', fence({
      notice: [{ key: 'brief', title: '本期摘要', text: '已整理本期完整资料' }],
    }))
    const notice = kernel.pendingDeliveries().find(card => card.kind === 'notice')
    if (notice === undefined) throw new Error('Expected summary notice')
    const noticeRef = await deliverFeishuCard(port, owner, notice)
    kernel.recordDelivery(notice.id, notice.version, noticeRef)
    const current = kernel.getCard(notice.id)
    if (current === undefined) throw new Error('Expected delivered notice')
    const closing = parseFeishuCardCallback({
      operator_id: owner, message_id: noticeRef, action_name: `handling_note_submit_${notice.id}`,
      form_value: JSON.stringify({ note: '已核对' }),
    }, current, [owner])
    if (closing === null) throw new Error('Expected form callback')
    expect(kernel.answerCard(closing.cardId, closing)).toBe(true)
    expect(kernel.getCard(notice.id)).toMatchObject({ state: 'closed', answer: '已核对' })
    expect(kernel.claimNext()).toBeNull()
    const calls = readFileSync(join(work.directory, 'fake-calls.jsonl'), 'utf8').trim().split('\n')
      .map(line => JSON.parse(line) as string[])
    expect(calls.filter(args => args[0] === 'api' || args[0] === 'base').every(args => args.slice(-2).join(' ') === '--as user')).toBe(true)
  } finally {
    kernel.close()
    work.close()
  }
}, 40_000)

it('rejects an absent revision and keeps a skip decision from reading or publishing old input', async () => {
  const work = fixture()
  try {
    work.set('missing-rev')
    await expect(collectBrief(work)).rejects.toThrow(/missing manifest.rev/u)
    expect(work.files()).toEqual([])
    const calls = readFileSync(join(work.directory, 'fake-calls.jsonl'), 'utf8')
    writeFileSync(join(work.directory, 'weekly-input-old.json'), '{}')
    expect(await collectBrief({ ...work, context: { answers: [{ key: 'feishu-access', choice: 1 }] } }))
      .toEqual({ outcome: 'nothing' })
    expect(readFileSync(join(work.directory, 'fake-calls.jsonl'), 'utf8')).toBe(calls)
    expect(work.files()).toEqual(['weekly-input-old.json'])
  } finally {
    work.close()
  }
})

it('patches a long card by streaming the exact UTF-8 JSON body to lark-cli', async () => {
  const work = fixture()
  try {
    work.set('patch-stdin')
    const port = new NodeLarkCliPort({ cardBinary: work.binary, cardArgs: work.args, cwd: work.directory })
    const content = '卡片🙂"\\\n'.repeat(3_000)
    await port.patchCardMessage('om_long', content)
    expect(JSON.parse(readFileSync(join(work.directory, 'fake-patch.json'), 'utf8'))).toEqual({ content })
  } finally { work.close() }
})

it('maps a failed card CLI authorization response to E25', async () => {
  const work = fixture()
  try {
    work.set('card-auth')
    const port = new NodeLarkCliPort({ cardBinary: work.binary, cardArgs: work.args, cwd: work.directory })
    await expect(port.sendCardMessage(owner, '{}', 'tzs-card-test')).rejects.toMatchObject({ code: 'FEISHU_AUTH_REQUIRED' })
    await expect(port.patchCardMessage('om_protected', '{}')).rejects.toMatchObject({ code: 'FEISHU_AUTH_REQUIRED' })
  } finally { work.close() }
})
