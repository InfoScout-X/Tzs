/**
 * Atomic `0o600` credential file vault with `.dismissed.json` resurrection
 * tombstones, self-contained JSON backup export/import, path-traversal
 * validation, and `@tzs/outbound-guard` secret redaction for diagnostics.
 * @module @tzs/llm/vault
 */

import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto'
import { mkdir, readdir, readFile, rm } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { z } from 'zod'
import { withFileLock, writeFileAtomic } from '@tzs/atomic-write'
import { utcNow, V03_ERROR_CODES, type OsSealBackend, type OsSealPolicyMode, type SealedCredentialEnvelope } from '@tzs/contracts'
import { TzsError } from '@tzs/error'
import { REDACTION_PLACEHOLDER, redactUnknown } from '@tzs/outbound-guard'
import { isEnoent } from './utils.ts'

const CREDENTIAL_FILE_MODE = 0o600
const VAULT_DIR_MODE = 0o700
const DISMISSED_FILENAME = '.dismissed.json'
const ACCOUNT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const WINDOWS_RESERVED_BASENAME_PATTERN = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i
const SENSITIVE_KEY_PATTERN = /(?:token|secret|key|password|passwd|cookie|auth|credential|bearer|private|session)/i
const LIST_READ_CONCURRENCY = 8
const ENCRYPTED_BACKUP_FORMAT = 'tzs-vault-encrypted/v1' as const
const SCRYPT_KEY_BYTES = 32
const AES_GCM_IV_BYTES = 12
const SCRYPT_SALT_BYTES = 16
const SEAL_FORMAT = 'tzs-os-sealed/v1'
const SEAL_FIELDS = ['backend', 'keyScope', 'payloadBase64', 'sealedAt'] as const

/** Machine-routable error codes thrown by {@link CredentialVault}. */
export type CredentialVaultErrorCode =
  | 'INVALID_ACCOUNT_ID'
  | 'ACCOUNT_DISMISSED'
  | 'INVALID_CREDENTIAL_RECORD'
  | 'INVALID_BACKUP_PAYLOAD'
  | typeof V03_ERROR_CODES.E18
  | typeof V03_ERROR_CODES.E19

/** Domain error raised by {@link CredentialVault} operations. */
export class CredentialVaultError extends TzsError {
  override readonly code: CredentialVaultErrorCode

  constructor(code: CredentialVaultErrorCode, message: string, options?: ErrorOptions) {
    super(message, code, options)
    this.code = code
  }
}

function osSealUnavailable(): CredentialVaultError {
  return new CredentialVaultError(V03_ERROR_CODES.E18, 'OS credential sealing is unavailable')
}

function osSealDecryptFailed(): CredentialVaultError {
  return new CredentialVaultError(V03_ERROR_CODES.E19, 'OS credential decryption failed')
}

function claimsSealedData(data: Readonly<Record<string, unknown>>): boolean {
  return (typeof data['format'] === 'string' && data['format'].startsWith('tzs-os-sealed/'))
    || ((data['backend'] === 'electron-safe-storage' || data['backend'] === 'win32-dpapi')
      && SEAL_FIELDS.every(field => Object.hasOwn(data, field)))
}

function parseSealedData(data: unknown): SealedCredentialEnvelope {
  const envelope = SealedDataSchema.safeParse(data)
  if (!envelope.success) throw osSealDecryptFailed()
  const bytes = Buffer.from(envelope.data.payloadBase64, 'base64')
  try {
    if (bytes.toString('base64') !== envelope.data.payloadBase64) throw osSealDecryptFailed()
  } finally {
    bytes.fill(0)
  }
  return envelope.data
}

const SealedDataSchema = z.strictObject({
  format: z.literal(SEAL_FORMAT),
  backend: z.enum(['electron-safe-storage', 'win32-dpapi']),
  keyScope: z.string().refine(value => value.trim() !== ''),
  payloadBase64: z.string().min(1),
  sealedAt: z.iso.datetime({ precision: 0 }).or(z.iso.datetime({ precision: 3 })),
})

const CredentialDataSchema = z.record(z.string(), z.unknown())
const StoredCredentialSchema = z.object({
  schemaVersion: z.literal(1),
  accountId: z.string().min(1),
  provider: z.string().min(1),
  label: z.string().optional(),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
  data: CredentialDataSchema,
})

const DismissedEntrySchema = z.object({
  dismissedAt: z.string().min(1),
  reason: z.string().optional(),
})

const DismissedLedgerSchema = z.object({
  schemaVersion: z.literal(1),
  dismissed: z.record(z.string(), DismissedEntrySchema),
})

const CredentialVaultBackupSchema = z.object({
  schemaVersion: z.literal(1),
  exportedAt: z.string().min(1),
  accounts: z.array(StoredCredentialSchema),
  dismissed: z.record(z.string(), DismissedEntrySchema),
})

const EncryptedVaultBackupSchema = z.object({
  format: z.literal(ENCRYPTED_BACKUP_FORMAT),
  kdf: z.literal('scrypt'),
  cipher: z.literal('aes-256-gcm'),
  salt: z.string().min(1),
  iv: z.string().min(1),
  tag: z.string().min(1),
  ciphertext: z.string().min(1),
})

/** Authenticated encrypted backup envelope produced by {@link CredentialVault.exportEncryptedBackup}. */
export interface EncryptedCredentialVaultBackup {
  readonly format: typeof ENCRYPTED_BACKUP_FORMAT
  readonly kdf: 'scrypt'
  readonly cipher: 'aes-256-gcm'
  readonly salt: string
  readonly iv: string
  readonly tag: string
  readonly ciphertext: string
}

/** One credential record stored on disk as `<accountId>.json` (`0o600`). */
export interface StoredCredential<TData = Readonly<Record<string, unknown>>> {
  readonly schemaVersion: 1
  readonly accountId: string
  readonly provider: string
  readonly label?: string
  readonly createdAt: string
  readonly updatedAt: string
  readonly data: TData
}

/** Input accepted by {@link CredentialVault.save} and {@link CredentialVault.syncDiscovered}. */
export interface SaveCredentialInput {
  readonly accountId: string
  readonly provider: string
  readonly label?: string
  readonly data: Readonly<Record<string, unknown>>
}

/** One tombstone entry persisted in `.dismissed.json`. */
export interface DismissedAccountEntry {
  readonly dismissedAt: string
  readonly reason?: string
}

/** On-disk `.dismissed.json` schema preventing deleted accounts from resurrecting. */
export interface DismissedLedger {
  readonly schemaVersion: 1
  readonly dismissed: Readonly<Record<string, DismissedAccountEntry>>
}

/** Self-contained portable backup bundle produced by {@link CredentialVault.exportBackup}. */
export interface CredentialVaultBackup {
  readonly schemaVersion: 1
  readonly exportedAt: string
  readonly accounts: readonly StoredCredential[]
  readonly dismissed: Readonly<Record<string, DismissedAccountEntry>>
}

/** Summary returned by {@link CredentialVault.importBackup}. */
export interface ImportBackupResult {
  readonly imported: readonly string[]
  readonly skippedDismissed: readonly string[]
  readonly skippedExisting: readonly string[]
}

/** Redacted diagnostic view of one stored account. */
export interface RedactedCredentialSummary {
  readonly accountId: string
  readonly provider: string
  readonly label?: string
  readonly createdAt: string
  readonly updatedAt: string
  readonly data: Readonly<Record<string, unknown>>
}

/** Redacted diagnostic snapshot returned by {@link CredentialVault.diagnose}. */
export interface CredentialVaultDiagnostics {
  readonly baseDir: string
  readonly accountCount: number
  readonly dismissedCount: number
  readonly dismissedAccountIds: readonly string[]
  readonly accounts: readonly RedactedCredentialSummary[]
}

/** Options for constructing a {@link CredentialVault}. */
export interface CredentialVaultOptions {
  /** Directory storing `<accountId>.json` files and `.dismissed.json`. */
  readonly baseDir: string
  /** Optional clock for deterministic timestamps in tests. */
  readonly now?: () => number
  /** Configured vaults default to strict writes. */
  readonly sealer?: OsSealBackend
  readonly sealPolicyMode?: OsSealPolicyMode
  /** Called when an explicit warn-plaintext write falls back. */
  readonly onSealWarning?: (code: typeof V03_ERROR_CODES.E18) => void
}

/**
 * Validate an account identifier strictly against path traversal, NUL bytes,
 * path separators, and reserved filenames.
 *
 * @param accountId - Candidate account identifier.
 * @returns The validated account identifier.
 * @throws {CredentialVaultError} `INVALID_ACCOUNT_ID` when validation fails.
 */
export function validateAccountId(accountId: string): string {
  if (
    accountId === ''
    || accountId.includes('\0')
    || accountId.includes('/')
    || accountId.includes('\\')
    || accountId.includes('..')
    || !ACCOUNT_ID_PATTERN.test(accountId)
  ) {
    throw new CredentialVaultError(
      'INVALID_ACCOUNT_ID',
      `Invalid account identifier: must match ${ACCOUNT_ID_PATTERN.source} without path traversal`,
    )
  }
  if (WINDOWS_RESERVED_BASENAME_PATTERN.test(accountId)) {
    throw new CredentialVaultError(
      'INVALID_ACCOUNT_ID',
      'Invalid account identifier: reserved operating system device name',
    )
  }
  return accountId
}

function redactSensitiveSubtree(node: unknown, seen: WeakMap<object, unknown>): unknown {
  if (typeof node === 'string' || typeof node === 'number') {
    return REDACTION_PLACEHOLDER
  }
  if (typeof node !== 'object' || node === null) {
    return node
  }
  const cached = seen.get(node)
  if (cached !== undefined) {
    return cached
  }
  if (Array.isArray(node)) {
    const copy: unknown[] = []
    seen.set(node, copy)
    for (const item of node) {
      copy.push(redactSensitiveSubtree(item, seen))
    }
    return copy
  }
  const copy: Record<string, unknown> = {}
  seen.set(node, copy)
  for (const [key, val] of Object.entries(node)) {
    copy[key] = redactSensitiveSubtree(val, seen)
  }
  return copy
}

function redactByKeyAndPattern(value: unknown): unknown {
  const patternRedacted = redactUnknown(value).value
  const seen = new WeakMap<object, unknown>()

  function walk(node: unknown): unknown {
    if (typeof node !== 'object' || node === null) {
      return node
    }
    const cached = seen.get(node)
    if (cached !== undefined) {
      return cached
    }
    if (Array.isArray(node)) {
      const copy: unknown[] = []
      seen.set(node, copy)
      for (const item of node) {
        copy.push(walk(item))
      }
      return copy
    }
    const copy: Record<string, unknown> = {}
    seen.set(node, copy)
    for (const [key, val] of Object.entries(node)) {
      if (SENSITIVE_KEY_PATTERN.test(key)) {
        copy[key] = redactSensitiveSubtree(val, new WeakMap<object, unknown>())
      } else {
        copy[key] = walk(val)
      }
    }
    return copy
  }

  return walk(patternRedacted)
}

/**
 * Redact secrets inside any diagnostic structure using both
 * `@tzs/outbound-guard` pattern rules and sensitive key-name masking.
 *
 * @param value - Diagnostic payload to sanitize.
 * @returns Deep copy with all secrets replaced by `[REDACTED]`.
 */
export function redactCredentialDiagnostics<T>(value: T): T {
  return redactByKeyAndPattern(value) as T
}

/**
 * Crash-safe `0o600` credential file vault backed by `@tzs/atomic-write`,
 * tombstone persistence in `.dismissed.json`, portable JSON backup
 * export/import, and redacted diagnostics.
 */
export class CredentialVault {
  readonly baseDir: string
  private readonly now: () => number
  private readonly sealing: Pick<CredentialVaultOptions, 'sealer' | 'sealPolicyMode' | 'onSealWarning'>

  constructor(options: CredentialVaultOptions) {
    this.baseDir = resolve(options.baseDir)
    this.now = options.now ?? Date.now
    this.sealing = options
  }

  private resolveAccountPath(accountId: string): string {
    const validId = validateAccountId(accountId)
    const filename = `${validId}.json`
    const fullPath = resolve(this.baseDir, filename)
    const rel = relative(this.baseDir, fullPath)
    if (rel.startsWith('..') || isAbsolute(rel) || rel !== filename) {
      throw new CredentialVaultError(
        'INVALID_ACCOUNT_ID',
        'Account path escapes vault base directory',
      )
    }
    return fullPath
  }

  private get dismissedPath(): string {
    return join(this.baseDir, DISMISSED_FILENAME)
  }

  private async ensureBaseDir(): Promise<void> {
    await mkdir(this.baseDir, { recursive: true, mode: VAULT_DIR_MODE })
  }

  private async readDismissedLedger(): Promise<DismissedLedger> {
    try {
      const raw = await readFile(this.dismissedPath, 'utf8')
      const parsed: unknown = JSON.parse(raw)
      const result = DismissedLedgerSchema.safeParse(parsed)
      if (!result.success) {
        return { schemaVersion: 1, dismissed: {} }
      }
      const normalized: Record<string, DismissedAccountEntry> = {}
      for (const [key, entry] of Object.entries(result.data.dismissed)) {
        normalized[key] = {
          dismissedAt: entry.dismissedAt,
          ...(entry.reason === undefined ? {} : { reason: entry.reason }),
        }
      }
      return { schemaVersion: 1, dismissed: normalized }
    } catch (error) {
      if (isEnoent(error)) {
        return { schemaVersion: 1, dismissed: {} }
      }
      throw error
    }
  }

  private async updateDismissedLedger(
    mutator: (current: Record<string, DismissedAccountEntry>) => boolean,
  ): Promise<void> {
    await this.ensureBaseDir()
    await withFileLock(this.dismissedPath, async () => {
      const ledger = await this.readDismissedLedger()
      const mutable: Record<string, DismissedAccountEntry> = { ...ledger.dismissed }
      const changed = mutator(mutable)
      if (!changed) {
        return
      }
      const next: DismissedLedger = {
        schemaVersion: 1,
        dismissed: mutable,
      }
      await writeFileAtomic(
        this.dismissedPath,
        `${JSON.stringify(next, null, 2)}\n`,
        { mode: CREDENTIAL_FILE_MODE, dirMode: VAULT_DIR_MODE },
      )
    })
  }

  /**
   * Check whether an account identifier is currently recorded in `.dismissed.json`.
   *
   * @param accountId - Account identifier to inspect.
   * @returns `true` if the account has an active dismissal tombstone.
   */
  async isDismissed(accountId: string): Promise<boolean> {
    const validId = validateAccountId(accountId)
    const ledger = await this.readDismissedLedger()
    return Object.hasOwn(ledger.dismissed, validId)
  }

  /**
   * List all dismissed account identifiers currently recorded in `.dismissed.json`.
   *
   * @returns Sorted list of dismissed account IDs.
   */
  async listDismissed(): Promise<readonly string[]> {
    const ledger = await this.readDismissedLedger()
    return Object.keys(ledger.dismissed).sort()
  }

  /**
   * Remove a dismissal tombstone so an account may be added again.
   *
   * @param accountId - Account identifier to un-dismiss.
   * @returns `true` if a tombstone existed and was removed.
   */
  async clearDismissed(accountId: string): Promise<boolean> {
    const validId = validateAccountId(accountId)
    let removed = false
    await this.updateDismissedLedger((dismissed) => {
      if (!Object.hasOwn(dismissed, validId)) {
        return false
      }
      const nextEntries = Object.entries(dismissed).filter(([k]) => k !== validId)
      for (const key of Object.keys(dismissed)) {
        // Rebuild without dynamic delete lint issues by mutating only via clear+repopulate.
        Reflect.deleteProperty(dismissed, key)
      }
      for (const [k, v] of nextEntries) {
        dismissed[k] = v
      }
      removed = true
      return true
    })
    return removed
  }

  /**
   * Read one stored credential by account identifier.
   *
   * @param accountId - Account identifier.
   * @returns Stored credential record, or `undefined` if not present.
   * @throws {CredentialVaultError} `INVALID_ACCOUNT_ID` or `INVALID_CREDENTIAL_RECORD`.
   */
  async get(accountId: string): Promise<StoredCredential | undefined> {
    const filePath = this.resolveAccountPath(accountId)
    const record = await this.readAccount(filePath, accountId)
    if (!record) return undefined
    if (claimsSealedData(record.data)) return this.unsealAccount(record)
    const sealer = await this.availableSealer()
    if (!sealer) return record

    return withFileLock(filePath, async () => {
      const current = await this.readAccount(filePath, accountId)
      if (!current) return undefined
      if (claimsSealedData(current.data)) return this.unsealAccount(current)
      await this.writeAccount(filePath, await this.sealAccount(current, sealer))
      return current
    }, { waitMs: 5_000 })
  }

  private async readAccount(filePath: string, accountId: string): Promise<StoredCredential | undefined> {
    let raw: string
    try {
      raw = await readFile(filePath, 'utf8')
    } catch (error) {
      if (isEnoent(error)) {
        return undefined
      }
      throw error
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      throw new CredentialVaultError(
        'INVALID_CREDENTIAL_RECORD',
        `Malformed JSON in credential file for account ${accountId}`,
      )
    }
    const result = StoredCredentialSchema.safeParse(parsed)
    if (!result.success) {
      throw new CredentialVaultError(
        'INVALID_CREDENTIAL_RECORD',
        `Credential file for account ${accountId} failed schema validation`,
      )
    }
    return {
      schemaVersion: 1,
      accountId: result.data.accountId,
      provider: result.data.provider,
      ...(result.data.label === undefined ? {} : { label: result.data.label }),
      createdAt: result.data.createdAt,
      updatedAt: result.data.updatedAt,
      data: result.data.data,
    }
  }

  private async availableSealer(): Promise<OsSealBackend | undefined> {
    const sealer = this.sealing.sealer
    try {
      if (sealer && sealer.kind !== 'unavailable' && await sealer.isAvailable()) return sealer
    } catch {
      // Backend failures can carry credential material.
    }
    return undefined
  }

  private async unsealAccount(record: StoredCredential): Promise<StoredCredential> {
    const envelope = parseSealedData(record.data)
    const sealer = await this.availableSealer()
    if (!sealer) throw osSealUnavailable()
    if (sealer.kind !== envelope.backend) throw osSealDecryptFailed()
    try {
      const data = CredentialDataSchema.parse(JSON.parse(await sealer.unseal(JSON.stringify(envelope))))
      return { ...record, data }
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === V03_ERROR_CODES.E18) throw osSealUnavailable()
      throw osSealDecryptFailed()
    }
  }

  private async sealAccount(record: StoredCredential, sealer: OsSealBackend): Promise<StoredCredential<SealedCredentialEnvelope>> {
    try {
      const data = parseSealedData(JSON.parse(await sealer.seal(JSON.stringify(record.data))))
      if (data.backend === sealer.kind) return { ...record, data }
    } catch {
      // Discard backend and JSON errors before crossing the vault boundary.
    }
    throw osSealUnavailable()
  }

  private async prepareWrite(record: StoredCredential, existing?: StoredCredential): Promise<StoredCredential<unknown>> {
    if (!this.sealing.sealer) {
      if (existing && claimsSealedData(existing.data)) throw osSealUnavailable()
      if (claimsSealedData(record.data)) throw osSealDecryptFailed()
      return record
    }
    const sealer = await this.availableSealer()
    if (sealer) return this.sealAccount(record, sealer)
    if (this.sealing.sealPolicyMode !== 'warn-plaintext') throw osSealUnavailable()
    if (claimsSealedData(record.data)) throw osSealDecryptFailed()
    if (this.sealing.onSealWarning) this.sealing.onSealWarning(V03_ERROR_CODES.E18)
    else process.emitWarning('OS credential sealing is unavailable; storing plaintext', { code: V03_ERROR_CODES.E18 })
    return record
  }

  private async writeAccount(filePath: string, record: StoredCredential<unknown>): Promise<void> {
    await writeFileAtomic(
      filePath,
      `${JSON.stringify(record, null, 2)}\n`,
      { mode: CREDENTIAL_FILE_MODE, dirMode: VAULT_DIR_MODE },
    )
  }

  /**
   * List all valid credential records stored in the vault, sorted by `accountId`.
   *
   * @param filter - Optional provider filter.
   * @returns Stored credential records.
   */
  async list(filter?: { readonly provider?: string }): Promise<readonly StoredCredential[]> {
    let entries: string[]
    try {
      entries = await readdir(this.baseDir)
    } catch (error) {
      if (isEnoent(error)) {
        return []
      }
      throw error
    }

    const accountIds: string[] = []
    for (const filename of entries.sort()) {
      if (!filename.endsWith('.json') || filename === DISMISSED_FILENAME || filename.startsWith('.')) {
        continue
      }
      const accountId = filename.slice(0, -'.json'.length)
      if (!ACCOUNT_ID_PATTERN.test(accountId) || WINDOWS_RESERVED_BASENAME_PATTERN.test(accountId)) {
        continue
      }
      accountIds.push(accountId)
    }

    const records: StoredCredential[] = []
    for (let offset = 0; offset < accountIds.length; offset += LIST_READ_CONCURRENCY) {
      const batch = accountIds.slice(offset, offset + LIST_READ_CONCURRENCY)
      const batchResults = await Promise.all(batch.map(id => this.get(id)))
      for (const record of batchResults) {
        if (record === undefined) continue
        if (filter?.provider !== undefined && record.provider !== filter.provider) continue
        records.push(record)
      }
    }
    return records
  }

  /**
   * Atomically persist a credential file with `0o600` permissions.
   * Refuses to resurrect a dismissed account unless `allowResurrect: true` is passed.
   * Serialized with {@link withFileLock} against concurrent deletes of the same account.
   *
   * @param input - Credential payload to store.
   * @param options - Set `allowResurrect: true` to explicitly clear a tombstone and save.
   * @returns The persisted credential record.
   * @throws {CredentialVaultError} `INVALID_ACCOUNT_ID` or `ACCOUNT_DISMISSED`.
   */
  async save(
    input: SaveCredentialInput,
    options?: { readonly allowResurrect?: boolean },
  ): Promise<StoredCredential> {
    const filePath = this.resolveAccountPath(input.accountId)
    await this.ensureBaseDir()
    return await withFileLock(
      filePath,
      async () => {
        const dismissed = await this.isDismissed(input.accountId)
        if (dismissed && options?.allowResurrect !== true) {
          throw new CredentialVaultError(
            'ACCOUNT_DISMISSED',
            `Account ${input.accountId} was dismissed and will not be resurrected without explicit override`,
          )
        }

        const existing = await this.readAccount(filePath, input.accountId)
        const timestamp = utcNow(this.now)
        const record: StoredCredential = {
          schemaVersion: 1,
          accountId: input.accountId,
          provider: input.provider,
          ...(input.label === undefined ? {} : { label: input.label }),
          createdAt: existing?.createdAt ?? timestamp,
          updatedAt: timestamp,
          data: { ...input.data },
        }

        await this.writeAccount(filePath, await this.prepareWrite(record, existing))
        if (dismissed) await this.clearDismissed(input.accountId)
        return record
      },
      { waitMs: 5_000 },
    )
  }

  /**
   * Save a discovered/auto-imported credential only if it has NOT been
   * dismissed in `.dismissed.json`.
   *
   * @param input - Discovered credential payload.
   * @returns `true` if saved, or `false` if skipped due to a dismissal tombstone.
   */
  async syncDiscovered(input: SaveCredentialInput): Promise<boolean> {
    validateAccountId(input.accountId)
    if (await this.isDismissed(input.accountId)) {
      return false
    }
    try {
      await this.save(input)
      return true
    } catch (error) {
      if (error instanceof CredentialVaultError && error.code === 'ACCOUNT_DISMISSED') {
        return false
      }
      throw error
    }
  }

  /**
   * Delete a stored credential file and (by default) record a tombstone in
   * `.dismissed.json` so auto-discovery cannot silently resurrect it.
   * Serialized with {@link withFileLock} against concurrent saves of the same account.
   *
   * @param accountId - Account identifier to delete.
   * @param options - Optional tombstone flag (default `true`) and English reason.
   * @returns `true` if an on-disk credential file existed and was removed.
   */
  async delete(
    accountId: string,
    options?: { readonly tombstone?: boolean; readonly reason?: string },
  ): Promise<boolean> {
    const filePath = this.resolveAccountPath(accountId)
    await this.ensureBaseDir()
    return await withFileLock(
      filePath,
      async () => {
        const existed = (await this.readAccount(filePath, accountId)) !== undefined
        await rm(filePath, { force: true })

        if (options?.tombstone !== false) {
          const dismissedAt = utcNow(this.now)
          await this.updateDismissedLedger((dismissed) => {
            dismissed[accountId] = {
              dismissedAt,
              ...(options?.reason === undefined ? {} : { reason: options.reason }),
            }
            return true
          })
        }
        return existed
      },
      { waitMs: 5_000 },
    )
  }

  /**
   * Export a self-contained backup bundle containing all stored credentials
   * and `.dismissed.json` tombstones.
   *
   * @returns Structured backup object.
   */
  async exportBackup(): Promise<CredentialVaultBackup> {
    if (this.sealing.sealer) {
      throw new CredentialVaultError('INVALID_BACKUP_PAYLOAD', 'OS-backed vault backups require passphrase encryption')
    }
    return this.backupSnapshot()
  }

  private async backupSnapshot(): Promise<CredentialVaultBackup> {
    const [accounts, ledger] = await Promise.all([
      this.list(),
      this.readDismissedLedger(),
    ])
    return {
      schemaVersion: 1,
      exportedAt: utcNow(this.now),
      accounts,
      dismissed: ledger.dismissed,
    }
  }

  /**
   * Export a self-contained JSON string backup of the vault.
   *
   * @returns Pretty-printed JSON backup string.
   */
  async exportBackupJson(): Promise<string> {
    const backup = await this.exportBackup()
    return `${JSON.stringify(backup, null, 2)}\n`
  }

  /**
   * Import credentials and tombstones from a self-contained backup object or
   * JSON string. Tombstones are merged first so dismissed accounts stay
   * dismissed by default (`respectDismissed: true`).
   *
   * @param input - Backup JSON string or {@link CredentialVaultBackup} object.
   * @param options - Import conflict and tombstone handling flags.
   * @returns Lists of imported, skipped-dismissed, and skipped-existing account IDs.
   * @throws {CredentialVaultError} `INVALID_BACKUP_PAYLOAD` or `INVALID_ACCOUNT_ID`.
   */
  async importBackup(
    input: string | CredentialVaultBackup,
    options?: { readonly overwrite?: boolean; readonly respectDismissed?: boolean },
  ): Promise<ImportBackupResult> {
    let rawParsed: unknown = input
    if (typeof input === 'string') {
      try {
        rawParsed = JSON.parse(input)
      } catch {
        throw new CredentialVaultError('INVALID_BACKUP_PAYLOAD', 'Backup JSON could not be parsed')
      }
    }

    const parsed = CredentialVaultBackupSchema.safeParse(rawParsed)
    if (!parsed.success) {
      throw new CredentialVaultError(
        'INVALID_BACKUP_PAYLOAD',
        'Backup payload failed schema validation',
      )
    }

    const overwrite = options?.overwrite ?? false
    const respectDismissed = options?.respectDismissed ?? true

    // Validate all IDs upfront before writing anything.
    for (const dismissedId of Object.keys(parsed.data.dismissed)) {
      validateAccountId(dismissedId)
    }
    for (const account of parsed.data.accounts) {
      validateAccountId(account.accountId)
    }

    // Merge incoming tombstones into local .dismissed.json.
    if (Object.keys(parsed.data.dismissed).length > 0) {
      await this.updateDismissedLedger((localDismissed) => {
        let changed = false
        for (const [id, entry] of Object.entries(parsed.data.dismissed)) {
          if (!Object.hasOwn(localDismissed, id)) {
            localDismissed[id] = {
              dismissedAt: entry.dismissedAt,
              ...(entry.reason === undefined ? {} : { reason: entry.reason }),
            }
            changed = true
          }
        }
        return changed
      })
    }

    const result = { imported: [] as string[], skippedDismissed: [] as string[], skippedExisting: [] as string[] }
    if (parsed.data.accounts.length > 0) await this.ensureBaseDir()
    for (const account of parsed.data.accounts) {
      const { accountId, label, ...fields } = account
      const filePath = this.resolveAccountPath(accountId)
      const outcome = await withFileLock(filePath, async () => {
        const dismissed = await this.isDismissed(accountId)
        if (dismissed && respectDismissed) return 'skippedDismissed'
        const existing = await this.readAccount(filePath, accountId)
        if (existing !== undefined && !overwrite) return 'skippedExisting'
        const record = { ...fields, accountId, ...(label === undefined ? {} : { label }) }
        await this.writeAccount(filePath, await this.prepareWrite(record, existing))
        if (dismissed) await this.clearDismissed(accountId)
        return 'imported'
      }, { waitMs: 5_000 })
      result[outcome].push(accountId)
    }
    return result
  }

  /**
   * Export an AES-256-GCM authenticated encrypted backup envelope derived from
   * `passphrase` via `scrypt`, protecting secrets at rest when exported to disk.
   *
   * @param passphrase - Non-empty user passphrase.
   * @returns Encrypted backup envelope safe to write to disk or transfer.
   */
  async exportEncryptedBackup(passphrase: string): Promise<EncryptedCredentialVaultBackup> {
    if (passphrase.trim() === '') {
      throw new CredentialVaultError(
        'INVALID_BACKUP_PAYLOAD',
        'Backup encryption passphrase must be a non-empty string',
      )
    }
    const plaintext = `${JSON.stringify(await this.backupSnapshot(), null, 2)}\n`
    const salt = randomBytes(SCRYPT_SALT_BYTES)
    const iv = randomBytes(AES_GCM_IV_BYTES)
    const key = scryptSync(passphrase, salt, SCRYPT_KEY_BYTES)
    try {
      const cipher = createCipheriv('aes-256-gcm', key, iv)
      const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
      return {
        format: ENCRYPTED_BACKUP_FORMAT,
        kdf: 'scrypt',
        cipher: 'aes-256-gcm',
        salt: salt.toString('base64'),
        iv: iv.toString('base64'),
        tag: cipher.getAuthTag().toString('base64'),
        ciphertext: encrypted.toString('base64'),
      }
    } finally {
      key.fill(0)
    }
  }

  /**
   * Decrypt and import an authenticated encrypted backup envelope produced by
   * {@link exportEncryptedBackup}.
   *
   * @param input - Encrypted envelope object or JSON string.
   * @param passphrase - Passphrase used during export.
   * @param options - Standard import conflict and tombstone flags.
   * @returns Import summary counts.
   * @throws {CredentialVaultError} `INVALID_BACKUP_PAYLOAD` when envelope or passphrase is invalid.
   */
  async importEncryptedBackup(
    input: string | EncryptedCredentialVaultBackup,
    passphrase: string,
    options?: { readonly overwrite?: boolean; readonly respectDismissed?: boolean },
  ): Promise<ImportBackupResult> {
    if (passphrase.trim() === '') {
      throw new CredentialVaultError(
        'INVALID_BACKUP_PAYLOAD',
        'Backup decryption passphrase must be a non-empty string',
      )
    }
    let raw: unknown = input
    if (typeof input === 'string') {
      try {
        raw = JSON.parse(input)
      } catch (error) {
        throw new CredentialVaultError(
          'INVALID_BACKUP_PAYLOAD',
          'Encrypted backup JSON could not be parsed',
          { cause: error },
        )
      }
    }
    const parsed = EncryptedVaultBackupSchema.safeParse(raw)
    if (!parsed.success) {
      throw new CredentialVaultError(
        'INVALID_BACKUP_PAYLOAD',
        'Encrypted backup envelope failed schema validation',
      )
    }
    let plaintext: string
    let key: Buffer | undefined
    let chunk: Buffer | undefined
    let tail: Buffer | undefined
    let bytes: Buffer | undefined
    try {
      const salt = Buffer.from(parsed.data.salt, 'base64')
      const iv = Buffer.from(parsed.data.iv, 'base64')
      const tag = Buffer.from(parsed.data.tag, 'base64')
      const ciphertext = Buffer.from(parsed.data.ciphertext, 'base64')
      key = scryptSync(passphrase, salt, SCRYPT_KEY_BYTES)
      const decipher = createDecipheriv('aes-256-gcm', key, iv)
      decipher.setAuthTag(tag)
      chunk = decipher.update(ciphertext)
      tail = decipher.final()
      bytes = Buffer.concat([chunk, tail])
      plaintext = bytes.toString('utf8')
    } catch {
      throw new CredentialVaultError(
        'INVALID_BACKUP_PAYLOAD',
        'Encrypted backup could not be decrypted (wrong passphrase or tampered ciphertext)',
      )
    } finally {
      key?.fill(0)
      chunk?.fill(0)
      tail?.fill(0)
      bytes?.fill(0)
    }
    return await this.importBackup(plaintext, options)
  }

  /**
   * Return a safe diagnostic snapshot of the vault with all credentials and
   * secret patterns redacted via `@tzs/outbound-guard`.
   *
   * @returns Redacted diagnostic view suitable for logs, `/health`, or bug reports.
   */
  async diagnose(): Promise<CredentialVaultDiagnostics> {
    const [accounts, dismissedAccountIds] = await Promise.all([
      this.list(),
      this.listDismissed(),
    ])
    const redactedAccounts: RedactedCredentialSummary[] = accounts.map(account => ({
      accountId: account.accountId,
      provider: account.provider,
      ...(account.label === undefined ? {} : { label: account.label }),
      createdAt: account.createdAt,
      updatedAt: account.updatedAt,
      data: redactCredentialDiagnostics(account.data),
    }))
    return {
      baseDir: this.baseDir,
      accountCount: redactedAccounts.length,
      dismissedCount: dismissedAccountIds.length,
      dismissedAccountIds,
      accounts: redactedAccounts,
    }
  }
}
