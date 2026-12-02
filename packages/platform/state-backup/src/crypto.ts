/**
 * 复用形态: F5 | 来源: packages/agent/llm/src/vault.ts:754-829 (scrypt + aes-256-gcm 参数)
 * Encrypted container for a state archive: one file, one passphrase, no plaintext key.
 *
 * Layout is `TZSB1\n` + a JSON header line + ciphertext + auth tag. The header carries the
 * KDF parameters, and the magic plus the header bytes exactly as written are the GCM
 * additional data — so flipping a byte of the header, re-indenting it, or swapping the
 * magic fails closed with `E29` instead of decoding to a different key or IV.
 * @module @tzs/state-backup/crypto
 */

import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto'
import { StateBackupError } from './errors.ts'

/** Container format identifier; also part of the GCM additional data, so a container cannot be replayed as another format. */
export const BACKUP_FORMAT = 'tzs-state-backup/v1'

const MAGIC = Buffer.from('TZSB1\n', 'ascii')
const KDF = 'scrypt'
const CIPHER = 'aes-256-gcm'
const KEY_BYTES = 32
const SALT_BYTES = 16
const IV_BYTES = 12
const TAG_BYTES = 16
const NEWLINE = 0x0a
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/

/** Header as it is serialized; salt and IV are base64 so the line stays printable ASCII. */
interface ContainerHeader {
  readonly format: string
  readonly kdf: string
  readonly cipher: string
  readonly salt: string
  readonly iv: string
}

/** Header after validation, with the base64 fields already decoded. */
interface ParsedHeader {
  readonly salt: Buffer
  readonly iv: Buffer
}

function corrupt(message: string, cause?: unknown): StateBackupError {
  return cause === undefined ? new StateBackupError(message) : new StateBackupError(message, { cause })
}

/**
 * Refuse a passphrase that carries no entropy at all. An empty string still derives a key,
 * so it would produce an archive anyone can open.
 */
function assertPassphrase(passphrase: string): void {
  if (passphrase.trim() === '') throw corrupt('backup passphrase must not be empty')
}

function readField(record: Record<string, unknown>, key: string): string {
  const value = record[key]
  if (typeof value !== 'string' || value === '') throw corrupt(`backup container header is missing ${key}`)
  return value
}

/**
 * Decode a base64 header field, rejecting anything a lenient decoder would silently repair.
 * @param text - field value as written in the header.
 * @param key - field name, for the error message.
 * @param bytes - exact length the field must decode to.
 */
function decodeField(text: string, key: string, bytes: number): Buffer {
  // `Buffer.from(text, 'base64')` ignores stray characters, so a tampered field could decode
  // to the same salt and slip past the digest; the round trip refuses that.
  if (!BASE64.test(text) || Buffer.from(text, 'base64').toString('base64') !== text) {
    throw corrupt(`backup container header field ${key} is not base64`)
  }
  const raw = Buffer.from(text, 'base64')
  if (raw.length !== bytes) throw corrupt(`backup container header field ${key} has the wrong length`)
  return raw
}

function parseHeader(text: string): ParsedHeader {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw corrupt('backup container header is not readable', error)
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw corrupt('backup container header is not an object')
  }
  const record = parsed as Record<string, unknown>
  const format = readField(record, 'format')
  if (format !== BACKUP_FORMAT) throw corrupt(`unsupported backup container format ${format}`)
  const kdf = readField(record, 'kdf')
  if (kdf !== KDF) throw corrupt(`unsupported backup KDF ${kdf}`)
  const cipher = readField(record, 'cipher')
  if (cipher !== CIPHER) throw corrupt(`unsupported backup cipher ${cipher}`)
  // Decode first so a malformed field fails before scrypt spends its cost.
  const salt = decodeField(readField(record, 'salt'), 'salt', SALT_BYTES)
  const iv = decodeField(readField(record, 'iv'), 'iv', IV_BYTES)
  return { salt, iv }
}

/**
 * Encrypt an archive payload into container bytes.
 * @param payload - packed archive (header frame plus file bodies).
 * @param passphrase - user passphrase; never written anywhere.
 * @returns the complete container file bytes.
 * @throws StateBackupError when the passphrase is blank.
 */
export function encryptContainer(payload: Buffer, passphrase: string): Buffer {
  assertPassphrase(passphrase)
  const salt = randomBytes(SALT_BYTES)
  const iv = randomBytes(IV_BYTES)
  const header: ContainerHeader = {
    format: BACKUP_FORMAT,
    kdf: KDF,
    cipher: CIPHER,
    salt: salt.toString('base64'),
    iv: iv.toString('base64'),
  }
  const headerBytes = Buffer.from(JSON.stringify(header), 'utf8')
  const cipher = createCipheriv(CIPHER, scryptSync(passphrase, salt, KEY_BYTES), iv)
  // The header is authenticated, not just parsed: a re-indented or edited header must not open.
  cipher.setAAD(Buffer.concat([MAGIC, headerBytes]))
  const body = Buffer.concat([cipher.update(payload), cipher.final()])
  return Buffer.concat([MAGIC, headerBytes, Buffer.from([NEWLINE]), body, cipher.getAuthTag()])
}

/**
 * Decrypt container bytes.
 * @param file - complete container file bytes.
 * @param passphrase - user passphrase.
 * @returns the packed archive payload.
 * @throws StateBackupError when the file is not a container, the passphrase is wrong or blank,
 * or any byte of the magic, header, ciphertext or auth tag was altered.
 */
export function decryptContainer(file: Buffer, passphrase: string): Buffer {
  if (file.length <= MAGIC.length || !file.subarray(0, MAGIC.length).equals(MAGIC)) {
    throw corrupt('not a backup container')
  }
  const headerEnd = file.indexOf(NEWLINE, MAGIC.length)
  if (headerEnd < 0) throw corrupt('backup container header is truncated')
  const headerBytes = file.subarray(MAGIC.length, headerEnd)
  const header = parseHeader(headerBytes.toString('utf8'))
  const bodyEnd = file.length - TAG_BYTES
  if (bodyEnd <= headerEnd + 1) throw corrupt('backup container has no payload')
  const body = file.subarray(headerEnd + 1, bodyEnd)
  assertPassphrase(passphrase)
  try {
    const decipher = createDecipheriv(CIPHER, scryptSync(passphrase, header.salt, KEY_BYTES), header.iv)
    decipher.setAAD(Buffer.concat([MAGIC, headerBytes]))
    decipher.setAuthTag(file.subarray(bodyEnd))
    return Buffer.concat([decipher.update(body), decipher.final()])
  } catch (error) {
    // Wrong passphrase and a flipped ciphertext byte are indistinguishable here on purpose:
    // telling them apart would leak whether a guess was close.
    throw corrupt('backup container cannot be opened: wrong passphrase or corrupted file', error)
  }
}
