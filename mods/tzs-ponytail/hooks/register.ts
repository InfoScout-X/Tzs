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

/**
 * One session's ponytail state.
 *
 * Keyed by session id, never held in a single closure cell: one mod instance
 * serves every session in the process, so a shared `let level` would let the
 * session opened last decide what an earlier one renders, and file its ledger
 * rows under the wrong project.
 */
interface SessionState {
  level: PonytailLevel
  projectRoot: string
  namedSlot: boolean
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
  /** The rule text is identical for every session, so one copy serves them all. */
  let rules = ''
  /** One state cell per session id; nothing here is process-global. */
  const sessions = new Map<string, SessionState>()
  /**
   * The session whose turn is being assembled.
   *
   * A render is synchronous, so it cannot await `$.session.id()`. Whichever
   * session dispatched last is the one the assembler is about to render: the
   * host dispatches `prompt.context` before the request is built.
   */
  let rendered: SessionState | undefined
  /** One slot per context: registering the same name twice throws. */
  let slotRegistered = false

  const stateOf = (sessionId: string): SessionState => {
    let state = sessions.get(sessionId)
    if (state === undefined) {
      state = { level: DEFAULT_PONYTAIL_LEVEL, projectRoot: '', namedSlot: false }
      sessions.set(sessionId, state)
    }
    return state
  }

  const levelOf = async ($: LevelReader): Promise<PonytailLevel> =>
    resolvePonytailLevel(await $.store.get(levelKeyOf(await $.session.id())), configured)

  /** The root a ledger is keyed by; forward slashes, so one directory is one key. */
  const rootOf = (state: SessionState, $: SlotWriter, cwd?: string): string =>
    (cwd ?? (state.projectRoot.length > 0 ? state.projectRoot : $.plugin?.root ?? '.')).replaceAll('\\', '/')

  /** The state of the session this dispatch belongs to. */
  const currentState = async ($: LevelReader): Promise<{ id: string; state: SessionState }> => {
    const id = await $.session.id()
    return { id, state: stateOf(id) }
  }

  on('session.start', async ($, e, next) => {
    rules = await loadPonytailRules(path => $.fs.read(path))
    const { state } = await currentState($)
    state.level = await levelOf($)
    state.projectRoot = rootOf(state, $ as unknown as SlotWriter, (e as { cwd?: string }).cwd)
    const slot = $ as unknown as SlotWriter
    rendered = state
    if (typeof slot.prompt?.section === 'function' && !slotRegistered) {
      // One slot, registered once, re-read on every assembly: `off` renders the
      // empty string and the assembler drops it, so the slot costs zero bytes
      // without ever moving — which is what keeps the cached prefix stable.
      // The closure reads whichever session dispatched last, so a session that
      // answered `off` renders no rules while its neighbour still gets them.
      slot.prompt.section(SECTION_NAME, slot.prompt.order('PONYTAIL_RULES'), () =>
        rendered?.level === 'off' ? '' : rules,
      )
      slotRegistered = true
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
    const { state } = await currentState($)
    state.level = chosen
    rendered = state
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
      const { state } = await currentState($)
      const ledger = parseLedger(await $.store.get(projectLedgerKey(rootOf(state, $, undefined))))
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
    const { state } = await currentState($)
    state.level = await levelOf($)
    // The assembler is about to render this session's slot.
    rendered = state
    if (state.namedSlot || slotRegistered) {
      state.namedSlot = true
      return next(e)
    }
    if (state.level === 'off') return next(e)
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
    const { state } = await currentState($)
    const key = projectLedgerKey(batch.projectRoot ?? rootOf(state, $, undefined))
    let ledger = parseLedger(await $.store.get(key))
    for (const relPath of batch.relPaths) {
      let text: string
      try {
        text = await $.fs.read(relPath)
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        const missing = (error as { readonly code?: unknown }).code === 'ENOENT' || reason.startsWith('ENOENT')
        // A refusal means the path was never ours: leave the ledger alone.
        if (!missing) {
          $.ui.log(`ponytail: skipped ${relPath}: ${reason}`)
          continue
        }
        // The file is gone, so its rows are gone too: clearing them is what
        // keeps a deleted comment from haunting the ledger for ever.
        ledger = mergeLedger(ledger, relPath, [])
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
