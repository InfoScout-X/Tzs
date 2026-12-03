// reuse-exempt: Exercises the Host Autoloop runtime and real Feishu adapter with an offline CLI subprocess.
import { mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AutoloopKernel, type AutoloopRule, type Snapshot } from '@tzs/autoloop-kernel'
import { V03_ERROR_CODES } from '@tzs/contracts'
import { NodeLarkCliPort } from '@tzs/sources'
import { expect, it } from 'vitest'
import { startAutoloop } from '../src/autoloop-runtime.ts'

const fakeCli = String.raw`
import { appendFileSync, existsSync, readFileSync } from 'node:fs'
const [group, command, ...args] = process.argv.slice(2)
const flag = name => args[args.indexOf(name) + 1]
const reply = value => process.stdout.write(JSON.stringify(value) + '\n')
if (group === 'event' && command === 'consume') {
  let sent = false
  setInterval(() => {
    if (sent || !existsSync('callback.json')) return
    sent = true
    process.stdout.write(readFileSync('callback.json', 'utf8') + '\n')
  }, 25)
} else if (group === 'im' && command === '+messages-send') {
  const key = flag('--idempotency-key')
  appendFileSync('sent.jsonl', JSON.stringify({ key, user: flag('--user-id'), card: JSON.parse(flag('--content')) }) + '\n')
  reply({ data: { message_id: 'om_' + key } })
} else if (group === 'im' && command === 'messages' && args[0] === 'patch') {
  const payload = JSON.parse(readFileSync(0, 'utf8'))
  appendFileSync('patched.jsonl', JSON.stringify({ ref: flag('--message-id'), card: JSON.parse(payload.content) }) + '\n')
  reply({ ok: true })
} else {
  process.exitCode = 1
}
`

const rule: AutoloopRule = {
  name: 'fixture-loop', agent: 'fixture-worker', prompt: 'Process the local fixture.',
  when: { source: 'app', type: 'work' }, emits: { source: 'app', types: ['work'] },
}

function receipt(data: object): string {
  return '\x60\x60\x60agent-autoloop\n' + JSON.stringify(data) + '\n\x60\x60\x60'
}

it('O: sends and answers a card through the offline CLI, then stops at the ninth hop', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'tzs-v03-autoloop-'))
  let host: Awaited<ReturnType<typeof startAutoloop>> | undefined
  try {
    const script = join(directory, 'fake-lark-cli.mjs')
    await writeFile(script, fakeCli)
    const seed = new AutoloopKernel(directory, { rules: [rule] })
    const root = (() => {
      try { return seed.ingest({ source: 'app', key: 'root', type: 'work', subject: 'fixture-lane' }) }
      finally { seed.close() }
    })()
    const port = new NodeLarkCliPort({ cardBinary: process.execPath, cardArgs: [script], cwd: directory })
    let dispatches = 0
    host = await startAutoloop(directory, directory, {
      workspaceDir: directory, rules: [rule], feishu: { userId: 'ou_fixture', answerers: ['ou_fixture'] },
    }, async job => {
      const turn = dispatches++
      const data = turn === 0
        ? { ask: [{ key: 'decision', title: 'Choose a fixture', text: 'Select one option.', options: ['No', 'Yes'] }] }
        : { events: [{ id: 'hop-' + String(turn), type: 'work', subject: 'fixture-lane' }] }
      return { sessionId: job.sessionId ?? 'session-' + String(turn), output: receipt(data) }
    }, () => {}, port)
    const getState = () => host!.status() as Snapshot
    const ask = () => Object.values(getState().cards).find(card => card.kind === 'ask')
    await expect.poll(() => ask()?.ref, { timeout: 8_000 }).toMatch(/^om_/u)
    const card = ask()!
    const sent = (await readFile(join(directory, 'sent.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    expect(sent).toEqual([expect.objectContaining({ key: 'tzs-card-' + card.id, user: 'ou_fixture' })])
    expect(JSON.stringify(sent[0])).toContain(JSON.stringify({ card: card.id, choice: 1 }))
    const pending = join(directory, 'pending-callback.json')
    await writeFile(pending, JSON.stringify({ operator_id: 'ou_fixture', message_id: card.ref, action_value: { card: card.id, choice: 1 } }))
    await rename(pending, join(directory, 'callback.json'))
    await expect.poll(() => ask()?.choice, { timeout: 5_000 }).toBe(1)
    await expect.poll(() => readFile(join(directory, 'patched.jsonl'), 'utf8').catch(() => ''), { timeout: 8_000 })
      .toContain(String(card.ref))
    const blocked = () => Object.values(getState().events).filter(event => event.blocked)
    await expect.poll(blocked, { timeout: 18_000 }).toEqual([expect.objectContaining({ hops: 9, rootEventId: root.eventId })])
    const final = getState()
    const fused = Object.values(final.runs).filter(run => run.lastReceipt?.result.errors.includes(V03_ERROR_CODES.E24))
    expect(fused).toHaveLength(1)
    expect(Object.values(final.cards)).toContainEqual(expect.objectContaining({ title: V03_ERROR_CODES.E24 }))
    expect(Object.values(final.runs).some(run => run.state === 'queued' || run.state === 'claimed')).toBe(false)
    expect(dispatches).toBe(10)
    expect(host.wakeups(rule.name)).toMatchObject({ answer: 1, event: 9 })
  } finally {
    await host?.close()
    await rm(directory, { recursive: true, force: true, maxRetries: 5 })
  }
})
