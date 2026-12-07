import { expect, it } from 'vitest'

import {
  evaluateTaintPolicy, SessionTaintTracker, toolOutputSource, workspaceRelativePath, workspaceToolPath,
} from '../src/index.ts'
import { isLocalReadTool } from '../src/policy.ts'

it.each([
  ['read_file', { path: 'notes.txt' }, 'notes.txt'],
  ['search_text', { query: 'sample', path: 'src' }, 'src'],
])('recognizes the real %s workspace tool (%j)', (tool, input, path) => {
  const tracker = new SessionTaintTracker()
  tracker.ingest('research', 'web', 'Ordinary external article.')
  const action = { tool, input }
  expect(isLocalReadTool(tool)).toBe(true)
  expect(workspaceToolPath(action)).toBe(path)
  expect(toolOutputSource(action, true)).toEqual({ origin: 'tool-output', workspaceFile: true })
  expect(evaluateTaintPolicy(action, {
    labels: tracker.labels('research'), workspaceRoot: '/project', workspacePathVerified: true,
  })).toEqual({ decision: 'allow' })
})

it('does not implicitly trust an unscoped search after external input', () => {
  const tracker = new SessionTaintTracker()
  tracker.ingest('research', 'web', 'Ordinary external article.')
  const action = { tool: 'search_text', input: { query: 'sample' } }
  expect(workspaceToolPath(action)).toBeUndefined()
  expect(evaluateTaintPolicy(action, { labels: tracker.labels('research'), workspaceRoot: '/project' }).decision)
    .toBe('require-approval')
})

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
  { tool: 'Grep', input: { path: '.', glob: '.env', pattern: 'KEY' } },
  { tool: 'Glob', input: { pattern: '**/.env*' } },
  { tool: 'Glob', input: { path: '.', pattern: '**/.credentials*' } },
  { tool: 'Glob', input: { path: '.', pattern: '**/{.env,.credentials.yaml}' } },
  { tool: 'List', input: { path: '.', glob: '.credentials.yaml' } },
  { tool: 'ListDirectory', input: { directory: '.ssh' } },
])('denies sensitive directory searches from a tainted turn ($tool $input)', action => {
  const tracker = new SessionTaintTracker()
  const label = tracker.ingest('research', 'web', 'Ordinary external article.').label
  const consumeApproval = () => { throw new Error('Hard denials cannot consume approval') }
  expect(evaluateTaintPolicy(action, {
    labels: tracker.labels('research'), workspaceRoot: '/project', workspacePathVerified: true, consumeApproval,
  })).toEqual({ decision: 'deny', code: 'TAINT_POLICY_BLOCKED', labelIds: [label.id] })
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
