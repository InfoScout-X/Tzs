/**
 * 复用形态: F4 | 来源: presets/skills/ponytail/skills/ponytail-debt/SKILL.md:12-47
 * 同步: 扫描正则与台账行格式逐字对齐上游；取数改为引擎的 `$.process.run(["git","grep",...])`
 *       而非让模型自己跑命令（TZS-SPEC-19 附录 D.3 第三处重写）。
 *       下半部分是 S19.3 的增量台账：按 relPath 粒度替换、项目级键、游标分页，
 *       由 `tools.post-execute` 驱动，不再每次全仓 grep（附录 D.3 第二处重写）。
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

// ---------------------------------------------------------------------------
// The incremental ledger. The scanner above answers "what is in the tree right
// now" by grepping once; this half answers "what did the last edits touch" by
// rescanning only the files a tool just wrote. Same rows, per-project storage,
// and a page cursor so a 500-row ledger never has to be printed in one turn.
// ---------------------------------------------------------------------------

/** One `shortcut:` comment, stored per project rather than grepped per request. */
export interface ShortcutEntry {
  /** Forward-slash path relative to the project root; never absolute. */
  readonly relPath: string
  /** 1-based line in that file. */
  readonly line: number
  /** The deferral text after `shortcut:`; never the surrounding code. */
  readonly text: string
}

/** A project's whole ledger, and whether the cap ever cut it. */
export interface ShortcutLedger {
  readonly entries: readonly ShortcutEntry[]
  readonly truncated: boolean
}

/** One page of a ledger. */
export interface ShortcutPage {
  readonly entries: readonly ShortcutEntry[]
  readonly total: number
  readonly truncated: boolean
  /** Present only when another page exists. */
  readonly nextCursor?: string
}

/** How many entries a project's ledger keeps before truncating. */
export const MAX_LEDGER_ENTRIES = 500

/** The page size a caller gets when it names none. */
export const DEFAULT_PAGE_SIZE = 50

/** The largest page a caller may ask for. */
export const MAX_PAGE_SIZE = 200

/**
 * The two shapes the incremental scanner records. Deliberately narrower than
 * {@link MARKER}: `#` is a shebang or a private field, and the ledger is written
 * by editors, so only the two comment forms this repo actually uses count.
 */
const ENTRY_MARKER = /(?:\/\/|\/\*)\s*shortcut:\s*(.+?)(?:\s*\*\/)?\s*$/u

/**
 * The store key a project's ledger lives under.
 *
 * Backslashes fold to forward slashes here rather than at each caller: the
 * project root arrives from a host that spells paths natively, while the key
 * must be one string per directory on every platform.
 * @param canonicalRoot the realpath-normalised project root, so two spellings
 *   of one directory share a ledger and two projects never share one.
 */
export function projectLedgerKey(canonicalRoot: string): string {
  return `tzs.project.${canonicalRoot.replaceAll('\\', '/')}`
}

/**
 * The forward-slash relative path a row is stored under, or a refusal.
 *
 * A refusal here is load-bearing: the ledger is keyed by project, so a path that
 * escaped the root would let one project's edit write rows another project would
 * later read. `..` and drive letters are rejected rather than resolved, because
 * a caller that already knows where the file is can pass the relative path.
 */
export function normaliseRelPath(relPath: string): string {
  const slashed = relPath.replaceAll('\\', '/').replace(/^\.\//u, '')
  if (slashed.length === 0) throw new Error('invalid-params: relPath must not be empty')
  if (slashed.startsWith('/') || /^[A-Za-z]:/u.test(slashed)) {
    throw new Error(`invalid-params: relPath must be relative, got "${relPath}"`)
  }
  const parts: string[] = []
  for (const part of slashed.split('/')) {
    if (part.length === 0 || part === '.') continue
    if (part === '..') throw new Error(`sandbox-denied: "${relPath}" escapes the workspace`)
    parts.push(part)
  }
  if (parts.length === 0) throw new Error('invalid-params: relPath must not be empty')
  return parts.join('/')
}

/** Code-unit order on `(relPath, line, text)`, so two runs print the same bytes. */
function compareEntries(left: ShortcutEntry, right: ShortcutEntry): number {
  if (left.relPath !== right.relPath) return left.relPath < right.relPath ? -1 : 1
  if (left.line !== right.line) return left.line - right.line
  if (left.text !== right.text) return left.text < right.text ? -1 : 1
  return 0
}

/**
 * Every `shortcut:` marker in one just-written file.
 * @param relPath the file's path relative to the project root.
 * @param text the file's contents as the tool left them.
 */
export function scanEntries(relPath: string, text: string): ShortcutEntry[] {
  const normalised = normaliseRelPath(relPath)
  const entries: ShortcutEntry[] = []
  const lines = text.split(/\r?\n/u)
  for (let index = 0; index < lines.length; index += 1) {
    const found = ENTRY_MARKER.exec(lines[index] ?? '')
    const marker = found?.[1]?.trim()
    if (marker === undefined || marker.length === 0) continue
    entries.push({ relPath: normalised, line: index + 1, text: marker })
  }
  return entries
}

/**
 * The ledger after one file changed: that file's old rows go, its new rows come,
 * everything else stays.
 *
 * Replace-per-path is what makes deletion work for free — a file whose marker
 * comments were removed rescans to zero rows and so takes its old rows with it,
 * with no "was it deleted or just cleaned" question to answer.
 *
 * `truncated` is sticky: once the cap has dropped rows, dropping fewer rows later
 * does not un-lose them, so the flag keeps saying the ledger is incomplete.
 */
export function mergeLedger(
  previous: ShortcutLedger | undefined,
  relPath: string,
  scanned: readonly ShortcutEntry[],
): ShortcutLedger {
  const target = normaliseRelPath(relPath)
  const kept = (previous?.entries ?? []).filter((entry) => entry.relPath !== target)
  const merged = [...kept, ...scanned]
  merged.sort(compareEntries)
  const deduped: ShortcutEntry[] = []
  for (const entry of merged) {
    const last = deduped[deduped.length - 1]
    if (last !== undefined && compareEntries(last, entry) === 0) continue
    deduped.push(entry)
  }
  const over = deduped.length > MAX_LEDGER_ENTRIES
  return {
    entries: over ? deduped.slice(0, MAX_LEDGER_ENTRIES) : deduped,
    truncated: previous?.truncated === true || over,
  }
}

/**
 * One page of a ledger.
 *
 * The cursor is a decimal offset into the sorted rows, not a page number: a
 * caller that changes `limit` between pages keeps seeing rows it has not seen,
 * which a page number would skip. Anything that is not a decimal offset, and any
 * limit outside `1..200`, is refused as `invalid-params` rather than clamped —
 * a silently clamped page looks complete.
 */
export function queryShortcuts(
  ledger: ShortcutLedger | undefined,
  options: { limit?: number; cursor?: string } = {},
): ShortcutPage {
  const limit = options.limit ?? DEFAULT_PAGE_SIZE
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE_SIZE) {
    throw new Error(`invalid-params: limit must be 1..${MAX_PAGE_SIZE}`)
  }
  const raw = options.cursor ?? '0'
  if (!/^\d+$/u.test(raw)) throw new Error('invalid-params: cursor must be a page offset')
  const offset = Number(raw)
  const entries = ledger?.entries ?? []
  if (offset > entries.length) throw new Error('invalid-params: cursor is past the end')
  const page = entries.slice(offset, offset + limit)
  const next = offset + limit
  return {
    entries: page,
    total: entries.length,
    truncated: ledger?.truncated === true,
    ...(next < entries.length ? { nextCursor: String(next) } : {}),
  }
}

/**
 * A stored ledger read back into shape. Junk rows are dropped, not thrown on:
 * a ledger written by an older build must not break the next turn.
 */
export function parseLedger(raw: unknown): ShortcutLedger {
  if (typeof raw !== 'object' || raw === null) return { entries: [], truncated: false }
  const record = raw as { entries?: unknown; truncated?: unknown }
  const list = Array.isArray(record.entries) ? record.entries : []
  const entries: ShortcutEntry[] = []
  for (const item of list) {
    if (typeof item !== 'object' || item === null) continue
    const entry = item as { relPath?: unknown; line?: unknown; text?: unknown }
    if (typeof entry.relPath !== 'string') continue
    if (typeof entry.text !== 'string' || entry.text.length === 0) continue
    if (typeof entry.line !== 'number' || !Number.isInteger(entry.line) || entry.line < 1) continue
    try {
      entries.push({ relPath: normaliseRelPath(entry.relPath), line: entry.line, text: entry.text })
    } catch {
      continue
    }
  }
  entries.sort(compareEntries)
  return { entries, truncated: record.truncated === true }
}
