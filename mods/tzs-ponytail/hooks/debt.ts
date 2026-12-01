/**
 * 复用形态: F4 | 来源: presets/skills/ponytail/skills/ponytail-debt/SKILL.md:12-47
 * 同步: 扫描正则与台账行格式逐字对齐上游；取数改为引擎的 `$.process.run(["git","grep",...])`
 *       而非让模型自己跑命令（TZS-SPEC-19 附录 D.3 第三处重写）。
 * sync-upstream: no
 */

/** One deferred decision, as a comment in the source names it. */
export interface ShortcutHit {
  readonly file: string
  readonly line: number
  readonly text: string
}

/** `shortcut:` today, `ponytail:` in older code; both count as debt. */
const MARKER = /(?:\/\/|#|\/\*)\s*(?:shortcut|ponytail):\s*(.+?)(?:\s*\*\/)?$/u

/** The two marker words the ledger looks for when the caller names none. */
const DEFAULT_MARKERS = 'shortcut|ponytail'

/** How many rows the ledger prints before it truncates. */
export const MAX_LEDGER_ROWS = 500

/**
 * Escapes a word so `git grep -E` reads it literally. A caller-supplied marker
 * is a word, not an expression: `(` or `[` in it must not become pattern syntax.
 */
function escapeEre(word: string): string {
  return word.replace(/[\\.+*?()[\]{}|^$]/gu, (char) => `\\${char}`)
}

/**
 * The argv the ledger runs.
 * @param marker the word to look for; the default `shortcut|ponytail` is the
 *   only value that stays an alternation, because it is ours, not the caller's.
 */
export function grepArgv(marker?: string): readonly string[] {
  const word = marker === undefined || marker.trim().length === 0
    ? DEFAULT_MARKERS
    : escapeEre(marker.trim())
  return ['git', 'grep', '--no-index', '--exclude-standard', '-nE', `(#|//|/\\*) ?(${word}):`]
}

/**
 * Every marker in one file's text, in line order.
 * @param file the path the rows are labelled with.
 * @param text the file's contents.
 */
export function scanShortcuts(file: string, text: string): ShortcutHit[] {
  const hits: ShortcutHit[] = []
  const lines = text.split(/\r?\n/u)
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? ''
    const found = MARKER.exec(line)
    const marker = found?.[1]?.trim()
    if (marker === undefined || marker.length === 0) continue
    hits.push({ file, line: index + 1, text: marker })
  }
  return hits
}

/**
 * `git grep -n` output as rows: `<file>:<line>:<the marker comment>`.
 * @param stdout what the scan printed, empty when nothing matched.
 */
export function parseGrepOutput(stdout: string): ShortcutHit[] {
  const hits: ShortcutHit[] = []
  for (const raw of stdout.split(/\r?\n/u)) {
    const line = raw.trimEnd()
    if (line.length === 0) continue
    const firstColon = line.indexOf(':')
    const secondColon = line.indexOf(':', firstColon + 1)
    if (firstColon < 1 || secondColon < 0) continue
    const file = line.slice(0, firstColon)
    const lineNumber = Number(line.slice(firstColon + 1, secondColon))
    if (!Number.isInteger(lineNumber) || lineNumber < 1) continue
    const body = line.slice(secondColon + 1)
    const found = MARKER.exec(body)
    const marker = found?.[1]?.trim()
    if (marker === undefined || marker.length === 0) continue
    hits.push({ file, line: lineNumber, text: marker })
  }
  return hits
}

/**
 * The ledger: one row per marker, the ceiling and the upgrade path pulled
 * straight from the comment, and a count so a deferral cannot rot silently.
 *
 * Rows come out in a fixed order — normalised relative path, then line, then
 * text — so two runs over the same tree print the same bytes. Long ledgers stop
 * at {@link MAX_LEDGER_ROWS}; the count still reports every marker found.
 */
export function renderDebtLedger(hits: readonly ShortcutHit[]): string {
  if (hits.length === 0) return 'No shortcut debt. Clean ledger.'
  const ordered = [...hits].sort(
    (left, right) =>
      left.file.localeCompare(right.file) ||
      left.line - right.line ||
      left.text.localeCompare(right.text),
  )
  const rows: string[] = []
  let noTrigger = 0
  for (const hit of ordered) {
    const comma = hit.text.indexOf(',')
    const ceiling = comma < 0 ? hit.text : hit.text.slice(0, comma).trim()
    const upgrade = comma < 0 ? undefined : hit.text.slice(comma + 1).trim()
    if (upgrade === undefined || upgrade.length === 0) noTrigger += 1
    if (rows.length >= MAX_LEDGER_ROWS) continue
    const tail =
      upgrade === undefined || upgrade.length === 0
        ? 'no-trigger'
        : `upgrade: ${upgrade}.`
    rows.push(`${hit.file}:${hit.line}, ${ceiling}. ceiling: ${ceiling}. ${tail}`)
  }
  if (ordered.length > MAX_LEDGER_ROWS) {
    rows.push(`… ${ordered.length - MAX_LEDGER_ROWS} more not shown.`)
  }
  rows.push(`${ordered.length} markers, ${noTrigger} with no trigger.`)
  return rows.join('\n')
}
