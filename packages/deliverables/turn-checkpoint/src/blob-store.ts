/**
 * 复用形态: F5 | 来源: packages/platform/atomic-write/src/index.ts:81
 *
 * Content-addressed blob storage for one Session's checkpoint tree.
 * `objects/<sha256>` holds one copy of every captured file body, so two turns
 * that see the same bytes cost one file, and a rollback never rewrites a body
 * it already stored. Writes go through the atomic replacement in
 * `@tzs/atomic-write` with owner-only bits, so a crash leaves either the old
 * object or the complete new one.
 *
 * A body larger than {@link DEFAULT_MAX_FILE_BYTES} is an explosion risk: the
 * store records its hash and size but keeps no bytes (`stored: false`, reported
 * as `skippedTooLarge` by the manifest), which is enough to detect an external
 * edit and impossible to restore from.
 * @module @tzs/turn-checkpoint/blob-store
 */

import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { access, readdir, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { writeFileAtomic } from '@tzs/atomic-write'

/** Default ceiling on a body the store will copy. */
export const DEFAULT_MAX_FILE_BYTES = 16 * 1024 * 1024

/** Bytes sniffed for a NUL, the binary marker every editor treats as decisive. */
const BINARY_SNIFF_BYTES = 8_192

const OBJECT_MODE = 0o600
const OBJECT_DIR_MODE = 0o700

/** Hash, size and binary marker of one file body. */
export interface FileDigest {
  readonly hash: string
  readonly size: number
  readonly binary: boolean
}

/** A digest plus whether the store kept the bytes. */
export interface CapturedFile extends FileDigest {
  readonly stored: boolean
}

/** Stream a file once, hashing it and retaining its bytes only while they stay under `copyLimit`. */
async function digestStream(path: string, copyLimit: number): Promise<{ digest: FileDigest; bytes?: Uint8Array } | undefined> {
  const hash = createHash('sha256')
  let chunks: Buffer[] | undefined = []
  let total = 0
  let sniffed = 0
  let binary = false
  try {
    for await (const chunk of createReadStream(path)) {
      const buffer = chunk as Buffer
      hash.update(buffer)
      total += buffer.length
      if (!binary && sniffed < BINARY_SNIFF_BYTES) {
        const window = buffer.subarray(0, BINARY_SNIFF_BYTES - sniffed)
        sniffed += window.length
        binary = window.includes(0)
      }
      if (chunks !== undefined) {
        if (total > copyLimit) chunks = undefined
        else chunks.push(buffer)
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  const digest = { hash: hash.digest('hex'), size: total, binary }
  return chunks === undefined ? { digest } : { digest, bytes: Buffer.concat(chunks) }
}

/** One Session's object directory. */
export class BlobStore {
  /** Directory holding `objects/<sha256>`. */
  readonly objectsDir: string
  /** Largest body this store copies; a bigger one is hashed only. */
  readonly maxFileBytes: number

  constructor(objectsDir: string, options: { readonly maxFileBytes?: number } = {}) {
    this.objectsDir = objectsDir
    this.maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES
  }

  /** Absolute path of one object. */
  objectPath(hash: string): string {
    return join(this.objectsDir, hash)
  }

  /** Hash and classify a file without keeping its bytes. */
  async inspectFile(absolutePath: string): Promise<FileDigest | undefined> {
    return (await digestStream(absolutePath, 0))?.digest
  }

  /** Hash a file, keeping its bytes when they fit under {@link maxFileBytes}. */
  async captureFile(absolutePath: string): Promise<CapturedFile | undefined> {
    const captured = await digestStream(absolutePath, this.maxFileBytes)
    if (captured === undefined) return undefined
    if (captured.bytes === undefined) return { ...captured.digest, stored: false }
    await this.put(captured.bytes)
    return { ...captured.digest, stored: true }
  }

  /** Store one body under its own hash; a second copy of the same body is a no-op. */
  async put(bytes: Uint8Array): Promise<FileDigest> {
    const hash = createHash('sha256').update(bytes).digest('hex')
    const binary = bytes.subarray(0, BINARY_SNIFF_BYTES).includes(0)
    if (!(await this.exists(hash))) {
      await writeFileAtomic(this.objectPath(hash), bytes, { mode: OBJECT_MODE, dirMode: OBJECT_DIR_MODE })
    }
    return { hash, size: bytes.length, binary }
  }

  /** Whether the store holds this body; costs one `stat`, never a read of the object. */
  async exists(hash: string): Promise<boolean> {
    try {
      await access(this.objectPath(hash))
      return true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
      throw error
    }
  }

  /** Read one body back. */
  read(hash: string): Promise<Buffer> {
    return readFile(this.objectPath(hash))
  }

  /**
   * Which of `hashes` the store cannot produce.
   * A restore checks this before it touches the workspace, so a body that was
   * never copied (over the size threshold) or already collected fails the batch
   * while the disk is still untouched.
   * @param hashes - bodies a restore intends to write.
   * @returns the missing hashes, in the given order.
   */
  async missingOf(hashes: Iterable<string>): Promise<string[]> {
    const missing: string[] = []
    for (const hash of hashes) {
      if (!(await this.exists(hash))) missing.push(hash)
    }
    return missing
  }

  /**
   * Delete every object outside `active`.
   * The caller builds `active` from the turn manifests and safety snapshots it
   * intends to keep, so a body a pending Redo still needs is never collected.
   * @param active - hashes that must survive this pass.
   * @returns the removed hashes.
   */
  async prune(active: ReadonlySet<string>): Promise<string[]> {
    let names: string[]
    try {
      names = await readdir(this.objectsDir)
    } catch {
      return []
    }
    const removed: string[] = []
    for (const name of names) {
      if (active.has(name)) continue
      await rm(this.objectPath(name), { force: true })
      removed.push(name)
    }
    return removed
  }
}
