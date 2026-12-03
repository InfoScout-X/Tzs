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
import { dirname, join } from 'node:path'
import { UpdateSignatureError } from './manifest.ts'
import { updaterPaths } from './state.ts'

/** Default ceiling for one transfer, long enough for a slow 512 MiB link. */
export const DOWNLOAD_TIMEOUT_MS = 10 * 60 * 1_000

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
  const { stagingDir } = updaterPaths(options.stateDir)
  const tmpPath = join(stagingDir, stagingFileName(options.version))
  const doFetch = options.fetchImpl ?? fetch
  const timeout = AbortSignal.timeout(options.timeoutMs ?? DOWNLOAD_TIMEOUT_MS)
  const signal = options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout])

  await mkdir(stagingDir, { recursive: true, mode: 0o700 })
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
      await handle.write(bytes)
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
 * A failed rename removes the temp file so nothing half-installed survives.
 * @param tmpPath - the verified temp file.
 * @param destination - absolute destination inside the updater root.
 */
export async function moveIntoSlot(tmpPath: string, destination: string): Promise<void> {
  await mkdir(dirname(destination), { recursive: true, mode: 0o700 })
  try {
    await rename(tmpPath, destination)
  } catch (error) {
    await rm(tmpPath, { force: true })
    throw error
  }
}
