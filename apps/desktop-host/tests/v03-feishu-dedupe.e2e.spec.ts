// reuse-exempt: Exercises the Host Feishu callback listener and same-event dedupe with an offline CLI subprocess.
import { mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AutoloopKernel, type AutoloopRule, type Snapshot } from '@tzs/autoloop-kernel'
import { NodeLarkCliPort } from '@tzs/sources'
import { expect, it } from 'vitest'
import { startAutoloop } from '../src/autoloop-runtime.ts'

/** Emits the same card action three times, the way a reconnect can redeliver one event. */
const fakeCli = String.raw`
import { appendFileSync, existsSync, readFileSync } from 'node:fs'
const [group, command, ...args] = process.argv.slice(2)
const flag = name => args[args.indexOf(name) + 1]
const reply = value => process.stdout.write(JSON.stringify(value) + '\n')
if (group === 'event' && command === 'consume') {
  let emitted = 0
  setInterval(() => {
    if (emitted >= 3 || !existsSync('callback.json')) return
    emitted += 1
    process.stdout.write(readFileSync('callback.json', 'utf8') + '\n')
  }, 25)
} else if (group === 'im' && command === '+messages-send') {
  appendFileSync('sent.jsonl', JSON.stringify({ key: flag('--idempotency-key') }) + '\n')
  reply({ data: { message_id: 'om_' + flag('--idempotency-key') } })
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

it('D: applies one redelivered card action once and answers nothing twice', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'tzs-v03-feishu-dedupe-'))
  let host: Awaited<ReturnType<typeof startAutoloop>> | undefined
  try {
    const script = join(directory, 'fake-lark-cli.mjs')
    await writeFile(script, fakeCli)
    const seed = new AutoloopKernel(directory, { rules: [rule] })
    try { seed.ingest({ source: 'app', key: 'root', type: 'work', subject: 'fixture-lane' }) } finally { seed.close() }
    const port = new NodeLarkCliPort({ cardBinary: process.execPath, cardArgs: [script], cwd: directory })
    let dispatches = 0
    host = await startAutoloop(directory, directory, {
      workspaceDir: directory, rules: [rule], feishu: { userId: 'ou_fixture', answerers: ['ou_fixture'] },
    }, async job => {
      const turn = dispatches++
      return turn === 0
        ? { sessionId: 'session-0', output: receipt({ ask: [{ key: 'decision', title: 'Choose a fixture', text: 'Select one option.', options: ['No', 'Yes'] }] }) }
        : { sessionId: job.sessionId ?? 'session-1', output: receipt({ outcome: 'done', summary: 'answered once' }) }
    }, () => {}, port)
    const getState = () => host!.status() as Snapshot
    const ask = () => Object.values(getState().cards).find(card => card.kind === 'ask')
    await expect.poll(() => ask()?.ref, { timeout: 8_000 }).toMatch(/^om_/u)
    const card = ask()!
    const pending = join(directory, 'pending-callback.json')
    await writeFile(pending, JSON.stringify({ operator_id: 'ou_fixture', message_id: card.ref, action_value: { card: card.id, choice: 1 } }))
    await rename(pending, join(directory, 'callback.json'))
    await expect.poll(() => Object.values(getState().runs).map(run => run.state), { timeout: 18_000 })
      .toEqual(['done', 'done'])
    const final = getState()
    expect(final.cards[card.id]).toMatchObject({ state: 'done', choice: 1, version: 3 })
    expect(Object.values(final.events).filter(event => event.type === 'answer')).toHaveLength(1)
    expect(host.wakeups(rule.name)).toMatchObject({ event: 1, answer: 1 })
    expect(dispatches).toBe(2)
    const sent = (await readFile(join(directory, 'sent.jsonl'), 'utf8')).trim().split('\n')
    expect(sent).toHaveLength(1)
  } finally {
    await host?.close()
    await rm(directory, { recursive: true, force: true, maxRetries: 5 })
  }
})
