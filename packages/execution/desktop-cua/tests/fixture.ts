// reuse-exempt: 人工构造双屏和窗口，不读取开发机的桌面或真实表单。
import type { DesktopWindow, Display, DriverNode, MockDesktopWindow } from '../src/index.ts'

export const displays: readonly Display[] = [
  { physicalBounds: { x: 0, y: 0, width: 1920, height: 1080 }, logicalBounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 1 },
  { physicalBounds: { x: -1500, y: 0, width: 1500, height: 1200 }, logicalBounds: { x: -1000, y: 0, width: 1000, height: 800 }, scaleFactor: 1.5 },
]

export const target: DesktopWindow = {
  windowHandle: '42', processId: 101, processName: 'Editor.exe', windowTitle: 'Test document',
  windowBounds: { x: -1250, y: 100, width: 500, height: 500 },
}

export function node(id: string, options: Partial<DriverNode> = {}): DriverNode {
  return {
    id, automationId: id, controlType: 'ControlType.Button', name: id,
    bounds: { x: -1190, y: 130, width: 40, height: 40 },
    isPassword: false, isEnabled: true, children: [], ...options,
  }
}

export function windowOf(window: DesktopWindow = target, nodes: readonly DriverNode[] = [node('button')], focusedId = 'button'): MockDesktopWindow {
  return {
    window, focusedId,
    tree: node('root', { bounds: window.windowBounds, controlType: 'ControlType.Window', children: nodes }),
  }
}
