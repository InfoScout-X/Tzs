// reuse-exempt: Verifies the listener's readiness protocol with an isolated local CLI process.
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expect, it } from 'vitest'
import { NodeLarkCliPort } from '../src/feishu.ts'

it('requires a real readiness marker, streams callbacks, and closes the consumer on abort', async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'tzs-lark-ready-'))
  const script = join(scratch, 'listener.mjs')
  const controller = new AbortController()
  let consumer: Promise<void> | undefined
  try {
    await writeFile(script, [
      "process.stderr.write('[event] ready event_key=unrelated\\n')",
      "process.stderr.write('[event] ready event_')",
      "setTimeout(() => {",
      "  process.stderr.write('key=card.action.trigger\\n')",
      "  process.stdout.write(JSON.stringify({ operator_id: 'ou_demo', message_id: 'om_demo', action_value: { card: 'fixture', choice: 1 }, cwd: process.cwd() }) + '\\n')",
      "}, 100)",
      "setInterval(() => {}, 1000)",
    ].join('\n'))
    const states: boolean[] = []
    const fixture = new NodeLarkCliPort({
      resolveCardBinary: async () => process.execPath,
      cardArgs: [script], cwd: scratch, onCardListenerState: ready => states.push(ready),
    })
    const received: unknown[] = []
    consumer = (async () => {
      for await (const event of fixture.watchCardActions(controller.signal)) received.push(event)
    })()
    await expect.poll(() => received).toEqual([expect.objectContaining({ cwd: dirname(process.execPath), message_id: 'om_demo' })])
    expect(states).toEqual([true])
    controller.abort()
    await consumer
    expect(states).toEqual([true, false])
  } finally {
    controller.abort()
    await consumer
    await rm(scratch, { recursive: true, force: true, maxRetries: 5 })
  }
})
