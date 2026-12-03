/** Evidence: does the deferred tier preserve the Settings command, before and after release? */
import { spawn } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import WebSocket from 'ws'

const ROOT = resolve(import.meta.dirname)
const OUT = 'D:\\MyProject\\Test.Project\\personal-agent\\work\\v03-qa-s12-evidence\\fix-s12'
const HOST = join(ROOT, 'apps', 'desktop-host', 'lib', 'index.js')
const WEB = join(ROOT, 'apps', 'web', 'dist')
const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
const SECRET = 'entrance-probe'
const stateDir = mkdtempSync(join(tmpdir(), 'tzs-e-'))
const profileDir = mkdtempSync(join(tmpdir(), 'tzs-ep-'))
mkdirSync(OUT, { recursive: true })

const host = spawn(process.execPath, [HOST, '--state-dir', stateDir, '--port', '0', '--web-dist', WEB, '--documents-dir', join(stateDir, 'Documents'), `--tzs-secret=${SECRET}`],
  { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] })
const messages = []
host.on('message', m => messages.push(m))
const waitFor = async (predicate, timeoutMs = 60_000) => {
  const since = Date.now()
  for (;;) {
    const found = messages.find(predicate)
    if (found !== undefined) return found
    if (Date.now() - since > timeoutMs) throw new Error('host timeout')
    await new Promise(r => setTimeout(r, 20))
  }
}
await waitFor(m => m?.type === 'starting')
host.send({ type: 'secret', secret: SECRET })
const { url, token } = await waitFor(m => m?.type === 'url')

const edge = spawn(EDGE, ['--headless=new', '--remote-debugging-port=9995', `--user-data-dir=${profileDir}`,
  '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--window-size=1602,1020', 'about:blank'], { stdio: 'ignore' })
const pageTarget = async () => {
  for (let i = 0; i < 200; i += 1) {
    try {
      const list = await (await fetch('http://127.0.0.1:9995/json/list')).json()
      const page = list.find(entry => entry.type === 'page')
      if (page !== undefined) return page
    } catch {}
    await new Promise(r => setTimeout(r, 50))
  }
  throw new Error('no CDP page')
}
const page = await pageTarget()
const socket = new WebSocket(page.webSocketDebuggerUrl, { maxPayload: 1 << 29 })
await new Promise((ok, no) => { socket.once('open', ok); socket.once('error', no) })
let seq = 0
const pending = new Map()
socket.on('message', raw => {
  const frame = JSON.parse(String(raw))
  if (frame.id === undefined) return
  const waiter = pending.get(frame.id)
  if (waiter) { pending.delete(frame.id); waiter(frame) }
})
const send = (method, params = {}) => new Promise((ok, no) => {
  const id = ++seq
  pending.set(id, frame => frame.error === undefined ? ok(frame.result) : no(new Error(JSON.stringify(frame.error))))
  socket.send(JSON.stringify({ id, method, params }))
})
await send('Page.enable')
await send('Runtime.enable')
const evaluate = async expression => (await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })).result?.value
const sleep = ms => new Promise(r => setTimeout(r, ms))

await send('Page.navigate', { url: `${url}/?token=${encodeURIComponent(token)}&dsh-qa` })
for (let i = 0; i < 400; i += 1) {
  if (await evaluate(`document.querySelector('textarea,[contenteditable="true"]') !== null`)) break
  await sleep(25)
}
const composerAt = Date.now()

const snapshot = async () => JSON.parse(await evaluate(`(() => {
  const ctx = globalThis.__DSH_QA_CTX__
  const shortcuts = ctx?.reflect?.get?.('shortcuts')
  const catalog = [...(shortcuts?.catalog?.getSnapshot?.() ?? shortcuts?.catalog?.value ?? [])].map(row => row.id)
  const slots = ctx?.reflect?.get?.('slots')
  const names = [...(ctx?.loader?.entries?.() ?? [])].map(entry => entry.options.name)
  const sidebarSettings = slots === undefined ? [] : slots.entries('sidebar.settings').map(entry => entry?.id ?? null)
  const generalItems = slots === undefined ? [] : slots.entries('settings.general.item').map(entry => entry?.id ?? null)
  return JSON.stringify({
    entries: names.length,
    hasSettingsGeneral: names.includes('@tzs/client-ui-settings-general'),
    hasPluginManager: names.includes('@tzs/client-ui-plugin-manager'),
    hasSchedule: names.includes('@tzs/client-ui-schedule'),
    catalogSize: catalog.length,
    hasSettingsOpen: catalog.includes('settings.open'),
    hasShortcutReference: catalog.includes('shortcuts.open'),
    sidebarSettings,
    generalItems,
  })
})()`) ?? '{}')

const deferredState = await snapshot()
await sleep(5000)
const releasedState = await snapshot()

const pluginOnDemand = JSON.parse(await evaluate(`(() => {
  const node = [...document.querySelectorAll('button,[role="button"],a')]
    .find(candidate => /^插件/.test((candidate.textContent ?? '').replace(/\\s+/g, ' ').trim()))
  if (node === undefined) return JSON.stringify({ clicked: false })
  node.click()
  return JSON.stringify({ clicked: true })
})()`) ?? '{}')
await sleep(1500)
const pluginSurface = JSON.parse(await evaluate(`(() => {
  const body = document.body.innerText
  return JSON.stringify({ bodyLen: body.length, head: body.replace(/\\s+/g, ' ').slice(0, 160) })
})()`) ?? '{}')

const report = { composerAtMs: composerAt, deferredState, releasedState, pluginOnDemand, pluginSurface }
writeFileSync(join(OUT, 'entrance-probe.json'), JSON.stringify(report, null, 2))
console.log(JSON.stringify(report, null, 2))
socket.close(); edge.kill(); host.send({ type: 'shutdown' })
await new Promise(r => host.once('exit', r))
rmSync(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
rmSync(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
