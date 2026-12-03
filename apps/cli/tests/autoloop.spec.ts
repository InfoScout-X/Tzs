/**
 * `tzs autoloop`: the inspection verbs read a store the Host wrote, the mutating
 * verbs need the same rules the Host runs, and a held state-directory lock is
 * reported rather than fought over (SYS-24: the desktop Host owns the channel).
 * @module @tzs/cli/tests/autoloop
 */

import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AutoloopKernel } from '@tzs/autoloop-kernel'
import type { AutoloopRule } from '@tzs/autoloop-kernel'
import { lockDirectory, type DirectoryLock } from '@tzs/orchestration-store'
import { jsonOf, runMain, scratchDirs } from './helpers/run.ts'

const RULE: AutoloopRule = {
  name: 'test.rule',
  agent: 'agent-a',
  prompt: 'handle the ping',
  when: { source: 'test', type: 'ping' },
}

const RECEIPT = [
  'done.',
  '```agent-autoloop',
  JSON.stringify({
    outcome: 'done',
    summary: 'asked which option',
    ask: [{ key: 'pick', title: 'Pick one', text: 'Which option?', options: ['first', 'second'] }],
  }),
  '```',
].join('\n')

let scratch: ReturnType<typeof scratchDirs>
let stateDir: string
let rulesFile: string
let runId: string
let cardId: string
let held: DirectoryLock | undefined

/** Leave the state dir exactly as a finished Host run would: one asked card. */
async function seedStore(): Promise<void> {
  const kernel = new AutoloopKernel(stateDir, { rules: [RULE], answerers: ['alice'] })
  try {
    const ingested = kernel.ingest({ source: 'test', key: 'ping-1', type: 'ping' })
    const claimed = kernel.claimNext('agent-a')
    expect(claimed).not.toBeNull()
    expect(ingested.runIds).toEqual([claimed?.id])
    runId = claimed?.id ?? ''
    const settled = kernel.submitReceipt(runId, claimed?.claim ?? '', 'session-1', RECEIPT)
    expect(settled).toEqual({ action: 'settled', state: 'done', errors: [] })
    const pending = kernel.pendingDeliveries()
    expect(pending).toHaveLength(1)
    const card = pending[0]
    cardId = card?.id ?? ''
    expect(kernel.recordDelivery(cardId, card?.version ?? 0, 'msg-ref-1')).toBe(true)
  } finally {
    kernel.close()
  }
}

beforeEach(async () => {
  scratch = scratchDirs()
  stateDir = await scratch.create('autoloop')
  rulesFile = join(await scratch.create('autoloop-rules'), 'rules.json')
  await writeFile(
    rulesFile,
    JSON.stringify({ rules: [RULE], channels: { feishu: { answerers: ['alice'] } } }, null, 2),
    'utf8',
  )
  await seedStore()
})

afterEach(async () => {
  if (held !== undefined) await held.release()
  held = undefined
  await scratch.cleanup()
})

describe('tzs autoloop status', () => {
  it('counts the runs and the open cards', async () => {
    const result = await runMain(['autoloop', 'status', '--state-dir', stateDir, '--json'])

    expect(result.code).toBe(0)
    const payload = jsonOf(result)
    expect(payload['ok']).toBe(true)
    expect(payload['runs']).toEqual({ done: 1 })
    expect(payload['openCards']).toBe(1)
    expect(payload['paused']).toEqual([])
    expect(payload['running']).toBe(false)
  })

  it('reports a held state directory instead of taking the lock', async () => {
    held = await lockDirectory(stateDir)

    const result = await runMain(['autoloop', 'status', '--state-dir', stateDir, '--json'])

    expect(result.code).toBe(0)
    expect(jsonOf(result)['running']).toBe(true)
    expect(result.stderr).toContain('in use by a running host')
  })

  it('says so when no store exists yet', async () => {
    const empty = await scratch.create('autoloop-empty')

    const result = await runMain(['autoloop', 'status', '--state-dir', empty, '--json'])

    expect(result.code).toBe(0)
    expect(jsonOf(result)['runs']).toEqual({})
    expect(jsonOf(result)['nextDueAt']).toBeNull()
  })

  it('prints a text summary', async () => {
    const result = await runMain(['autoloop', 'status', '--state-dir', stateDir])

    expect(result.code).toBe(0)
    expect(result.stdout).toContain('done 1')
    expect(result.stdout).toContain('open cards 1')
  })
})

describe('tzs autoloop why', () => {
  it('explains one run and its lineage', async () => {
    const result = await runMain(['autoloop', 'why', '--run', runId, '--state-dir', stateDir, '--json'])

    expect(result.code).toBe(0)
    const payload = jsonOf(result)
    expect((payload['run'] as { id: string }).id).toBe(runId)
    expect((payload['run'] as { state: string }).state).toBe('done')
    const events = payload['events'] as { type: string }[]
    expect(events.length).toBeGreaterThanOrEqual(1)
    expect(events[0]?.type).toBe('ping')
  })

  it('rejects a missing --run and an unknown run id', async () => {
    const missing = await runMain(['autoloop', 'why', '--state-dir', stateDir])
    expect(missing.code).toBe(2)
    expect(missing.stderr).toContain('--run <id> is required')

    const unknown = await runMain(['autoloop', 'why', '--run', 'nope', '--state-dir', stateDir])
    expect(unknown.code).toBe(2)
    expect(unknown.stderr).toContain('no run')
  })
})

describe('tzs autoloop wakeups', () => {
  it('counts wakeups, overall and per rule', async () => {
    const all = await runMain(['autoloop', 'wakeups', '--state-dir', stateDir, '--json'])
    expect(all.code).toBe(0)
    expect(jsonOf(all)['wakeups']).toEqual({ event: 1 })

    const filtered = await runMain(['autoloop', 'wakeups', '--rule', 'other.rule', '--state-dir', stateDir, '--json'])
    expect(filtered.code).toBe(0)
    expect(jsonOf(filtered)['wakeups']).toEqual({})
  })
})

describe('tzs autoloop pause / resume / replay', () => {
  it('pauses once, then reports that it was already paused', async () => {
    const first = await runMain(['autoloop', 'pause', '--rule', RULE.name, '--rules', rulesFile, '--state-dir', stateDir, '--json'])
    expect(first.code).toBe(0)
    expect(jsonOf(first)['paused']).toBe(true)

    const second = await runMain(['autoloop', 'pause', '--rule', RULE.name, '--rules', rulesFile, '--state-dir', stateDir, '--json'])
    expect(second.code).toBe(1)
    expect(jsonOf(second)['paused']).toBe(false)

    const status = await runMain(['autoloop', 'status', '--state-dir', stateDir, '--json'])
    expect(jsonOf(status)['paused']).toEqual([RULE.name])
  })

  it('resumes a paused rule', async () => {
    await runMain(['autoloop', 'pause', '--rule', RULE.name, '--rules', rulesFile, '--state-dir', stateDir])

    const result = await runMain(['autoloop', 'resume', '--rule', RULE.name, '--rules', rulesFile, '--state-dir', stateDir, '--json'])

    expect(result.code).toBe(0)
    expect(jsonOf(result)['rule']).toBe(RULE.name)
    const status = await runMain(['autoloop', 'status', '--state-dir', stateDir, '--json'])
    expect(jsonOf(status)['paused']).toEqual([])
  })

  it('replays skipped events from --since', async () => {
    const result = await runMain([
      'autoloop',
      'replay',
      '--rule',
      RULE.name,
      '--rules',
      rulesFile,
      '--since',
      '0',
      '--state-dir',
      stateDir,
      '--json',
    ])

    expect(result.code).toBe(0)
    expect(jsonOf(result)['replayed']).toEqual([])
  })

  it('refuses to mutate without the Host rules file', async () => {
    const noRule = await runMain(['autoloop', 'pause', '--rules', rulesFile, '--state-dir', stateDir])
    expect(noRule.code).toBe(2)
    expect(noRule.stderr).toContain('--rule <name> is required')

    const noRulesFile = await runMain(['autoloop', 'pause', '--rule', RULE.name, '--state-dir', stateDir])
    expect(noRulesFile.code).toBe(2)
    expect(noRulesFile.stderr).toContain('--rules <path> is required')

    const emptyRules = join(stateDir, 'empty-rules.json')
    await writeFile(emptyRules, '{"rules":[]}', 'utf8')
    const empty = await runMain(['autoloop', 'pause', '--rule', RULE.name, '--rules', emptyRules, '--state-dir', stateDir])
    expect(empty.code).toBe(2)
    expect(empty.stderr).toContain('carries no rules array')
  })
})

describe('tzs autoloop answer', () => {
  it('answers an open card as a listed answerer', async () => {
    const result = await runMain([
      'autoloop',
      'answer',
      '--card',
      cardId,
      '--choice',
      '1',
      '--by',
      'alice',
      '--rules',
      rulesFile,
      '--state-dir',
      stateDir,
      '--json',
    ])

    expect(result.code).toBe(0)
    expect(jsonOf(result)['card']).toBe(cardId)

    // The card is no longer counted as open; the sqlite file itself is not readable as text.
    const status = await runMain(['autoloop', 'status', '--state-dir', stateDir, '--json'])
    expect(jsonOf(status)['openCards']).toBe(0)
  })

  it('rejects a choice outside the offered range', async () => {
    const result = await runMain([
      'autoloop',
      'answer',
      '--card',
      cardId,
      '--choice',
      '7',
      '--by',
      'alice',
      '--rules',
      rulesFile,
      '--state-dir',
      stateDir,
    ])

    expect(result.code).toBe(1)
    expect(result.stderr).toContain('rejected the answer')
  })

  it('refuses an answerer the Host does not list', async () => {
    const result = await runMain([
      'autoloop',
      'answer',
      '--card',
      cardId,
      '--choice',
      '0',
      '--by',
      'mallory',
      '--rules',
      rulesFile,
      '--state-dir',
      stateDir,
    ])

    expect(result.code).toBe(1)
    expect(result.stderr).toContain('mallory')
  })

  it('rejects a missing --card and a missing answer', async () => {
    const noCard = await runMain(['autoloop', 'answer', '--choice', '0', '--rules', rulesFile, '--state-dir', stateDir])
    expect(noCard.code).toBe(2)
    expect(noCard.stderr).toContain('--card <id> is required')

    const noAnswer = await runMain(['autoloop', 'answer', '--card', cardId, '--rules', rulesFile, '--state-dir', stateDir])
    expect(noAnswer.code).toBe(2)
    expect(noAnswer.stderr).toContain('--choice <n> or --text <s> is required')
  })

  it('rejects an unknown subcommand', async () => {
    const result = await runMain(['autoloop', 'explode', '--state-dir', stateDir])

    expect(result.code).toBe(2)
    expect(result.stderr).toContain('unknown subcommand')
  })
})
