// reuse-exempt: S33 opt-in Windows acceptance fixture uses only its own synthetic WPF windows.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { win32 } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { DesktopCuaController, Win32UiaDriver, logicalToPhysical, physicalToLogical, type Bounds, type Point, type UiNode } from '../src/index.ts'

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
$script:screenIndex = 0
$script:phase = 0
$mode = $env:TZS_S33_MODE
$screens = [Windows.Forms.Screen]::AllScreens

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
$button.Add_Click({ [Console]::WriteLine(('clicked-' + $phase)) })
$null = $panel.Children.Add($button)
if ($mode -eq 'password') {
  $edit = [Windows.Controls.PasswordBox]::new()
  $edit.Password = 'synthetic-only-existing'
  $edit.Add_PasswordChanged({ [Console]::WriteLine('password-changed') })
} else {
  $edit = [Windows.Controls.TextBox]::new()
  $edit.Add_TextChanged({
    if ($edit.Text -ceq ('s33-ordinary-' + $phase)) {
      [Console]::WriteLine(('typed-' + $phase))
      if ($phase -lt [Math]::Max(1, $screens.Length - 1)) { $move.Start() }
    }
  })
}
$edit.Height = 32
$edit.Margin = [Windows.Thickness]::new(0,16,0,0)
[Windows.Automation.AutomationProperties]::SetName($edit, 'S33 Fixture Edit')
$null = $panel.Children.Add($edit)
$interop = [Windows.Interop.WindowInteropHelper]::new($form)
function Position-Fixture {
  $screen = $screens[$screenIndex]
  $dx = if ($phase -gt 0 -and $screens.Length -eq 1) { 150 } else { 30 }
  if (-not [S33Fixture]::SetWindowPos($interop.Handle, [IntPtr]::Zero, ($screen.WorkingArea.X + $dx), ($screen.WorkingArea.Y + 40), 0, 0, 0x15)) {
    throw 'Could not position the synthetic fixture'
  }
}
$form.Add_SourceInitialized({ Position-Fixture })
$timer = [Windows.Threading.DispatcherTimer]::new()
$timer.Interval = [TimeSpan]::FromSeconds(180)
$timer.Add_Tick({ $form.Close() })
$form.Add_Loaded({
  $null = [S33Fixture]::ShowWindow($interop.Handle, 5)
  $null = $form.Activate()
  $null = $edit.Focus()
  $settle.Start()
  $timer.Start()
})
$settle = [Windows.Threading.DispatcherTimer]::new()
$settle.Interval = [TimeSpan]::FromMilliseconds(300)
$settle.Add_Tick({
  $settle.Stop()
  $screen = $screens[$screenIndex]
  $center = $button.PointToScreen([Windows.Point]::new($button.ActualWidth / 2, $button.ActualHeight / 2))
  [Console]::WriteLine((@{
    phase = $phase
    screen = $screenIndex
    wpfCenter = @{ x = $center.X; y = $center.Y }
    windowHandle = $interop.Handle.ToInt64().ToString()
    processName = [Diagnostics.Process]::GetCurrentProcess().ProcessName
    processId = $PID
    windowTitle = $form.Title
    windowDpi = [S33Fixture]::GetDpiForWindow($interop.Handle)
    screenCount = $screens.Length
    screenBounds = @{ x = $screen.Bounds.X; y = $screen.Bounds.Y; width = $screen.Bounds.Width; height = $screen.Bounds.Height }
  } | ConvertTo-Json -Compress))
})
$move = [Windows.Threading.DispatcherTimer]::new()
$move.Interval = [TimeSpan]::FromSeconds(2)
$move.Add_Tick({
  $move.Stop()
  $script:phase++
  if ($screens.Length -gt 1) { $script:screenIndex++ }
  $edit.Clear()
  Position-Fixture
  $settle.Start()
})
try { $null = $form.ShowDialog() }
finally { $timer.Stop(); $settle.Stop(); $move.Stop() }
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
  phase: number
  screen: number
  wpfCenter: Point
  screenCount: number
  screenBounds: Bounds
}

async function exercise(mode: 'plain' | 'password' | 'unlisted' | 'blacklist'): Promise<void> {
  const title = mode === 'blacklist' ? 'S33 Fixture Password Manager (synthetic)' : 'S33 Fixture ' + mode
  const exe = win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const child = spawn(exe, ['-NoProfile', '-NonInteractive', '-Sta', '-EncodedCommand', Buffer.from(fixture, 'utf16le').toString('base64')], {
    env: { ...process.env, TZS_S33_MODE: mode, TZS_S33_TITLE: title },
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
    const { screen } = test
    const { windowHandle, windowTitle, processId, processName } = test
    const target = { windowHandle, windowTitle, processId, processName }
    assert.equal(processId, child.pid)
    const allow = mode === 'unlisted' ? [] : [{ windowHandle, windowTitle, processName }]
    const cua = new DesktopCuaController({ driver, allow, minIntervalMs: 0 })
    const stop = cua.registerKillSwitch(() => () => undefined)
    cua.arm()
    try {
      if (mode === 'unlisted' || mode === 'blacklist') {
        await assert.rejects(cua.execute(target, { kind: 'inspect' }), { code: 'CUA_KILLED_OR_DENIED', reason: 'target-denied' })
        await assert.rejects(cua.execute(target, { kind: 'typeText', text: 's33-ordinary' }), { code: 'CUA_KILLED_OR_DENIED', reason: 'target-denied' })
        assert.ok(!events.includes('typed'))
        console.log(JSON.stringify({ screen, mode, read: 'E31', write: 'E31', wrote: false }))
        return
      }
      if (mode === 'password') {
        const result = await cua.execute(target, { kind: 'inspect' })
        assert.equal(result.kind, 'inspect')
        const protectedNode = find(result.snapshot.root, n => n.isPassword)
        assert.ok(protectedNode)
        assert.equal(protectedNode.name, '')
        assert.equal(protectedNode.automationId, '')
        await assert.rejects(cua.execute(target, { kind: 'inspect' }, { ref: protectedNode.ref }), { code: 'CUA_KILLED_OR_DENIED', reason: 'password-control' })
        await assert.rejects(cua.execute(target, { kind: 'typeText', text: 's33-ordinary' }, { ref: protectedNode.ref }), { code: 'CUA_KILLED_OR_DENIED', reason: 'password-control' })
        await assert.rejects(cua.execute(target, { kind: 'screenshot' }), { code: 'CUA_KILLED_OR_DENIED', reason: 'password-control' })
        assert.ok(!events.includes('password-changed'))
        console.log(JSON.stringify({ screen, mode, passwordRedacted: true, read: 'E31', write: 'E31', screenshot: 'E31', wrote: false }))
        return
      }
      const dpis: number[] = []
      let previous: Point | undefined
      for (let phase = 0; phase < Math.max(2, test.screenCount); phase++) {
        const markers = () => events.filter(line => line.startsWith('{'))
        await waitFor(() => markers().length > phase)
        const moved = JSON.parse(markers()[phase]!) as FixtureTarget
        assert.equal(moved.windowHandle, windowHandle)
        assert.equal(moved.processId, processId)
        assert.equal(moved.phase, phase)
        assert.equal(moved.screen, test.screenCount > 1 ? phase : 0)
        const signal = AbortSignal.timeout(20_000)
        const native = await driver.observe(target, signal)
        const result = await cua.execute(target, { kind: 'inspect' })
        assert.equal(result.kind, 'inspect')
        const button = find(result.snapshot.root, n => n.name === 'S33 Fixture Button')
        assert.ok(button?.bounds)
        const physical = {
          x: Math.round(button.bounds.x + button.bounds.width / 2),
          y: Math.round(button.bounds.y + button.bounds.height / 2),
        }
        const monitor = native.displays.find(({ physicalBounds: b }) =>
          b.x === moved.screenBounds.x && b.y === moved.screenBounds.y
          && b.width === moved.screenBounds.width && b.height === moved.screenBounds.height)
        assert.ok(monitor, 'The selected fixture monitor must be visible to the Tzs driver')
        assert.ok(physical.x >= monitor.physicalBounds.x && physical.x < monitor.physicalBounds.x + monitor.physicalBounds.width
          && physical.y >= monitor.physicalBounds.y && physical.y < monitor.physicalBounds.y + monitor.physicalBounds.height,
        'The button must actually be located on the selected monitor')
        assert.ok(Math.abs(moved.wpfCenter.x - physical.x) <= 2 && Math.abs(moved.wpfCenter.y - physical.y) <= 2,
          'UIA button center must match the independent WPF PointToScreen measurement')
        if (previous !== undefined) assert.notDeepEqual(physical, previous, 'Fixture button must actually move')
        previous = physical
        assert.equal(Math.round(monitor.scaleFactor * 96), moved.windowDpi, 'Driver scale and Win32 window DPI must agree')
        dpis.push(moved.windowDpi)
        const logical = physicalToLogical(physical, native.displays)
        const back = logicalToPhysical(logical, native.displays)
        assert.ok(Math.abs(back.x - physical.x) < 0.001 && Math.abs(back.y - physical.y) < 0.001)
        console.log(JSON.stringify({ phase, screen: moved.screen, windowDpi: moved.windowDpi, displays: native.displays, physical, logical }))
        let aimed = await driver.observe(target, signal, physical)
        if (aimed.foregroundHandle !== windowHandle) {
          console.log('Click the title bar of the S33 Fixture plain window to give it focus.')
          const deadline = Date.now() + 60_000
          do {
            await delay(250)
            aimed = await driver.observe(target, AbortSignal.timeout(5_000), physical)
          } while (aimed.foregroundHandle !== windowHandle && Date.now() < deadline)
        }
        assert.ok(aimed.foregroundHandle === windowHandle, 'Fixture never received foreground focus; no input dispatched')
        assert.equal(aimed.hit?.windowHandle, windowHandle)
        await cua.execute(target, { kind: 'click', ...logical })
        await waitFor(() => events.includes('clicked-' + phase))
        const edit = find(result.snapshot.root, n => n.name === 'S33 Fixture Edit' && n.controlType === 'ControlType.Edit')
        assert.ok(edit, 'Native UIA did not expose the synthetic edit control')
        await cua.execute(target, { kind: 'typeText', text: 's33-ordinary-' + phase }, { ref: edit.ref })
        await waitFor(() => events.includes('typed-' + phase))
        console.log(JSON.stringify({
          screen: moved.screen, phase, mode, windowDpi: moved.windowDpi, displays: native.displays, buttonBounds: button.bounds,
          physical, wpfCenter: moved.wpfCenter, logical, back, inspected: true, clicked: true, typed: true,
        }))
      }
      console.log(JSON.stringify({
        actualScreensExercised: test.screenCount,
        sameWindowCrossScreen: test.screenCount > 1,
        mixed100And150: dpis.includes(96) && dpis.includes(144),
        sameScreenRepositioned: test.screenCount === 1,
        physicalEscExercised: false,
      }))
      return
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
  const attempt = async (mode: Parameters<typeof exercise>[0]) => {
    try { await exercise(mode) }
    catch (error) {
      failures.push(error)
      console.error(JSON.stringify({ mode, error: String(error) }))
      return undefined
    }
  }
  for (const mode of ['plain', 'password', 'unlisted', 'blacklist'] as const) await attempt(mode)
  if (failures.length > 0) throw new AggregateError(failures, 'S33 native assertions failed')
}

main().catch((error: unknown) => {
  console.error(error)
  process.exitCode = 1
})
