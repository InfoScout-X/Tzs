/**
 * 复用形态: F4 | 来源: mods/tzs-agents-md/hooks/register.ts:40
 * 同步: 只借钩子装配形态（`register(on, options)` + `prompt.context` 追加块）；
 *       档位持久化按 TZS-SPEC-19 附录 D.3 改为会话命名空间，无进程级状态。
 *       四类生产钩子（session.start / prompt.context / agent.spawn / tools.post-execute）
 *       按 S19.2 接通，台账按 relPath 增量替换（S19.3）。
 * sync-upstream: no
 */
import type { On, PluginOptions } from '@tzs/plugin-api'

import {
  grepArgv,
  mergeLedger,
  parseGrepOutput,
  parseLedger,
  projectLedgerKey,
  renderDebtLedger,
  scanEntries,
} from './debt'
import type { ShortcutEntry } from './debt'
import { DEFAULT_PONYTAIL_LEVEL, levelKeyOf, parsePonytailLevel, resolvePonytailLevel } from './mode'
import type { PonytailLevel } from './mode'
import { loadPonytailRules } from './rules'

/** The block name the rules ride in under, so a repaint replaces rather than adds. */
const BLOCK_NAME = 'ponytail'

/** The named section the rules occupy when the host has a slot to put them in. */
const SECTION_NAME = 'tzs-ponytail:rules'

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

/** The named-slot capability, present only when the host mounted a registry. */
interface SlotWriter {
  readonly prompt?: {
    order(name: string): number
    section(name: string, order: number, text: () => string): void
  }
  readonly plugin?: { readonly root?: string }
}

/** The ledger's own slice of `$`. */
interface LedgerReader {
  readonly store: {
    get(key: string): Promise<unknown>
    set(key: string, value: unknown): Promise<void>
  }
  readonly fs: { read(path: string): Promise<string> }
  readonly ui: { log(message: string): void }
}

/** A batch of tool results the host forwards after execution. */
interface ToolBatch {
  readonly ok: boolean
  readonly relPaths: readonly string[]
  readonly projectRoot?: string
}

/** What `agent.spawn` says about the child being created. */
interface SpawnIntent {
  readonly ownerKind?: string
  readonly subagentType?: string
  readonly readOnly?: boolean
  readonly ponytailLevel?: string
}

/**
 * The registrar as the bridge dispatches it.
 *
 * `tools.post-execute` is the name the S19.2 contract gives the post-run event;
 * the ambient plugin types only list the DSH event names, so the two bridge-only
 * events are registered through this narrower signature instead of a `never`.
 */
type BridgeRegistrar = (
  event: string,
  hook: (($: EngineSlice, e: never, next: (e: never) => Promise<unknown>) => unknown),
) => void

/** Everything the two bridge-only hooks touch, spelled out rather than `any`. */
type EngineSlice = LevelReader & LedgerReader & SlotWriter

/**
 * Installs the four commands, the level they read, the rules slot, the spawn
 * guard and the debt scanner.
 *
 * The level lives in the session's own store key: a worker inherits neither
 * the parent's memory nor a flag file, so a session that answered `off` says
 * so on its next turn whatever spawned it.
 * @param on the hook registrar the engine hands the mod.
 * @param options the plugin's configured defaults.
 */
export function register(on: On, options: PluginOptions): void {
  const configured = options.level
  const bridgeOn = on as unknown as BridgeRegistrar
  let rules = ''
  /**
   * The level the named slot renders at. A section's `text` is read
   * synchronously at every assembly, so the level is cached here and refreshed
   * by the command and by each prompt pass — never awaited from inside a render.
   */
  let level: PonytailLevel = DEFAULT_PONYTAIL_LEVEL
  /** Set when the host gave us a named slot: then the slot carries the rules, not a block. */
  let namedSlot = false
  /**
   * The workspace the ledger is keyed by: the session's own cwd, so one mod
   * instance serving sessions in different workspaces still files every row
   * under the right project.
   */
  let projectRoot = ''

  const levelOf = async ($: LevelReader): Promise<PonytailLevel> =>
    resolvePonytailLevel(await $.store.get(levelKeyOf(await $.session.id())), configured)

  /** The root a ledger is keyed by; forward slashes, so one directory is one key. */
  const rootOf = ($: SlotWriter, cwd?: string): string =>
    (cwd ?? (projectRoot.length > 0 ? projectRoot : $.plugin?.root ?? '.')).replaceAll('\\', '/')

  on('session.start', async ($, e, next) => {
    rules = await loadPonytailRules(path => $.fs.read(path))
    level = await levelOf($)
    projectRoot = rootOf($ as unknown as SlotWriter, (e as { cwd?: string }).cwd)
    const slot = $ as unknown as SlotWriter
    if (typeof slot.prompt?.section === 'function') {
      // One slot, registered once, re-read on every assembly: `off` renders the
      // empty string and the assembler drops it, so the slot costs zero bytes
      // without ever moving — which is what keeps the cached prefix stable.
      slot.prompt.section(SECTION_NAME, slot.prompt.order('PONYTAIL_RULES'), () =>
        level === 'off' ? '' : rules,
      )
      namedSlot = true
    }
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
    const chosen = parsePonytailLevel(e.args)
    const key = levelKeyOf(await $.session.id())
    if ((await $.store.get(key)) !== chosen) await $.store.set(key, chosen)
    level = chosen
    return {
      text:
        chosen === 'full'
          ? 'ponytail: full — the rules are on for this session.'
          : 'ponytail: off — the rules are off for this session.',
    }
  })

  for (const [command, report] of Object.entries(REPORTS)) {
    on('command.run', { command }, async ($, e, next) => {
      if (command !== 'ponytail-debt') {
        return next({ ...e, args: report.skill })
      }
      const ledger = parseLedger(await $.store.get(projectLedgerKey(rootOf($, undefined))))
      if (ledger.entries.length > 0) {
        return { text: renderDebtLedger(ledger.entries.map(toHit)) }
      }
      // A session that has observed no edit yet: fall back to one tree-wide scan
      // so `/ponytail-debt` answers before the ledger has its first row.
      const { stdout } = await $.process.run(grepArgv(e.args.trim() || undefined))
      return { text: renderDebtLedger(parseGrepOutput(stdout)) }
    })
  }

  on('prompt.context', async ($, e, next) => {
    if (rules.length === 0) rules = await loadPonytailRules(path => $.fs.read(path))
    level = await levelOf($)
    if (namedSlot) return next(e)
    if (level === 'off') return next(e)
    return next({ ...e, blocks: [...e.blocks, { name: BLOCK_NAME, text: rules }] })
  })

  bridgeOn('agent.spawn', async ($, e, next) => {
    const intent = e as unknown as SpawnIntent
    // R6: a SuperAgent worker and a read-only reviewer never inherit the
    // controller's level. A writable child gets one only because the caller put
    // it in the payload, so a level that merely rode along is dropped.
    if (
      intent.ownerKind === 'superagent-worker' ||
      intent.readOnly === true ||
      intent.subagentType === 'egm-review'
    ) {
      const { ponytailLevel: _ignored, ...rest } = intent
      return next(rest as never)
    }
    return next(e)
  })

  bridgeOn('tools.post-execute', async ($, e, next) => {
    const batch = e as unknown as ToolBatch
    if (!batch.ok || batch.relPaths.length === 0) return next(e)
    const key = projectLedgerKey(batch.projectRoot ?? rootOf($, undefined))
    let ledger = parseLedger(await $.store.get(key))
    for (const relPath of batch.relPaths) {
      let text: string
      try {
        text = await $.fs.read(relPath)
      } catch (error) {
        // A path the guard refused, or a file the tool removed again: the ledger
        // keeps what it had rather than failing the turn over bookkeeping.
        $.ui.log(`ponytail: skipped ${relPath}: ${error instanceof Error ? error.message : String(error)}`)
        continue
      }
      ledger = mergeLedger(ledger, relPath, scanEntries(relPath, text))
    }
    await $.store.set(key, ledger)
    return next(e)
  })
}

/** The ledger row shape the S19.1 renderer already knows. */
function toHit(entry: ShortcutEntry): { file: string; line: number; text: string } {
  return { file: entry.relPath, line: entry.line, text: entry.text }
}
