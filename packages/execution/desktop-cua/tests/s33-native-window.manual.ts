// reuse-exempt: S33 opt-in Windows acceptance fixture uses only its own synthetic WPF windows.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { win32 } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { DesktopCuaController, Win32UiaDriver, logicalToPhysical, physicalToLogical, type Bounds, type UiNode } from '../src/index.ts'

const fixture = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName PresentationFramework, PresentationCore, WindowsBase, System.Windows.Forms
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class S33Fixture {
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr context);
  [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr hwnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hwnd, int command);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hwnd, IntPtr after, int x, int y, int w, int h, uint flags);
}
"@
$null = [S33Fixture]::SetProcessDpiAwarenessContext([IntPtr]::new(-4))
$screenIndex = [int]$env:TZS_S33_SCREEN
$mode = $env:TZS_S33_MODE
$screens = [Windows.Forms.Screen]::AllScreens
if ($screenIndex -lt 0 -or $screenIndex -ge $screens.Length) { throw 'Display index unavailable' }
$screen = $screens[$screenIndex]
$form = [Windows.Window]::new()
$form.Title = $env:TZS_S33_TITLE
$form.Topmost = $true
$form.WindowStartupLocation = 'Manual'
$form.Width = 360
$form.Height = 180
$panel = [Windows.Controls.StackPanel]::new()
$panel.Margin = [Windows.Thickness]::new(20)
$form.Content = $panel
$button = [Windows.Controls.Button]::new()
$button.Content = 'S33 Fixture Button'
$button.Height = 34
$button.Add_Click({ [Console]::WriteLine('clicked') })
$null = $panel.Children.Add($button)
if ($mode -eq 'password') {
  $edit = [Windows.Controls.PasswordBox]::new()
  $edit.Password = 'synthetic-only-existing'
  $edit.Add_PasswordChanged({ [Console]::WriteLine('password-changed') })
} else {
  $edit = [Windows.Controls.TextBox]::new()
  $edit.Add_TextChanged({
    if ($edit.Text -ceq 's33-ordinary') { [Console]::WriteLine('typed') }
  })
}
$edit.Height = 32
$edit.Margin = [Windows.Thickness]::new(0,16,0,0)
[Windows.Automation.AutomationProperties]::SetName($edit, 'S33 Fixture Edit')
$null = $panel.Children.Add($edit)
$interop = [Windows.Interop.WindowInteropHelper]::new($form)
$form.Add_SourceInitialized({
  if (-not [S33Fixture]::SetWindowPos($interop.Handle, [IntPtr]::Zero, ($screen.WorkingArea.X + 30), ($screen.WorkingArea.Y + 40), 0, 0, 0x15)) {
    throw 'Could not position the synthetic fixture'
  }
})
$timer = [Windows.Threading.DispatcherTimer]::new()
$timer.Interval = [TimeSpan]::FromSeconds(90)
$timer.Add_Tick({ $form.Close() })
$form.Add_Loaded({
  $null = [S33Fixture]::ShowWindow($interop.Handle, 5)
  $null = $form.Activate()
  $null = $edit.Focus()
  [Console]::WriteLine((@{
    windowHandle = $interop.Handle.ToInt64().ToString()
    processName = [Diagnostics.Process]::GetCurrentProcess().ProcessName
    processId = $PID
    windowTitle = $form.Title
    windowDpi = [S33Fixture]::GetDpiForWindow($interop.Handle)
    screenCount = $screens.Length
    screenBounds = @{ x = $screen.Bounds.X; y = $screen.Bounds.Y; width = $screen.Bounds.Width; height = $screen.Bounds.Height }
  } | ConvertTo-Json -Compress))
  $timer.Start()
})
try { $null = $form.ShowDialog() }
finally { $timer.Stop() }
`

function find(root: UiNode, predicate: (node: UiNode) => boolean): UiNode | undefined {
  if (predicate(root)) return root
  for (const child of root.children) {
    const result = find(child, predicate)
    if (result !== undefined) return result
  }
  return undefined
}

interface FixtureTarget {
  windowHandle: string
  processName: string
  processId: number
  windowTitle: string
  windowDpi: number
  screenCount: number
  screenBounds: Bounds
}

async function exercise(screen: number, mode: 'plain' | 'password' | 'unlisted' | 'blacklist'): Promise<number> {
  const title = mode === 'blacklist' ? 'S33 Fixture Password Manager (synthetic)' : 'S33 Fixture ' + mode
  const exe = win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const child = spawn(exe, ['-NoProfile', '-NonInteractive', '-Sta', '-EncodedCommand', Buffer.from(fixture, 'utf16le').toString('base64')], {
    env: { ...process.env, TZS_S33_SCREEN: String(screen), TZS_S33_MODE: mode, TZS_S33_TITLE: title },
    windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'],
  })
  const output = createInterface({ input: child.stdout })
  const events: string[] = []
  output.on('line', line => events.push(line))
  const driver = new Win32UiaDriver()
  try {
    const waitFor = async (check: () => boolean) => {
      for (let i = 0; i < 150 && !check() && child.exitCode === null; i++) await delay(40)
      assert.ok(check(), 'Fixture did not emit the expected UI event')
    }
    await waitFor(() => events[0]?.startsWith('{') ?? false)
    const test = JSON.parse(events[0]!) as FixtureTarget
    const { windowHandle, windowTitle, processId, processName } = test
    const target = { windowHandle, windowTitle, processId, processName }
    assert.equal(processId, child.pid)
    const allow = mode === 'unlisted' ? [] : [{ windowHandle, windowTitle, processName }]
    const cua = new DesktopCuaController({ driver, allow, minIntervalMs: 0 })
    const stop = cua.registerKillSwitch(() => () => undefined)
    cua.arm()
    try {
      const signal = AbortSignal.timeout(20_000)
      if (mode === 'unlisted' || mode === 'blacklist') {
        await assert.rejects(cua.execute(target, { kind: 'inspect' }), { code: 'CUA_KILLED_OR_DENIED', reason: 'target-denied' })
        await assert.rejects(cua.execute(target, { kind: 'typeText', text: 's33-ordinary' }), { code: 'CUA_KILLED_OR_DENIED', reason: 'target-denied' })
        assert.ok(!events.includes('typed'))
        console.log(JSON.stringify({ screen, mode, read: 'E31', write: 'E31', wrote: false }))
        return test.screenCount
      }
      const native = await driver.observe(target, signal)
      const result = await cua.execute(target, { kind: 'inspect' })
      assert.equal(result.kind, 'inspect')
      const button = find(result.snapshot.root, n => n.name === 'S33 Fixture Button')
      assert.ok(button?.bounds)
      if (mode === 'password') {
        const protectedNode = find(result.snapshot.root, n => n.isPassword)
        assert.ok(protectedNode)
        assert.equal(protectedNode.name, '')
        assert.equal(protectedNode.automationId, '')
        await assert.rejects(cua.execute(target, { kind: 'inspect' }, { ref: protectedNode.ref }), { code: 'CUA_KILLED_OR_DENIED', reason: 'password-control' })
        await assert.rejects(cua.execute(target, { kind: 'typeText', text: 's33-ordinary' }, { ref: protectedNode.ref }), { code: 'CUA_KILLED_OR_DENIED', reason: 'password-control' })
        await assert.rejects(cua.execute(target, { kind: 'screenshot' }), { code: 'CUA_KILLED_OR_DENIED', reason: 'password-control' })
        assert.ok(!events.includes('password-changed'))
        console.log(JSON.stringify({ screen, mode, passwordRedacted: true, read: 'E31', write: 'E31', screenshot: 'E31', wrote: false }))
        return test.screenCount
      }
      const physical = {
        x: Math.round(button.bounds.x + button.bounds.width / 2),
        y: Math.round(button.bounds.y + button.bounds.height / 2),
      }
      const monitor = native.displays.find(({ physicalBounds: b }) =>
        b.x === test.screenBounds.x && b.y === test.screenBounds.y
        && b.width === test.screenBounds.width && b.height === test.screenBounds.height)
      assert.ok(monitor, 'The selected fixture monitor must be visible to the Tzs driver')
      assert.ok(physical.x >= monitor.physicalBounds.x && physical.x < monitor.physicalBounds.x + monitor.physicalBounds.width
        && physical.y >= monitor.physicalBounds.y && physical.y < monitor.physicalBounds.y + monitor.physicalBounds.height,
      'The button must actually be located on the selected monitor')
      const logical = physicalToLogical(physical, native.displays)
      const back = logicalToPhysical(logical, native.displays)
      assert.ok(Math.abs(back.x - physical.x) < 0.001 && Math.abs(back.y - physical.y) < 0.001)
      let aimed = await driver.observe(target, signal, physical)
      if (aimed.foregroundHandle !== windowHandle) {
        console.log('Click the title bar of the S33 Fixture plain window to give it focus.')
        const deadline = Date.now() + 20_000
        do {
          await delay(250)
          aimed = await driver.observe(target, AbortSignal.timeout(5_000), physical)
        } while (aimed.foregroundHandle !== windowHandle && Date.now() < deadline)
      }
      assert.ok(aimed.foregroundHandle === windowHandle, 'Fixture never received foreground focus; no input dispatched')
      assert.equal(aimed.hit?.windowHandle, windowHandle)
      console.log(JSON.stringify({ screen, mode, windowDpi: test.windowDpi, displays: native.displays, inspected: true }))
      await cua.execute(target, { kind: 'click', ...logical })
      await waitFor(() => events.includes('clicked'))
      const edit = find(result.snapshot.root, n => n.name === 'S33 Fixture Edit' && n.controlType === 'ControlType.Edit')
      assert.ok(edit, 'Native UIA did not expose the synthetic edit control')
      await cua.execute(target, { kind: 'typeText', text: 's33-ordinary' }, { ref: edit.ref })
      await waitFor(() => events.includes('typed'))
      console.log(JSON.stringify({
        screen, mode, windowDpi: test.windowDpi, displays: native.displays, buttonBounds: button.bounds,
        physical, logical, back, inspected: true, clicked: true, typed: true,
      }))
      return test.screenCount
    } finally {
      stop()
    }
  } finally {
    output.close()
    child.kill()
  }
}

async function main(): Promise<void> {
  assert.equal(process.platform, 'win32', 'Needs a Windows interactive desktop')
  assert.equal(process.env.TZS_S33_NATIVE, '1', 'Set TZS_S33_NATIVE=1: this test briefly brings its own windows to the foreground')
  const failures: unknown[] = []
  const attempt = async (screen: number, mode: Parameters<typeof exercise>[1]) => {
    try { return await exercise(screen, mode) }
    catch (error) {
      failures.push(error)
      console.error(JSON.stringify({ screen, mode, error: String(error) }))
      return undefined
    }
  }
  const count = await attempt(0, 'plain')
  for (let screen = 1; screen < (count ?? 0); screen++) await attempt(screen, 'plain')
  for (const mode of ['password', 'unlisted', 'blacklist'] as const) await attempt(0, mode)
  if (failures.length > 0) throw new AggregateError(failures, 'S33 native assertions failed')
  console.log(JSON.stringify({ actualScreensExercised: count, physicalEscExercised: false }))
}

main().catch((error: unknown) => {
  console.error(error)
  process.exitCode = 1
})
