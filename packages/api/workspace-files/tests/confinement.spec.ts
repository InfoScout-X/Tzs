/**
 * F1 / A03 — the workspace fence shared by `read`, `readBytes`, `stat` and `list`.
 *
 * Each method must refuse a `..` climb, an absolute path outside the root and a
 * link that leaves it with `workspace-file/outside-workspace` before it returns
 * content, a byte count, an absolute path or an entry kind. In-workspace reads,
 * previews and change streams keep working, including a path that normalizes
 * back inside the root.
 */
import { mkdir, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { failureOf, openWorkspace, signal, type Harness } from './harness.ts'

let harness: Harness

beforeEach(async () => { harness = await openWorkspace('tzs-workspace-files-confine-') })
afterEach(async () => { await harness.dispose() })

/** A link to a directory: a Windows junction where junctions exist, a directory symlink elsewhere. */
const directoryLink = (target: string, link: string): Promise<void> =>
  symlink(target, link, process.platform === 'win32' ? 'junction' : 'dir')

/** The three ways a request leaves the workspace, all naming the same outside file. */
const escapes = (): { name: string, path: string }[] => [
  { name: 'parent traversal', path: '../outside/secret.txt' },
  { name: 'absolute path', path: join(harness.outside, 'secret.txt') },
  { name: 'junction', path: 'escape/secret.txt' },
]

describe('workspaceFiles confinement — file reads', () => {
  beforeEach(async () => {
    await writeFile(join(harness.outside, 'secret.txt'), 'OUTSIDE_SECRET', 'utf8')
    await directoryLink(harness.outside, join(harness.workspace, 'escape'))
  })

  it('refuses an outside file identically from read, readBytes and stat', async () => {
    const endpoint = harness.endpoint()
    for (const { name, path } of escapes()) {
      const read = await failureOf(endpoint.read(harness.scope, path, {}, signal()))
      expect(read, `read via ${name}`).toEqual({ code: 'workspace-file/outside-workspace', details: { path } })

      const bytes = await failureOf(endpoint.readBytes(harness.scope, path, { range: { offset: 0, length: 8 } }, signal()))
      expect(bytes, `readBytes via ${name}`).toEqual({ code: 'workspace-file/outside-workspace', details: { path } })

      const stat = await failureOf(endpoint.stat(harness.scope, path, signal()))
      expect(stat, `stat via ${name}`).toEqual({ code: 'workspace-file/outside-workspace', details: { path } })
    }
  })

  it('refuses an outside base file before the related target is resolved', async () => {
    await writeFile(join(harness.workspace, 'base.txt'), 'base', 'utf8')
    const failure = await failureOf(
      harness.endpoint().readBytes(harness.scope, 'secret.txt', { baseFile: join(harness.outside, 'secret.txt') }, signal()),
    )
    expect(failure.code).toBe('workspace-file/outside-workspace')
  })

  it('still reads, previews and stats files inside the workspace, absolute or normalized', async () => {
    await writeFile(join(harness.workspace, 'README.md'), 'one\ntwo\n', 'utf8')
    await mkdir(join(harness.workspace, 'src'))
    const endpoint = harness.endpoint()
    expect(await endpoint.read(harness.scope, 'README.md', {}, signal())).toMatchObject({ text: 'one\ntwo', eof: true })
    expect(await endpoint.read(harness.scope, join(harness.workspace, 'README.md'), {}, signal())).toMatchObject({ text: 'one\ntwo' })
    expect(await endpoint.read(harness.scope, 'src/../README.md', {}, signal())).toMatchObject({ text: 'one\ntwo' })
    expect(new TextDecoder().decode((await endpoint.readBytes(harness.scope, 'README.md', {}, signal())).data)).toBe('one\ntwo\n')
    expect(await endpoint.stat(harness.scope, 'README.md', signal())).toMatchObject({ bytes: 8 })
  })

  it('keeps the kind refusals for paths inside the workspace', async () => {
    await mkdir(join(harness.workspace, 'src'))
    const endpoint = harness.endpoint()
    expect((await failureOf(endpoint.read(harness.scope, 'src', {}, signal()))).details).toMatchObject({ kind: 'directory' })
    expect((await failureOf(endpoint.readBytes(harness.scope, 'missing.bin', {}, signal()))).code).toBe('workspace-file/not-found')
    expect((await failureOf(endpoint.stat(harness.scope, 'nope.txt', signal()))).code).toBe('workspace-file/not-found')
  })
})

describe('workspaceFiles confinement — list', () => {
  beforeEach(async () => {
    await writeFile(join(harness.outside, 'secret.txt'), 'OUTSIDE_SECRET', 'utf8')
    await directoryLink(harness.outside, join(harness.workspace, 'escape'))
    await writeFile(join(harness.workspace, 'notes.txt'), 'hello', 'utf8')
  })

  it('reports an outside file as outside-workspace, not as a kind', async () => {
    const endpoint = harness.endpoint()
    for (const { name, path } of escapes()) {
      const failure = await failureOf(endpoint.list(harness.scope, path, signal()))
      expect(failure, `list via ${name}`).toEqual({ code: 'workspace-file/outside-workspace', details: { path } })
    }
  })

  it('still lists an inside directory and still refuses an inside file by kind', async () => {
    const endpoint = harness.endpoint()
    expect((await endpoint.list(harness.scope, '.', signal())).entries.map(entry => entry.name)).toContain('notes.txt')
    expect(await failureOf(endpoint.list(harness.scope, 'notes.txt', signal())))
      .toMatchObject({ code: 'workspace-file/not-directory', details: { kind: 'file' } })
    expect((await failureOf(endpoint.list(harness.scope, 'escape', signal()))).code).toBe('workspace-file/outside-workspace')
  })
})
