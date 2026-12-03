// 复用形态: F5 | 来源: agent-autoloop-main/examples/recipes/feishu-brief/collect.ts:20-164 (MIT)
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const MAX_PAGES = 1_000
const AUTH = 'FEISHU_AUTH_REQUIRED'
const AUTH_KEY = 'feishu-access'

export class AuthorizationError extends Error {
  readonly code = AUTH
}

export interface BriefContext {
  readonly events?: readonly { readonly at: number; readonly type: string }[]
  readonly answers?: readonly { readonly key: string; readonly choice: number | null }[]
}

interface TableSource {
  readonly name: string
  readonly baseToken: string
  readonly tableId: string
  readonly fields: readonly string[]
}

export interface BriefSources {
  readonly reportRule: string
  readonly reportUsers: readonly string[]
  readonly tables: readonly TableSource[]
}

export interface CollectOptions {
  readonly directory: string
  readonly sources: BriefSources
  readonly context?: BriefContext
  readonly now?: () => number
  readonly binary?: string
  readonly args?: readonly string[]
}

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
const nonempty = (value: unknown): value is string => typeof value === 'string' && value.trim() !== ''

function checkedSources(input: unknown): BriefSources {
  if (!record(input) || !nonempty(input['reportRule'])) throw new Error('Specify the Feishu report rule')
  const users = input['reportUsers']
  const tables = input['tables']
  if (!Array.isArray(users) || users.length === 0 || !users.every(id => typeof id === 'string' && /^ou_[A-Za-z0-9_-]+$/u.test(id))) {
    throw new Error('Specify Feishu report user IDs')
  }
  if (!Array.isArray(tables) || tables.length === 0 || !tables.every(table => record(table)
    && nonempty(table['name']) && nonempty(table['baseToken']) && nonempty(table['tableId'])
    && Array.isArray(table['fields']) && table['fields'].length > 0 && table['fields'].every(nonempty))) {
    throw new Error('Specify Feishu tables and allowed fields')
  }
  return input as unknown as BriefSources
}

function jsonObject(text: unknown): Record<string, unknown> | undefined {
  if (typeof text !== 'string') return undefined
  try {
    const parsed: unknown = JSON.parse(text)
    return record(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

function auth(response: Record<string, unknown> | undefined): boolean {
  const error = response?.['error']
  return record(error) && (error['type'] === 'authorization' || error['type'] === 'authentication')
}

async function lark(options: CollectOptions, command: readonly string[]): Promise<unknown> {
  let stdout: string
  try {
    const result = await exec(options.binary ?? 'lark-cli', [...options.args ?? [], ...command, '--as', 'user'], {
      encoding: 'utf8', windowsHide: true, cwd: options.directory, timeout: 60_000, maxBuffer: 16 * 1024 * 1024,
    })
    stdout = result.stdout
  } catch (error) {
    if (record(error) && (auth(jsonObject(error['stdout'])) || auth(jsonObject(error['stderr']))
      || /not logged|unauthorized|\bauthorization\b|\bauthentication\b|http 401/iu.test(String(error['stderr'] ?? '')))) {
      throw new AuthorizationError('Feishu user authorization is required')
    }
    if (record(error) && error['code'] === 'ENOENT') throw new AuthorizationError('lark-cli is required')
    throw new Error('Feishu read command failed')
  }
  const response = jsonObject(stdout)
  if (auth(response)) throw new AuthorizationError('Feishu user authorization is required')
  if (response?.['ok'] !== true || response['identity'] !== 'user') throw new Error('Feishu read did not confirm user identity')
  return response['data']
}

async function reports(options: CollectOptions, sources: BriefSources, from: number, until: number): Promise<unknown[]> {
  const rows: unknown[] = []
  for (const user of sources.reportUsers) {
    let token = ''
    const seen = new Set<string>()
    for (let page = 0; ; page++) {
      if (page >= MAX_PAGES) throw new Error('Feishu report page limit exceeded')
      const data = await lark(options, [
        'api', 'POST', '/open-apis/report/v1/tasks/query', '--params', '{"user_id_type":"open_id"}',
        '--data', JSON.stringify({ commit_start_time: from, commit_end_time: until, user_id: user, page_token: token, page_size: 20 }),
      ])
      if (!record(data) || !Array.isArray(data['items']) || typeof data['has_more'] !== 'boolean') {
        throw new Error('Feishu report page is incomplete')
      }
      for (const row of data['items']) {
        if (!record(row) || typeof row['commit_time'] !== 'number') throw new Error('Invalid Feishu report row')
        if (row['from_user_id'] === user && row['rule_name'] === sources.reportRule
          && row['commit_time'] >= from && row['commit_time'] <= until) rows.push(row)
      }
      if (!data['has_more']) break
      const next = data['page_token']
      if (!nonempty(next) || seen.has(next)) throw new Error('Invalid Feishu report page token')
      seen.add(next)
      token = next
    }
  }
  return rows
}

async function tableRows(options: CollectOptions, table: TableSource, output: string): Promise<unknown[]> {
  let offset = 0
  let rev: string | number | undefined
  const rows: unknown[] = []
  for (let page = 0; page < MAX_PAGES; page++) {
    const file = `${output}-${String(page)}.ndjson`
    await lark(options, [
      'base', '+record-list', '--base-token', table.baseToken, '--table-id', table.tableId,
      ...table.fields.flatMap(field => ['--field-id', field]), '--offset', String(offset),
      '--limit', '2000', '--format', 'ndjson', '--output', file,
    ])
    const meta = jsonObject(readFileSync(file.replace(/\.ndjson$/u, '.manifest.json'), 'utf8'))
    const version = meta?.['rev']
    if (meta === undefined || !(nonempty(version) || (typeof version === 'number' && Number.isFinite(version)))) {
      throw new Error('Feishu table page is missing manifest.rev')
    }
    if (rev !== undefined && version !== rev) throw new Error('Feishu table manifest.rev changed across pages')
    rev = version
    for (const line of readFileSync(file, 'utf8').split(/\r?\n/u)) {
      if (!line.trim()) continue
      const row = jsonObject(line)
      if (row === undefined) throw new Error('Invalid Feishu table NDJSON row')
      rows.push(row)
    }
    if (meta['has_more'] === false) return rows
    const next = meta['next_offset']
    if (meta['has_more'] !== true || typeof next !== 'number' || !Number.isSafeInteger(next) || next <= offset) {
      throw new Error('Invalid Feishu table pagination')
    }
    offset = next
  }
  throw new Error('Feishu table page limit exceeded')
}

export async function collectBrief(options: CollectOptions) {
  const answer = options.context?.answers?.find(item => item.key === AUTH_KEY)
  if (answer !== undefined && answer.choice !== 0) return { outcome: 'nothing' as const }
  const sources = checkedSources(options.sources)
  const directory = resolve(options.directory)
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const staging = mkdtempSync(join(directory, '.brief-'))
  const original = options.context?.events?.findLast(event => event.type === 'schedule') ?? options.context?.events?.at(-1)
  const until = Math.floor((original?.at ?? (options.now ?? Date.now)()) / 1_000)
  const from = until - 7 * 86_400
  try {
    const weeklyReports = await reports(options, sources, from, until)
    const tables = []
    for (const [index, table] of sources.tables.entries()) {
      tables.push({ name: table.name, fields: table.fields, records: await tableRows(options, table, join(staging, String(index))) })
    }
    const snapshot = { from: new Date(from * 1_000).toISOString(), until: new Date(until * 1_000).toISOString(), reports: weeklyReports, tables }
    const id = createHash('sha256').update(JSON.stringify(snapshot)).digest('hex')
    const staged = join(staging, 'weekly-input.json')
    writeFileSync(staged, JSON.stringify({ id, ...snapshot }), { flag: 'wx', mode: 0o600, flush: true })
    renameSync(staged, join(directory, `weekly-input-${id}.json`))
    return {
      outcome: 'done' as const,
      events: [{ id, type: 'brief.ready', subject: id, summary: '本期飞书资料已完整读取' }],
    }
  } catch (error) {
    if (!(error instanceof AuthorizationError)) throw error
    return {
      outcome: 'done' as const,
      summary: error.code,
      ask: [{
        key: AUTH_KEY, title: '请恢复飞书资料读取',
        text: '请恢复飞书本人登录和所需资料权限，确认后继续读取本期资料。',
        options: ['已恢复，继续读取', '本期先跳过'], recommend: 0,
        about: '重新读取本期周报和指定表格，完整后派发摘要。',
      }],
    }
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
}

if (import.meta.main) {
  const sourcesPath = process.argv[2]
  const contextPath = process.argv[3] ?? process.env['TZS_AUTOLOOP_CONTEXT']
  if (sourcesPath === undefined) throw new Error('Usage: node collect.ts sources.json [context.json]')
  const sources = checkedSources(JSON.parse(readFileSync(sourcesPath, 'utf8')) as unknown)
  const context = contextPath === undefined ? undefined : JSON.parse(readFileSync(contextPath, 'utf8')) as BriefContext
  const receipt = await collectBrief({ directory: process.cwd(), sources, ...(context === undefined ? {} : { context }) })
  process.stdout.write(`\`\`\`agent-autoloop\n${JSON.stringify(receipt)}\n\`\`\`\n`)
}
