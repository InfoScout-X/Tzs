/**
 * 复用形态: F6 | 四问全否: Q1: 仓库内没有把「跳过/未验证/风险」三行解析并渲染的现成实现，`tools.post-execute` 汇报层是空的。
 * Q2: 与 `packages/platform/compat/src/mod-hook-bridge.ts` 不是同一件事——那座桥只搬事件，不做文本解析与降级。
 * Q3: 没有已装依赖提供这段能力：上游 ponytail 靠模型自己手写三行，没有代码可复用。
 * Q4: 没有更小的现成调用点：三块内容必须由工具历史推导，调用方手里只有 `reply` 与 `edits`。
 * sync-upstream: no
 *
 * What a turn actually did, in the three lines ponytail used to hope the model
 * would write itself.
 *
 * Every field is derived from evidence the host already has — the reply text, the
 * tool results, whether a validation command ran — so the report is shown even
 * when the model wrote no footer, and an empty block says so instead of
 * disappearing.
 * @module @tzs/agent-tool-presentation/report
 */

/** One `shortcut:` row as the ledger shows it. */
export interface WorkReportShortcut {
  /** Forward-slash path relative to the project root. */
  readonly relPath: string
  readonly line: number
  readonly text: string
}

/** The three fixed blocks, plus the ledger they sit above. */
export interface WorkReport {
  /** What the turn chose not to do. */
  readonly skipped: readonly string[]
  /** What was changed but not proven — evidence-based, never invented. */
  readonly unverified: readonly string[]
  /** What the turn knows is still a risk. */
  readonly risks: readonly string[]
  /**
   * The turn edited files and ran no successful validation.
   *
   * A flag rather than a sentence: the reminder has to appear in the reader's
   * language, and only the panel knows which one that is.
   */
  readonly editedWithoutValidation: boolean
  /** How many files the turn edited, so the reminder can say it. */
  readonly editedFiles: number
  readonly shortcuts: readonly WorkReportShortcut[]
  /** Whether the ledger had to drop rows to fit its cap. */
  readonly truncated: boolean
}

/** Nothing happened: the shape a fresh turn renders as three empty blocks. */
export const EMPTY_WORK_REPORT: WorkReport = {
  skipped: [],
  unverified: [],
  risks: [],
  editedWithoutValidation: false,
  editedFiles: 0,
  shortcuts: [],
  truncated: false,
}

/** The labels a reply may use for each block, lower-cased for matching. */
const LABELS: Readonly<Record<keyof Pick<WorkReport, 'skipped' | 'unverified' | 'risks'>, readonly string[]>> = {
  skipped: ['跳过项', '跳过', 'skipped', 'skip', 'skips'],
  unverified: ['未验证项', '未验证', 'unverified', 'not verified', 'untested'],
  risks: ['确认风险', '风险', 'risks', 'risk', 'residual risk'],
}

/** `- x`, `* x`, `1. x` or a bare sentence after the label, with an optional colon. */
const ITEM = /^\s*(?:[-*•]|\d+[.)])?\s*(.+?)\s*$/u

/** The bullet a line may start with, stripped before a label is looked for. */
const BULLET = /^(?:[-*•]|\d+[.)])\s+/u

/**
 * Split one labelled line into its items.
 * @param body everything after the label, already trimmed of a leading colon.
 */
function splitItems(body: string): string[] {
  const items: string[] = []
  for (const chunk of body.split(/[;；]/u)) {
    const found = ITEM.exec(chunk)
    const item = found?.[1]?.trim()
    if (item !== undefined && item.length > 0) items.push(item)
  }
  return items
}

/**
 * Pull the three labelled blocks out of a reply.
 *
 * A reply with no labels yields nothing here — that is the common case, and the
 * caller fills the blocks from tool evidence instead of guessing.
 * @param reply the assistant's visible text.
 */
export function parseWorkReportBlocks(reply: string): Pick<WorkReport, 'skipped' | 'unverified' | 'risks'> {
  const blocks: Record<'skipped' | 'unverified' | 'risks', string[]> = {
    skipped: [],
    unverified: [],
    risks: [],
  }
  let current: keyof typeof blocks | undefined
  for (const raw of reply.split(/\r?\n/u)) {
    const line = raw.trim()
    if (line.length === 0) {
      current = undefined
      continue
    }
    // A bullet whose text is itself a label starts that block: models write the
    // three lines either plain or as a bullet list, and both have to parse.
    const unbulleted = line.replace(BULLET, '')
    const labelled = /^([^:：]{1,24})[:：]\s*(.*)$/u.exec(unbulleted)
    const name = labelled?.[1]?.trim().toLowerCase()
    const matched =
      name === undefined
        ? undefined
        : (Object.keys(LABELS) as Array<keyof typeof LABELS>).find(key => LABELS[key].includes(name))
    if (matched !== undefined && labelled !== null) {
      current = matched
      blocks[matched].push(...splitItems(labelled[2] ?? ''))
      continue
    }
    // A bullet under a label continues that block; anything else ends it.
    if (current !== undefined && unbulleted !== line) {
      blocks[current].push(...splitItems(line))
      continue
    }
    current = undefined
  }
  return blocks
}

/** What the host knows about the turn, without needing the mods. */
export interface WorkReportInput {
  /** The assistant's visible text. */
  readonly reply: string
  /** Files this turn wrote, edited or patched, relative to the project root. */
  readonly edits: readonly string[]
  /** Whether a validation command (test, build, typecheck, lint) ran and succeeded. */
  readonly ranValidation: boolean
  /** The `shortcut:` ledger rows this turn's edits produced. */
  readonly shortcuts?: readonly WorkReportShortcut[]
  /** Whether the ledger is known to be incomplete. */
  readonly truncated?: boolean
}

/**
 * The report for one turn.
 *
 * The unverified state is derived, not declared: a turn that touched code and
 * ran no successful validation is flagged even if the model stayed silent,
 * because that silence is exactly the failure this block exists for.
 * @param input what the host observed.
 */
export function buildWorkReport(input: WorkReportInput): WorkReport {
  const parsed = parseWorkReportBlocks(input.reply)
  return {
    skipped: parsed.skipped,
    unverified: parsed.unverified,
    risks: parsed.risks,
    editedWithoutValidation: input.edits.length > 0 && !input.ranValidation,
    editedFiles: input.edits.length,
    shortcuts: input.shortcuts ?? [],
    truncated: input.truncated === true,
  }
}

/**
 * Whether any tool in a finished batch counts as validation.
 *
 * Names match the shapes this repo's tools already use; a shell call counts only
 * when it succeeded and the command reads like a check, so a passing `ls` never
 * silences the unverified block.
 */
export function isValidationTool(name: string, argumentsJson: string, ok: boolean): boolean {
  if (!ok) return false
  if (name === 'lsp' || name === 'run_tests') return true
  if (name !== 'run_command' && name !== 'bash' && name !== 'pwsh') return false
  let command = ''
  try {
    const parsed: unknown = JSON.parse(argumentsJson)
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      const value = (parsed as Record<string, unknown>).command
      if (typeof value === 'string') command = value
    }
  } catch {
    return false
  }
  return /(?:^|[\s;&|])(?:vitest|jest|tsc|oxlint|pnpm\s+(?:test|run\s+(?:test|lint|typecheck|build))|npm\s+(?:test|run)|yarn\s+test|node\s+--test)\b/u.test(
    command,
  )
}
