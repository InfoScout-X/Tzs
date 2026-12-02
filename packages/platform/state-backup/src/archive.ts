/**
 * 复用形态: F6 | 四问全否：
 * Q1 语义同构吗 —— 仓内没有「manifest + 定长帧文件体」的打包器，doctor 的 zip 是 ZIP 容器
 * Q2 依赖方向合法吗 —— 只依赖 @tzs/contracts 顶层类型与 node 内置
 * Q3 实例必须唯一吗 —— 纯函数编解码，无单例状态
 * Q4 演化要跟随吗 —— 不指向仓外上游，没有同步义务
 * Archive payload: a JSON header frame followed by the manifest's file bodies in order.
 *
 * The payload is what the encrypted container wraps, so this module never touches the disk.
 * The header is the manifest itself plus the credentials that were unwrapped on the source
 * machine; both only ever exist in memory or inside the ciphertext.
 * @module @tzs/state-backup/archive
 */

import type { StateBackupManifest } from '@tzs/contracts'
import { StateBackupError } from './errors.ts'

/** Credentials unwrapped on the source machine, carried in the encrypted header. */
export interface ArchivedCredentials {
  /** File name inside the state directory that held the sealed envelopes. */
  readonly fileName: string
  /** Envelope name to plaintext. Plaintext exists only inside this container. */
  readonly entries: readonly { readonly name: string; readonly plaintextUtf8: string }[]
}

/** The payload the container encrypts. */
export interface ArchivePayload {
  readonly manifest: StateBackupManifest
  readonly credentials: ArchivedCredentials | null
  /** File bodies in `manifest.files` order. */
  readonly bodies: readonly Buffer[]
}

const LENGTH_BYTES = 4
const MAX_FRAME_BYTES = 0xffffffff

function writeLength(value: number): Buffer {
  const frame = Buffer.alloc(LENGTH_BYTES)
  frame.writeUInt32BE(value, 0)
  return frame
}

function readLength(buffer: Buffer, offset: number): number {
  if (offset + LENGTH_BYTES > buffer.length) throw new StateBackupError('backup payload is truncated')
  return buffer.readUInt32BE(offset)
}

/**
 * Serialize a payload into one buffer.
 * @param payload - manifest, credentials and bodies.
 * @returns the frame buffer handed to {@link encryptContainer}.
 */
export function packArchive(payload: ArchivePayload): Buffer {
  const header = Buffer.from(
    JSON.stringify({ manifest: payload.manifest, credentials: payload.credentials }),
    'utf8',
  )
  const frames: Buffer[] = [writeLength(header.length), header]
  for (const body of payload.bodies) {
    if (body.length > MAX_FRAME_BYTES) throw new StateBackupError('backup entry is too large to pack')
    frames.push(writeLength(body.length), body)
  }
  return Buffer.concat(frames)
}

/**
 * Parse a payload buffer.
 * @param buffer - decrypted payload.
 * @returns manifest, credentials and bodies.
 * @throws StateBackupError when the frames do not line up with the manifest.
 */
export function unpackArchive(buffer: Buffer): ArchivePayload {
  const headerLength = readLength(buffer, 0)
  const headerEnd = LENGTH_BYTES + headerLength
  if (headerEnd > buffer.length) throw new StateBackupError('backup payload header is truncated')
  let parsed: unknown
  try {
    parsed = JSON.parse(buffer.subarray(LENGTH_BYTES, headerEnd).toString('utf8'))
  } catch (error) {
    throw new StateBackupError('backup payload header is not readable', { cause: error })
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new StateBackupError('backup payload header is not an object')
  }
  const header = parsed as { manifest?: unknown; credentials?: unknown }
  const manifest = header.manifest as StateBackupManifest | undefined
  if (manifest === undefined || typeof manifest !== 'object' || !Array.isArray(manifest.files)) {
    throw new StateBackupError('backup payload header carries no manifest')
  }
  if (manifest.format !== 'tzs-state-backup/v1') {
    throw new StateBackupError(`unsupported backup format ${String(manifest.format)}`)
  }
  const credentials = header.credentials as ArchivedCredentials | null | undefined

  const bodies: Buffer[] = []
  let offset = headerEnd
  for (const file of manifest.files) {
    const length = readLength(buffer, offset)
    offset += LENGTH_BYTES
    if (offset + length > buffer.length) throw new StateBackupError(`backup entry ${file.path} is truncated`)
    bodies.push(buffer.subarray(offset, offset + length))
    offset += length
  }
  if (offset !== buffer.length) throw new StateBackupError('backup payload has trailing bytes')
  return { manifest, credentials: credentials ?? null, bodies }
}
