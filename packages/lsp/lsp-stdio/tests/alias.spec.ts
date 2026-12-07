import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'
import type { FileSystem, FsDirEntry, FsInfo, FsTarget } from '@tzs/fs'
import type { LspLocation } from '@tzs/lsp'
import { followDefinitionAlias } from '../src/alias.ts'
import type { HostWorkspace } from '../src/host.ts'

/** Minimal read-only filesystem: enough surface for alias follow's resolve/stat/stream/contains. */
function stubFs(root: string, files: Readonly<Record<string, string>>): FileSystem {
  const target = (path: string): FsTarget => ({ targetKey: path } as FsTarget)
  const read = (path: string): string => {
    const text = files[path]
    if (text === undefined) throw new Error(`ENOENT ${path}`)
    return text
  }
  return {
    resolve: async (path: string) => target(isAbsolute(path) ? path : join(root, path)),
    processPath: (t: FsTarget) => t.targetKey as unknown as string,
    fileUrl: (t: FsTarget) => pathToFileURL(t.targetKey as unknown as string).href,
    contains: (parent: FsTarget, child: FsTarget) => String(child.targetKey).startsWith(`${String(parent.targetKey)}${sep}`),
    stat: async (t: FsTarget): Promise<FsInfo | undefined> =>
      files[String(t.targetKey)] === undefined ? undefined : { type: 'file', version: 'v1' } as FsInfo,
    readText: async (t: FsTarget) => read(String(t.targetKey)),
    streamText: async function* (t: FsTarget): AsyncIterable<string> {
      yield read(String(t.targetKey))
    },
    listDir: async (): Promise<FsDirEntry[]> => [],
  } as unknown as FileSystem
}

function workspaceAt(root: string): HostWorkspace {
  return {
    target: { targetKey: root } as FsTarget,
    canonicalPath: root,
    fileUrl: pathToFileURL(root).href,
  }
}

describe('alias follow for TypeScript definition results', () => {
  const root = resolve(tmpdir(), 'probe-ws')
  const shapesPath = join(root, 'src', 'shapes.ts')
  const appPath = join(root, 'src', 'app.ts')
  const shapesText = [
    'export interface Shape {',
    '  area(): number',
    '}',
    '',
    'export function computeSum(a: number, b: number): number {',
    '  return a + b',
    '}',
    '',
  ].join('\n')
  const appText = [
    "import { computeSum } from './shapes'",
    '',
    'export const total = computeSum(19, 23)',
    '',
  ].join('\n')
  const fs = stubFs(root, { [shapesPath]: shapesText, [appPath]: appText })

  it('replaces an import binding location with the exported declaration', async () => {
    const binding: LspLocation = {
      uri: pathToFileURL(appPath).href,
      range: { start: { line: 0, character: 9 }, end: { line: 0, character: 19 } },
    }
    const result = await followDefinitionAlias(fs, workspaceAt(root), { kind: 'locations', locations: [binding], resolvedWorkspaceUri: pathToFileURL(root).href }, 1_000_000)
    expect(result.kind).toBe('locations')
    if (result.kind !== 'locations') return
    expect(result.locations).toHaveLength(1)
    expect(result.locations[0]!.uri).toBe(pathToFileURL(shapesPath).href)
    expect(result.locations[0]!.range.start).toEqual({ line: 4, character: 16 })
  })

  it('leaves a definition inside the same file untouched', async () => {
    const local: LspLocation = {
      uri: pathToFileURL(shapesPath).href,
      range: { start: { line: 4, character: 16 }, end: { line: 4, character: 26 } },
    }
    const result = await followDefinitionAlias(fs, workspaceAt(root), { kind: 'locations', locations: [local], resolvedWorkspaceUri: pathToFileURL(root).href }, 1_000_000)
    expect(result).toEqual({ kind: 'locations', locations: [local], resolvedWorkspaceUri: pathToFileURL(root).href })
  })
})
