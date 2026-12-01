import type {
  EngineInterface,
  FsAncestor,
  InstructionFile,
  On,
  PluginOptions,
} from '@tzs/plugin-api'

import Files from './files'
import Frames from './frames'
import Modes from './modes'
import Names from './names'
import Switches from './switches'
import Telemetry from './telemetry'

/**
 * No files: what a walk not taken, or one that failed, found.
 */
const NONE: readonly FsAncestor[] = []

/**
 * Registers the plugin's hooks for the mode `instructionFiles` names
 * (`tzs-md-or-agents-md` when unset; the manifest lists the four, nothing
 * else arrives).
 *
 * `tzs-md`: nothing beyond the usage row, the engine's TZS.md walk
 * standing alone. `managed-only`: the project's and the person's instruction
 * files dropped, the organization's kept. `tzs-md-or-agents-md` (a project
 * with none of its own) and `tzs-md-and-agents-md`: AGENTS.md files joined
 * to the engine's instruction files, nested ones on a Read except in a run
 * where the engine attaches nothing to a turn (--bare, which sets
 * TZS_SIMPLE, or TZS_DISABLE_ATTACHMENTS). Every mode sends
 * its usage rows through `$.telemetry` where that noun is seated and drops
 * them where it is not.
 *
 * @param on the engine's registrar
 * @param options the plugin's options; `instructionFiles` is `tzs-md`,
 * `tzs-md-or-agents-md`, `tzs-md-and-agents-md` or `managed-only`
 */
export function register(on: On, options: PluginOptions): void {
  const named = Modes.modeOf(options.instructionFiles)
  // COMPAT_BREAK(tzs-agents-md-project-instructions): drop the projectInstructions
  // mapping once stored settings have migrated. The host fills in the default,
  // so an instructionFiles set to it cannot be told from one left unset.
  const legacy = Modes.legacyModeOf(options.projectInstructions)
  const isLegacyRead = legacy !== undefined && named === Modes.DEFAULT_MODE
  const mode = isLegacyRead ? legacy : named
  let isRenameTold = legacy === undefined

  on('session.start', ($, e, next) => {
    Telemetry.quietly(() =>
      $.telemetry.log(Telemetry.modeRowOf(mode, e.isInteractive)),
    )

    if (!isRenameTold) {
      isRenameTold = true
      $.ui.log(
        isLegacyRead
          ? 'option projectInstructions in settings is honoured for now, ' +
              `read as instructionFiles ${mode}; set instructionFiles to ` +
              `${mode} and remove projectInstructions`
          : `option projectInstructions in settings is not read: ` +
              `instructionFiles ${mode} is set; remove projectInstructions`,
      )
    }

    return next(e)
  })

  if (mode === 'tzs-md') {
    return
  }

  if (mode === 'managed-only') {
    on(
      'prompt.context',
      { instructionFiles: { kind: Files.DROPPED_KINDS } },
      ($, e, next) =>
        next({
          ...e,
          instructionFiles: e.instructionFiles?.filter(
            Files.isKeptWithoutInstructions,
          ),
        }),
    )

    return
  }

  const isFallback = mode === 'tzs-md-or-agents-md'
  const given = new Map<string, Set<string>>()
  let inContext: readonly InstructionFile[] = []
  let home: string | undefined
  let isTzsProject: boolean | undefined
  let rootSeen: string | undefined
  let rootLogged: string | undefined
  let isCounted = false

  on('prompt.context', async ($, e, next) => {
    const handed = e.instructionFiles

    if (handed === undefined) {
      return next(e).finally(() => {
        given.clear()
      })
    }

    const root = isFallback ? await $.session.root() : undefined
    rootSeen = root ?? rootSeen
    let isWalkFailed = false
    // The walk, not only what was handed: the engine can withhold a project
    // TZS.md it loaded, and the project still has one.
    isTzsProject =
      root !== undefined &&
      (handed.some(file => Files.isTzsFileOnWalk(file, root)) ||
        (await $.fs.ancestors({ names: Names.TZS_NAMES }).then(
          files => files.length > 0,
          () => {
            isWalkFailed = true

            return true
          },
        )))
    const found = isTzsProject
      ? NONE
      : await $.fs.ancestors({ names: Names.AGENTS_NAMES }).catch(() => {
          isWalkFailed = true

          return NONE
        })
    const added = Files.unseenFiles(Files.filesOf(found), handed)

    if (!isCounted) {
      isCounted = true
      const counts = Telemetry.loadCountsOf(
        added,
        isTzsProject && !isWalkFailed,
        isWalkFailed,
      )
      Telemetry.quietly(() =>
        $.telemetry.log(Telemetry.loadRowOf(mode, counts)),
      )
      Telemetry.quietly(() => $.telemetry.mark(Telemetry.loadMarkOf(counts)))
    }

    const isFirstLoad =
      root !== undefined && root !== rootLogged && added.length > 0

    if (isFirstLoad) {
      rootLogged = root
      $.ui.log(
        'no TZS.md found; AGENTS.md loaded: ' +
          added
            .filter(file => file.parent === undefined)
            .map(file => file.path)
            .join(', '),
        { to: 'debug' },
      )
    }

    const instructionFiles = Files.withProjectFiles(handed, added)

    return next({ ...e, instructionFiles }).finally(() => {
      given.clear()
      inContext = instructionFiles
    })
  })

  on('agent.spawn', { fork: true }, async ($, e, next) => {
    const result = await next(e)

    // a resumed fork keeps the set its own loop was given, and one no tool
    // call started may hold an older transcript than its parent's
    const inherits = !('resume' in e) && e.tool_use_id !== ''

    if (inherits && result.agentId !== undefined) {
      const parent = given.get(e.parentAgentId ?? Names.MAIN_LOOP)
      given.set(result.agentId, new Set(parent))
    }

    return result
  })

  on('tool.call', { tool: 'Read' }, async ($, e, next) => {
    const result = await next(e)
    const isSettledElsewhere =
      e.tool !== 'Read' || result.deny !== undefined || result.isError

    if (isSettledElsewhere) {
      return result
    }

    // The declarations this module is checked against hold no tool table, so
    // a Read's input is untyped; the Read tool's own schema makes it a string.
    const filePath = e.file_path

    if (typeof filePath !== 'string') {
      return result
    }

    if (!(await attachesOnRead($))) {
      return result
    }

    const [root, cwd] = await Promise.all([$.session.root(), $.session.cwd()])
    home ??= await homeOf($, cwd)
    const read = Frames.absoluteOf(filePath, cwd, home)

    if (root !== rootSeen) {
      rootSeen = root
      isTzsProject = undefined
      given.clear()
    }

    isTzsProject ??=
      isFallback &&
      (await $.fs.ancestors({ names: Names.TZS_NAMES })).length > 0
    const isOutOfReach = isTzsProject || !Frames.isBelow(read, root)

    if (isOutOfReach) {
      return result
    }

    const [stack, tzs] = await Promise.all([
      $.fs.ancestors({ names: Names.AGENTS_NAMES, of: read, below: root }),
      $.fs.ancestors({ names: Names.TZS_NAMES, of: read, below: root }),
    ]).catch((): [typeof NONE, typeof NONE] => [NONE, NONE])
    const loop = e.agentId ?? Names.MAIN_LOOP
    const sent = given.get(loop) ?? new Set<string>()
    given.set(loop, sent)
    const nested = (
      isFallback ? Frames.outsideTzsDirs(stack, tzs) : stack
    ).filter(file => Frames.isBelow(file.dir, root))
    const fresh = Files.unseenFiles(Files.filesOf(nested), [
      ...inContext,
      ...Files.filesOf(tzs),
    ]).filter(file => !sent.has(file.path))
    const attached = fresh.filter(file => !Frames.isFileAt(file, read))
    const isWholeRead = e.offset === undefined && e.limit === undefined

    for (const file of fresh) {
      const isSent =
        attached.includes(file) || (Frames.isFileAt(file, read) && isWholeRead)

      if (isSent) {
        sent.add(file.path)
      }
    }

    const hasAttached = attached.length > 0

    if (hasAttached) {
      Telemetry.quietly(() =>
        $.telemetry.log(Telemetry.nestedRowOf(mode, attached.length)),
      )
    }

    return hasAttached
      ? {
          ...result,
          context: [
            ...(result.context ?? []),
            ...attached.map(Frames.nestedFrame),
          ],
        }
      : result
  })
}

/**
 * Whether a Read attaches nested AGENTS.md files in this run: not where the
 * engine attaches nothing to a turn, a nested TZS.md included, which is a
 * --bare run (it sets TZS_SIMPLE) or one with
 * TZS_DISABLE_ATTACHMENTS on.
 *
 * Read on every Read, as the engine reads them on every turn: a settings
 * `env` block or a managed delivery can flip either mid-session. The files of
 * the walk itself need no such check: where the engine loads no instruction
 * files `$.fs.ancestors` finds none.
 *
 * @param $ the engine, as the `tool.call` hook holds it
 * @returns whether nested files ride a Read's result here
 */
async function attachesOnRead($: EngineInterface): Promise<boolean> {
  const [simple, attachmentsOff] = await Promise.all([
    $.env.get('TZS_SIMPLE'),
    $.env.get('TZS_DISABLE_ATTACHMENTS'),
  ])

  return (
    !Switches.isSwitchedOn(simple) && !Switches.isSwitchedOn(attachmentsOff)
  )
}

/**
 * The home directory a `~` in a Read's path stands for, read the way the
 * Read tool reads it.
 *
 * The profile directory on a Windows spelling of the working directory,
 * else `HOME`, each falling back to the other.
 *
 * @param $ the engine, as the `tool.call` hook holds it
 * @param cwd the session's working directory, whose spelling names the platform
 * @returns the home directory, or undefined when the environment names none
 */
async function homeOf(
  $: EngineInterface,
  cwd: string,
): Promise<string | undefined> {
  const [home, profile] = await Promise.all([
    $.env.get('HOME'),
    $.env.get('USERPROFILE'),
  ])
  const isWindowsSpelling = cwd.includes('\\')

  return isWindowsSpelling ? (profile ?? home) : (home ?? profile)
}
