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
 *
 * Everything past the passphrase is untrusted: the header is validated field by field and a
 * malformed one throws `E29` without a `cause`, because the failing input is the decrypted
 * header — which can hold credential plaintext — and an error chain is where it would leak.
 * @module @tzs/state-backup/archive
 */

import type { StateBackupManifest } from '@tzs/contracts'
import { StateBackupError } from './errors.ts'

/**
 * Which shape a credential file had on the source machine.
 *
 * `envelope-store` is a map of `name -> sealed envelope` (`credentials.json`).
 * `vault-record` is one `CredentialVault` account file, whose whole body is a record and whose
 * single `data` field holds the envelope.
 * `yaml-document` is `llm/.credentials.yaml`, where `LocalCredentialProvider` keeps
 * `refs`/`records` entries whose values are `tzs-sealed:<base64 envelope>`.
 */
export type CredentialStoreKind = 'envelope-store' | 'vault-record' | 'yaml-document'

/** Credentials unwrapped on the source machine, carried in the encrypted header. */
export interface ArchivedCredentials {
  /** Path inside the state directory that held the sealed envelopes. */
  readonly fileName: string
  /** Envelope name to plaintext. Plaintext exists only inside this container. */
  readonly entries: readonly { readonly name: string; readonly plaintextUtf8: string }[]
  /** Whether the source store used the `{ credentials: { ... } }` wrapper. */
  readonly wrapped: boolean
  /** Shape marker; absent means `envelope-store`, which is all older writers produced. */
  readonly kind: CredentialStoreKind
}

/** The payload the container encrypts. */
export interface ArchivePayload {
  readonly manifest: StateBackupManifest
  readonly credentials: readonly ArchivedCredentials[]
  /** File bodies in `manifest.files` order. */
  readonly bodies: readonly Buffer[]
}

const LENGTH_BYTES = 4
const MAX_FRAME_BYTES = 0xffffffff

function malformed(message: string): never {
  throw new StateBackupError(message)
}

function writeLength(value: number): Buffer {
  const frame = Buffer.alloc(LENGTH_BYTES)
  frame.writeUInt32BE(value, 0)
  return frame
}

function readLength(buffer: Buffer, offset: number): number {
  if (offset + LENGTH_BYTES > buffer.length) malformed('backup payload is truncated')
  return buffer.readUInt32BE(offset)
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

/** One manifest file entry, after its three fields were type-checked. */
function readFileEntry(value: unknown): StateBackupManifest['files'][number] {
  const record = asRecord(value)
  if (record === undefined) malformed('backup manifest carries a file entry that is not an object')
  const path = record.path
  const sha256 = record.sha256
  const sizeBytes = record.sizeBytes
  if (typeof path !== 'string' || path === '') malformed('backup manifest carries a file entry with no path')
  if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256)) {
    malformed(`backup manifest entry ${JSON.stringify(path)} carries no usable sha256`)
  }
  if (typeof sizeBytes !== 'number' || !Number.isSafeInteger(sizeBytes) || sizeBytes < 0) {
    malformed(`backup manifest entry ${JSON.stringify(path)} carries no usable size`)
  }
  return { path, sha256, sizeBytes }
}

/** The `schemaVersions` map, kept only when every value is a non-negative integer. */
function readSchemaVersions(value: unknown): Record<string, number> {
  const record = asRecord(value)
  if (record === undefined) malformed('backup manifest carries no schema versions')
  const versions: Record<string, number> = {}
  for (const [key, version] of Object.entries(record)) {
    if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 0) {
      malformed(`backup manifest schema version for ${JSON.stringify(key)} is not a whole number`)
    }
    versions[key] = version
  }
  return versions
}

function readManifest(value: unknown): StateBackupManifest {
  const record = asRecord(value)
  if (record === undefined) malformed('backup payload header carries no manifest')
  if (record.format !== 'tzs-state-backup/v1') malformed(`unsupported backup format ${String(record.format)}`)
  const createdAt = record.createdAt
  if (typeof createdAt !== 'string' || Number.isNaN(Date.parse(createdAt))) {
    malformed('backup manifest carries no usable creation time')
  }
  const sourceStateDir = record.sourceStateDir
  if (typeof sourceStateDir !== 'string' || sourceStateDir === '') {
    malformed('backup manifest carries no source state directory')
  }
  if (!Array.isArray(record.files) || record.files.length === 0) malformed('backup manifest lists no files')
  return {
    format: 'tzs-state-backup/v1',
    createdAt,
    sourceStateDir,
    files: record.files.map(readFileEntry),
    schemaVersions: readSchemaVersions(record.schemaVersions),
  }
}

function readCredentialStore(value: unknown): ArchivedCredentials | null {
  const record = asRecord(value)
  if (record === undefined) malformed('backup credentials are not an object')
  const fileName = record.fileName
  if (typeof fileName !== 'string' || fileName === '') malformed('backup credentials carry no file name')
  if (!Array.isArray(record.entries)) malformed('backup credentials carry no entries')
  const entries = record.entries.map((item) => {
    const entry = asRecord(item)
    if (entry === undefined) malformed('backup credentials carry an entry that is not an object')
    const name = entry.name
    const plaintextUtf8 = entry.plaintextUtf8
    if (typeof name !== 'string' || name === '') malformed('backup credentials carry an entry with no name')
    if (typeof plaintextUtf8 !== 'string') {
      malformed(`backup credential ${JSON.stringify(name)} carries no plaintext`)
    }
    return { name, plaintextUtf8 }
  })
  if (entries.length === 0) return null
  // Absent flags mean the writer predates them, and it only ever wrote the flat envelope store.
  const kind: CredentialStoreKind =
    record.kind === 'vault-record' || record.kind === 'yaml-document' ? record.kind : 'envelope-store'
  return { fileName, entries, wrapped: record.wrapped === true, kind }
}

/**
 * Read the header's `credentials` field.
 *
 * Writers before multiple stores wrote one object or null; this one writes an array. Both are
 * accepted so an archive made by an older Host still restores.
 */
function readCredentials(value: unknown): ArchivedCredentials[] {
  if (value === null || value === undefined) return []
  if (!Array.isArray(value)) {
    const single = readCredentialStore(value)
    return single === null ? [] : [single]
  }
  const stores: ArchivedCredentials[] = []
  for (const item of value) {
    const store = readCredentialStore(item)
    if (store !== null) stores.push(store)
  }
  return stores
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
 * @throws StateBackupError when the frames do not line up with the manifest, or a field is not
 * the shape the manifest contract states. The error never carries the offending bytes.
 */
export function unpackArchive(buffer: Buffer): ArchivePayload {
  const headerLength = readLength(buffer, 0)
  const headerEnd = LENGTH_BYTES + headerLength
  if (headerEnd > buffer.length) malformed('backup payload header is truncated')
  let parsed: unknown
  try {
    parsed = JSON.parse(buffer.subarray(LENGTH_BYTES, headerEnd).toString('utf8'))
  } catch {
    // No `cause`: the input is decrypted header text, which may hold credential plaintext.
    malformed('backup payload header is not readable')
  }
  const header = asRecord(parsed)
  if (header === undefined) malformed('backup payload header is not an object')
  const manifest = readManifest(header.manifest)
  const credentials = readCredentials(header.credentials)

  const bodies: Buffer[] = []
  let offset = headerEnd
  for (const file of manifest.files) {
    const length = readLength(buffer, offset)
    offset += LENGTH_BYTES
    if (offset + length > buffer.length) malformed(`backup entry ${file.path} is truncated`)
    bodies.push(buffer.subarray(offset, offset + length))
    offset += length
  }
  if (offset !== buffer.length) malformed('backup payload has trailing bytes')
  return { manifest, credentials, bodies }
}
