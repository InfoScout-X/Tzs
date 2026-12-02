// 复用形态: F4 | 来源: dsh-synapse-main/docs/architecture.md:77 (MIT)
// sync-upstream: no
import { Buffer } from 'node:buffer'
import { PAGED_SESSION_BUDGET, type PagedSessionIndexEntry } from '@tzs/contracts'

export const VERSION = '0.0.0'

export type { PagedSessionPage } from '@tzs/contracts'

/** A visible parent-to-child edge in the read-only session map. */
export interface SessionMapEdge {
  readonly parentSeq: number
  readonly childSeq: number
}

/** An exact journal cut for a caller that already owns the session identity. */
export interface SessionMapContinuation {
  readonly seq: number
  readonly parentSeq?: number
  readonly path: readonly number[]
}

export interface SessionMapGraph {
  readonly nodes: readonly PagedSessionIndexEntry[]
  readonly edges: readonly SessionMapEdge[]
  readonly roots: readonly number[]
  readonly forks: readonly number[]
  readonly mainline: readonly number[]
  pathTo(seq: number): readonly number[] | undefined
  continuationAt(seq: number): SessionMapContinuation | undefined
}

export interface SessionBranchDiff {
  readonly commonAncestor: number | null
  readonly shared: readonly number[]
  readonly leftOnly: readonly number[]
  readonly rightOnly: readonly number[]
}

/** Keep the 280-code-unit limit without splitting a surrogate pair or retaining a slice. */
function ownedPreview(value: string): string {
  let end = Math.min(value.length, PAGED_SESSION_BUDGET.previewChars)
  const left = value.charCodeAt(end - 1)
  const right = value.charCodeAt(end)
  if (left >= 0xd800 && left <= 0xdbff && right >= 0xdc00 && right <= 0xdfff) end -= 1
  return Buffer.from(value.slice(0, end), 'utf16le').toString('utf16le')
}

/**
 * Project ordered events. A missing parent follows the preceding event; an
 * explicit parent outside this index starts a visible root, retaining its cut.
 * The mainline follows the first child at each fork.
 */
export function buildSessionMapGraph(entries: readonly PagedSessionIndexEntry[]): SessionMapGraph {
  const nodes: PagedSessionIndexEntry[] = []
  const edges: SessionMapEdge[] = []
  const roots: number[] = []
  const firstChild = new Map<number, number>()
  const forks = new Set<number>()
  const nodesBySeq = new Map<number, PagedSessionIndexEntry>()
  let previous: number | undefined
  for (const { seq, kind, preview, parentSeq = previous } of [...entries].sort((a, b) => a.seq - b.seq)) {
    if (!Number.isSafeInteger(seq) || seq < 0 || nodesBySeq.has(seq)) {
      throw new RangeError('Session map sequences must be unique non-negative safe integers.')
    }
    if (parentSeq !== undefined && (!Number.isSafeInteger(parentSeq) || parentSeq < 0 || parentSeq >= seq)) {
      throw new RangeError('Session map parents must precede their child.')
    }
    const node = Object.freeze({
      seq, kind: Buffer.from(kind, 'utf16le').toString('utf16le'), preview: ownedPreview(preview),
      ...(parentSeq === undefined ? {} : { parentSeq }),
    })
    if (parentSeq === undefined || !nodesBySeq.has(parentSeq)) {
      roots.push(seq)
    } else {
      edges.push(Object.freeze({ parentSeq, childSeq: seq }))
      if (firstChild.has(parentSeq)) forks.add(parentSeq)
      else firstChild.set(parentSeq, seq)
    }
    nodes.push(node)
    nodesBySeq.set(seq, node)
    previous = seq
  }

  const mainline: number[] = []
  for (let seq = roots[0]; seq !== undefined; seq = firstChild.get(seq)) mainline.push(seq)
  const pathTo = (seq: number): readonly number[] | undefined => {
    let node = nodesBySeq.get(seq)
    if (node === undefined) return undefined
    const path: number[] = []
    while (node !== undefined) {
      path.push(node.seq)
      node = node.parentSeq === undefined ? undefined : nodesBySeq.get(node.parentSeq)
    }
    return Object.freeze(path.reverse())
  }
  return Object.freeze({
    nodes: Object.freeze(nodes), edges: Object.freeze(edges), roots: Object.freeze(roots),
    forks: Object.freeze([...forks].sort((a, b) => a - b)), mainline: Object.freeze(mainline), pathTo,
    continuationAt(seq: number) {
      const path = pathTo(seq)
      if (path === undefined) return undefined
      const parentSeq = nodesBySeq.get(seq)?.parentSeq
      return Object.freeze({ seq, ...(parentSeq === undefined ? {} : { parentSeq }), path })
    },
  })
}

/** Compare the shared ancestry and independent tails without mutating either branch. */
export function diffSessionBranches(graph: SessionMapGraph, leftSeq: number, rightSeq: number): SessionBranchDiff {
  const left = graph.pathTo(leftSeq)
  const right = graph.pathTo(rightSeq)
  if (left === undefined || right === undefined) throw new RangeError('Session map node does not exist.')
  let shared = 0
  while (shared < left.length && shared < right.length && left[shared] === right[shared]) shared += 1
  return Object.freeze({
    commonAncestor: left[shared - 1] ?? null, shared: Object.freeze(left.slice(0, shared)),
    leftOnly: Object.freeze(left.slice(shared)), rightOnly: Object.freeze(right.slice(shared)),
  })
}
