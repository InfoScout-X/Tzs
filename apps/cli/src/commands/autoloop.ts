/**
 * 复用形态: F2 | 来源: packages/orchestration/autoloop-kernel/src/kernel.ts:375-417
 *
 * `tzs autoloop status|why|wakeups|pause|resume|replay|answer`: inspect and steer
 * the autoloop store under a state directory.
 *
 * SYS-24: the desktop Host owns the Feishu long connection, so this command never
 * opens one. It reads `autoloop.sqlite` read-only for the inspection verbs, and it
 * only constructs a kernel for the mutating verbs once real rules are supplied —
 * a kernel built without rules prunes the persisted cron schedules, so it must
 * never be pointed at a live store.
 * @module @tzs/cli/commands/autoloop
 */

import { parseArgs } from 'node:util'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { AutoloopKernel } from '@tzs/autoloop-kernel'
import type { AutoloopCard, AutoloopRule, AutoloopRun, EventRow } from '@tzs/autoloop-kernel'
import type { Wakeup } from '@tzs/autoloop-kernel'
import { lockHeldBySomeone } from '@tzs/orchestration-store'
import {
  EXIT_FAILURE,
  EXIT_OK,
  UsageError,
  err,
  optionalNumber,
  out,
  printJson,
  reportFailure,
  reportUsage,
  requireCount,
  resolveStateDir,
} from './shared.ts'

const USAGE =
  'usage: tzs autoloop <status|why|wakeups|pause|resume|replay|answer> [--state-dir <dir>] [--json] [--run <id>] [--rule <name>] [--since <ms>] [--card <id>] [--choice <n>] [--text <s>] [--by <name>] [--rules <path>]'

/** Tables read for the inspection verbs; fixed names, never user input. */
const READ_TABLES = ['runs', 'cards', 'events', 'pauses', 'schedules', 'deliveries'] as const

/**
 * Dispatch one `autoloop` subcommand.
 * @param argv - arguments after the `autoloop` word.
 * @returns the process exit code.
 */
export async function autoloopCommand(argv: readonly string[]): Promise<number> {
  const [subcommand, ...rest] = argv
  switch (subcommand) {
    case 'status':
      return guard(rest, statusVerb)
    case 'why':
      return guard(rest, whyVerb)
    case 'wakeups':
      return guard(rest, wakeupsVerb)
    case 'pause':
      return guard(rest, (args) => steerVerb(args, 'pause'))
    case 'resume':
      return guard(rest, (args) => steerVerb(args, 'resume'))
    case 'replay':
      return guard(rest, (args) => steerVerb(args, 'replay'))
    case 'answer':
      return guard(rest, answerVerb)
    default:
      reportUsage(
        new UsageError(subcommand === undefined ? 'a subcommand is required' : `unknown subcommand ${JSON.stringify(subcommand)}`),
        USAGE,
      )
      return 2
  }
}

async function guard(
  argv: readonly string[],
  verb: (parsed: AutoloopArguments) => Promise<number>,
): Promise<number> {
  let parsed: AutoloopArguments
  try {
    parsed = parseAutoloop(argv)
  } catch (error) {
    reportUsage(
      error instanceof UsageError ? error : new UsageError(error instanceof Error ? error.message : String(error)),
      USAGE,
    )
    return 2
  }
  try {
    return await verb(parsed)
  } catch (error) {
    return reportFailure(error, parsed.json)
  }
}

async function statusVerb(parsed: AutoloopArguments): Promise<number> {
  const stateDir = resolveStateDir(parsed.stateDir)
  const store = readStore(stateDir)
  if (store === undefined) {
    return reportEmpty(parsed, stateDir)
  }
  const db = openReadOnly(store)
  try {
    const runs = rows<AutoloopRun>(db, 'runs')
    const cards = rows<AutoloopCard>(db, 'cards')
    const pauses = rows<{ rule: string; at: number }>(db, 'pauses')
    const schedules = rows<{ rule: string; cron: string; timeZone: string; at: number }>(db, 'schedules')
    const view = {
      stateDir,
      running: await lockHeldBySomeone(stateDir),
      runs: countBy(runs, (entry) => entry.state),
      openCards: cards.filter((card) => card.state === 'open').length,
      paused: pauses.map((entry) => entry.rule).sort(),
      schedules: schedules
        .map((entry) => ({ rule: entry.rule, cron: entry.cron, timeZone: entry.timeZone, at: entry.at }))
        .sort((left, right) => left.at - right.at),
      nextDueAt: schedules.reduce<number | null>((min, entry) => (min === null || entry.at < min ? entry.at : min), null),
    }
    // The warning goes to stderr in both modes so `--json` output stays parseable.
    if (view.running) err('tzs: the state directory is in use by a running host; results are a snapshot\n')
    if (parsed.json) {
      printJson({ ok: true, ...view })
      return EXIT_OK
    }
    out(`tzs: runs ${describe(view.runs)}; open cards ${String(view.openCards)}; paused ${view.paused.length === 0 ? 'none' : view.paused.join(', ')}\n`)
    for (const entry of view.schedules) out(`tzs: schedule ${entry.rule} ${entry.cron} (${entry.timeZone}) next ${iso(entry.at)}\n`)
    return EXIT_OK
  } finally {
    db.close()
  }
}

async function whyVerb(parsed: AutoloopArguments): Promise<number> {
  const stateDir = resolveStateDir(parsed.stateDir)
  const runId = parsed.run
  if (runId === undefined) throw new UsageError('--run <id> is required')
  const store = readStore(stateDir)
  if (store === undefined) return reportEmpty(parsed, stateDir)
  const db = openReadOnly(store)
  try {
    const run = rows<AutoloopRun>(db, 'runs').find((entry) => entry.id === runId)
    if (run === undefined) throw new UsageError(`no run ${JSON.stringify(runId)} in ${store}`)
    const events = lineage(rows<EventRow>(db, 'events'), run.eventId)
    if (parsed.json) {
      printJson({ ok: true, run, events })
      return EXIT_OK
    }
    out(`tzs: run ${run.id} ${run.rule} -> ${run.state} (wakeup ${run.wakeup})\n`)
    for (const event of events) {
      out(`tzs:   ${iso(event.at)} ${event.source}/${event.type}${event.skipped ? ' [skipped]' : ''}${event.blocked ? ' [blocked]' : ''}\n`)
    }
    return EXIT_OK
  } finally {
    db.close()
  }
}

async function wakeupsVerb(parsed: AutoloopArguments): Promise<number> {
  const stateDir = resolveStateDir(parsed.stateDir)
  const store = readStore(stateDir)
  if (store === undefined) return reportEmpty(parsed, stateDir)
  const db = openReadOnly(store)
  try {
    const runs = rows<AutoloopRun>(db, 'runs').filter(
      (entry) => parsed.rule === undefined || entry.rule === parsed.rule,
    )
    const counts = countBy(runs, (entry) => entry.wakeup)
    if (parsed.json) {
      printJson({ ok: true, rule: parsed.rule ?? null, wakeups: counts })
      return EXIT_OK
    }
    out(`tzs: wakeups${parsed.rule === undefined ? '' : ` for ${parsed.rule}`}: ${describe(counts)}\n`)
    return EXIT_OK
  } finally {
    db.close()
  }
}

async function steerVerb(parsed: AutoloopArguments, verb: 'pause' | 'resume' | 'replay'): Promise<number> {
  const stateDir = resolveStateDir(parsed.stateDir)
  const rule = parsed.rule
  if (rule === undefined) throw new UsageError('--rule <name> is required')
  const loaded = await loadRules(parsed.rules)
  const kernel = new AutoloopKernel(stateDir, { rules: loaded.rules, ...(loaded.answerers.length === 0 ? {} : { answerers: loaded.answerers }) })
  try {
    if (verb === 'pause') {
      const changed = kernel.pauseRule(rule)
      if (parsed.json) printJson({ ok: true, rule, paused: changed })
      else out(`tzs: rule ${rule} ${changed ? 'paused' : 'was already paused'}\n`)
      return changed ? EXIT_OK : EXIT_FAILURE
    }
    if (verb === 'resume') {
      const replayed = kernel.resumeRule(rule)
      if (parsed.json) printJson({ ok: true, rule, replayed: replayed.length })
      else out(`tzs: rule ${rule} resumed; ${String(replayed.length)} skipped events queued\n`)
      return EXIT_OK
    }
    const ids = kernel.replaySkipped(rule, parsed.since ?? 0)
    if (parsed.json) printJson({ ok: true, rule, replayed: ids })
    else out(`tzs: rule ${rule} replayed ${String(ids.length)} events\n`)
    return EXIT_OK
  } finally {
    kernel.close()
  }
}

async function answerVerb(parsed: AutoloopArguments): Promise<number> {
  const stateDir = resolveStateDir(parsed.stateDir)
  const cardId = parsed.card
  if (cardId === undefined) throw new UsageError('--card <id> is required')
  if (parsed.choice === undefined && parsed.text === undefined) {
    throw new UsageError('--choice <n> or --text <s> is required')
  }
  const loaded = await loadRules(parsed.rules)
  const by = parsed.by ?? 'cli'
  const answerers = loaded.answerers.length === 0 ? [by] : loaded.answerers
  const kernel = new AutoloopKernel(stateDir, { rules: loaded.rules, answerers })
  try {
    const card = kernel.getCard(cardId)
    if (card === undefined) throw new UsageError(`no card ${JSON.stringify(cardId)} in ${stateDir}`)
    if (card.state !== 'open') throw new UsageError(`card ${cardId} is ${card.state}, not open`)
    // The card's own reference is the only one the kernel accepts, so read it rather than ask.
    const accepted = kernel.answerCard(cardId, {
      by,
      ref: card.ref ?? '',
      ...(parsed.choice === undefined ? {} : { choice: parsed.choice }),
      ...(parsed.text === undefined ? {} : { text: parsed.text }),
    })
    if (!accepted) {
      err(`tzs: ${cardId} rejected the answer; check the choice range and the answerer (${by})\n`)
      return EXIT_FAILURE
    }
    if (parsed.json) printJson({ ok: true, card: cardId, by })
    else out(`tzs: answered card ${cardId} as ${by}\n`)
    return EXIT_OK
  } finally {
    kernel.close()
  }
}

interface LoadedRules {
  readonly rules: readonly AutoloopRule[]
  readonly answerers: readonly string[]
}

/**
 * Load the rule file a store was built from.
 *
 * The kernel validates rule names and prunes schedules for rules it does not
 * know, so a mutating verb has to run the same rules the Host runs.
 */
async function loadRules(path: string | undefined): Promise<LoadedRules> {
  if (path === undefined) {
    throw new UsageError('--rules <path> is required for a mutating verb (the kernel prunes schedules it has no rule for)')
  }
  const parsed: unknown = JSON.parse(await readFile(resolve(path), 'utf8'))
  const record = typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : {}
  const rules = Array.isArray(record['rules']) ? (record['rules'] as AutoloopRule[]) : []
  if (rules.length === 0) throw new UsageError(`${path} carries no rules array`)
  const channels = record['channels']
  const feishu = typeof channels === 'object' && channels !== null ? (channels as Record<string, unknown>)['feishu'] : undefined
  const answerers =
    typeof feishu === 'object' && feishu !== null && Array.isArray((feishu as Record<string, unknown>)['answerers'])
      ? ((feishu as Record<string, unknown>)['answerers'] as string[])
      : []
  return { rules, answerers }
}

function readStore(stateDir: string): string | undefined {
  const file = join(stateDir, 'autoloop.sqlite')
  return existsSync(file) ? file : undefined
}

function reportEmpty(parsed: AutoloopArguments, stateDir: string): number {
  if (parsed.json) printJson({ ok: true, stateDir, runs: {}, openCards: 0, paused: [], schedules: [], nextDueAt: null })
  else out(`tzs: no autoloop store under ${stateDir} yet\n`)
  return EXIT_OK
}

function openReadOnly(file: string): DatabaseSync {
  return new DatabaseSync(file, { readOnly: true })
}

function rows<T>(db: DatabaseSync, table: (typeof READ_TABLES)[number]): T[] {
  return db
    .prepare(`SELECT data FROM ${table}`)
    .all()
    .map((row) => JSON.parse(String((row as { data: string }).data)) as T)
}

/** Walk `parentEventId` from one event back to its root, newest first. */
function lineage(events: readonly EventRow[], eventId: string): readonly EventRow[] {
  const byId = new Map(events.map((event) => [event.id, event]))
  const trail: EventRow[] = []
  let cursor: string | undefined = eventId
  while (cursor !== undefined && trail.length <= events.length) {
    const next: EventRow | undefined = byId.get(cursor)
    if (next === undefined) break
    trail.push(next)
    cursor = next.parentEventId
  }
  return trail
}

function countBy<T>(entries: readonly T[], key: (entry: T) => string): Record<string, number> {
  const counts: Record<string, number> = {}
  for (const entry of entries) {
    const value = key(entry)
    counts[value] = (counts[value] ?? 0) + 1
  }
  return counts
}

function describe(counts: Readonly<Record<string, number>>): string {
  const parts = Object.entries(counts).map(([key, value]) => `${key} ${String(value)}`)
  return parts.length === 0 ? 'none' : parts.join(', ')
}

function iso(at: number): string {
  return new Date(at).toISOString()
}

interface AutoloopArguments {
  readonly stateDir: string | undefined
  readonly json: boolean
  readonly run: string | undefined
  readonly rule: string | undefined
  readonly since: number | undefined
  readonly card: string | undefined
  readonly choice: number | undefined
  readonly text: string | undefined
  readonly by: string | undefined
  readonly rules: string | undefined
}

function parseAutoloop(argv: readonly string[]): AutoloopArguments {
  const { values, positionals } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    strict: true,
    options: {
      'state-dir': { type: 'string' },
      json: { type: 'boolean' },
      run: { type: 'string' },
      rule: { type: 'string' },
      since: { type: 'string' },
      card: { type: 'string' },
      choice: { type: 'string' },
      text: { type: 'string' },
      by: { type: 'string' },
      rules: { type: 'string' },
    },
  })
  if (positionals.length > 0) throw new UsageError(`unexpected argument ${JSON.stringify(positionals[0])}`)
  return {
    stateDir: values['state-dir'],
    json: values.json === true,
    run: values.run,
    rule: values.rule,
    since: optionalNumber('since', values.since),
    card: values.card,
    choice: values.choice === undefined ? undefined : requireCount('choice', values.choice),
    text: values.text,
    by: values.by,
    rules: values.rules,
  }
}

export type { Wakeup }
