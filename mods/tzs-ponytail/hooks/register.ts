/**
 * 复用形态: F4 | 来源: mods/tzs-agents-md/hooks/register.ts:40
 * 同步: 只借钩子装配形态（`register(on, options)` + `prompt.context` 追加块）；
 *       档位持久化按 TZS-SPEC-19 附录 D.3 改为会话命名空间，无进程级状态。
 * sync-upstream: no
 */
import type { On, PluginOptions } from '@tzs/plugin-api'

import { grepArgv, parseGrepOutput, renderDebtLedger } from './debt'
import { levelKeyOf, parsePonytailLevel, resolvePonytailLevel } from './mode'
import type { PonytailLevel } from './mode'
import { loadPonytailRules } from './rules'

/** The block name the rules ride in under, so a repaint replaces rather than adds. */
const BLOCK_NAME = 'ponytail'

/** What `/ponytail-review` and its siblings answer with: the skill they load. */
const REPORTS: Record<string, { readonly description: string; readonly skill: string }> = {
  'ponytail-review': {
    description: 'Review a change: correct, safe, holds under load, tested, fast, lean.',
    skill: 'ponytail-review',
  },
  'ponytail-audit': {
    description: 'Audit a whole repo for bugs, risk, bloat and what to delete.',
    skill: 'ponytail-audit',
  },
  'ponytail-debt': {
    description: 'List every shortcut: comment as a debt ledger.',
    skill: 'ponytail-debt',
  },
}

/** The two capabilities the level read needs, so the helper stays testable. */
interface LevelReader {
  readonly store: { get(key: string): Promise<unknown> }
  readonly session: { id(): Promise<string> }
}

/**
 * Installs the four commands, the level they read, and the rules block.
 *
 * The level lives in the session's own store key: a worker inherits neither
 * the parent's memory nor a flag file, so a session that answered `off` says
 * so on its next turn whatever spawned it.
 * @param on the hook registrar the engine hands the mod.
 * @param options the plugin's configured defaults.
 */
export function register(on: On, options: PluginOptions): void {
  const configured = options.level
  let rules = ''

  const levelOf = async ($: LevelReader): Promise<PonytailLevel> =>
    resolvePonytailLevel(await $.store.get(levelKeyOf(await $.session.id())), configured)

  on('session.start', async ($, e, next) => {
    rules = await loadPonytailRules(path => $.fs.read(path))
    await $.command.register({
      name: 'ponytail',
      description: 'Lazy senior dev mode: the smallest change that fully solves the task.',
      argumentHint: '[off|full]',
    })
    for (const [name, report] of Object.entries(REPORTS)) {
      await $.command.register({ name, description: report.description })
    }
    return next(e)
  })

  on('command.run', { command: 'ponytail' }, async ($, e) => {
    const level = parsePonytailLevel(e.args)
    const key = levelKeyOf(await $.session.id())
    if ((await $.store.get(key)) !== level) await $.store.set(key, level)
    return {
      text:
        level === 'full'
          ? 'ponytail: full — the rules are on for this session.'
          : 'ponytail: off — the rules are off for this session.',
    }
  })

  for (const [command, report] of Object.entries(REPORTS)) {
    on('command.run', { command }, async ($, e, next) => {
      if (command !== 'ponytail-debt') {
        return next({ ...e, args: report.skill })
      }
      // shortcut: the ledger scans the repo root only, add a path argument when
      // someone needs a subtree.
      const { stdout } = await $.process.run(grepArgv(e.args.trim() || undefined))
      return { text: renderDebtLedger(parseGrepOutput(stdout)) }
    })
  }

  on('prompt.context', async ($, e, next) => {
    if (rules.length === 0) rules = await loadPonytailRules(path => $.fs.read(path))
    if ((await levelOf($)) === 'off') return next(e)
    return next({ ...e, blocks: [...e.blocks, { name: BLOCK_NAME, text: rules }] })
  })
}
