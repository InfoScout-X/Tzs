/**
 * 复用形态: F2 | 来源: tools/identity/gate.mjs:120
 *
 * `check:reuse` — 新增 `.ts`/`.tsx` 文件的复用证据门禁。
 * 盘点层照抄 identity gate 的目录遍历与 SKIP 集合习惯；证据层按 TZS-SPEC-19 §7 R7 与附录 E 的语法给死。
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

/** 剥离空行与纯注释行后的最少行数（附录 E.2）。 */
export const MIN_MEANINGFUL_LINES = 20
/** `reuse-exempt` 理由的最短长度（附录 E.1）。 */
export const EXEMPT_MIN_REASON = 10
/** 无 `.git` 且未给 `--since` 时回看的 mtime 窗口。 */
const DEFAULT_WINDOW_MS = 7 * 24 * 60 * 60 * 1000

const SOURCE_EXTENSION = /\.(?:ts|tsx)$/u
const SKIP_DIRS = new Set([
  '.git',
  '.turbo',
  'coverage',
  'dist',
  'dist-electron',
  'dist-renderer',
  'dist-runtime',
  'lib',
  'node_modules',
  'out',
])
const EXCLUDED_PREFIXES = ['feasibility-study/', 'docs/', 'tools/']
const F3_ALLOWLIST = [/^packages\/platform\/compat\//u, /^packages\/client\/web\/src\/compat-aliases\.ts$/u]

/** Q2 逆流的四条规则（附录 E.1b）。 */
const REVERSE_RULES: readonly { readonly from: RegExp; readonly to: RegExp }[] = [
  { from: /^packages\/util\//u, to: /^packages\/(?:agent|orchestration|client|host|session)\//u },
  { from: /^packages\/(?:agent|orchestration|client|host|session)\//u, to: /^apps\//u },
  { from: /^packages\//u, to: /^apps\//u },
  { from: /^packages\/platform\//u, to: /^packages\/agent\//u },
]

export type Form = 'F1' | 'F2' | 'F3' | 'F4' | 'F5' | 'F6'
export type Question = 'Q1' | 'Q2' | 'Q3' | 'Q4'

export interface SourceRef {
  path: string
  startLine: number
  endLine: number
  /** F4/F5 声明的仓外上游：带 `@<commit>` 或来源名前缀，仓内查不到也不算错。 */
  upstream: boolean
}

export type Declaration =
  | { kind: 'form'; form: Form; source?: SourceRef; questions?: Readonly<Record<Question, string>> }
  | { kind: 'exempt'; reason: string }
  | { kind: 'invalid'; reason: string }
  | { kind: 'missing' }

export interface CheckIssue {
  file: string
  message: string
}

export interface CheckReport {
  checked: string[]
  skipped: string[]
  issues: CheckIssue[]
  selfBuilt: string[]
  exempted: { file: string; reason: string }[]
  exitCode: 0 | 1
}

export interface CheckOptions {
  root: string
  files?: readonly string[]
  since?: string
  now?: number
  gitRunner?: (args: readonly string[]) => string
}

export interface CollectOptions {
  root: string
  files?: readonly string[]
  since?: string
  now?: number
  gitRunner?: (args: readonly string[]) => string
}

const EVIDENCE_HINT = '需要: "复用形态: F<n> | 来源: <path>:<file>:<line>"  或  "复用形态: F6 | 四问全否：Q1..Q4"（F1–F6 / Q1–Q4 全形态）'
const EVIDENCE_DOC = '参见: TZS.md §复用优先 / TZS-SPEC-19 §7 R7'

function toPosix(path: string): string {
  return path.replace(/\\/gu, '/')
}

function stripBom(text: string): string {
  return text.startsWith('\uFEFF') ? text.slice(1) : text
}

function splitLines(text: string): string[] {
  const body = stripBom(text)
  if (body === '') return []
  const lines = body.split(/\r?\n/u)
  if (lines.at(-1) === '') lines.pop()
  return lines
}

/** 物理行数（CRLF/LF 等价，BOM 已剥除）。 */
export function countPhysicalLines(text: string): number {
  return splitLines(text).length
}

function isMeaningful(line: string): boolean {
  const trimmed = line.trim()
  if (trimmed === '') return false
  return !(trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*'))
}

/** 剥离空行与纯注释行后的行数，用于 `< 20` 行跳过判定。 */
export function countMeaningfulLines(text: string): number {
  return splitLines(text).filter(isMeaningful).length
}

/** 附录 E.2 排除清单。 */
export function isExcludedPath(file: string): boolean {
  const path = toPosix(file)
  if (EXCLUDED_PREFIXES.some((prefix) => path.startsWith(prefix))) return true
  if (/(?:^|\/)(?:tests?|lib)\//u.test(path)) return true
  if (/\.spec\.tsx?$/u.test(path)) return true
  return path.endsWith('.d.ts')
}

/** 提取文件顶部首个非空注释块（跳过 shebang，支持连续行注释与块注释）。 */
export function extractHeaderComment(text: string): string {
  const lines = splitLines(text)
  let index = 0
  if (lines[0]?.startsWith('#!') === true) index = 1
  while (index < lines.length && (lines[index] ?? '').trim() === '') index += 1

  const first = (lines[index] ?? '').trim()
  const collected: string[] = []
  if (first.startsWith('/*')) {
    for (let cursor = index; cursor < lines.length; cursor += 1) {
      const line = lines[cursor] ?? ''
      collected.push(line)
      if (line.includes('*/')) break
    }
    return collected.join('\n')
  }
  if (first.startsWith('//')) {
    for (let cursor = index; cursor < lines.length; cursor += 1) {
      const line = lines[cursor] ?? ''
      if (!line.trim().startsWith('//')) break
      collected.push(line)
    }
    return collected.join('\n')
  }
  return ''
}

/** 把 `<pkgPath>:<relFile>:<line>`、`<path>:<line>` 与 F4 的 `版本 @commit <path>:<line>` 统一成仓内路径。 */
function parseSourceRef(raw: string): SourceRef | undefined {
  const withoutNote = raw.replace(/\s*[（(][^（()）]*[)）]\s*$/u, '').replace(/\*\/\s*$/u, '').trim()
  const token = withoutNote.split(/\s+/u).at(-1)
  if (token === undefined || token === '') return undefined

  const located = /^(.*?):(\d+)(?:-(\d+))?$/u.exec(token)
  if (located === null) return undefined
  const [, location = '', start = '0', end] = located
  const startLine = Number(start)
  const endLine = end === undefined ? startLine : Number(end)
  if (!Number.isFinite(startLine) || !Number.isFinite(endLine)) return undefined

  const colon = location.indexOf(':')
  const path = colon === -1 ? location : `${location.slice(0, colon)}/${location.slice(colon + 1)}`
  if (path === '') return undefined
  // F4 范例自带版本与提交、F5 范例带来源名：那不是仓内路径，逐个断言存在会把
  // 规格自己的示例判红。只有落在本仓顶层目录下的才算仓内。
  const upstream = /@[0-9a-f]{7,40}\b/u.test(withoutNote) || !isRepoPath(path)
  return { path: toPosix(path), startLine, endLine, upstream }
}

/** 本仓的顶层目录，用来区分仓内路径与上游引用。 */
const REPO_TOP = /^(?:apps|docs|feasibility-study|mods|native|packages|presets|scripts|tools|vendor|types)\//u

function isRepoPath(path: string): boolean {
  return REPO_TOP.test(toPosix(path))
}

/** 逐行剥掉注释前缀，让多行块注释里的 Q1..Q4 与 `复用形态` 行读得出来。 */
function stripCommentPrefix(line: string): string {
  return line.replace(/^\s*(?:\/\/+|\/\*+|\*+)\s?/u, '')
}

function parseQuestions(block: string): Record<Question, string> | undefined {
  const marker = block.indexOf('四问全否')
  if (marker === -1) return undefined
  const answers = block
    .slice(marker + '四问全否'.length)
    .replace(/^[\s:：]+/u, '')
    .split(/\s*(?:\/|；|;|\n)\s*/u)
    .map((answer) => stripCommentPrefix(answer).replace(/\*\/\s*$/u, ''))
  const found: Partial<Record<Question, string>> = {}
  for (const answer of answers) {
    const matched = /^(Q[1-4])[\s:：]*(.*)$/u.exec(answer)
    if (matched === null) continue
    const key = matched[1]
    const reason = (matched[2] ?? '').trim()
    if (key === undefined || reason === '') continue
    found[key as Question] = reason
  }
  if (found.Q1 !== undefined && found.Q2 !== undefined && found.Q3 !== undefined && found.Q4 !== undefined) {
    return { Q1: found.Q1, Q2: found.Q2, Q3: found.Q3, Q4: found.Q4 }
  }
  return undefined
}

/** 解析首个注释块里的三类合法声明（附录 E.1）。 */
export function parseDeclaration(block: string): Declaration {
  const form = /复用形态:\s*F([1-6])\b/u.exec(block)
  if (form !== null) {
    const name = `F${form[1] ?? ''}` as Form
    if (name === 'F6') {
      const questions = parseQuestions(block)
      if (questions === undefined) {
        return { kind: 'invalid', reason: 'F6 需要「四问全否：Q1 / Q2 / Q3 / Q4」四条各有非空理由' }
      }
      return { kind: 'form', form: name, questions }
    }
    const source = /来源:\s*(.+)$/mu.exec(block)
    if (source === null) {
      return { kind: 'invalid', reason: `${name} 缺少「来源: <path>:<file>:<line>」` }
    }
    const ref = parseSourceRef(source[1] ?? '')
    if (ref === undefined) {
      return { kind: 'invalid', reason: `来源无法解析成 <path>:<file>:<line>：${(source[1] ?? '').trim()}` }
    }
    // 附录 E.1 的 Q4：抄写适配必须表态跟不跟上游，否则下一次上游变更没人知道要不要跟。
    if (name === 'F4' && !/sync-upstream:\s*(?:yes|no)\b/u.test(block)) {
      return { kind: 'invalid', reason: 'F4 必须在同一注释块写「sync-upstream: yes」或「sync-upstream: no」' }
    }
    return { kind: 'form', form: name, source: ref }
  }

  const exempt = /reuse-exempt:\s*(.+)$/mu.exec(block)
  if (exempt !== null) {
    const reason = (exempt[1] ?? '').replace(/\*\/\s*$/u, '').trim()
    if (reason.length < EXEMPT_MIN_REASON) {
      return { kind: 'invalid', reason: `reuse-exempt 理由至少 ${String(EXEMPT_MIN_REASON)} 个字符：${reason}` }
    }
    return { kind: 'exempt', reason }
  }

  return { kind: 'missing' }
}

function readText(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return undefined
  }
}

function isCandidate(path: string): boolean {
  return SOURCE_EXTENSION.test(path) && !isExcludedPath(path)
}

/** 空的 `--files` 等于没给，否则 CLI 默认盘点会退化成「检查 0 个文件」。 */
function normalizeFiles(files: readonly string[] | undefined): readonly string[] | undefined {
  return files === undefined || files.length === 0 ? undefined : files
}

function listFromGit(root: string, runner?: (args: readonly string[]) => string): string[] {
  const run = runner ?? ((args: readonly string[]) => execFileSync('git', [...args], { cwd: root, encoding: 'utf8' }))
  const read = (args: readonly string[]): string[] =>
    run(args)
      .split(/\r?\n/u)
      .map((line) => toPosix(line.trim()))
      .filter((line) => line !== '')
  return [
    ...read(['diff', '--cached', '--name-only', '--diff-filter=A']),
    ...read(['ls-files', '--others', '--exclude-standard']),
  ]
}

function walk(root: string, dir: string, since: number, out: string[]): void {
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    const abs = join(dir, entry.name)
    const rel = toPosix(abs.slice(root.length + 1))
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name) || isExcludedPath(`${rel}/`)) continue
      walk(root, abs, since, out)
      continue
    }
    if (!isCandidate(rel)) continue
    try {
      if (statSync(abs).mtimeMs >= since) out.push(rel)
    } catch {
      // 并发删除的条目直接跳过，门禁不因扫盘竞态失败。
    }
  }
}

/** 三模式文件盘点：`--files` > git 新增 > mtime 窗口（附录 E.1）。 */
export function collectTargets(options: CollectOptions): string[] {
  const { root } = options
  const explicit = (normalizeFiles(options.files) ?? [])
    .map((file) => toPosix(file.trim()))
    .filter((file) => file !== '' && isCandidate(file))

  let candidates: string[]
  if (explicit.length > 0) {
    candidates = explicit
  } else if (options.gitRunner !== undefined || existsSync(join(root, '.git'))) {
    candidates = listFromGit(root, options.gitRunner)
  } else {
    const since = options.since === undefined
      ? (options.now ?? Date.now()) - DEFAULT_WINDOW_MS
      : Date.parse(options.since)
    candidates = []
    walk(root, root, Number.isNaN(since) ? 0 : since, candidates)
  }

  const kept: string[] = []
  for (const file of new Set(candidates)) {
    if (!isCandidate(file)) continue
    const text = readText(join(root, file))
    if (text === undefined) continue
    if (countMeaningfulLines(text) < MIN_MEANINGFUL_LINES) continue
    kept.push(file)
  }
  return kept.sort()
}

function isF3Allowed(file: string): boolean {
  return F3_ALLOWLIST.some((allowed) => allowed.test(file))
}

function reverseFlow(file: string, target: string): string | undefined {
  const hit = REVERSE_RULES.find((rule) => rule.from.test(file) && rule.to.test(target))
  return hit === undefined ? undefined : `F2 形态非法：${file} → ${target} 为逆流复用，改用 F4/F5 或调整分层`
}

function checkSource(root: string, file: string, form: Form, source: SourceRef): string | undefined {
  if (source.endLine < source.startLine) {
    return `来源行号倒序：${source.path}:${String(source.startLine)}-${String(source.endLine)} —— 起行必须不大于止行`
  }
  // 只有 F4/F5 能拿「仓外上游」当理由跳过存在校验：这两个形态本来就指向本仓之外的
  // 上游快照。F1/F2/F3 声明的是仓内工作区包，来源写错就该报红，否则一条假来源就能把
  // 假复用静默放过去。
  if (source.upstream && (form === 'F4' || form === 'F5')) return undefined
  const abs = join(root, source.path)
  const text = readText(abs)
  if (text === undefined) {
    return `来源文件不存在：${source.path} —— 修正「来源: ${source.path}:${String(source.startLine)}」或改用 F6 并在四问里说明理由`
  }
  const total = countPhysicalLines(text)
  if (source.startLine < 1 || source.startLine > total || source.endLine > total) {
    const range = source.endLine === source.startLine ? String(source.startLine) : `${String(source.startLine)}-${String(source.endLine)}`
    return `来源行号越界：${source.path}:${range} 超出文件总行数 ${String(total)}`
  }
  return form === 'F2' ? reverseFlow(file, source.path) : undefined
}

function checkFile(root: string, file: string): { issue?: CheckIssue; forms?: Declaration } {
  const text = readText(join(root, file))
  if (text === undefined) return { issue: { file, message: '文件不可读取' } }

  const declaration = parseDeclaration(extractHeaderComment(text))
  if (declaration.kind === 'missing') {
    return { issue: { file, message: `${EVIDENCE_HINT}\n    ${EVIDENCE_DOC}` } }
  }
  if (declaration.kind === 'invalid') {
    return { issue: { file, message: `${declaration.reason}\n    ${EVIDENCE_DOC}` } }
  }
  if (declaration.kind === 'exempt') return { forms: declaration }

  if (declaration.form === 'F3' && !isF3Allowed(file)) {
    return { issue: { file, message: '别名不是移植，见 §7 R7 假复用第 3 条' } }
  }
  if (declaration.form === 'F6') return { forms: declaration }
  if (declaration.source === undefined) {
    return { issue: { file, message: `缺少来源行\n    ${EVIDENCE_DOC}` } }
  }
  const failure = checkSource(root, file, declaration.form, declaration.source)
  return failure === undefined ? { forms: declaration } : { issue: { file, message: failure } }
}

/** 逐文件判定，收集全部问题后统一返回退出码。 */
export function runCheck(options: CheckOptions): CheckReport {
  const explicit = normalizeFiles(options.files)
  const files = (explicit === undefined ? collectTargets(options) : explicit.map((file) => toPosix(file.trim())))
    .filter((file) => isCandidate(file))
  const report: CheckReport = { checked: [], skipped: [], issues: [], selfBuilt: [], exempted: [], exitCode: 0 }

  for (const file of files) {
    const text = readText(join(options.root, file))
    if (text !== undefined && countMeaningfulLines(text) < MIN_MEANINGFUL_LINES) {
      report.skipped.push(file)
      continue
    }
    const outcome = checkFile(options.root, file)
    if (outcome.issue !== undefined) {
      report.issues.push(outcome.issue)
      continue
    }
    report.checked.push(file)
    const declaration = outcome.forms
    if (declaration?.kind === 'exempt') report.exempted.push({ file, reason: declaration.reason })
    if (declaration?.kind === 'form' && declaration.form === 'F6') report.selfBuilt.push(file)
  }

  report.exitCode = report.issues.length === 0 ? 0 : 1
  return report
}

/**
 * §7 R8 只让 `SKIP_REUSE=1` 在 feasibility-study/ 与 tools/ 生效，而这两处本就在
 * 附录 E.2 的免检清单里 —— 所以它永远不减少一个受检文件，设了也只是被说明一句。
 * 仓内业务目录拿它绕过门禁时，门禁照查，并把这件事说出来。
 * @param value the environment variable as read.
 */
export function skipReuseNotice(value: string | undefined): string | undefined {
  if (value === undefined || value.trim() === '') return undefined
  return `check:reuse: SKIP_REUSE=${value.trim()} 只在 feasibility-study/ 与 tools/ 生效（§7 R8），这两处已由附录 E.2 免检；其余受检文件照常检查。`
}

/** CLI 输出：失败详单逐文件给修复提示，成功时汇总豁免清单。 */
export function renderReport(report: CheckReport): string[] {
  if (report.issues.length > 0) {
    const lines = [`check:reuse FAIL — ${String(report.issues.length)} 个新文件缺少复用证据`]
    for (const issue of report.issues) lines.push(`  ${issue.file}\n    ${issue.message}`)
    return lines
  }
  const lines = [`check:reuse PASS — 检查 ${String(report.checked.length)} 个新文件，跳过 ${String(report.skipped.length)} 个，豁免 ${String(report.exempted.length)} 个。`]
  for (const entry of report.exempted) lines.push(`  豁免: ${entry.file} — ${entry.reason}`)
  for (const entry of report.selfBuilt) lines.push(`  自造: ${entry}`)
  return lines
}

function parseArgv(argv: readonly string[]): { root: string; files: string[]; since?: string } {
  let root = process.cwd()
  let since: string | undefined
  const files: string[] = []
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--root') {
      root = argv[index + 1] ?? root
      index += 1
    } else if (arg === '--since') {
      since = argv[index + 1]
      index += 1
    } else if (arg === '--files') {
      for (index += 1; index < argv.length && !(argv[index] ?? '').startsWith('--'); index += 1) {
        files.push(argv[index] ?? '')
      }
      index -= 1
    }
  }
  return since === undefined ? { root, files } : { root, files, since }
}

async function main(): Promise<void> {
  const options = parseArgv(process.argv.slice(2))
  const notice = skipReuseNotice(process.env.SKIP_REUSE)
  if (notice !== undefined) console.log(notice)
  const report = runCheck(options)
  for (const line of renderReport(report)) console.log(line)
  process.exit(report.exitCode)
}

if (import.meta.main) await main()
