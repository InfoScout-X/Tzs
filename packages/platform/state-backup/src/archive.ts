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

/** Key that marks where a sealed envelope sat in a credential template. */
export const SLOT_KEY = '$slot'

/** Key the earlier single-store writer used to wrap a flat credential map. */
const LEGACY_CONTAINER_KEY = 'credentials'

/**
 * One credential file unwrapped on the source machine, carried in the encrypted header.
 *
 * Two shapes travel. `json` holds a parsed document whose envelope objects became slot markers;
 * `text` holds the file's own bytes with each `tzs-sealed:` value swapped for a placeholder, which
 * is how `<stateDir>/llm/.credentials.yaml` goes across without parsing YAML.
 */
export interface ArchivedCredentialFile {
  /** Path inside the state directory that held the sealed envelopes. */
  readonly fileName: string
  /** Which template the `template` field holds; absent means `json`. */
  readonly format?: 'json' | 'text'
  /** The file with every envelope replaced by a slot marker. */
  readonly template: string
  /** Slot path to plaintext. Plaintext exists only inside this container. */
  readonly slots: readonly { readonly name: string; readonly plaintextUtf8: string }[]
}

/** The payload the container encrypts. */
export interface ArchivePayload {
  readonly manifest: StateBackupManifest
  /** Credential files to re-seal; empty when the export carried none. */
  readonly credentials: readonly ArchivedCredentialFile[]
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

function readCredentialFile(value: unknown): ArchivedCredentialFile | null {
  const record = asRecord(value)
  if (record === undefined) malformed('backup credentials carry a file that is not an object')
  const fileName = record.fileName
  if (typeof fileName !== 'string' || fileName === '') malformed('backup credentials carry no file name')
  const template = record.template
  if (typeof template !== 'string' || template === '') {
    malformed(`backup credential file ${JSON.stringify(fileName)} carries no template`)
  }
  const format = record.format
  if (format !== undefined && format !== 'json' && format !== 'text') {
    malformed(`backup credential file ${JSON.stringify(fileName)} carries an unknown template format`)
  }
  if (!Array.isArray(record.slots)) malformed('backup credentials carry no entries')
  const slots = record.slots.map((item) => {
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
  return slots.length === 0 ? null : { fileName, ...(format === undefined ? {} : { format }), template, slots }
}

/**
 * Read one credential file written by the earlier single-store writer: `{fileName, entries, wrapped}`.
 *
 * Archives made before this writer existed are already on disk, so the flat store is folded back
 * into a template with one slot per entry rather than rejected.
 */
function readLegacyCredentialFile(record: Record<string, unknown>): ArchivedCredentialFile | null {
  const fileName = record.fileName
  if (typeof fileName !== 'string' || fileName === '') malformed('backup credentials carry no file name')
  if (!Array.isArray(record.entries)) malformed('backup credentials carry no entries')
  const slots: { name: string; plaintextUtf8: string }[] = []
  const store: Record<string, unknown> = {}
  for (const item of record.entries) {
    const entry = asRecord(item)
    if (entry === undefined) malformed('backup credentials carry an entry that is not an object')
    const name = entry.name
    const plaintextUtf8 = entry.plaintextUtf8
    if (typeof name !== 'string' || name === '') malformed('backup credentials carry an entry with no name')
    if (typeof plaintextUtf8 !== 'string') {
      malformed(`backup credential ${JSON.stringify(name)} carries no plaintext`)
    }
    slots.push({ name, plaintextUtf8 })
    store[name] = { [SLOT_KEY]: name }
  }
  if (slots.length === 0) return null
  const template = record.wrapped === true ? { [LEGACY_CONTAINER_KEY]: store } : store
  return { fileName, template: JSON.stringify(template), slots }
}

/** Read one credential file entry in either shape: the current template one, or the earlier flat one. */
function readAnyCredentialFile(value: unknown): ArchivedCredentialFile | null {
  const record = asRecord(value)
  if (record === undefined) malformed('backup credentials carry a file that is not an object')
  return record.template === undefined ? readLegacyCredentialFile(record) : readCredentialFile(record)
}

/** Read the credential list. Absent or empty means the export carried no credentials. */
function readCredentials(value: unknown): ArchivedCredentialFile[] {
  if (value === null || value === undefined) return []
  // A whole header can be the old single store rather than a list of them.
  const items = Array.isArray(value) ? value : [value]
  if (!Array.isArray(value) && asRecord(value)?.entries === undefined) {
    malformed('backup credentials are not a list')
  }
  const credentials: ArchivedCredentialFile[] = []
  for (const item of items) {
    const file = readAnyCredentialFile(item)
    if (file !== null) credentials.push(file)
  }
  return credentials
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
