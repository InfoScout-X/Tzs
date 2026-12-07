// reuse-exempt: S33 单屏实体 Esc 验收夹具，只操作自建合成窗口并复用候选 Host/Shell 契约。
/**
 * S33 / M21 / U — single-screen physical Esc acceptance.
 *
 * Four layers are recorded separately:
 * 1. simulated driver  — `tests/controller.spec.ts` (Vitest), referenced by the report;
 * 2. Host route        — this harness, `--kill=route` round: POST /api/v1/cua/kill;
 * 3. real window       — this harness, synthetic WPF windows through the real Win32 UIA driver;
 * 4. physical hotkey   — this harness, `--kill=physical` round: the real `Esc` accelerator in
 *                        an Electron Shell process built from the candidate Shell module.
 *
 * Run: $env:TZS_ESC_ACCEPT='1'; node --import tsx packages/execution/desktop-cua/tests/s33-esc-single-screen.manual.ts
 * Options: TZS_ESC_ROUTE_ROUNDS (default 2), TZS_ESC_PHYSICAL_ROUNDS (default 0), TZS_ESC_WAIT_MS (default 90000).
 */
import assert from 'node:assert/strict'
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, win32 } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'

const root = resolve(import.meta.dirname, '../../../..')
const evidenceDir = process.env['TZS_ESC_OUT'] ?? join(tmpdir(), 'tzs-s33-esc')
mkdirSync(evidenceDir, { recursive: true })
const evidenceFile = join(evidenceDir, 'evidence.jsonl')
writeFileSync(evidenceFile, '')

interface Event { readonly t: number; readonly ev: string; readonly [key: string]: unknown }
const events: Event[] = []
const source = 'harness'
const record = (event: Omit<Event, 't'>): void => {
  const line = { t: Date.now(), ...event } as Event
  events.push(line)
  appendFileSync(evidenceFile, JSON.stringify({ source, ...line }) + '\n')
}
const say = (message: string): void => { process.stdout.write(message + '\n') }

async function waitFor(predicate: () => boolean, timeoutMs: number, label: string): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for ' + label)
    await delay(20)
  }
}

function powershell(): string {
  return win32.join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
}

/** Synthetic WPF fixtures: the same shape as `s33-native-window.manual.ts`, one window each. */
const fixture = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName PresentationFramework, PresentationCore, WindowsBase, System.Windows.Forms
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class EscFixture {
  [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr hwnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hwnd, int command);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hwnd, IntPtr after, int x, int y, int w, int h, uint flags);
}
"@
$mode = $env:TZS_ESC_MODE
$form = [Windows.Window]::new()
$form.Title = $env:TZS_ESC_TITLE
$form.Topmost = $true
$form.WindowStartupLocation = 'Manual'
$form.Width = 420
$form.Height = 240
$panel = [Windows.Controls.StackPanel]::new()
$panel.Margin = [Windows.Thickness]::new(20)
$form.Content = $panel
$button = [Windows.Controls.Button]::new()
$button.Content = 'S33 Esc Button'
$button.Height = 34
$button.Add_Click({ [Console]::WriteLine(('{"t":' + [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() + ',"ev":"clicked"}')) })
$null = $panel.Children.Add($button)
if ($mode -eq 'password') {
  $edit = [Windows.Controls.PasswordBox]::new()
  $edit.Password = 'synthetic-only-existing'
  $edit.Add_PasswordChanged({ [Console]::WriteLine(('{"t":' + [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() + ',"ev":"password-changed"}')) })
} else {
  $edit = [Windows.Controls.TextBox]::new()
  $edit.Add_TextChanged({ [Console]::WriteLine(('{"t":' + [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() + ',"ev":"text","value":' + (ConvertTo-Json $edit.Text -Compress) + '}')) })
}
$edit.Height = 32
$edit.Margin = [Windows.Thickness]::new(0,16,0,0)
[Windows.Automation.AutomationProperties]::SetName($edit, 'S33 Esc Edit')
[Windows.Automation.AutomationProperties]::SetAutomationId($edit, 'edit')
$null = $panel.Children.Add($edit)
$hint = [Windows.Controls.TextBlock]::new()
$hint.Text = 'Esc acceptance fixture'
$hint.Margin = [Windows.Thickness]::new(0,16,0,0)
$null = $panel.Children.Add($hint)
$interop = [Windows.Interop.WindowInteropHelper]::new($form)
$form.Add_SourceInitialized({
  $null = [EscFixture]::SetWindowPos($interop.Handle, [IntPtr]::Zero, 60, 60, 0, 0, 0x15)
})
$timer = [Windows.Threading.DispatcherTimer]::new()
$timer.Interval = [TimeSpan]::FromMinutes(30)
$timer.Add_Tick({ $form.Close() })
$focusTimer = [Windows.Threading.DispatcherTimer]::new()
$focusTimer.Interval = [TimeSpan]::FromMilliseconds(400)
$focusTimer.Add_Tick({
  if ($form.IsActive -and -not $edit.IsKeyboardFocused) { $null = $edit.Focus() }
})
$form.Add_Loaded({
  $null = [EscFixture]::ShowWindow($interop.Handle, 5)
  $null = $form.Activate()
  $null = $edit.Focus()
  $timer.Start()
  $focusTimer.Start()
  [Console]::WriteLine((@{
    t = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    ev = 'ready'
    mode = $mode
    windowHandle = $interop.Handle.ToInt64().ToString()
    processName = [Diagnostics.Process]::GetCurrentProcess().ProcessName
    processId = $PID
    windowTitle = $form.Title
    windowDpi = [EscFixture]::GetDpiForWindow($interop.Handle)
    screens = [Windows.Forms.Screen]::AllScreens.Length
  } | ConvertTo-Json -Compress))
})
try { $null = $form.ShowDialog() } finally { $timer.Stop(); $focusTimer.Stop() }
`

/** Independent physical-key observer: a WH_KEYBOARD_LL hook, never a synthetic keystroke. */
const hook = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class EscKeyHook {
  delegate IntPtr LowLevelKeyboardProc(int code, IntPtr message, IntPtr data);
  [StructLayout(LayoutKind.Sequential)] public struct MSG {
    public IntPtr hwnd; public uint message; public IntPtr wParam; public IntPtr lParam;
    public uint time; public int x; public int y; public uint lPrivate;
  }
  [DllImport("user32.dll")] static extern IntPtr SetWindowsHookEx(int id, LowLevelKeyboardProc callback, IntPtr module, uint thread);
  [DllImport("user32.dll")] static extern IntPtr CallNextHookEx(IntPtr hook, int code, IntPtr message, IntPtr data);
  [DllImport("user32.dll")] static extern int GetMessage(out MSG message, IntPtr window, uint min, uint max);
  [DllImport("user32.dll")] static extern bool TranslateMessage(ref MSG message);
  [DllImport("user32.dll")] static extern IntPtr DispatchMessage(ref MSG message);
  static readonly LowLevelKeyboardProc Callback = Handle;
  static IntPtr hook = IntPtr.Zero;
  static IntPtr Handle(int code, IntPtr message, IntPtr data) {
    if (code >= 0 && message == (IntPtr)0x0100) {
      int key = Marshal.ReadInt32(data);
      if (key == 27) Console.WriteLine("{\"t\":" + DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() + ",\"ev\":\"key:down\",\"vk\":27}");
    }
    return CallNextHookEx(hook, code, message, data);
  }
  public static void Start() {
    hook = SetWindowsHookEx(13, Callback, IntPtr.Zero, 0);
    if (hook == IntPtr.Zero) throw new Exception("SetWindowsHookEx failed: " + Marshal.GetLastWin32Error());
    Console.WriteLine("{\"t\":" + DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() + ",\"ev\":\"hook:ready\"}");
    MSG message;
    while (GetMessage(out message, IntPtr.Zero, 0, 0) > 0) { TranslateMessage(ref message); DispatchMessage(ref message); }
  }
}
"@
[EscKeyHook]::Start()
`

interface Fixture { readonly mode: string; readonly windowHandle: string; readonly processName: string
  readonly processId: number; readonly windowTitle: string; readonly windowDpi: number; readonly screens: number }

const children: ChildProcess[] = []
const out = (text: string): string => text.trim()

async function startFixture(mode: string, title: string): Promise<{ child: ChildProcess; lines: Event[]; info: Fixture }> {
  const child = spawn(powershell(), ['-NoProfile', '-NonInteractive', '-Sta', '-EncodedCommand',
    Buffer.from(fixture, 'utf16le').toString('base64')], {
    env: { ...process.env, TZS_ESC_MODE: mode, TZS_ESC_TITLE: title }, windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'],
  })
  children.push(child)
  const lines: Event[] = []
  createInterface({ input: child.stdout! }).on('line', line => {
    try { lines.push(JSON.parse(out(line)) as Event) } catch { /* fixture noise */ }
  })
  await waitFor(() => lines.some(line => line.ev === 'ready'), 30_000, 'fixture ' + mode)
  const info = lines.find(line => line.ev === 'ready')! as unknown as Fixture
  return { child, lines, info }
}

async function startHook(): Promise<Event[]> {
  const child = spawn(powershell(), ['-NoProfile', '-NonInteractive', '-Sta', '-WindowStyle', 'Hidden',
    '-EncodedCommand', Buffer.from(hook, 'utf16le').toString('base64')], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
  children.push(child)
  const lines: Event[] = []
  let stderr = ''
  child.stderr!.setEncoding('utf8').on('data', chunk => { stderr = (stderr + String(chunk)).slice(-2000) })
  createInterface({ input: child.stdout! }).on('line', line => {
    try { lines.push(JSON.parse(out(line)) as Event) } catch { /* ignore */ }
  })
  await waitFor(() => lines.some(line => line.ev === 'hook:ready'), 20_000, 'keyboard hook\n' + stderr)
  return lines
}

/** Keeps the operator-chosen window foreground for the length of a run; never sends input. */
function startKeeper(title: string, handle: string): ChildProcess {
  const script = 'Add-Type -Name W -Namespace N -MemberDefinition \'[DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow(); ' +
    '[DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);\'; ' +
    '$h=[IntPtr]::new(' + handle + '); $wsh = New-Object -ComObject WScript.Shell; ' +
    'for ($i=0; $i -lt 3600; $i++) { if ([N.W]::GetForegroundWindow() -ne $h) { try { $null = $wsh.AppActivate(\'' + title + '\') } catch {}; [N.W]::SetForegroundWindow($h) | Out-Null }; Start-Sleep -Milliseconds 250 }'
  const child = spawn(powershell(), ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, stdio: 'ignore' })
  children.push(child)
  return child
}

async function foregroundHandle(): Promise<string> {
  const script = 'Add-Type -Name W -Namespace N -MemberDefinition \'[DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();\'; ' +
    '[N.W]::GetForegroundWindow().ToInt64()'
  const child = spawn(powershell(), ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'] })
  let output = ''
  child.stdout!.on('data', chunk => { output += String(chunk) })
  await new Promise<void>(resolve => { child.once('exit', () => { resolve() }) })
  return output.trim()
}

/**
 * Foreground setup: only the operator can hand focus to a test window, because Windows
 * refuses activation from a background process. The fixture is never activated synthetically.
 */
async function awaitForeground(title: string, handle: string, timeoutMs = 180_000): Promise<void> {
  say('Waiting for the "' + title + '" window to hold the foreground. Click it once if it does not.')
  const script = 'Add-Type -Name W -Namespace N -MemberDefinition \'[DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow(); ' +
    '[DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);\'; ' +
    '$h=[IntPtr]::new(' + handle + '); $wsh = New-Object -ComObject WScript.Shell; ' +
    'for ($i=0; $i -lt ' + String(Math.ceil(timeoutMs / 200)) + '; $i++) { ' +
    'if ([N.W]::GetForegroundWindow() -eq $h) { "foreground"; break }; ' +
    'try { $null = $wsh.AppActivate(\'' + title + '\') } catch {}; ' +
    '[N.W]::SetForegroundWindow($h) | Out-Null; Start-Sleep -Milliseconds 200 }'
  const child = spawn(powershell(), ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'] })
  let output = ''
  child.stdout!.on('data', chunk => { output += String(chunk) })
  await Promise.race([
    new Promise<void>(resolve => { child.once('exit', () => { resolve() }) }),
    delay(timeoutMs + 15_000).then(() => { child.kill() }),
  ])
  await delay(150)
  assert.ok(output.includes('foreground'), 'the "' + title + '" window never held the foreground')
}

interface HostEvent extends Event {}
interface Host {
  readonly child: ChildProcess
  readonly origin: string
  readonly token: string
  readonly lines: HostEvent[]
  readonly send: (command: Record<string, unknown>) => void
}

async function startHost(allowPath: string): Promise<Host> {
  const child = spawn(process.execPath, ['--import', 'tsx', 'packages/execution/desktop-cua/tests/s33-esc-host.fixture.ts'], {
    cwd: root, env: { ...process.env, TZS_ESC_ALLOW: allowPath }, stdio: ['pipe', 'pipe', 'pipe'],
  })
  children.push(child)
  const lines: HostEvent[] = []
  let stderr = ''
  child.stderr!.setEncoding('utf8').on('data', chunk => { stderr = (stderr + String(chunk)).slice(-4000) })
  createInterface({ input: child.stdout! }).on('line', line => {
    try { lines.push(JSON.parse(out(line)) as HostEvent) } catch { /* ignore */ }
  })
  await waitFor(() => lines.some(line => line.ev === 'host:ready'), 60_000, 'CUA host\n' + stderr)
  const ready = lines.find(line => line.ev === 'host:ready')!
  const host: Host = {
    child, lines, origin: String(ready['origin']), token: String(ready['token']),
    send: command => { child.stdin!.write(JSON.stringify(command) + '\n') },
  }
  return host
}

async function killRoute(host: Host): Promise<void> {
  const response = await fetch(host.origin + '/api/v1/cua/kill', {
    method: 'POST', headers: { 'x-tzs-request': '1', authorization: 'Bearer ' + host.token },
  })
  assert.equal(response.status, 200)
  await response.text()
}

/** Build the Shell half from the candidate module, then run it in a real Electron process. */
let shellModule: string | undefined
async function startShell(dir: string, host: Host, idleMs: number): Promise<{ child: ChildProcess; log: string; lines: Event[] }> {
  const electron = process.env['TZS_ELECTRON'] ?? 'D:\\MyProject\\Test.Project\\personal-agent\\work\\toolchain\\electron\\electron.exe'
  if (shellModule === undefined) {
    const compiled = join(dir, 'shell-module')
    const tsc = spawn(process.execPath, ['node_modules/typescript/bin/tsc',
      'apps/desktop/src/cua-kill-switch.ts', '--target', 'ES2022', '--module', 'commonjs', '--moduleResolution', 'node',
      '--ignoreDeprecations', '6.0', '--types', 'node', '--skipLibCheck', '--outDir', compiled], { cwd: root, stdio: 'inherit' })
    const status = await new Promise<number | null>(resolve => { tsc.once('exit', resolve) })
    assert.equal(status, 0, 'tsc could not compile the Shell kill-switch module')
    shellModule = compiled
  }
  const compiled = shellModule
  const main = join(dir, 'shell.cjs')
  const log = join(dir, 'shell-' + String(Date.now()) + '.jsonl')
  writeFileSync(main, `
const fs = require('node:fs')
const path = require('node:path')
const { app, globalShortcut } = require('electron')
const { createCuaKillSwitch, requestHostCuaKill } = require(path.join(${JSON.stringify(compiled)}, 'cua-kill-switch.js'))
const log = ${JSON.stringify(log)}
const option = name => { const hit = process.argv.find(value => value.startsWith('--' + name + '=')); return hit && hit.slice(name.length + 3) }
const origin = option('origin'); const token = option('token'); const idle = Number(option('idle') || '20000')
const write = event => fs.appendFileSync(log, JSON.stringify({ t: Date.now(), ...event }) + '\\n')
app.disableHardwareAcceleration()
app.whenReady().then(async () => {
  let armed = false
  const board = createCuaKillSwitch({
    shortcuts: globalShortcut,
    kill: async () => {
      write({ ev: 'shell:trigger' })
      try {
        await requestHostCuaKill({ origin, token })
        write({ ev: 'shell:kill:response', ok: true })
      } catch (error) {
        write({ ev: 'shell:kill:error', error: String(error && error.message) })
      }
      board.dispose()
      setTimeout(() => app.exit(0), 1200)
    },
    onError: error => write({ ev: 'shell:error', error: String(error) }),
  })
  armed = board.arm()
  write({ ev: 'shell:arm', armed })
  if (!armed) app.exit(3)
  setTimeout(() => { write({ ev: 'shell:idle' }); app.exit(4) }, idle)
})
`)
  const child = spawn(electron, [main, '--origin=' + host.origin, '--token=' + host.token, '--idle=' + String(idleMs)],
    { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
  children.push(child)
  const lines: Event[] = []
  const read = (): void => {
    try {
      for (const line of readFileSync(log, 'utf8').split('\n')) if (line.trim() !== '') {
        const parsed = JSON.parse(line) as Event
        if (!lines.some(existing => existing.t === parsed.t && existing.ev === parsed.ev)) lines.push(parsed)
      }
    } catch { /* not written yet */ }
  }
  const poll = setInterval(read, 25)
  child.once('exit', () => { read(); clearInterval(poll) })
  return { child, log, lines }
}

function dispatches(fixtureLines: readonly Event[], marker: string): Event[] {
  return fixtureLines.filter(line => line.ev === 'text' && String(line['value'] ?? '').includes(marker))
}

async function waitExit(child: ChildProcess, timeoutMs = 10_000): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return
  await Promise.race([
    new Promise<void>(resolve => { child.once('exit', () => { resolve() }) }),
    delay(timeoutMs).then(() => { child.kill() }),
  ])
}

async function main(): Promise<void> {
  assert.equal(process.platform, 'win32', 'Needs an interactive Windows desktop')
  assert.equal(process.env['TZS_ESC_ACCEPT'], '1', 'Set TZS_ESC_ACCEPT=1: this test shows its own windows')
  const routeRounds = Number(process.env['TZS_ESC_ROUTE_ROUNDS'] ?? '2')
  const physicalRounds = Number(process.env['TZS_ESC_PHYSICAL_ROUNDS'] ?? '0')
  const waitMs = Number(process.env['TZS_ESC_WAIT_MS'] ?? '90000')
  const profile = await mkdtemp(join(tmpdir(), 'tzs-esc-profile-'))
  const commit = execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
  record({ ev: 'start', commit, profile })

  const unlisted = await startFixture('plain', 'S33 Esc unlisted')
  const separate = await startFixture('password', 'S33 Esc password')
  const plain = await startFixture('plain', 'S33 Esc plain')
  assert.equal(plain.info.screens, 1, 'G-ESC is scoped to a single screen; this desktop has ' + String(plain.info.screens))
  const allowPath = join(profile, 'allow.json')
  writeFileSync(allowPath, JSON.stringify([
    { windowHandle: plain.info.windowHandle, processName: plain.info.processName, windowTitle: plain.info.windowTitle },
    { windowHandle: separate.info.windowHandle, processName: separate.info.processName, windowTitle: separate.info.windowTitle },
  ]))
  record({ ev: 'fixtures', plain: plain.info, unlisted: unlisted.info, separate: separate.info })

  const key = await startHook()
  const host = await startHost(allowPath)
  const target = { windowHandle: plain.info.windowHandle, processName: plain.info.processName, windowTitle: plain.info.windowTitle }
  const runs = new Map<number, Event>()
  let nextId = 1
  const run = async (action: Record<string, unknown>, dest: Record<string, unknown> = target,
    automationId?: string): Promise<{ id: number; end: Promise<Event> }> => {
    const id = nextId++
    const settled = new Promise<Event>(resolve => {
      const poll = setInterval(() => {
        const end = runs.get(id)
        if (end !== undefined) { clearInterval(poll); resolve(end) }
      }, 15)
      setTimeout(() => { clearInterval(poll); resolve({ t: Date.now(), ev: 'host:run:missing', id }) }, 40_000)
    })
    host.send({ id, op: 'run', target: automationId === undefined ? dest : { ...dest, automationId }, action })
    return { id, end: settled }
  }
  const collect = (): void => {
    for (const line of host.lines) {
      if (line.ev !== 'host:run:end') continue
      const id = Number(line['id'])
      if (runs.has(id)) continue
      runs.set(id, line)
      record({ ev: 'run:end', id, ok: line['ok'], code: line['code'] ?? null, reason: line['reason'] ?? null })
    }
  }
  const timer = setInterval(collect, 20)

  const expectReject = async (result: Promise<Event>, reason: string): Promise<void> => {
    const end = await result
    assert.equal(end['ok'], false, 'expected a rejection with reason ' + reason)
    assert.equal(end['reason'], reason)
  }

  try {
    host.send({ id: 900, op: 'runtime', arm: false })
    await waitFor(() => host.lines.some(line => line.ev === 'host:runtime' && line['id'] === 900), 20_000, 'idle runtime')
    await expectReject((await run({ kind: 'typeText', text: 's33-idle' }, target, 'edit')).end, 'not-armed')
    record({ ev: 'guard', case: 'default-disabled', result: 'not-armed' })

    host.send({ id: 901, op: 'runtime', arm: true })
    await waitFor(() => host.lines.some(line => line.ev === 'host:runtime' && line['id'] === 901), 20_000, 'armed runtime')
    await awaitForeground(plain.info.windowTitle, plain.info.windowHandle)
    const keeper = startKeeper(plain.info.windowTitle, plain.info.windowHandle)

    const inspected = await run({ kind: 'inspect' })
    assert.equal((await inspected.end)['ok'], true, 'inspect was denied; the fixture did not hold the foreground')
    const snapshot = (await inspected.end)['result'] as { snapshot?: { root?: unknown } }
    const find = (value: unknown, wanted: string): { name: string; ref: string; bounds?: { x: number; y: number; width: number; height: number } } | undefined => {
      if (value === null || typeof value !== 'object') return undefined
      const item = value as { name?: unknown; ref?: unknown; children?: unknown; bounds?: unknown }
      if (item.name === wanted && typeof item.ref === 'string') {
        const bounds = item.bounds as { x?: unknown; y?: unknown; width?: unknown; height?: unknown } | undefined
        const valid = bounds !== undefined && [bounds.x, bounds.y, bounds.width, bounds.height].every(part => typeof part === 'number')
        return { name: wanted, ref: item.ref, ...(valid ? { bounds: bounds as { x: number; y: number; width: number; height: number } } : {}) }
      }
      for (const child of Array.isArray(item.children) ? item.children : []) {
        const found = find(child, wanted)
        if (found !== undefined) return found
      }
      return undefined
    }
    const tree = snapshot.snapshot?.root
    const button = find(tree, 'S33 Esc Button')
    assert.ok(button, 'UIA tree did not expose the synthetic button')
    assert.ok(find(tree, 'S33 Esc Edit'), 'UIA tree did not expose the synthetic edit control')
    record({ ev: 'guard', case: 'inspect', result: 'ok', root: button.name })

    const typed = await run({ kind: 'typeText', text: 's33-ordinary-0' }, target, 'edit')
    assert.equal((await typed.end)['ok'], true)
    await waitFor(() => dispatches(plain.lines, 's33-ordinary-0').length > 0, 20_000, 'fixture text')
    record({ ev: 'guard', case: 'typeText', result: 'dispatched', at: dispatches(plain.lines, 's33-ordinary-0')[0]?.t })

    assert.ok(button?.bounds, 'the synthetic button exposed no bounds')
    const scale = plain.info.windowDpi / 96
    const center = {
      x: Math.round((button.bounds.x + button.bounds.width / 2) / scale),
      y: Math.round((button.bounds.y + button.bounds.height / 2) / scale),
    }
    const clicked = await run({ kind: 'click', ...center })
    assert.equal((await clicked.end)['ok'], true)
    await waitFor(() => plain.lines.some(line => line.ev === 'clicked'), 20_000, 'fixture click')
    record({ ev: 'guard', case: 'click', result: 'dispatched', at: plain.lines.find(line => line.ev === 'clicked')?.t })

    const refused = await startShell(await mkdtemp(join(profile, 'conflict-')), host, 15_000)
    await waitFor(() => refused.lines.some(line => line.ev === 'shell:arm' || line.ev === 'shell:idle'), 30_000, 'first shell arm')
    const conflicting = await startShell(await mkdtemp(join(profile, 'conflict2-')), host, 15_000)
    await waitFor(() => conflicting.lines.some(line => line.ev === 'shell:arm'), 30_000, 'conflicting shell arm')
    const conflictArm = conflicting.lines.find(line => line.ev === 'shell:arm')!
    assert.equal(conflictArm['armed'], false, 'a second Shell must not take the Esc accelerator')
    record({ ev: 'guard', case: 'hotkey-conflict', result: 'refused', second: conflictArm })
    await waitExit(conflicting.child)
    refused.child.kill()
    await waitExit(refused.child)

    const round = async (kind: 'route' | 'physical', index: number, shell?: { lines: Event[]; child: ChildProcess }): Promise<void> => {
      const roundStart = Date.now()
      host.send({ id: 1000 + index, op: 'runtime', arm: true })
      await waitFor(() => host.lines.some(line => line.ev === 'host:runtime' && line['id'] === 1000 + index), 20_000, 'round runtime')
      await delay(500)
      const markers = [1, 2, 3].map(part => 'esc-' + kind + '-' + String(index) + '-' + String(part))
      const submitted = await Promise.all(markers.map(marker => run({ kind: 'typeText', text: marker }, target, 'edit')))
      await waitFor(() => host.lines.some(line => line.ev === 'host:run:begin' && line['id'] === submitted[0]!.id), 20_000, 'first action')
      await delay(150)
      if (kind === 'route') {
        record({ ev: 'round', kind, index, phase: 'kill-request' })
        await killRoute(host)
      } else {
        say('READY round ' + String(index) + ': press the physical Esc key now.')
        record({ ev: 'round', kind, index, phase: 'waiting-for-operator' })
      }
      const settledAll = Promise.all(submitted.map(entry => entry.end))
      const ends = kind === 'physical'
        ? await Promise.race([settledAll, delay(waitMs).then(() => { throw new Error('operator did not press Esc within ' + String(waitMs) + ' ms') })])
        : await settledAll
      for (const end of ends) assert.equal(end['ok'], false, 'every queued action must be rejected')
      assert.equal((ends[0] as unknown as { reason?: string })['reason'], 'killed')
      const keyDown = key.filter(line => line.ev === 'key:down' && line.t >= roundStart).at(-1)
      const trigger = shell?.lines.find(line => line.ev === 'shell:trigger')
      const received = host.lines.filter(line => line.ev === 'host:kill:received' && line.t >= roundStart).at(-1)
      const applied = host.lines.filter(line => line.ev === 'host:kill:applied' && line.t >= roundStart).at(-1)
      const settled = Math.max(...ends.map(end => end.t))
      const origin = kind === 'physical' ? keyDown?.t : received?.t
      assert.ok(origin !== undefined, 'missing the timing origin')
      const latency = settled - origin
      assert.ok(latency < 100, 'Esc must abort within 100 ms, measured ' + String(latency))
      const after = plain.lines.filter(line => line.ev === 'text' && line.t >= origin && markers.some(marker => String(line['value'] ?? '').includes(marker)))
      assert.equal(after.length, 0, 'no queued action may reach the window after the kill')
      for (const marker of markers) assert.equal(dispatches(plain.lines, marker).length, 0, 'no dispatch at all expected for ' + marker)
      const live = await fetch(host.origin + '/health')
      assert.equal(live.status, 200)
      const post = await run({ kind: 'typeText', text: 'esc-after-' + String(index) }, target, 'edit')
      await expectReject(post.end, 'killed')
      const summary = {
        ev: 'round', kind, index, markers, keyDown: keyDown?.t ?? null, shellTrigger: trigger?.t ?? null,
        hostReceived: received?.t ?? null, hostApplied: applied?.t ?? null, settled,
        latencyFromPhysicalMs: keyDown === undefined ? null : settled - keyDown.t,
        latencyFromHostMs: received === undefined ? null : settled - received.t,
        latencyFromShellMs: trigger === undefined ? null : settled - trigger.t,
        dispatched: markers.map(marker => dispatches(plain.lines, marker).length), health: live.status,
        postKillAction: 'killed',
      }
      record(summary)
    }

    for (let index = 0; index < routeRounds; index++) await round('route', index)
    for (let index = 0; index < physicalRounds; index++) {
      const shell = await startShell(await mkdtemp(join(profile, 'shell-')), host, waitMs + 15_000)
      await waitFor(() => shell.lines.some(line => line.ev === 'shell:arm'), 30_000, 'shell arm')
      assert.equal(shell.lines.find(line => line.ev === 'shell:arm')?.['armed'], true, 'the Shell must hold the Esc accelerator')
      await round('physical', routeRounds + index, shell)
      await waitExit(shell.child)
    }

    const denied = await run({ kind: 'typeText', text: 's33-unlisted' }, {
      windowHandle: unlisted.info.windowHandle, processName: unlisted.info.processName, windowTitle: unlisted.info.windowTitle,
    })
    await expectReject(denied.end, 'target-denied')
    assert.equal(dispatches(unlisted.lines, 's33-unlisted').length, 0)
    record({ ev: 'guard', case: 'unlisted-window', result: 'target-denied', dispatched: false })

    const secretTarget = {
      windowHandle: separate.info.windowHandle, processName: separate.info.processName, windowTitle: separate.info.windowTitle,
    }
    await expectReject((await run({ kind: 'inspect' }, secretTarget, 'edit')).end, 'password-control')
    await expectReject((await run({ kind: 'typeText', text: 's33-secret' }, secretTarget, 'edit')).end, 'password-control')
    await expectReject((await run({ kind: 'screenshot' }, secretTarget)).end, 'password-control')
    assert.equal(separate.lines.filter(line => line.ev === 'password-changed').length, 0)
    record({ ev: 'guard', case: 'password-window', result: 'password-control', dispatched: false })

    keeper.kill()
    const competitor = await startFixture('plain', 'S33 Esc competitor')
    let fg = await foregroundHandle()
    if (fg !== competitor.info.windowHandle) {
      await awaitForeground(competitor.info.windowTitle, competitor.info.windowHandle, 20_000)
      fg = await foregroundHandle()
    }
    assert.equal(fg, competitor.info.windowHandle, 'the competitor window did not take the foreground')
    await expectReject((await run({ kind: 'typeText', text: 's33-foreground' }, target, 'edit')).end, 'target-denied')
    assert.equal(dispatches(plain.lines, 's33-foreground').length, 0)
    record({ ev: 'guard', case: 'foreground-limit', result: 'target-denied', dispatched: false })
    competitor.child.kill()

    record({ ev: 'done', rounds: routeRounds + physicalRounds })
    say('S33 Esc acceptance finished; evidence at ' + evidenceFile)
  } finally {
    clearInterval(timer)
    for (const child of children) if (child.exitCode === null) child.kill()
  }
}

main().catch((error: unknown) => {
  record({ ev: 'failure', error: String(error) })
  console.error(error)
  process.exitCode = 1
})



