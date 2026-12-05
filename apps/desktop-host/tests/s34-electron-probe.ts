// reuse-exempt: Drives the real Electron shell against the same isolated SQLite fixture as the Host HTTP test.
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { readFile, mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { expect } from 'vitest'

export async function probeElectron({ state, root, id, env, firstSeq, packagedExe }: {
  state: string; root: string; id: string; env: NodeJS.ProcessEnv; firstSeq: number; packagedExe?: string
}): Promise<void> {
  const executable = packagedExe ?? process.env['TZS_M22_ELECTRON']
  if (executable === undefined) throw new Error('Missing Electron executable')
  const profile = join(dirname(state), 'electron-profile')
  await mkdir(profile)
  const childEnv: NodeJS.ProcessEnv = { ...process.env, ...env, TZS_STATE_DIR: state, TZS_DISABLE_GPU: '1' }
  delete childEnv['ELECTRON_RUN_AS_NODE']
  const child = spawn(executable, [
    ...(packagedExe === undefined ? [join(root, 'apps', 'desktop', 'dist-electron', 'main.cjs')] : []),
    '--user-data-dir=' + profile, '--remote-debugging-port=0',
    '--disable-renderer-backgrounding', '--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows',
  ], {
    cwd: root,
    env: childEnv,
    stdio: ['ignore', 'ignore', 'pipe'],
    windowsHide: true,
  })
  const finished = once(child, 'exit')
  void finished.catch(() => undefined)
  let stderr = ''
  child.stderr?.setEncoding('utf8').on('data', chunk => { stderr = (stderr + String(chunk)).slice(-2400) })
  const wait = async <T>(check: () => T | Promise<T | undefined>, name: string, timeout = 15_000): Promise<T> => {
    const end = Date.now() + timeout
    while (Date.now() < end) {
      if (child.exitCode !== null) throw new Error('Electron exited: ' + stderr)
      const result = await check()
      if (result !== undefined) return result
      await delay(75)
    }
    throw new Error('Timed out: ' + name + '\n' + stderr)
  }
  let socket: WebSocket | undefined
  let browser: WebSocket | undefined
  try {
    const port = await wait(async () => {
      const file = await readFile(join(profile, 'DevToolsActivePort'), 'utf8').catch(() => '')
      return /^\d+$/u.test(file.split('\n')[0] ?? '') ? file.trim().split(/\r?\n/u)[0] : undefined
    }, 'loopback debug port')
    const origin = 'http://127.0.0.1:' + port
    const page = await wait(async () => {
      const list = await (await fetch(origin + '/json/list')).json() as { type: string; url: string; webSocketDebuggerUrl: string }[]
      return list.find(target => target.type === 'page' && target.url.startsWith('http://127.0.0.1:'))
    }, 'real Electron Host page')
    socket = new WebSocket(page.webSocketDebuggerUrl)
    await once(socket, 'open')
    const version = await (await fetch(origin + '/json/version')).json() as { webSocketDebuggerUrl: string }
    browser = new WebSocket(version.webSocketDebuggerUrl)
    await once(browser, 'open')
    let commandId = 0
    const call = async <T>(method: string, params: object): Promise<T> => new Promise((resolve, reject) => {
      const command = ++commandId
      const timer = setTimeout(() => { socket?.removeEventListener('message', listener); reject(new Error('CDP ' + method + ' timed out: ' + JSON.stringify(params).slice(0, 950))) }, 30_000)
      const listener = (event: MessageEvent) => {
        const message = JSON.parse(String(event.data)) as { id?: number; result: T; error?: unknown }
        if (message.id !== command) return
        clearTimeout(timer)
        socket?.removeEventListener('message', listener)
        if (message.error === undefined) resolve(message.result)
        else reject(new Error(JSON.stringify(message.error)))
      }
      socket?.addEventListener('message', listener)
      socket?.send(JSON.stringify({ id: command, method, params }))
    })
    const evaluate = async <T>(expression: string): Promise<T> => {
      const reply = await call<{ result: { value: T }; exceptionDetails?: unknown }>('Runtime.evaluate', {
        expression, awaitPromise: true, returnByValue: true,
      })
      if (reply.exceptionDetails !== undefined) throw new Error(JSON.stringify(reply.exceptionDetails))
      return reply.result.value
    }
    await wait(async () => (await evaluate<boolean>('Boolean(document.body && document.querySelectorAll("button").length > 8)')) ? true : undefined, 'renderer ready')

    const rowSelector = '[data-row-key="session:' + id + '"]'
    const clickButton = async (scope: string, label: string) => evaluate<boolean>(`(() => {
      const node = [...(document.querySelector(${JSON.stringify(scope)})?.querySelectorAll('button') ?? [])]
        .find(b => !b.disabled && new RegExp(${JSON.stringify(label)}, 'u').test(b.title || b.getAttribute('aria-label') || b.textContent.trim()))
      node?.click()
      return Boolean(node)
    })()`)
    await wait(async () => {
      if (await clickButton(rowSelector, '会话工具|Session tools|会话地图|Session map')) return true
      await evaluate(`(() => {
        const row = document.querySelector('[data-row-key^="workspace:"][aria-expanded="false"]')
        row?.click()
      })()`)
      return undefined
    }, 'session map button in restored workspace').catch(async (error: unknown) => {
      console.info('S34 Electron workspace rows', await evaluate('Array.from(document.querySelectorAll("[data-row-key]"), e => ({ key: e.getAttribute("data-row-key"), text: e.textContent.slice(0, 180) }))'))
      throw error
    })
    const dialog = '[role="dialog"].tzs-wave2-dialog[aria-modal="true"]'
    await wait(async () => await evaluate<boolean>('Boolean(document.querySelector(".tzs-session-map-node"))') ? true : undefined, 'map loaded from Host')
    expect(await clickButton(dialog, '^分页历史$|^Paged history$')).toBe(true)
    await evaluate('performance.setResourceTimingBufferSize(6000)')
    const history = '.tzs-wave2-row .tzs-viewport-message'
    const mapSnapshot = async () => evaluate('({ dialog: document.querySelector("[role=\\"dialog\\"].tzs-wave2-dialog[aria-modal=\\"true\\"]")?.innerText.slice(0, 600), resources: performance.getEntriesByType("resource").filter(r => /\\/index\\?|\\/fork/.test(r.name)).slice(-6).map(r => [new URL(r.name).pathname, r.responseStatus, r.duration]), map: document.querySelectorAll(".tzs-session-map-node").length })')
    for (let pageNumber = 1; pageNumber <= 11; pageNumber++) {
      await wait(async () => await evaluate<number>(`document.querySelectorAll(${JSON.stringify(history)}).length`) >= Math.min(100 * pageNumber, 1000) ? true : undefined, 'history page ' + pageNumber)
      if (!(await clickButton(dialog, '加载下一页|Load next page'))) break
      if (pageNumber === 10) await wait(async () => await evaluate<number>(`document.querySelectorAll(${JSON.stringify(history)}).length`) > 1000 ? true : undefined, 'final history page')
    }
    expect(await evaluate<number>(`document.querySelectorAll(${JSON.stringify(history)}).length`)).toBeGreaterThanOrEqual(1000)
    const viewport = await evaluate<{ height: number; rows: number }>('({ height: document.querySelector("[role=\\"dialog\\"].tzs-wave2-dialog[aria-modal=\\"true\\"]").clientHeight, rows: document.querySelectorAll(".tzs-wave2-row").length })')
    console.info('S34 Electron viewport ' + JSON.stringify(viewport))
    expect(viewport.height).toBeGreaterThan(0)
    const required = 1000
    let visited = 0
    for (let start = 0; start < required; start += 10) {
      visited += await evaluate<number>(`(async () => {
        const rows = [...document.querySelectorAll(${JSON.stringify(history)})].slice(-1000)
        let observed = 0
        for (const row of rows.slice(${start}, ${start + 10})) {
          for (let retries = 0; retries < 12; retries++) {
            row.scrollIntoView({block:'center', behavior:'instant'})
            await new Promise(resolve => setTimeout(resolve, 32))
            const scroller = row.closest('[role="dialog"].tzs-wave2-dialog')
            const box = row.getBoundingClientRect(), bounds = scroller.getBoundingClientRect()
            if (box.top < bounds.bottom && box.bottom > bounds.top) { observed++; break }
          }
        }
        return observed
      })()`)
    }
    const reclaimed = await wait(async () => {
      const result = await evaluate<{ offscreenEmpty: number; rows: number; fragments: number }>(`(() => {
        const rows = [...document.querySelectorAll(${JSON.stringify(history)})]
        return {
          offscreenEmpty: rows.filter(row => !row.firstChild && parseFloat(row.style.height) > 0).length,
          rows: rows.length,
          fragments: performance.getEntriesByType('resource').filter(r => r.name.includes('/pages?')).length,
        }
      })()`)
      return result.offscreenEmpty > 900 ? result : undefined
    }, 'stable offscreen placeholders').catch(async (error: unknown) => {
      console.info('S34 reclaimed diagnostic ' + JSON.stringify({ visited, counts: await evaluate('Array.from(document.querySelectorAll(".tzs-viewport-message")).reduce((s,r)=>(s[r.style.height ? "height" : r.querySelector(".tzs-viewport-preview") ? "preview" : "mounted"]++,s), { height: 0, preview: 0, mounted: 0 })') }))
      throw error
    })
    console.info('S34 Electron scroll ' + JSON.stringify({ visited, ...reclaimed }))
    expect(visited).toBe(required)
    expect(reclaimed.fragments).toBeGreaterThan(0)
    expect(await clickButton(dialog, '^会话地图$|^Map$')).toBe(true)
    await wait(async () => await evaluate<boolean>('Boolean(document.querySelector(".tzs-session-map-node"))') ? true : undefined, 'map reloaded', 35_000).catch(async (error: unknown) => { console.info('S34 Electron map diagnostic', await mapSnapshot()); throw error })
    expect(await clickButton(dialog, '^分页历史$|^Paged history$')).toBe(true)
    for (let pageNumber = 1; pageNumber <= 11; pageNumber++) {
      await wait(async () => await evaluate<number>(`document.querySelectorAll(${JSON.stringify(history)}).length`) >= Math.min(100 * pageNumber, 1000) ? true : undefined, 'restored history page ' + pageNumber)
      if (!(await clickButton(dialog, '加载下一页|Load next page'))) break
    }
    const restored = await wait(async () => {
      const result = await evaluate<{ count: number; first: string; last: string }>(`(() => {
        const rows = [...document.querySelectorAll(${JSON.stringify(history)})]
        return { count: rows.length, first: rows.slice(0, 10).map(row => row.textContent).join(' ').slice(0, 240), last: rows.at(-1)?.textContent.slice(0, 80) ?? '' }
      })()`)
      return result.count >= 1000 ? result : undefined
    }, 'linear history restored after map', 35_000)
    expect(restored.count).toBeGreaterThanOrEqual(1000)
    expect(restored.first).toContain('M22 record 0:')
    expect(restored.last).toContain('M22 record 999:')
    expect(await clickButton(dialog, '^会话地图$|^Map$')).toBe(true)
    await wait(async () => await evaluate<boolean>('Boolean(document.querySelector(".tzs-session-map-node"))') ? true : undefined, 'map reloaded after linear', 35_000).catch(async (error: unknown) => { console.info('S34 Electron map diagnostic', await mapSnapshot()); throw error })
    await evaluate(`[...document.querySelectorAll('.tzs-session-map-node')].find(b => b.textContent.startsWith('#${firstSeq + 1} ')).click()`)
    expect(await clickButton(dialog, '设为对比分支|Set comparison branch')).toBe(true)
    await evaluate(`[...document.querySelectorAll('.tzs-session-map-node')].find(b => b.textContent.startsWith('#${firstSeq + 2} ')).click()`)
    expect(await evaluate<number>('document.querySelectorAll("[data-branch=left], [data-branch=right]").length')).toBeGreaterThan(1)
    await evaluate(`(() => { const original = fetch; window.__m22Fork = []; window.fetch = async (...args) => { const response = await original(...args); if (String(args[0]).includes('session/fork')) { const body = await response.clone().json(); window.__m22Fork.push({ status: response.status, result: body.result }); } return response; }; })()`)
    expect(await clickButton(dialog, '从此节点分叉|Fork and continue')).toBe(true)
    type ForkResponse = { status: number; result?: { ok: boolean; value?: { sessionId: string }; error?: unknown } }
    const fork = await wait(async () => evaluate<ForkResponse | undefined>('window.__m22Fork[0]'), 'fork RPC', 35_000)
    if (fork.result?.ok !== true || fork.result.value === undefined) throw new Error('Fork failed: ' + JSON.stringify(fork))
    const childSession = fork.result.value.sessionId
    expect(childSession).not.toBe(id)
    await wait(async () => {
      const selected = await evaluate<string[]>('Array.from(document.querySelectorAll("[data-row-key][aria-selected=true]"), r => r.getAttribute("data-row-key"))')
      return selected.includes('session:' + childSession) ? true : undefined
    }, 'forked session selected', 35_000).catch(async (error: unknown) => {
      console.info('S34 Electron fork diagnostic', await mapSnapshot(), JSON.stringify(fork))
      throw error
    })
    console.info('S34 Electron M22 ' + JSON.stringify({ visited, ...reclaimed, switchedMap: true, linearRestored: true, forked: childSession !== '' }))

  } finally {
    if (browser?.readyState === WebSocket.OPEN) browser.send(JSON.stringify({ id: 1, method: 'Browser.close' }))
    const ended = await Promise.race([finished.then(() => true, () => true), delay(4500, false)])
    if (!ended && child.exitCode === null) child.kill()
    socket?.close()
    browser?.close()
  }
}
