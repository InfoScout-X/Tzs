/**
 * 复用形态: F5 | 来源: TZS-SPEC-34 handbook-v03/04-SLICES-S23-TO-S26.md:222
 *
 * Streaming artifact download with the two checks a manifest promises: the
 * SHA-256 of the bytes actually received, and their exact count. Both are
 * computed while the file is written, so an oversized body aborts the transfer
 * instead of filling the disk, and any mismatch removes the temp file before
 * the caller can reach a slot.
 * @module @tzs/updater/download
 */

import { createHash, randomBytes } from 'node:crypto'
import { mkdir, open, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { UpdateSignatureError } from './manifest.ts'
import { assertSafePath, updaterPaths } from './state.ts'

/** Default ceiling for one transfer, long enough for a slow 512 MiB link. */
export const DOWNLOAD_TIMEOUT_MS = 10 * 60 * 1_000

/** Windows rename races a scanner or an indexer; a few short retries settle it. */
const RENAME_RETRY_CODES: ReadonlySet<string> = new Set(['EBUSY', 'EPERM', 'EACCES'])
const RENAME_RETRIES = 5
const RENAME_RETRY_DELAY_MS = 20

/** What a download must prove it delivered. */
export interface DownloadExpectation {
  readonly artifactUrl: string
  readonly sha256: string
  readonly sizeBytes: number
}

/** Options for one {@link downloadVerifiedArtifact} call. */
export interface DownloadOptions {
  readonly stateDir: string
  readonly version: string
  readonly expectation: DownloadExpectation
  readonly signal?: AbortSignal
  readonly timeoutMs?: number
  readonly fetchImpl?: typeof fetch
}

/** A file that matched its manifest in both hash and length, still in staging. */
export interface DownloadedArtifact {
  readonly tmpPath: string
  readonly sha256: string
  readonly sizeBytes: number
}

/** The staging filename for one transfer: never a manifest-supplied path. */
export function stagingFileName(version: string): string {
  return `${version.replace(/[^0-9A-Za-z.+-]/gu, '_')}-${randomBytes(6).toString('hex')}.tmp`
}

/**
 * Download one artifact into `<stateDir>/updater/staging` and prove it.
 * The body is consumed chunk by chunk; the running byte count aborts the
 * transfer the moment it passes the promised length, and the running hash is
 * compared before the file is handed back. On any failure — network, abort,
 * oversize, hash or length mismatch — the temp file is deleted first.
 * @param options - where to put it, what it must be, and how to cancel.
 * @returns the verified temp file.
 * @throws {UpdateSignatureError} `E22` when the bytes or the length disagree with the manifest.
 */
export async function downloadVerifiedArtifact(options: DownloadOptions): Promise<DownloadedArtifact> {
  const { root, stagingDir } = updaterPaths(options.stateDir)
  const tmpPath = join(stagingDir, stagingFileName(options.version))
  const doFetch = options.fetchImpl ?? fetch
  const timeout = AbortSignal.timeout(options.timeoutMs ?? DOWNLOAD_TIMEOUT_MS)
  const signal = options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout])

  await mkdir(stagingDir, { recursive: true, mode: 0o700 })
  await assertSafePath(root, tmpPath)
  await rm(tmpPath, { force: true })
  let handle: Awaited<ReturnType<typeof open>> | undefined
  try {
    const response = await doFetch(options.expectation.artifactUrl, { redirect: 'error', signal })
    if (!response.ok) {
      throw new UpdateSignatureError(
        `artifact download failed with status ${String(response.status)} for ${options.expectation.artifactUrl}`,
      )
    }
    if (response.body === null) throw new UpdateSignatureError('artifact download returned an empty body')

    handle = await open(tmpPath, 'wx', 0o600)
    const hash = createHash('sha256')
    let received = 0
    for await (const chunk of response.body) {
      const bytes = chunk as Uint8Array
      received += bytes.byteLength
      if (received > options.expectation.sizeBytes) {
        throw new UpdateSignatureError(
          `artifact exceeded the promised ${String(options.expectation.sizeBytes)} bytes; transfer aborted`,
        )
      }
      hash.update(bytes)
      await writeFully(handle, bytes)
    }
    const sha256 = hash.digest('hex')
    if (received !== options.expectation.sizeBytes) {
      throw new UpdateSignatureError(
        `artifact length mismatch: expected ${String(options.expectation.sizeBytes)} bytes, received ${String(received)}`,
      )
    }
    if (sha256 !== options.expectation.sha256) {
      throw new UpdateSignatureError(
        `artifact hash mismatch: expected ${options.expectation.sha256}, received ${sha256}`,
      )
    }
    await handle.close()
    handle = undefined
    return { tmpPath, sha256, sizeBytes: received }
  } catch (error) {
    await handle?.close().catch(() => undefined)
    await rm(tmpPath, { force: true })
    throw error
  }
}

/**
 * Move a verified temp file to its slot path, creating the slot directory.
 * The slot directory chain is proved link-free before the rename, because a
 * junction there would take the artifact outside the updater root. A failed
 * rename removes the temp file so nothing half-installed survives.
 * @param stateDir - the Host state directory the slots live under.
 * @param tmpPath - the verified temp file.
 * @param destination - absolute destination inside the updater root.
 * @throws {UpdateStateError} when the slot path escapes the root or is a symlink.
 */
export async function moveIntoSlot(stateDir: string, tmpPath: string, destination: string): Promise<void> {
  const { root, slotsDir } = updaterPaths(stateDir)
  await mkdir(slotsDir, { recursive: true, mode: 0o700 })
  await assertSafePath(root, destination)
  const slotDir = join(slotsDir, destination.slice(slotsDir.length + 1).split(/[/\\]/u)[0] ?? '')
  await mkdir(slotDir, { recursive: true, mode: 0o700 })
  await assertSafePath(root, destination)
  try {
    await renameWithRetry(tmpPath, destination)
  } catch (error) {
    await rm(tmpPath, { force: true })
    throw error
  }
}

/** Write every byte of `bytes`: a single `write` may return short on a file handle. */
async function writeFully(handle: Awaited<ReturnType<typeof open>>, bytes: Uint8Array): Promise<void> {
  let offset = 0
  while (offset < bytes.byteLength) {
    const { bytesWritten } = await handle.write(bytes, offset, bytes.byteLength - offset)
    if (bytesWritten === 0) throw new UpdateSignatureError('artifact write stalled before the file was complete')
    offset += bytesWritten
  }
}

/** `rename` past a transient Windows sharing violation, then give up. */
async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rename(from, to)
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? ''
      if (attempt >= RENAME_RETRIES || !RENAME_RETRY_CODES.has(code)) throw error
      await new Promise((resolve) => setTimeout(resolve, RENAME_RETRY_DELAY_MS * (attempt + 1)))
    }
  }
}
