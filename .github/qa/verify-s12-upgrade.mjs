// reuse-exempt: isolated hosted Windows S12 candidate upgrade evidence runner
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

const [oldInstaller, newInstaller, root] = process.argv.slice(2)
assert.ok(oldInstaller && newInstaller && root && process.env.GITHUB_ACTIONS === 'true' && process.platform === 'win32')
const evidence = {
  scope: 'same-directory, same-profile manual NSIS upgrade; isolated hosted Windows runner; unsigned, both packages display 0.2.0',
  source: { commit: '9de635886b5b9a5b2389e2362f47299d337fb456', run: '47281327250', installerSha256: '' },
  target: { commit: 'c84b4c19bedd8a2a8843e8edd412b254297cc1f3', run: '47300148824', installerSha256: '' },
  rows: [],
}
const evidencePath = join(root, 'evidence.json')
const report = () => writeFile(evidencePath, JSON.stringify(evidence, null, 2) + '\n')
const elapsed = time => Math.round(performance.now() - time)

async function sha(path) {
  const hash = createHash('sha256')
  for await (const bytes of createReadStream(path)) hash.update(bytes)
  return hash.digest('hex')
}

async function install(exe, dest) {
  const start = performance.now()
  // NSIS requires /S to be uppercase and /D to be the final argument.
  const child = spawn(exe, ['/S', '/D=' + dest], { windowsHide: true, stdio: 'ignore' })
  const [code] = await once(child, 'exit')
  return { exit: code, ms: elapsed(start) }
}

async function retry(fn, count, delay, label) {
  let error
  for (let i = 0; i < count; i++) {
    try {
      const value = await fn()
      if (value) return value
    } catch (cause) { error = cause }
    await sleep(delay)
  }
  throw new Error(label, { cause: error })
}

async function launch(exe, qa, run) {
  const profile = join(qa, 'profile')
  const state = join(qa, 'state')
  const home = join(qa, 'home')
  await Promise.all([profile, state, join(home, 'Documents'), join(qa, 'workspace')].map(d => mkdir(d, { recursive: true })))
  await rm(join(profile, 'DevToolsActivePort'), { force: true })
  const start = performance.now()
  const app = spawn(exe, ['--user-data-dir=' + profile, '--remote-debugging-port=0', '--lang=en-US', '--no-first-run'], {
    cwd: qa, windowsHide: true, stdio: 'ignore',
    env: { ...process.env, HOME: home, USERPROFILE: home, APPDATA: join(qa, 'appdata'), LOCALAPPDATA: join(qa, 'localdata'),
      TZS_STATE_DIR: state, TZS_DISABLE_GPU: '1', TZS_TELEMETRY_DISABLED: '1' },
  })
  const exited = once(app, 'exit')
  void exited.catch(() => {})
  let ws
  try {
    const page = await retry(async () => {
      const port = (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split(/\r?\n/)[0]
      const response = await fetch('http://127.0.0.1:' + port + '/json/list', { signal: AbortSignal.timeout(1000) })
      return (await response.json()).find(p => p.type === 'page' && p.url.startsWith('http://127.0.0.1:'))
    }, 100, 350, 'installed Electron window did not launch')
    ws = new WebSocket(page.webSocketDebuggerUrl)
    await Promise.race([once(ws, 'open'), sleep(5000).then(() => { throw new Error('CDP connection timeout') })])
    let rpcId = 0
    const cdp = (method, params = {}) => new Promise((resolve, reject) => {
      const id = ++rpcId
      const timer = setTimeout(() => { ws.removeEventListener('message', receive); reject(new Error(method + ' timed out')) }, 6000)
      function receive(event) {
        const message = JSON.parse(event.data)
        if (message.id !== id) return
        clearTimeout(timer)
        ws.removeEventListener('message', receive)
        if (message.error || message.result?.exceptionDetails) reject(new Error(method + ' failed'))
        else resolve(message.result)
      }
      ws.addEventListener('message', receive)
      ws.send(JSON.stringify({ id, method, params }))
    })
    const ev = async expression => (await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })).result.value
    const conn = await retry(async () => {
      const value = await ev('window.tzsShell?.getHostConnection()')
      return value?.token ? value : undefined
    }, 60, 350, 'installed Shell did not provide a Host connection')
    assert.equal(new URL(conn.origin).hostname, '127.0.0.1')
    const headers = { authorization: 'Bearer ' + conn.token, 'x-tzs-request': '1', 'content-type': 'application/json' }
    const api = async (path, method = 'GET', body, expected = 200) => {
      const response = await fetch(conn.origin + path, { headers, method, signal: AbortSignal.timeout(10000),
        ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
      assert.equal(response.status, expected, method + ' ' + path + ' status')
      return response.json()
    }
    await api('/api/v1/health')
    const method = 'permissionPresets/catalog'
    const catalog = await api('/api/' + method, 'POST', {
      type: 'client-request', rpcId: 's12', method, payload: { args: {} },
    })
    assert.equal(catalog.result?.ok, true)
    await cdp('Page.bringToFront')
    await retry(() => ev("Boolean(document.querySelector('[data-composer-input][contenteditable=true]'))"),
      60, 350, 'installed Direct Chat composer did not become editable')
    const launchToEditableMs = elapsed(start)
    const result = await run(api)
    await ev('void setTimeout(()=>window.close(),50);true')
    const [exit] = await Promise.race([exited, sleep(8000).then(() => { throw new Error('installed app did not close gracefully') })])
    assert.equal(exit, 0)
    return { ...result, launchToEditableMs, healthHTTP: 200, catalogHTTP: 200, composerEditable: true, launchExit: exit }
  } finally {
    ws?.close()
    if (app.exitCode === null) app.kill()
  }
}

const fixture = {
  prefs: { locale: 'en', theme: 'light', defaultMode: 'direct-chat', lastActiveMode: 'direct-chat',
    defaultPermissionPreset: 'auto-review' },
  title: 'S12 preserved synthetic session',
  file: 'Only synthetic upgrade QA evidence.\n',
}

try {
  evidence.source.installerSha256 = await sha(oldInstaller)
  evidence.target.installerSha256 = await sha(newInstaller)
  await report()
  const control = join(root, 'target-control')
  evidence.cleanTargetInstall = await install(newInstaller, control)
  assert.equal(evidence.cleanTargetInstall.exit, 0)
  evidence.target.primaryRuntimeSha256 = await sha(join(control, 'resources', 'primary-runtime', 'index.mjs'))

  for (let iteration = 1; iteration <= 5; iteration++) {
    const row = { iteration }
    evidence.rows.push(row)
    try {
      const qa = join(root, 'round-' + iteration)
      const dest = join(qa, 'install')
      const exe = join(dest, 'Tzs.exe')
      const workspace = join(qa, 'workspace')
      await mkdir(qa, { recursive: true })
      row.oldInstall = await install(oldInstaller, dest)
      assert.equal(row.oldInstall.exit, 0)
      const runtimePath = join(dest, 'resources', 'primary-runtime', 'index.mjs')
      row.preUpgradeRuntimeSha256 = await sha(runtimePath)
      assert.notEqual(row.preUpgradeRuntimeSha256, evidence.target.primaryRuntimeSha256)
      await mkdir(workspace, { recursive: true })
      const file = join(workspace, 's12-note.txt')
      await writeFile(file, fixture.file)
      const beforeFile = await sha(file)
      row.oldLaunch = await launch(exe, qa, async api => {
        const { preferences } = await api('/api/v1/preferences', 'PUT', fixture.prefs)
        for (const key of Object.keys(fixture.prefs)) assert.equal(preferences[key], fixture.prefs[key])
        const registered = await api('/api/v1/workspaces', 'POST', { path: workspace }, 201)
        const session = await api('/api/v1/sessions', 'POST', {
          workspaceDir: workspace, title: fixture.title, permissionPreset: 'auto-review',
        }, 201)
        assert.equal(session.ownerKind, 'direct')
        assert.equal(session.title, fixture.title)
        assert.ok(session.sessionId)
        return { preferences, sessionId: session.sessionId, workspace: registered.path ?? workspace }
      })
      row.upgrade = await install(newInstaller, dest)
      assert.equal(row.upgrade.exit, 0)
      row.postUpgradeRuntimeSha256 = await sha(runtimePath)
      assert.equal(row.postUpgradeRuntimeSha256, evidence.target.primaryRuntimeSha256)
      row.newLaunch = await launch(exe, qa, async api => {
        const { preferences } = await api('/api/v1/preferences')
        for (const key of Object.keys(fixture.prefs)) assert.equal(preferences[key], fixture.prefs[key])
        const { items } = await api('/api/v1/workspaces')
        assert.ok(items.some(item => item.path === row.oldLaunch.workspace), 'registered workspace was not preserved')
        const session = await api('/api/v1/sessions/' + encodeURIComponent(row.oldLaunch.sessionId))
        assert.equal(session.sessionId, row.oldLaunch.sessionId)
        assert.equal(session.title, fixture.title)
        assert.equal(session.ownerKind, 'direct')
        assert.equal(session.permissionPreset, 'auto-review')
        assert.equal(await sha(file), beforeFile)
        return { preferencesPreserved: true, workspacePreserved: true, workspaceFileSha256: beforeFile, sessionPreserved: true }
      })
      row.passed = true
    } catch (error) {
      row.passed = false
      row.error = String(error)
      evidence.fatal = String(error)
      throw error
    } finally {
      await report()
      console.log(JSON.stringify(row))
    }
  }
  console.log('IN_PLACE_UPGRADES=' + evidence.rows.filter(row => row.passed).length + '/' + evidence.rows.length)
} catch (error) {
  evidence.fatal = String(error)
  await report()
  throw error
}
