/**
 * S29 desktop acceptance (M17 / golden sample Q): the real Electron Shell, the real bundled Host,
 * and the real `ame.sqlite` file, driven only through the Memory Inspector's DOM.
 *
 * The Shell is spawned exactly like a user launch (`electron.exe main.cjs`), then driven over the
 * DevTools protocol. Every UI action is cross-checked against `GET /api/v1/memory/*` taken from the
 * window's own `window.tzsShell.getHostConnection()`, so a passing case means the pane, the Host
 * route, and the persisted row all agree. The window is killed and relaunched to prove survival.
 *
 * Requires the desktop artifacts (`bundle-desktop-electron.ts`) and `TZS_ELECTRON_PATH`.
 * Set `TZS_S29_EVIDENCE_DIR` to keep screenshots and the report on disk.
 *
 * Not part of `pnpm test:e2e`: CI has no Electron runtime, so this file is collected only by
 * `pnpm test:desktop` (`vitest.desktop.config.ts`) and fails loudly when the runtime or the
 * built artifacts are absent.
 */

import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterAll, describe, expect, it } from 'vitest'
import { AmeMemoryStore } from '@tzs/ame-memory'

const REPO_ROOT = resolve(import.meta.dirname, '../../..')
const MAIN_CJS = resolve(REPO_ROOT, 'apps/desktop/dist-electron/main.cjs')
const WEB_DIST = resolve(REPO_ROOT, 'apps/web/dist')
const PACKAGED_EXE = process.env['TZS_QA_PACKAGED_EXE']
const ELECTRON_EXE = PACKAGED_EXE ?? (process.env['TZS_ELECTRON_PATH'] === undefined
  ? undefined
  : join(process.env['TZS_ELECTRON_PATH'], 'electron.exe'))
const EVIDENCE_DIR = process.env['TZS_S29_EVIDENCE_DIR']

const SCOPE = 'workspace:fixture'
const FOREIGN_SCOPE = 'workspace:foreign'
const PAGED_SCOPE = 'workspace:paged'
const INSPECTOR = 'section[aria-label="记忆检查器"]'
const HISTORY = `${INSPECTOR} section[aria-label="记忆变更记录"]`
const OLD_AT = '2020-01-01T00:00:00.000Z'
const TEMP_DIRS: string[] = []
const CHILDREN: ChildProcess[] = []

afterAll(() => {
  for (const child of CHILDREN.splice(0)) child.kill()
  for (const dir of TEMP_DIRS.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
})

/** Minimal DevTools-protocol client: `Runtime.evaluate` plus PNG capture. */
class Session {
  readonly #socket: WebSocket
  readonly #pending = new Map<number, { res: (value: unknown) => void; rej: (error: Error) => void }>()
  #next = 0

  constructor(socket: WebSocket) {
    this.#socket = socket
    socket.onmessage = (event: MessageEvent) => {
      const message = JSON.parse(String(event.data)) as {
        id?: number; result?: unknown; error?: unknown
      }
      if (message.id === undefined) return
      const waiter = this.#pending.get(message.id)
      if (waiter === undefined) return
      this.#pending.delete(message.id)
      if (message.error === undefined) waiter.res(message.result)
      else waiter.rej(new Error(JSON.stringify(message.error)))
    }
  }

  static async open(port: number): Promise<Session> {
    for (let attempt = 0; attempt < 90; attempt += 1) {
      const list = await fetch(`http://127.0.0.1:${String(port)}/json/list`).then(r => r.json(), () => undefined)
      const page = (list as Array<{ type: string; url: string; webSocketDebuggerUrl: string }> | undefined)
        ?.find(target => target.type === 'page' && target.url.startsWith('http://127.0.0.1'))
      if (page !== undefined) {
        const socket = new WebSocket(page.webSocketDebuggerUrl)
        await new Promise<void>((res, rej) => { socket.onopen = () => res(); socket.onerror = () => rej(new Error('CDP socket failed')) })
        const session = new Session(socket)
        await session.send('Runtime.enable', {})
        await session.send('Page.enable', {})
        return session
      }
      await new Promise<void>(done => setTimeout(done, 1000))
    }
    throw new Error('The Electron window never exposed a DevTools page target')
  }

  send(method: string, params: Record<string, unknown>): Promise<unknown> {
    const id = (this.#next += 1)
    return new Promise((res, rej) => {
      this.#pending.set(id, { res, rej })
      this.#socket.send(JSON.stringify({ id, method, params }))
    })
  }

  async eval<T>(expression: string): Promise<T> {
    const result = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }) as {
      result?: { value?: unknown }; exceptionDetails?: { text: string; exception?: { description?: string } }
    }
    if (result.exceptionDetails !== undefined) {
      throw new Error(`${result.exceptionDetails.text} ${result.exceptionDetails.exception?.description ?? ''}`)
    }
    return result.result?.value as T
  }

  async screenshot(name: string): Promise<void> {
    if (EVIDENCE_DIR === undefined) return
    mkdirSync(EVIDENCE_DIR, { recursive: true })
    const shot = await this.send('Page.captureScreenshot', { format: 'png' }) as { data: string }
    writeFileSync(join(EVIDENCE_DIR, `${name}.png`), Buffer.from(shot.data, 'base64'))
  }

  close(): void { this.#socket.close() }
}

interface HostCall {
  readonly status: number
  readonly body: Record<string, unknown> | null
}

function launch(stateDir: string, port: number): ChildProcess {
  if (ELECTRON_EXE === undefined) throw new Error('TZS_ELECTRON_PATH is unset')
  const env: NodeJS.ProcessEnv = { ...process.env, TZS_STATE_DIR: stateDir, TZS_DISABLE_GPU: '1' }
  // A harness that exports this makes `electron.exe` run main.cjs as plain Node, with no window.
  delete env['ELECTRON_RUN_AS_NODE']
  // `requestSingleInstanceLock` is keyed on the user-data dir (main.ts:1084), so a relaunch that
  // reuses it would find the previous window's lock and quit before any BrowserWindow exists.
  const child = spawn(ELECTRON_EXE, [
    ...(PACKAGED_EXE === undefined ? [MAIN_CJS] : []),
    `--remote-debugging-port=${String(port)}`,
    `--user-data-dir=${join(stateDir, 'userdata', String(port))}`,
  ], { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  CHILDREN.push(child)
  return child
}

/**
 * Close the window through the Shell's own path so the Host shuts down and releases the state
 * directory. Killing the process tree instead leaves `orchestrator.lock` behind, and the Host
 * refuses to start again until that lock goes stale 30s later (`lock.ts:42`).
 */
async function shutdown(session: Session, child: ChildProcess): Promise<void> {
  try { await session.eval('window.close()') } catch { /* the page may already be gone */ }
  session.close()
  const exited = await new Promise<boolean>(done => {
    const timer = setTimeout(() => done(false), 25_000)
    child.once('exit', () => { clearTimeout(timer); done(true) })
  })
  if (!exited && child.pid !== undefined) {
    spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
  }
}

/** 100 decay-eligible rows, one pinned row, one recently accessed row, one foreign-scope row. */
function seed(stateDir: string): void {
  const memoryDir = join(stateDir, 'memory')
  mkdirSync(memoryDir, { recursive: true })
  const store = new AmeMemoryStore(join(memoryDir, 'ame.sqlite'))
  try {
    const create = (memoryId: string, scope: string, excerpt: string, sessionId: string): void => {
      store.applyOperation({
        opType: 'create', memoryId, actor: 'agent-s29', reason: `Seed ${memoryId}`,
        candidate: {
          type: 'fact', scope, entity: 'webhook', attribute: 'retry-policy',
          valueText: 'webhook-value', excerpt, evidenceRefs: [{ sessionId, seqRange: [1, 2] }],
        },
      })
    }
    for (let index = 0; index < 100; index += 1) {
      create(`mem-old-${String(index).padStart(3, '0')}`, SCOPE, `webhook batch ${String(index)} records the retry policy decision.`, `sess-${String(index)}`)
    }
    create('mem-pinned', SCOPE, 'webhook pinned canonical decision.', 'sess-pinned')
    create('mem-recent', SCOPE, 'webhook recently accessed decision.', 'sess-recent')
    create('mem-foreign', FOREIGN_SCOPE, 'webhook foreign workspace decision.', 'sess-foreign')
    // 250 more rows in a second scope, where only the 201st carries the marker. Page one holds 25,
    // so this is the reference case for "a match past the last page must still be found".
    for (let index = 0; index < 250; index += 1) {
      create(`paged-${String(index).padStart(3, '0')}`, PAGED_SCOPE,
        `paged batch ${String(index)}${index === 200 ? ' needle-zeta' : ''}`, `paged-${String(index)}`)
    }
    store.run('UPDATE memory_entry SET created_at = ?, updated_at = ?, last_accessed_at = NULL, decay_score = 0 WHERE scope IN (?, ?, ?)',
      OLD_AT, OLD_AT, SCOPE, FOREIGN_SCOPE, PAGED_SCOPE)
    store.run('UPDATE memory_entry SET pinned = 1 WHERE id = ?', 'mem-pinned')
    store.run('UPDATE memory_entry SET last_accessed_at = ? WHERE id = ?', new Date().toISOString(), 'mem-recent')
  } finally {
    store.close()
  }
}

function readFile(path: string): Record<string, unknown> {
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    return db.prepare(`SELECT
      sum(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS active,
      sum(CASE WHEN status = 'archived' THEN 1 ELSE 0 END) AS archived,
      sum(CASE WHEN pinned = 1 THEN 1 ELSE 0 END) AS pinned,
      sum(CASE WHEN consolidated_into IS NOT NULL THEN 1 ELSE 0 END) AS consolidated,
      count(*) AS total
      FROM memory_entry WHERE scope = ?`).get(SCOPE) as Record<string, unknown>
  } finally {
    db.close()
  }
}

function clickText(session: Session, selector: string, text: string, prefix = false): Promise<string> {
  return session.eval<string>(`(() => {
    const root = document.querySelector(${JSON.stringify(selector)})
    if (root === null) return 'no-root'
    const button = [...root.querySelectorAll('button')].find(candidate => {
      const label = (candidate.textContent || '').trim()
      return ${prefix ? `label.startsWith(${JSON.stringify(text)})` : `label === ${JSON.stringify(text)}`}
    })
    if (button === undefined) return 'no-button'
    button.click()
    return 'clicked'
  })()`)
}

function clickRow(session: Session, needle: string, text: string): Promise<string> {
  return session.eval<string>(`(() => {
    const root = document.querySelector(${JSON.stringify(INSPECTOR)})
    if (root === null) return 'no-root'
    const row = [...root.querySelectorAll('article')].find(item => item.textContent.includes(${JSON.stringify(needle)}))
    if (row === undefined) return 'no-row'
    const button = [...row.querySelectorAll('button')].find(candidate => (candidate.textContent || '').trim() === ${JSON.stringify(text)})
    if (button === undefined) return 'no-button'
    button.click()
    return 'clicked'
  })()`)
}

/** React inputs ignore a bare value assignment: go through the native setter. */
function type(session: Session, selector: string, value: string): Promise<string> {
  return session.eval<string>(`(() => {
    const input = document.querySelector(${JSON.stringify(selector)})
    if (input === null) return 'missing'
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(value)})
    input.dispatchEvent(new Event('input', { bubbles: true }))
    return 'ok'
  })()`)
}

describe('S29 desktop: Memory Inspector against the real Host and SQLite file', () => {
  it('searches, pins, diffs, consolidates, and undoes through the window, then survives a restart', async () => {
    if (ELECTRON_EXE === undefined || !existsSync(ELECTRON_EXE)) {
      throw new Error('Set TZS_ELECTRON_PATH to a directory holding electron.exe or TZS_QA_PACKAGED_EXE to the extracted Tzs.exe.')
    }
    for (const [label, path] of [['main.cjs', MAIN_CJS], ['apps/web/dist', WEB_DIST]] as const) {
      if (PACKAGED_EXE === undefined && !existsSync(path)) throw new Error(`Missing ${label} at ${path}. Run pnpm run build:desktop-electron first.`)
    }

    const workDir = mkdtempSync(join(tmpdir(), 'tzs-s29-desktop-'))
    TEMP_DIRS.push(workDir)
    const stateDir = join(workDir, 'state')
    const dbPath = join(stateDir, 'memory', 'ame.sqlite')
    seed(stateDir)
    expect(readFile(dbPath)).toMatchObject({ total: 102, active: 102, archived: 0, pinned: 1, consolidated: 0 })

    const report: Record<string, unknown> = { scope: SCOPE, baseline: readFile(dbPath) }

    // ---- First launch: the whole operator flow through the pane.
    const first = launch(stateDir, 9401)
    let session = await Session.open(9401)
    try {
      await new Promise<void>(done => setTimeout(done, 4000))
      const connection = await session.eval<{ origin: string; token: string }>('window.tzsShell.getHostConnection()')
      const call = async (path: string, method = 'GET', body?: unknown): Promise<HostCall> => {
        const response = await fetch(`${connection.origin}/api/v1${path}`, {
          method,
          headers: { 'x-tzs-request': '1', authorization: `Bearer ${connection.token}`, 'content-type': 'application/json' },
          signal: AbortSignal.timeout(15_000),
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        })
        return { status: response.status, body: await response.json().catch(() => null) as Record<string, unknown> | null }
      }
      const stats = async (scope: string): Promise<Record<string, unknown>> =>
        (await call(`/memory/stats?scope=${encodeURIComponent(scope)}`)).body ?? {}
      expect(await clickText(session, 'body', '记忆')).toBe('clicked')
      await new Promise<void>(done => setTimeout(done, 1500))
      await session.screenshot('s29-01-opened')

      // 1. Retrieval: scope load lists the seeded rows without touching the foreign scope.
      expect(await type(session, 'dialog[open] input[required]', SCOPE)).toBe('ok')
      await new Promise<void>(done => setTimeout(done, 200))
      await session.eval<string>(`document.querySelector('dialog[open] button[type=submit]').click()`)
      await new Promise<void>(done => setTimeout(done, 3000))
      const loaded = await session.eval<{ rows: number; header: string | null }>(`(() => {
        const root = document.querySelector(${JSON.stringify(INSPECTOR)})
        return {
          rows: root.querySelectorAll('article').length,
          header: [...root.querySelectorAll('span')].map(node => node.textContent.trim()).find(text => text.includes('活跃')) ?? null,
        }
      })()`)
      expect(loaded.rows).toBeGreaterThan(0)
      expect(loaded.header).toBe('活跃 102 · 归档 0')
      await session.screenshot('s29-02-loaded')

      expect(await type(session, `${INSPECTOR} input:not([required])`, 'batch 7 records')).toBe('ok')
      await new Promise<void>(done => setTimeout(done, 800))
      const filtered = await session.eval<string[]>(
        `[...document.querySelectorAll('${INSPECTOR} article p')].map(node => node.textContent)`,
      )
      expect(filtered).toEqual(['webhook batch 7 records the retry policy decision.'])

      // 2. 检索 covers the scope, not just the 25-row page: mem-old-090 is never on page 1.
      expect(await type(session, `${INSPECTOR} input:not([required])`, 'batch 90 records')).toBe('ok')
      await new Promise<void>(done => setTimeout(done, 1500))
      expect(await session.eval<string[]>(
        `[...document.querySelectorAll('${INSPECTOR} article p')].map(node => node.textContent)`,
      )).toEqual(['webhook batch 90 records the retry policy decision.'])

      // 2b. Same question where the answer is only on row 201 of a 250-row scope: the pane must
      // return it through the Host's cursor instead of stopping at the first loaded page.
      // The filter is kept across a scope switch, so clear it first or the paged scope loads empty.
      expect(await type(session, `${INSPECTOR} input:not([required])`, '')).toBe('ok')
      await new Promise<void>(done => setTimeout(done, 500))
      expect(await type(session, 'dialog[open] input[required]', PAGED_SCOPE)).toBe('ok')
      await new Promise<void>(done => setTimeout(done, 200))
      await session.eval<string>(`document.querySelector('dialog[open] button[type=submit]').click()`)
      await new Promise<void>(done => setTimeout(done, 3000))
      const pagedLoaded = await session.eval<{ rows: number; header: string | null }>(`(() => {
        const root = document.querySelector(${JSON.stringify(INSPECTOR)})
        return {
          rows: root.querySelectorAll('article').length,
          header: [...root.querySelectorAll('span')].map(node => node.textContent.trim()).find(text => text.includes('活跃')) ?? null,
        }
      })()`)
      expect(pagedLoaded.header).toBe('活跃 250 · 归档 0')
      expect(pagedLoaded.rows).toBeGreaterThan(0)
      expect(await type(session, `${INSPECTOR} input:not([required])`, 'needle-zeta')).toBe('ok')
      await new Promise<void>(done => setTimeout(done, 2000))
      const pastLastPage = await session.eval<string[]>(
        `[...document.querySelectorAll('${INSPECTOR} article p')].map(node => node.textContent)`,
      )
      expect(pastLastPage).toEqual(['paged batch 200 needle-zeta'])
      await session.screenshot('s29-02b-paged-hit')
      // A genuine absence still says so, rather than looking like a truncated page.
      expect(await type(session, `${INSPECTOR} input:not([required])`, 'needle-absent')).toBe('ok')
      await new Promise<void>(done => setTimeout(done, 1500))
      expect(await session.eval<string>(`(document.querySelector(${JSON.stringify(INSPECTOR)})?.textContent ?? '')`))
        .toContain('当前没有匹配条目。')
      expect(await type(session, `${INSPECTOR} input:not([required])`, '')).toBe('ok')
      await new Promise<void>(done => setTimeout(done, 1000))

      // Back to the primary scope for the mutation half of the flow.
      expect(await type(session, 'dialog[open] input[required]', SCOPE)).toBe('ok')
      await new Promise<void>(done => setTimeout(done, 200))
      await session.eval<string>(`document.querySelector('dialog[open] button[type=submit]').click()`)
      await new Promise<void>(done => setTimeout(done, 3000))
      expect(await type(session, `${INSPECTOR} input:not([required])`, 'batch 7 records')).toBe('ok')
      await new Promise<void>(done => setTimeout(done, 1500))

      // 3. Pin: the pane flips to v2 and the Host row agrees.
      expect(await clickRow(session, 'webhook batch 7 ', '固定')).toBe('clicked')
      await new Promise<void>(done => setTimeout(done, 2500))
      expect(await session.eval<string>(`(document.querySelector('${INSPECTOR} article')?.textContent ?? '').slice(0, 160)`))
        .toContain('取消固定')
      const pinnedRows = (await call(`/memory/entries?scope=${encodeURIComponent(SCOPE)}&memoryId=mem-old-007`)).body?.['items'] as
        Array<Record<string, unknown>> | undefined
      const pinnedRow = pinnedRows?.[0]
      expect(pinnedRow).toMatchObject({ id: 'mem-old-007', pinned: true, version: 2, decayScore: 1, consolidatedInto: null })
      expect((await stats(SCOPE))['pinned']).toBe(2)
      await session.screenshot('s29-03-pinned')

      // 4. Operation history and its before→after Diff.
      expect(await clickRow(session, 'webhook batch 7 ', '版本历史')).toBe('clicked')
      await new Promise<void>(done => setTimeout(done, 2000))
      const history = await session.eval<{ summaries: string[]; diffs: string[][]; order: string[] }>(`(() => {
        const pane = document.querySelector(${JSON.stringify(HISTORY)})
        if (pane === null) return { summaries: [], diffs: [], order: [] }
        return {
          summaries: [...pane.querySelectorAll('details summary')].map(node => node.textContent.trim()),
          diffs: [...pane.querySelectorAll('dl')].map(list => [...list.querySelectorAll('dt')]
            .map((term, index) => term.textContent + ': ' + list.querySelectorAll('dd')[index].textContent)),
          order: [...pane.querySelectorAll('details')].map(node => (node.querySelector('summary')?.textContent ?? '').trim()),
        }
      })()`)
      expect(history.order.slice(0, 2).map(summary => summary.split(' · ')[0])).toEqual(['create', 'update'])
      const pinDiff = history.diffs[1] ?? []
      expect(pinDiff.join(' | ')).toContain('pinned: false → true')
      // Expand both steps so the captured PNG shows the before → after diff, not just summaries.
      await session.eval<string>(`[...document.querySelectorAll(${JSON.stringify(HISTORY)} + ' details')]
        .forEach(node => { node.open = true })`)
      await new Promise<void>(done => setTimeout(done, 300))
      await session.screenshot('s29-04-history-diff')

      // 5. Consolidate: the 99 remaining decayed rows fold into one. The row pinned in step 3,
      // like `mem-pinned` and `mem-recent`, stays active — the protection rule covers operator pins.
      expect(await type(session, `${INSPECTOR} input:not([required])`, '')).toBe('ok')
      await new Promise<void>(done => setTimeout(done, 500))
      expect(await clickText(session, INSPECTOR, '合并低热度记忆')).toBe('clicked')
      await new Promise<void>(done => setTimeout(done, 6000))
      const afterConsolidate = await stats(SCOPE)
      expect(afterConsolidate).toMatchObject({ total: 103, active: 4, archived: 99, pinned: 2, consolidated: 99, consolidatedParents: 1 })
      expect(await stats(FOREIGN_SCOPE)).toMatchObject({ total: 1, active: 1, archived: 0, consolidated: 0 })
      expect(readFile(dbPath)).toMatchObject({ total: 103, active: 4, archived: 99, pinned: 2, consolidated: 99 })
      const kept = (await call(`/memory/entries?scope=${encodeURIComponent(SCOPE)}&memoryId=mem-old-007`)).body?.['items'] as
        Array<Record<string, unknown>> | undefined
      expect(kept?.[0]).toMatchObject({ id: 'mem-old-007', status: 'active', pinned: true, consolidatedInto: null })

      // The merged entry is inspectable: sources listed, audit history carrying create + 99 archives.
      expect(await clickText(session, INSPECTOR, '查看合并结果', true)).toBe('clicked')
      await new Promise<void>(done => setTimeout(done, 4000))
      const merge = await session.eval<{ sourceRows: number; summaries: number; excerpt: string }>(`(() => {
        const pane = document.querySelector('${HISTORY}')
        if (pane === null) return { sourceRows: 0, summaries: 0, excerpt: '' }
        return {
          sourceRows: pane.querySelectorAll('p').length,
          summaries: pane.querySelectorAll('details summary').length,
          excerpt: pane.querySelector('strong')?.textContent ?? '',
        }
      })()`)
      expect(merge.sourceRows).toBe(99)
      expect(merge.summaries).toBe(1)
      expect(merge.excerpt).toContain('webhook batch')
      expect(merge.excerpt.match(/webhook batch/g)).toHaveLength(1)
      await session.screenshot('s29-05-merge-inspected')

      // Full-text search can find a source that was de-indexed when it was consolidated.
      await session.eval(`(() => {
        const mode = document.querySelector('${INSPECTOR} select')
        mode.value = 'full-text'
        mode.dispatchEvent(new Event('change', { bubbles: true }))
      })()`)
      expect(await type(session, `${INSPECTOR} input:not([required])`, 'batch 90 records')).toBe('ok')
      await expect.poll(() => session.eval<string>(`document.querySelector('${INSPECTOR}').textContent`), { timeout: 5000 })
        .toContain('当前没有匹配条目。')
      await session.eval(`document.querySelector('${INSPECTOR} input[type=checkbox]').click()`)
      await expect.poll(() => session.eval<string[]>(`[...document.querySelectorAll('${INSPECTOR} article p')].map(node => node.textContent)`), { timeout: 5000 })
        .toEqual(['webhook batch 90 records the retry policy decision.'])
      await session.screenshot('s29-05b-full-text-archived')

      // 6. Undo: every original returns to active with consolidatedInto cleared, and the merge is archived.
      expect(await clickText(session, INSPECTOR, '撤销合并')).toBe('clicked')
      await new Promise<void>(done => setTimeout(done, 6000))
      const afterUndo = await stats(SCOPE)
      expect(afterUndo).toMatchObject({ total: 103, active: 102, archived: 1, pinned: 2, consolidated: 0, consolidatedParents: 0 })
      const restored = (await call(`/memory/entries?scope=${encodeURIComponent(SCOPE)}&memoryId=mem-old-003`)).body
      expect(restored?.['items']).toMatchObject([{ id: 'mem-old-003', status: 'active', consolidatedInto: null, version: 3 }])
      report['afterConsolidate'] = afterConsolidate
      report['foreignAfterConsolidate'] = await stats(FOREIGN_SCOPE)
      report['afterUndo'] = afterUndo
      await session.screenshot('s29-06-rolled-back')
      report['firstLaunchReport'] = {
        loaded, filteredRows: filtered.length, pinnedRow,
        historySteps: history.order.length, pinDiff, merge, afterUndo,
        paged: { loaded: pagedLoaded, pastLastPage, absentNotice: true },
      }
    } finally {
      await shutdown(session, first)
      await new Promise<void>(done => setTimeout(done, 2000))
    }

    // ---- Second launch on the same state dir: the pane must render the persisted outcome.
    const second = launch(stateDir, 9402)
    session = await Session.open(9402)
    try {
      await new Promise<void>(done => setTimeout(done, 4000))
      expect(await clickText(session, 'body', '记忆')).toBe('clicked')
      await new Promise<void>(done => setTimeout(done, 1500))
      expect(await type(session, 'dialog[open] input[required]', SCOPE)).toBe('ok')
      await new Promise<void>(done => setTimeout(done, 200))
      await session.eval<string>(`document.querySelector('dialog[open] button[type=submit]').click()`)
      await new Promise<void>(done => setTimeout(done, 3000))
      const restarted = await session.eval<{ rows: number; header: string | null; pinnedMarkers: number }>(`(() => {
        const root = document.querySelector(${JSON.stringify(INSPECTOR)})
        return {
          rows: root.querySelectorAll('article').length,
          header: [...root.querySelectorAll('span')].map(node => node.textContent.trim()).find(text => text.includes('活跃')) ?? null,
          pinnedMarkers: [...root.querySelectorAll('button')].filter(node => node.textContent.trim() === '取消固定').length,
        }
      })()`)
      expect(restarted.header).toBe('活跃 102 · 归档 1')
      expect(restarted.pinnedMarkers).toBeGreaterThan(0)
      expect(readFile(dbPath)).toMatchObject({ total: 103, active: 102, archived: 1, pinned: 2, consolidated: 0 })
      // The audit trail survived too: the restored row still offers create → archive → rollback.
      // Its excerpt must match exactly, because the archived merged entry also contains every batch.
      expect(await session.eval<string>(`(() => {
        const root = document.querySelector(${JSON.stringify(INSPECTOR)})
        const row = [...root.querySelectorAll('article')]
          .find(item => (item.querySelector('p')?.textContent ?? '') === 'webhook batch 3 records the retry policy decision.')
        if (row === undefined) return 'no-row'
        const button = [...row.querySelectorAll('button')].find(candidate => candidate.textContent.trim() === '版本历史')
        if (button === undefined) return 'no-button'
        button.click()
        return 'clicked'
      })()`)).toBe('clicked')
      await new Promise<void>(done => setTimeout(done, 2500))
      const restartedHistory = await session.eval<string[]>(
        `[...document.querySelectorAll(${JSON.stringify(HISTORY)} + ' details summary')].map(node => node.textContent.trim().split(' · ')[0])`,
      )
      expect(restartedHistory).toEqual(['create', 'archive', 'rollback'])
      report['restartReport'] = { ...restarted, historySteps: restartedHistory }
      await session.eval<string>(`(() => {
        document.querySelector(${JSON.stringify(HISTORY)})?.scrollIntoView({ block: 'center' })
        document.querySelectorAll(${JSON.stringify(HISTORY)} + ' details').forEach(node => { node.open = true })
        return 'ok'
      })()`)
      await new Promise<void>(done => setTimeout(done, 400))
      await session.screenshot('s29-07-restarted')
    } finally {
      await shutdown(session, second)
    }

    if (EVIDENCE_DIR !== undefined) {
      mkdirSync(EVIDENCE_DIR, { recursive: true })
      writeFileSync(join(EVIDENCE_DIR, 's29-desktop-report.json'), `${JSON.stringify(report, null, 2)}\n`)
    }
  }, 300_000)
})
