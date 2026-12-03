// reuse-exempt: 分屏坐标校准和落点校验独立实现，作用于物理和逻辑原点。
import { DesktopCuaError } from './errors.ts'

export interface Point { readonly x: number; readonly y: number }
export interface Bounds extends Point { readonly width: number; readonly height: number }
export interface PhysicalDisplay { readonly physicalBounds: Bounds; readonly scaleFactor: number }
export interface Display extends PhysicalDisplay { readonly logicalBounds: Bounds }

export function validPoint(p: Point): boolean {
  return Number.isFinite(p.x) && Number.isFinite(p.y)
}

export function validBounds(b: Bounds): boolean {
  return validPoint(b) && Number.isFinite(b.width) && Number.isFinite(b.height)
    && b.width > 0 && b.height > 0 && Number.isFinite(b.x + b.width) && Number.isFinite(b.y + b.height)
}

export function contains(b: Bounds, p: Point): boolean {
  return validBounds(b) && validPoint(p)
    && p.x >= b.x && p.x < b.x + b.width && p.y >= b.y && p.y < b.y + b.height
}

function validScale(scale: number): boolean {
  return Number.isFinite(scale) && scale > 0
}

function convert(point: Point, displays: readonly Display[], physical: boolean): Point {
  if (!validPoint(point) || displays.length === 0 || displays.some(display =>
    !validBounds(display.physicalBounds) || !validBounds(display.logicalBounds) || !validScale(display.scaleFactor))) {
    throw new DesktopCuaError('target-denied')
  }
  const matches = displays.filter(d => contains(physical ? d.physicalBounds : d.logicalBounds, point))
  const display = matches[0]
  if (display === undefined || matches.length !== 1) throw new DesktopCuaError('target-denied')
  const from = physical ? display.physicalBounds : display.logicalBounds
  const to = physical ? display.logicalBounds : display.physicalBounds
  const factor = physical ? 1 / display.scaleFactor : display.scaleFactor
  const converted = { x: to.x + (point.x - from.x) * factor, y: to.y + (point.y - from.y) * factor }
  if (!contains(to, converted)) throw new DesktopCuaError('target-denied')
  return converted
}

export function logicalToPhysical(point: Point, displays: readonly Display[]): Point {
  return convert(point, displays, false)
}

export function physicalToLogical(point: Point, displays: readonly Display[]): Point {
  return convert(point, displays, true)
}

function overlap(a: number, aSize: number, b: number, bSize: number): boolean {
  return Math.max(a, b) < Math.min(a + aSize, b + bSize)
}

function adjacent(parent: Display, child: PhysicalDisplay): Point | undefined {
  const a = parent.physicalBounds
  const b = child.physicalBounds
  const logical = parent.logicalBounds
  if (overlap(a.y, a.height, b.y, b.height)) {
    const y = logical.y + (b.y - a.y) / parent.scaleFactor
    if (b.x === a.x + a.width) return { x: logical.x + logical.width, y }
    if (b.x + b.width === a.x) return { x: logical.x - b.width / child.scaleFactor, y }
  }
  if (overlap(a.x, a.width, b.x, b.width)) {
    const x = logical.x + (b.x - a.x) / parent.scaleFactor
    if (b.y === a.y + a.height) return { x, y: logical.y + logical.height }
    if (b.y + b.height === a.y) return { x, y: logical.y - b.height / child.scaleFactor }
  }
  return undefined
}

/** Win32 supplies physical monitors. Pin adjoining edges to the primary display in DIPs. */
export function calibrateDisplays(monitors: readonly PhysicalDisplay[]): readonly Display[] {
  if (monitors.some(d => !validBounds(d.physicalBounds) || !validScale(d.scaleFactor))) {
    throw new DesktopCuaError('target-denied')
  }
  const remaining = [...monitors]
  const result: Display[] = []
  while (remaining.length > 0) {
    let origin: Point | undefined
    const adjoining = remaining.findIndex(monitor => result.some(parent => {
      origin = adjacent(parent, monitor)
      return origin !== undefined
    }))
    const primary = remaining.findIndex(monitor => contains(monitor.physicalBounds, { x: 0, y: 0 }))
    const [monitor] = remaining.splice(adjoining < 0 ? Math.max(0, primary) : adjoining, 1)
    if (monitor === undefined) break
    const { physicalBounds: physical, scaleFactor } = monitor
    result.push({
      ...monitor,
      logicalBounds: {
        x: origin?.x ?? physical.x / scaleFactor, y: origin?.y ?? physical.y / scaleFactor,
        width: physical.width / scaleFactor, height: physical.height / scaleFactor,
      },
    })
  }
  return result
}
