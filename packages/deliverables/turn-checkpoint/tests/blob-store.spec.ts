/**
 * 复用形态: F5 | 来源: packages/platform/atomic-write/src/index.ts:81
 *
 * Blob store behaviour: one object per distinct body, oversize bodies hashed but
 * not copied, and a prune that only removes what the caller stops referencing.
 */

import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { BlobStore, DEFAULT_MAX_FILE_BYTES } from '../src/blob-store.ts'

const roots: string[] = []

/** A throwaway directory this test owns. */
async function makeRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'tzs-s23-blob-'))
  roots.push(root)
  return root
}

/** A store rooted in a fresh `objects` directory. */
async function makeStore(options: { maxFileBytes?: number } = {}): Promise<{ store: BlobStore; root: string }> {
  const root = await makeRoot()
  const objectsDir = join(root, 'objects')
  return { store: new BlobStore(objectsDir, options), root }
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe('BlobStore', () => {
  it('stores one object per distinct body and restores the exact bytes', async () => {
    const { store, root } = await makeStore()
    const first = join(root, 'one.txt')
    const second = join(root, 'two.txt')
    await writeFile(first, 'same body\n')
    await writeFile(second, 'same body\n')

    const firstCapture = await store.captureFile(first)
    const secondCapture = await store.captureFile(second)

    expect(firstCapture?.stored).toBe(true)
    expect(firstCapture?.hash).toBe(createHash('sha256').update('same body\n').digest('hex'))
    expect(secondCapture?.hash).toBe(firstCapture?.hash)
    expect(await readdir(store.objectsDir)).toHaveLength(1)
    expect(await readFile(store.objectPath(firstCapture?.hash ?? ''), 'utf8')).toBe('same body\n')
  })

  it('marks a NUL-bearing body binary and a text body not', async () => {
    const { store, root } = await makeStore()
    const text = join(root, 'text.txt')
    const binary = join(root, 'binary.bin')
    await writeFile(text, 'plain text\n')
    await writeFile(binary, Buffer.from([0x89, 0x50, 0x00, 0x4e, 0x47]))

    expect((await store.captureFile(text))?.binary).toBe(false)
    expect((await store.captureFile(binary))?.binary).toBe(true)
  })

  it('hashes a body past the copy threshold without keeping its bytes', async () => {
    const { store, root } = await makeStore({ maxFileBytes: 16 })
    const large = join(root, 'large.bin')
    const body = Buffer.alloc(256, 0x41)
    await writeFile(large, body)

    const captured = await store.captureFile(large)

    expect(captured?.stored).toBe(false)
    expect(captured?.size).toBe(256)
    expect(captured?.hash).toBe(createHash('sha256').update(body).digest('hex'))
    expect(await store.exists(captured?.hash ?? '')).toBe(false)
  })

  it('inspects a missing file as undefined instead of throwing', async () => {
    const { store, root } = await makeStore()

    expect(await store.inspectFile(join(root, 'absent.txt'))).toBeUndefined()
  })

  it('reports the 16 MiB default threshold', async () => {
    const { store } = await makeStore()

    expect(store.maxFileBytes).toBe(DEFAULT_MAX_FILE_BYTES)
    expect(DEFAULT_MAX_FILE_BYTES).toBe(16 * 1024 * 1024)
  })

  it('prunes only the objects outside the active set', async () => {
    const { store, root } = await makeStore()
    const kept = join(root, 'kept.txt')
    const dropped = join(root, 'dropped.txt')
    await writeFile(kept, 'kept\n')
    await writeFile(dropped, 'dropped\n')
    const keptHash = (await store.captureFile(kept))?.hash ?? ''
    const droppedHash = (await store.captureFile(dropped))?.hash ?? ''

    const removed = await store.prune(new Set([keptHash]))

    expect(removed).toEqual([droppedHash])
    expect(await store.exists(keptHash)).toBe(true)
    expect(await store.exists(droppedHash)).toBe(false)
  })
})
