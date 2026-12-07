// reuse-exempt: Win32 和 UIAutomationClient 调用以固定脚本实现，运行时输入只从 JSON stdin 读取。
export const win32Script = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$reply = @{ ok = $false; reason = 'driver-unavailable' }

try {
  $request = [Console]::In.ReadToEnd() | ConvertFrom-Json
  Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, WindowsBase, System.Drawing
  Add-Type -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

public static class TzsDesktop {
    [StructLayout(LayoutKind.Sequential)]
    public struct Rect { public int Left, Top, Right, Bottom; }
    [StructLayout(LayoutKind.Sequential)]
    public struct Point { public int X, Y; public Point(int x, int y) { X=x; Y=y; } }
    [StructLayout(LayoutKind.Sequential)]
    struct Mouse { public int X, Y; public uint Data, Flags, Time; public UIntPtr Extra; }
    [StructLayout(LayoutKind.Sequential)]
    struct Key { public ushort Code, Scan; public uint Flags, Time; public UIntPtr Extra; }
    [StructLayout(LayoutKind.Explicit)]
    struct Data { [FieldOffset(0)] public Mouse Mouse; [FieldOffset(0)] public Key Key; }
    [StructLayout(LayoutKind.Sequential)]
    struct Input { public uint Kind; public Data Data; }
    public class Monitor { public Rect Rect; public int Scale; }
    delegate bool WindowCallback(IntPtr window, IntPtr data);
    delegate bool MonitorCallback(IntPtr monitor, IntPtr dc, ref Rect rect, IntPtr data);

    [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
    [DllImport("user32.dll")] static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
    [DllImport("user32.dll")] static extern bool CloseDesktop(IntPtr desktop);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern bool GetUserObjectInformation(IntPtr handle, int index, StringBuilder info, int length, out int needed);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern bool EnumWindows(WindowCallback callback, IntPtr data);
    [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr hwnd, uint flags);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hwnd);
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hwnd, out Rect rect);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr hwnd, StringBuilder text, int count);
    [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(Point point);
    [DllImport("user32.dll")] static extern bool EnumDisplayMonitors(IntPtr dc, IntPtr clip, MonitorCallback callback, IntPtr data);
    [DllImport("shcore.dll")] static extern int GetScaleFactorForMonitor(IntPtr monitor, out int scale);
    [DllImport("user32.dll")] static extern int GetSystemMetrics(int index);
    [DllImport("user32.dll")] static extern uint SendInput(uint count, Input[] input, int size);
    [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr hwnd, IntPtr dc, uint flags);

    public static bool IsDefaultInputDesktop() {
        IntPtr desktop = OpenInputDesktop(0, false, 1);
        if (desktop == IntPtr.Zero) return false;
        try {
            var name = new StringBuilder(260);
            int needed;
            return GetUserObjectInformation(desktop, 2, name, name.Capacity * 2, out needed)
                && String.Equals(name.ToString(), "Default", StringComparison.OrdinalIgnoreCase);
        } finally { CloseDesktop(desktop); }
    }

    public static string Title(IntPtr hwnd) {
        var title = new StringBuilder(1026);
        GetWindowText(hwnd, title, title.Capacity);
        return title.ToString();
    }

    public static IntPtr[] VisibleWindows() {
        const int visibleLimit = 256;
        const int visitLimit = 4096;
        int visited = 0;
        var windows = new List<IntPtr>();
        WindowCallback add = delegate(IntPtr h, IntPtr data) {
            if (IsWindowVisible(h) && !IsIconic(h) && GetAncestor(h, 2) == h) windows.Add(h);
            return windows.Count < visibleLimit && ++visited < visitLimit;
        };
        if (!EnumWindows(add, IntPtr.Zero) && windows.Count < visibleLimit && visited < visitLimit) throw new InvalidOperationException();
        return windows.ToArray();
    }

    public static Monitor[] Monitors() {
        var result = new List<Monitor>();
        MonitorCallback add = delegate(IntPtr h, IntPtr dc, ref Rect rect, IntPtr data) {
            int scale;
            if (GetScaleFactorForMonitor(h, out scale) != 0 || scale <= 0) return false;
            result.Add(new Monitor { Rect=rect, Scale=scale });
            return true;
        };
        if (!EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, add, IntPtr.Zero)) return new Monitor[0];
        return result.ToArray();
    }

    static Input MouseEvent(int x, int y, uint flags) {
        var input = new Input();
        input.Data.Mouse = new Mouse { X=x, Y=y, Flags=flags };
        return input;
    }

    static Input KeyEvent(ushort code, ushort scan, uint flags) {
        var input = new Input { Kind=1 };
        input.Data.Key = new Key { Code=code, Scan=scan, Flags=flags };
        return input;
    }

    public static bool Click(int x, int y) {
        int left=GetSystemMetrics(76), top=GetSystemMetrics(77);
        int width=GetSystemMetrics(78), height=GetSystemMetrics(79);
        if (width <= 0 || height <= 0 || x < left || y < top || x >= left+width || y >= top+height) return false;
        int dx = (int)(((long)(x-left)*65536 + 32768)/width);
        int dy = (int)(((long)(y-top)*65536 + 32768)/height);
        return SendInput(3, new[] { MouseEvent(dx,dy,0xc001), MouseEvent(0,0,2), MouseEvent(0,0,4) }, Marshal.SizeOf(typeof(Input))) == 3;
    }

    public static bool Press(ushort code) {
        uint flags = (code >= 0x21 && code <= 0x28) || code == 0x2e ? 1u : 0u;
        return SendInput(2, new[] { KeyEvent(code,0,flags), KeyEvent(code,0,flags|2) }, Marshal.SizeOf(typeof(Input))) == 2;
    }

    public static bool TypeChunk(string text) {
        var keys = new Input[text.Length*2];
        for (int i=0; i<text.Length; i++) {
            keys[i*2]=KeyEvent(0,text[i],4);
            keys[i*2+1]=KeyEvent(0,text[i],6);
        }
        return SendInput((uint)keys.Length, keys, Marshal.SizeOf(typeof(Input))) == keys.Length;
    }
}
"@
  if ([TzsDesktop]::SetThreadDpiAwarenessContext([IntPtr]::new(-4)) -eq [IntPtr]::Zero) { throw 'driver-unavailable' }

  function Assert-Desktop {
    if (-not [TzsDesktop]::IsDefaultInputDesktop()) { throw 'secure-desktop' }
    $front = [TzsDesktop]::GetForegroundWindow()
    if ($front -ne [IntPtr]::Zero) {
      [uint32]$ownerPid = 0
      $null = [TzsDesktop]::GetWindowThreadProcessId($front, [ref]$ownerPid)
      if ($ownerPid -gt 0) {
        $frontProcess = [Diagnostics.Process]::GetProcessById([int]$ownerPid)
        try {
          if ($frontProcess.ProcessName -match '^(consent|logonui|lockapp|winlogon|credentialuibroker|authui)$') { throw 'secure-desktop' }
        } finally { $frontProcess.Dispose() }
      }
    }
  }

  function Bounds($rect) {
    return @{ x = $rect.Left; y = $rect.Top; width = $rect.Right - $rect.Left; height = $rect.Bottom - $rect.Top }
  }

  function Window-Identity($hwnd) {
    if ($hwnd -ne [TzsDesktop]::GetAncestor($hwnd, 2) -or -not [TzsDesktop]::IsWindowVisible($hwnd) -or [TzsDesktop]::IsIconic($hwnd)) { throw 'target-denied' }
    [uint32]$ownerPid = 0
    $null = [TzsDesktop]::GetWindowThreadProcessId($hwnd, [ref]$ownerPid)
    if ($ownerPid -eq 0) { throw 'target-denied' }
    $process = [Diagnostics.Process]::GetProcessById([int]$ownerPid)
    $imagePath = $null
    try {
      $name = $process.ProcessName
      try { $imagePath = $process.MainModule.FileName } catch { }
    } finally { $process.Dispose() }
    $title = [TzsDesktop]::Title($hwnd)
    $rect = New-Object TzsDesktop+Rect
    if (-not [TzsDesktop]::GetWindowRect($hwnd,[ref]$rect)) { throw 'target-denied' }
    $windowInfo = @{ windowHandle = $hwnd.ToInt64().ToString(); processId = $ownerPid; processName = $name; windowTitle = $title; windowBounds = (Bounds $rect) }
    if ($imagePath) { $windowInfo.executablePath = $imagePath }
    return $windowInfo
  }

  function Current-Window {
    Assert-Desktop
    $identity = Window-Identity $hwnd
    if (($request.target.processId -and $identity.processId -ne $request.target.processId) -or
        ($request.target.executablePath -and $identity.executablePath -ine ([string]$request.target.executablePath)) -or
        $identity.processName -ine ([string]$request.target.processName).Trim() -or
        $identity.windowTitle.Trim() -ine ([string]$request.target.windowTitle).Trim()) { throw 'target-denied' }
    return $identity
  }

  function Visible-WindowIdentities {
    Assert-Desktop
    $windows = @(
      foreach ($candidate in [TzsDesktop]::VisibleWindows()) {
        try {
          $identity = Window-Identity $candidate
          [uint32]$observedPid = 0
          $null = [TzsDesktop]::GetWindowThreadProcessId($candidate, [ref]$observedPid)
          if ($observedPid -eq $identity.processId -and [TzsDesktop]::IsWindowVisible($candidate) -and
              -not [TzsDesktop]::IsIconic($candidate) -and [TzsDesktop]::Title($candidate) -ceq $identity.windowTitle) {
            $identity
          }
        } catch { }
      }
    )
    Assert-Desktop
    return ,$windows
  }

  $walker = [Windows.Automation.TreeWalker]::RawViewWalker
  function Control($element) {
    return @{
      id = ($element.GetRuntimeId() -join '.')
      automationId = [string]$element.Current.AutomationId
      controlType = [string]$element.Current.ControlType.ProgrammaticName
      isPassword = [bool]$element.Current.IsPassword
      isEnabled = [bool]$element.Current.IsEnabled
    }
  }

  function Locate($element) {
    if ($null -eq $element) { return $null }
    $node = $element
    for ($i = 0; $i -lt 64 -and $null -ne $node; $i++) {
      $native = $node.Current.NativeWindowHandle
      if ($native -ne 0) {
        $card = Control $element
        $owner = [TzsDesktop]::GetAncestor([IntPtr]::new([int64]$native), 2)
        if ($owner -eq $hwnd -and $root.Current.ProcessId -ne $element.Current.ProcessId) { return $null }
        $card.windowHandle = $owner.ToInt64().ToString()
        return $card
      }
      $node = $walker.GetParent($node)
    }
    return $null
  }

  function Tree($element, [int]$depth, [ref]$remaining, [ref]$truncated) {
    $remaining.Value--
    $node = Control $element
    $node.name = ''
    if (-not $node.isPassword) {
      $name = [string]$element.Current.Name
      $node.name = $name.Substring(0,[Math]::Min($name.Length,256))
    }
    $rect = $element.Current.BoundingRectangle
    $node.bounds = $null
    if (-not $rect.IsEmpty -and $rect.Width -gt 0 -and $rect.Height -gt 0 -and -not [double]::IsInfinity($rect.Width) -and -not [double]::IsInfinity($rect.Height) -and -not [double]::IsInfinity($rect.X) -and -not [double]::IsInfinity($rect.Y)) {
      $node.bounds = @{ x = $rect.X; y = $rect.Y; width = $rect.Width; height = $rect.Height }
    }
    $children = New-Object 'System.Collections.Generic.List[object]'
    if (-not $node.isPassword) {
      $child = $walker.GetFirstChild($element)
      while ($null -ne $child) {
        if ($depth -ge 8 -or $remaining.Value -le 0) { $truncated.Value = $true; break }
        $children.Add((Tree $child ($depth + 1) $remaining $truncated))
        $child = $walker.GetNextSibling($child)
      }
    }
    $node.children = $children.ToArray()
    return $node
  }

  function Protected-InTree($node) {
    if ($node.isPassword) { return $true }
    foreach ($child in $node.children) { if (Protected-InTree $child) { return $true } }
    return $false
  }

  function Find-Control($element, $expected, [int]$depth, [ref]$remaining) {
    if ($depth -gt 8 -or $remaining.Value -le 0) { return $null }
    $remaining.Value--
    $card = Control $element
    if ($card.id -ceq [string]$expected.id -and $card.automationId -ceq [string]$expected.automationId -and $card.controlType -ceq [string]$expected.controlType) { return $element }
    if ($card.isPassword -or $depth -eq 8) { return $null }
    $child = $walker.GetFirstChild($element)
    while ($null -ne $child -and $remaining.Value -gt 0) {
      $found = Find-Control $child $expected ($depth + 1) $remaining
      if ($null -ne $found) { return $found }
      $child = $walker.GetNextSibling($child)
    }
    return $null
  }

  function Assert-Control($control, $expected) {
    if ($null -eq $control -or $control.windowHandle -ne $request.target.windowHandle -or -not $control.isEnabled) { throw 'target-denied' }
    if ($control.isPassword) { throw 'password-control' }
    if ($null -ne $expected -and ($control.id -cne $expected.id -or $control.automationId -cne $expected.automationId -or $control.controlType -cne $expected.controlType)) { throw 'target-denied' }
  }

  function Focused {
    return (Locate ([Windows.Automation.AutomationElement]::FocusedElement))
  }

  function Foreground {
    $null = Current-Window
    if ([TzsDesktop]::GetForegroundWindow() -ne $hwnd) { throw 'target-denied' }
  }

  function Hit($point) {
    $nativePoint = [TzsDesktop+Point]::new([int]$point.x,[int]$point.y)
    if ([TzsDesktop]::GetAncestor([TzsDesktop]::WindowFromPoint($nativePoint),2) -ne $hwnd) { return $null }
    return (Locate ([Windows.Automation.AutomationElement]::FromPoint([Windows.Point]::new($nativePoint.X,$nativePoint.Y))))
  }

  if ($request.operation -ceq 'list') {
    $reply = @{ ok = $true; data = (Visible-WindowIdentities) }
    [Console]::WriteLine(($reply | ConvertTo-Json -Compress -Depth 48))
    return
  }

  $hwnd = [IntPtr]::new([long]$request.target.windowHandle)
  if ($hwnd -eq [IntPtr]::Zero) { throw 'target-denied' }
  $window = Current-Window
  $root = [Windows.Automation.AutomationElement]::FromHandle($hwnd)
  if ($null -eq $root -or $root.Current.ProcessId -ne $window.processId) { throw 'target-denied' }
  $remaining = 300
  $truncated = $false

  switch ($request.operation) {
    'observe' {
      $tree = Tree $root 1 ([ref]$remaining) ([ref]$truncated)
      $displays = @([TzsDesktop]::Monitors() | ForEach-Object { @{ physicalBounds = (Bounds $_.Rect); scaleFactor = $_.Scale / 100 } })
      if ($displays.Count -eq 0) { throw 'driver-unavailable' }
      $focused = Focused
      $hit = $null
      if ($null -ne $request.point) { $hit = Hit $request.point }
      $window = Current-Window
      $reply = @{ ok = $true; data = @{
        window = $window; displays = $displays; tree = $tree; truncated = $truncated; secureDesktop = $false
        foregroundHandle = [TzsDesktop]::GetForegroundWindow().ToInt64().ToString(); focused = $focused; hit = $hit
      } }
    }
    'screenshot' {
      Foreground
      $tree = Tree $root 1 ([ref]$remaining) ([ref]$truncated)
      if ((Protected-InTree $tree) -or (Focused).isPassword) { throw 'password-control' }
      $bounds = $window.windowBounds
      if ($truncated -or $bounds.width -le 0 -or $bounds.height -le 0 -or $bounds.width*$bounds.height -gt 16000000) { throw 'target-denied' }
      Foreground
      $bitmap = [Drawing.Bitmap]::new($bounds.width,$bounds.height)
      try {
        $graphics = [Drawing.Graphics]::FromImage($bitmap)
        try {
          $dc = $graphics.GetHdc()
          try {
            if (-not [TzsDesktop]::PrintWindow($hwnd,$dc,2)) { throw 'driver-unavailable' }
          } finally { $graphics.ReleaseHdc($dc) }
        } finally { $graphics.Dispose() }
        Foreground
        $liveBounds = (Current-Window).windowBounds
        if ($bounds.x -ne $liveBounds.x -or $bounds.y -ne $liveBounds.y -or $bounds.width -ne $liveBounds.width -or $bounds.height -ne $liveBounds.height) { throw 'target-denied' }
        $remaining = 300
        $after = Tree $root 1 ([ref]$remaining) ([ref]$truncated)
        if ((Protected-InTree $after) -or (Focused).isPassword) { throw 'password-control' }
        if ($truncated) { throw 'target-denied' }
        $stream = [IO.MemoryStream]::new()
        try {
          $bitmap.Save($stream,[Drawing.Imaging.ImageFormat]::Png)
          $reply = @{ ok = $true; data = @{ pngBase64 = [Convert]::ToBase64String($stream.ToArray()); bounds = $bounds } }
        } finally { $stream.Dispose() }
      } finally { $bitmap.Dispose() }
    }
    'perform' {
      Foreground
      $action = $request.action
      $focused = Focused
      if ($focused.isPassword) { throw 'password-control' }
      if ($null -ne $action.element) {
        $element = Find-Control $root $action.element 1 ([ref]$remaining)
        if ($null -eq $element) { throw 'target-denied' }
        Assert-Control (Locate $element) $action.element
      }
      switch ($action.kind) {
        'click' {
          $point = $action.point
          $live = Current-Window
          $bounds = $live.windowBounds
          if ($point.x -lt $bounds.x -or $point.x -ge $bounds.x+$bounds.width -or $point.y -lt $bounds.y -or $point.y -ge $bounds.y+$bounds.height) { throw 'target-denied' }
          Foreground
          if ((Focused).isPassword) { throw 'password-control' }
          Assert-Control (Hit $point) $action.element
          if ([TzsDesktop]::GetForegroundWindow() -ne $hwnd) { throw 'target-denied' }
          if (-not [TzsDesktop]::Click($point.x,$point.y)) { throw 'target-denied' }
        }
        'typeText' {
          Assert-Control $focused $null
          if ($null -ne $action.element) {
            Foreground
            $element.SetFocus()
          }
          $focusAtStart = Focused
          Assert-Control $focusAtStart $action.element
          $text = [string]$action.text
          for ($offset=0; $offset -lt $text.Length; $offset += $size) {
            $size = [Math]::Min(8,$text.Length-$offset)
            if ($offset+$size -lt $text.Length -and [char]::IsHighSurrogate($text[$offset+$size-1])) { $size++ }
            Foreground
            Assert-Control (Focused) $focusAtStart
            if ([TzsDesktop]::GetForegroundWindow() -ne $hwnd) { throw 'target-denied' }
            if (-not [TzsDesktop]::TypeChunk($text.Substring($offset,$size))) { throw 'target-denied' }
          }
        }
        'pressKey' {
          Foreground
          Assert-Control (Focused) $action.element
          if ([TzsDesktop]::GetForegroundWindow() -ne $hwnd) { throw 'target-denied' }
          if (-not [TzsDesktop]::Press([uint16]$action.virtualKey)) { throw 'target-denied' }
        }
        default { throw 'target-denied' }
      }
      $reply = @{ ok = $true }
    }
    default { throw 'driver-unavailable' }
  }
} catch {
  if ($_.Exception.Message -cin @('target-denied','secure-desktop','password-control','driver-unavailable')) {
    $reply.reason = $_.Exception.Message
  }
}

[Console]::WriteLine(($reply | ConvertTo-Json -Compress -Depth 48))
`
