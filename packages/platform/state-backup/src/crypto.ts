/**
 * 复用形态: F5 | 来源: packages/agent/llm/src/vault.ts:754-829 (scrypt + aes-256-gcm 参数)
 * Encrypted container for a state archive: one file, one passphrase, no plaintext key.
 *
 * Layout is `TZSB1\n` + a JSON header line + the ciphertext bytes. The header carries only
 * the KDF parameters; salt, IV, auth tag and ciphertext all sit under the GCM tag, so
 * flipping any byte of the file (magic, header, payload) fails closed with `E29`.
 * @module @tzs/state-backup/crypto
 */

import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto'
import { StateBackupError } from './errors.ts'

/** Container format identifier; also the GCM additional data, so a container cannot be replayed as another format. */
export const BACKUP_FORMAT = 'tzs-state-backup/v1'

const MAGIC = Buffer.from('TZSB1\n', 'ascii')
const KDF = 'scrypt'
const CIPHER = 'aes-256-gcm'
const KEY_BYTES = 32
const SALT_BYTES = 16
const IV_BYTES = 12
const TAG_BYTES = 16
const ADDITIONAL_DATA = Buffer.from(BACKUP_FORMAT, 'utf8')

interface ContainerHeader {
  readonly format: string
  readonly kdf: string
  readonly cipher: string
  readonly salt: string
  readonly iv: string
  readonly tag: string
}

function corrupt(message: string, cause?: unknown): StateBackupError {
  return cause === undefined ? new StateBackupError(message) : new StateBackupError(message, { cause })
}

function readField(record: Record<string, unknown>, key: string): string {
  const value = record[key]
  if (typeof value !== 'string' || value === '') throw corrupt(`backup container header is missing ${key}`)
  return value
}

function decodeField(record: Record<string, unknown>, key: string, bytes: number): Buffer {
  const raw = Buffer.from(readField(record, key), 'base64')
  if (raw.length !== bytes) throw corrupt(`backup container header field ${key} has the wrong length`)
  return raw
}

function parseHeader(text: string): ContainerHeader {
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
  if (readField(record, 'kdf') !== KDF) throw corrupt(`unsupported backup KDF ${readField(record, 'kdf')}`)
  if (readField(record, 'cipher') !== CIPHER) throw corrupt(`unsupported backup cipher ${readField(record, 'cipher')}`)
  // Decode once so a malformed base64 field fails before scrypt spends its cost.
  decodeField(record, 'salt', SALT_BYTES)
  decodeField(record, 'iv', IV_BYTES)
  decodeField(record, 'tag', TAG_BYTES)
  return {
    format,
    kdf: KDF,
    cipher: CIPHER,
    salt: readField(record, 'salt'),
    iv: readField(record, 'iv'),
    tag: readField(record, 'tag'),
  }
}

/**
 * Encrypt an archive payload into container bytes.
 * @param payload - packed archive (header frame plus file bodies).
 * @param passphrase - user passphrase; never written anywhere.
 * @returns the complete container file bytes.
 */
export function encryptContainer(payload: Buffer, passphrase: string): Buffer {
  const salt = randomBytes(SALT_BYTES)
  const iv = randomBytes(IV_BYTES)
  const key = scryptSync(passphrase, salt, KEY_BYTES)
  const cipher = createCipheriv(CIPHER, key, iv)
  cipher.setAAD(ADDITIONAL_DATA)
  const body = Buffer.concat([cipher.update(payload), cipher.final()])
  const header: ContainerHeader = {
    format: BACKUP_FORMAT,
    kdf: KDF,
    cipher: CIPHER,
    salt: salt.toString('base64'),
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
  }
  return Buffer.concat([MAGIC, Buffer.from(JSON.stringify(header), 'utf8'), Buffer.from('\n'), body])
}

/**
 * Decrypt container bytes.
 * @param file - complete container file bytes.
 * @param passphrase - user passphrase.
 * @returns the packed archive payload.
 * @throws StateBackupError when the file is not a container, the passphrase is wrong, or any byte was altered.
 */
export function decryptContainer(file: Buffer, passphrase: string): Buffer {
  if (file.length <= MAGIC.length || !file.subarray(0, MAGIC.length).equals(MAGIC)) {
    throw corrupt('not a backup container')
  }
  const headerEnd = file.indexOf(0x0a, MAGIC.length)
  if (headerEnd < 0) throw corrupt('backup container header is truncated')
  const header = parseHeader(file.subarray(MAGIC.length, headerEnd).toString('utf8'))
  const body = file.subarray(headerEnd + 1)
  if (body.length === 0) throw corrupt('backup container has no payload')
  try {
    const key = scryptSync(passphrase, Buffer.from(header.salt, 'base64'), KEY_BYTES)
    const decipher = createDecipheriv(CIPHER, key, Buffer.from(header.iv, 'base64'))
    decipher.setAAD(ADDITIONAL_DATA)
    decipher.setAuthTag(Buffer.from(header.tag, 'base64'))
    return Buffer.concat([decipher.update(body), decipher.final()])
  } catch (error) {
    // Wrong passphrase and a flipped ciphertext byte are indistinguishable here on purpose:
    // telling them apart would leak whether a guess was close.
    throw corrupt('backup container cannot be opened: wrong passphrase or corrupted file', error)
  }
}
