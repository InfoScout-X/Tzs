// 复用形态: F4 | 来源: dsh-synapse-main/docs/architecture.md:77 (MIT)
// sync-upstream: no
import { describe, expect, it } from 'vitest'
import { buildSessionMapGraph, diffSessionBranches } from '../src/index.ts'

describe('read-only session map', () => {
  it('builds a chronological mainline and preserves nested forks and resumes', () => {
    const source = [
      { seq: 5, kind: 'assistant/message', preview: 'Fork reply' },
      { seq: 1, kind: 'user/message', preview: 'Root' },
      { seq: 4, kind: 'user/message', preview: 'Branch', parentSeq: 1 },
      { seq: 2, kind: 'assistant/message', preview: 'Trunk', parentSeq: 1 },
      { seq: 3, kind: 'user/message', preview: 'Trunk follow-up' },
      { seq: 6, kind: 'assistant/message', preview: 'Nested branch', parentSeq: 4 },
    ]
    const original = structuredClone(source)
    const graph = buildSessionMapGraph(source)
    expect(graph.roots).toEqual([1])
    expect(graph.forks).toEqual([1, 4])
    expect(graph.mainline).toEqual([1, 2, 3])
    expect(graph.edges).toEqual([
      { parentSeq: 1, childSeq: 2 }, { parentSeq: 2, childSeq: 3 }, { parentSeq: 1, childSeq: 4 },
      { parentSeq: 4, childSeq: 5 }, { parentSeq: 4, childSeq: 6 },
    ])
    expect(graph.pathTo(5)).toEqual([1, 4, 5])
    expect(graph.continuationAt(6)).toEqual({ seq: 6, parentSeq: 4, path: [1, 4, 6] })
    expect(diffSessionBranches(graph, 5, 6)).toEqual({
      commonAncestor: 4, shared: [1, 4], leftOnly: [5], rightOnly: [6],
    })
    expect(diffSessionBranches(graph, 3, 5)).toEqual({
      commonAncestor: 1, shared: [1], leftOnly: [2, 3], rightOnly: [4, 5],
    })
    expect(source).toEqual(original)
    expect(graph.nodes.map(node => node.seq)).toEqual([1, 2, 3, 4, 5, 6])
  })

  it('owns capped previews without splitting a surrogate and preserves an external cut', () => {
    const input = { seq: 4, kind: 'user/message', preview: 'x' + '😀'.repeat(141), parentSeq: 1 }
    const graph = buildSessionMapGraph([input])
    expect(graph.nodes[0]).toEqual({ ...input, preview: 'x' + '😀'.repeat(139) })
    expect(graph.roots).toEqual([4])
    expect(graph.continuationAt(4)).toEqual({ seq: 4, parentSeq: 1, path: [4] })
    input.preview = 'Changed'
    expect(graph.nodes[0]?.preview).toBe('x' + '😀'.repeat(139))
    expect(graph.pathTo(88)).toBeUndefined()
    expect(Object.isFrozen(graph.nodes[0])).toBe(true)
    expect(Object.isFrozen(graph.nodes)).toBe(true)
    expect(Object.isFrozen(graph.continuationAt(4)?.path)).toBe(true)
  })

  it('rejects ambiguous sequences and forward or self-parenting', () => {
    const row = { seq: 1, kind: 'user/message', preview: '' }
    expect(() => buildSessionMapGraph([row, row])).toThrow(RangeError)
    expect(() => buildSessionMapGraph([{ ...row, parentSeq: 1 }])).toThrow(RangeError)
    expect(() => buildSessionMapGraph([{ ...row, parentSeq: 2 }])).toThrow(RangeError)
    expect(buildSessionMapGraph([]).mainline).toEqual([])
  })

  it('preserves exact UTF-16 code units in browser-safe copies', () => {
    const kind = '\ufeff' + 'x'.repeat(8_200) + '\ud800'
    const preview = '\ufeff😀\ud800'
    expect(buildSessionMapGraph([{ seq: 1, kind, preview }]).nodes).toEqual([{ seq: 1, kind, preview }])
  })
})
