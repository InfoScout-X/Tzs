// 复用形态: F5 | 来源: vercel-labs/agent-desktop/CONCEPTS.md:1
import { randomBytes } from 'node:crypto'
import type { Bounds } from './dpi.ts'
import { validBounds } from './dpi.ts'
import type { DesktopObservation, DriverControl, DriverNode } from './driver.ts'
import { DesktopCuaError } from './errors.ts'

export const MAX_DEPTH = 8
export const MAX_NODES = 300
export const MAX_TEXT = 256

export interface UiNode {
  readonly ref: string
  readonly automationId: string
  readonly controlType: string
  readonly name: string
  readonly bounds: Readonly<Bounds> | null
  readonly isPassword: boolean
  readonly isEnabled: boolean
  readonly children: readonly UiNode[]
}

export interface DesktopSnapshot {
  readonly id: string
  readonly root: UiNode
  readonly nodeCount: number
  readonly passwordCount: number
  readonly truncated: boolean
}

export interface SnapshotState {
  readonly snapshot: DesktopSnapshot
  readonly refs: ReadonlyMap<string, DriverControl>
}

export function createSnapshot(observation: DesktopObservation, root = observation.tree): SnapshotState {
  const id = 'snap' + randomBytes(9).toString('hex')
  let nodeCount = 0
  let passwordCount = 0
  let truncated = observation.truncated === true
  const refs = new Map<string, DriverControl>()

  function visit(node: DriverNode, depth: number): UiNode {
    const ref = `@${id}:e${++nodeCount}`
    const isPassword = node.isPassword !== false
    const { id: driverId, automationId, controlType, isEnabled } = node
    refs.set(ref, Object.freeze({ id: driverId, automationId, controlType, isPassword, isEnabled }))
    const children: UiNode[] = []
    if (isPassword) passwordCount++
    else for (const child of node.children) {
      if (depth >= MAX_DEPTH || nodeCount >= MAX_NODES) {
        truncated = true
        break
      }
      children.push(visit(child, depth + 1))
    }
    return Object.freeze({
      ref, isPassword, isEnabled: isEnabled === true,
      automationId: isPassword ? '' : automationId.slice(0, MAX_TEXT),
      controlType: controlType.slice(0, MAX_TEXT),
      name: isPassword ? '' : node.name.slice(0, MAX_TEXT),
      bounds: node.bounds !== null && validBounds(node.bounds) ? Object.freeze({ ...node.bounds }) : null,
      children: Object.freeze(children),
    })
  }

  const result = visit(root, 1)
  return { snapshot: Object.freeze({ id, root: result, nodeCount, passwordCount, truncated }), refs }
}

export function selectNode(root: DriverNode, key: 'id' | 'automationId', value: string): DriverNode {
  const matches: DriverNode[] = []
  let remaining = MAX_NODES
  function search(node: DriverNode, depth: number): void {
    if (depth > MAX_DEPTH || remaining <= 0 || matches.length > 1) return
    remaining--
    if (node[key] === value) matches.push(node)
    if (node.isPassword !== false || depth >= MAX_DEPTH) return
    for (const child of node.children) {
      if (remaining <= 0 || matches.length > 1) break
      search(child, depth + 1)
    }
  }
  search(root, 1)
  if (matches.length !== 1 || matches[0] === undefined) throw new DesktopCuaError('target-denied')
  return matches[0]
}
