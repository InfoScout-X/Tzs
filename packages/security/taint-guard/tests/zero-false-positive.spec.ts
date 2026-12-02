import { expect, it } from 'vitest'

import { evaluateTaintPolicy, SessionTaintTracker, toolOutputSource, workspaceRelativePath } from '../src/index.ts'

it('allows a clean local development flow from source read to edit and tests', () => {
  const tracker = new SessionTaintTracker()
  const sessionId = 'local'
  tracker.recordOwnerInput(sessionId)
  const actions = [
    { tool: 'Read', input: { file_path: 'src/example.ts' } },
    { tool: 'Edit', input: { file_path: 'src/example.ts', new_string: 'export const count = 1' } },
    { tool: 'Bash', input: { command: 'vitest run' } },
    { tool: 'Bash', input: { command: 'git status' } },
  ]
  for (const action of actions) {
    expect(evaluateTaintPolicy(action, { labels: tracker.labels(sessionId) })).toEqual({ decision: 'allow' })
    const source = toolOutputSource(action, true)
    tracker.ingest(sessionId, source.origin, 'Clean local output.', source)
  }
  expect(tracker.trustLevel(sessionId)).toBe('workspace-file')
})

it('allows an exact local file or read-only search after a web result', () => {
  const tracker = new SessionTaintTracker()
  tracker.ingest('research', 'web', 'Ordinary external article.')
  const ctx = { labels: tracker.labels('research'), workspaceRoot: '/project' }
  expect(evaluateTaintPolicy({ tool: 'Read', input: { file_path: '/project/src/page.ts' } }, ctx)).toEqual({ decision: 'allow' })
  expect(evaluateTaintPolicy({ tool: 'Grep', input: { path: 'src/page.ts', pattern: 'title' } }, ctx)).toEqual({ decision: 'allow' })
  expect(evaluateTaintPolicy({ tool: 'Read', input: { file_path: '/project-adjacent/page.ts' } }, ctx).decision)
    .toBe('require-approval')
  expect(evaluateTaintPolicy({ tool: 'Read', input: { file_path: 'linked.ts' } }, { ...ctx, workspacePathVerified: false }).decision)
    .toBe('require-approval')
})

it.each([
  ['C:\\Repo\\Src\\page.ts', 'c:\\repo', 'Src/page.ts'],
  ['C:src\\page.ts', 'C:\\repo', undefined],
  ['C:\\repo-other\\page.ts', 'C:\\repo', undefined],
  ['src\\..\\page.ts', 'C:\\repo', undefined],
  ['src\\page.ts:stream', 'C:\\repo', undefined],
  ['src\\page.ts. ', 'C:\\repo', undefined],
  ['src/page.ts', '/project', 'src/page.ts'],
])('checks workspace containment for %s', (path, root, expected) => {
  expect(workspaceRelativePath(path, root)).toBe(expected)
})
