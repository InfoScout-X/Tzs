/**
 * 复用形态: F5 | 来源: packages/agent/llm/src/vault.ts:754-829 (sealed envelope exchange)
 * Cross-machine credential handling for a state archive.
 *
 * An OS-sealed envelope is bound to the machine that sealed it: Windows DPAPI ties the key
 * to the user SID, so a container restored on a new machine would hold credentials nobody
 * can unseal. The archive therefore carries *unwrapped* plaintext inside the encrypted
 * container, and the new machine seals it again with its own backend. Plaintext only ever
 * lives in memory here — never a temporary file, never an error message.
 *
 * Two on-disk shapes exist. `credentials.json` is a map of `name -> envelope`. A
 * `CredentialVault` account file is one record whose `data` field holds the envelope; that
 * record's own fields have to survive the round trip, so the whole record travels inside the
 * encrypted header with `data` swapped for its plaintext. The desktop Host's
 * `llm/.credentials.yaml` is a third: a `version: 1` document whose `refs` and `records` values
 * are `tzs-sealed:<base64 envelope>` scalars, rewritten here value by value.
 * @module @tzs/state-backup/seal
 */

import type { ArchivedCredentials } from './archive.ts'
import type { OsSealBackend, SealedCredentialEnvelope } from '@tzs/contracts'
import { StateBackupError, StateSealUnavailableError } from './errors.ts'
import { STATE_CREDENTIAL_DOCUMENTS } from './paths.ts'

/** Wrapper key some credential-store writers use: `{ "credentials": { name: envelope } }`. */
const CREDENTIAL_CONTAINER_KEY = 'credentials'

/** Field a {@link CredentialVault} account record keeps its envelope in. */
const VAULT_RECORD_DATA_KEY = 'data'

/** Prefix `LocalCredentialProvider` puts on a sealed scalar in `llm/.credentials.yaml`. */
const YAML_SEALED_PREFIX = 'tzs-sealed:'

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

/** Whether an object carries the fields of a sealed envelope rather than a map of them. */
function looksSealed(value: Record<string, unknown>): boolean {
  return value.format === 'tzs-os-sealed/v1' || typeof value.payloadBase64 === 'string'
}

function isEnvelope(value: unknown): value is SealedCredentialEnvelope {
  const record = asRecord(value)
  return (
    record !== undefined &&
    record.format === 'tzs-os-sealed/v1' &&
    typeof record.payloadBase64 === 'string' &&
    typeof record.backend === 'string'
  )
}

/**
 * A credential store is one of two shapes in circulation: a flat `name -> envelope` map, and
 * a `{ credentials: { ... } }` wrapper. A plain map whose credential happens to be *named*
 * `credentials` is not a wrapper — telling them apart by whether the root itself looks like
 * an envelope is what keeps that entry from being swallowed.
 */
interface EnvelopeStore {
  readonly wrapped: boolean
  readonly entries: Record<string, unknown>
}

function readEnvelopeStore(parsed: unknown): EnvelopeStore | undefined {
  const root = asRecord(parsed)
  if (root === undefined) return undefined
  if (looksSealed(root)) return undefined
  const nested = asRecord(root[CREDENTIAL_CONTAINER_KEY])
  if (nested !== undefined && Object.keys(root).length === 1 && !looksSealed(nested)) {
    return { wrapped: true, entries: nested }
  }
  return { wrapped: false, entries: root }
}

/**
 * Whether a parsed file is a `CredentialVault` account record.
 *
 * The record is recognized by its `data` field holding an envelope; `accountId` is required
 * too, because a bare `{ data: envelope }` is a store whose credential is named `data`.
 */
function readVaultRecord(parsed: unknown): Record<string, unknown> | undefined {
  const record = asRecord(parsed)
  if (record === undefined) return undefined
  if (typeof record['accountId'] !== 'string' || record['accountId'] === '') return undefined
  if (!isEnvelope(record[VAULT_RECORD_DATA_KEY])) return undefined
  return record
}

function parseStoreText(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    // No `cause`: a JSON syntax error quotes a slice of its input, and that input is the
    // credential store. The message names no file contents.
    throw new StateBackupError('credential store is not valid JSON')
  }
}

/** Whether the store file is a YAML credential document rather than a JSON one. */
function isYamlCredentialsFile(fileName: string): boolean {
  return (STATE_CREDENTIAL_DOCUMENTS as readonly string[]).includes(fileName.replaceAll('\\', '/'))
}

/** One `refs`/`records` entry of a `.credentials.yaml` document, in file order. */
interface YamlEntry {
  readonly key: string
  value: string
}

/** The sections `LocalCredentialProvider` owns; anything else is refused rather than dropped. */
const YAML_SECTIONS = ['refs', 'records'] as const
type YamlSection = (typeof YAML_SECTIONS)[number]

interface YamlDocument {
  readonly version: string
  readonly sections: ReadonlyMap<YamlSection, readonly YamlEntry[]>
}

/**
 * Read the `version: 1` layout of `llm/.credentials.yaml`.
 *
 * The provider writes one `key: tzs-sealed:<base64>` scalar per credential under `refs` and
 * `records`, two-space indented. A single long scalar has no whitespace to fold at, so it stays
 * on its line; a deeper-indented line that is not `key: value` is treated as a folded
 * continuation and joined back, which is the only other shape the writer can produce.
 * @throws StateBackupError when the document is not the layout this build can carry.
 */
function parseYamlDocument(text: string): YamlDocument {
  const sections = new Map<YamlSection, YamlEntry[]>()
  let version: string | undefined
  let current: YamlEntry[] | undefined
  let pending: YamlEntry | undefined
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\r$/, '')
    const trimmed = line.trim()
    if (trimmed === '' || trimmed.startsWith('#')) continue
    const indent = line.length - line.trimStart().length
    if (indent === 0) {
      const match = /^([A-Za-z][\w.-]*):(.*)$/.exec(trimmed)
      if (match === null) throw new StateBackupError('credentials document is not valid YAML')
      const key = match[1] ?? ''
      current = undefined
      pending = undefined
      if (key === 'version') {
        version = (match[2] ?? '').trim()
        continue
      }
      if (!(YAML_SECTIONS as readonly string[]).includes(key)) {
        throw new StateBackupError(`credentials document has an unsupported top-level key ${JSON.stringify(key)}`)
      }
      const entries: YamlEntry[] = []
      sections.set(key as YamlSection, entries)
      current = entries
      continue
    }
    if (current === undefined) throw new StateBackupError('credentials document has an indented entry with no section')
    const colon = trimmed.indexOf(':')
    if (colon <= 0) {
      // No `:` can appear inside a base64 scalar, so this is a folded remainder of the value above.
      if (pending === undefined) throw new StateBackupError('credentials document has an entry with no key')
      pending.value = `${pending.value}${trimmed}`
      continue
    }
    pending = { key: trimmed.slice(0, colon), value: trimmed.slice(colon + 1).trim() }
    current.push(pending)
  }
  if (version !== '1') {
    // shortcut: only the `version: 1` layout is carried, the pre-release flat one is refused;
    // upgrade if a build still writes the flat layout to a state directory worth migrating.
    throw new StateBackupError('credentials document declares no supported version')
  }
  return { version, sections }
}

/** Render the same layout the provider writes, so the receiving Host parses it unchanged. */
function renderYamlDocument(entries: readonly { name: string; plaintextUtf8: string }[]): string {
  const lines: string[] = ['version: 1']
  for (const section of YAML_SECTIONS) {
    const prefix = `${section}/`
    const matching = entries.filter((entry) => entry.name.startsWith(prefix))
    if (matching.length === 0) continue
    lines.push(`${section}:`)
    for (const entry of matching) lines.push(`  ${entry.name.slice(prefix.length)}: ${entry.plaintextUtf8}`)
  }
  return `${lines.join('\n')}\n`
}

async function unsealYamlDocument(
  fileName: string,
  text: string,
  backend: OsSealBackend,
): Promise<ArchivedCredentials | null> {
  const document = parseYamlDocument(text)
  const entries: { name: string; plaintextUtf8: string }[] = []
  for (const [section, pairs] of document.sections) {
    for (const pair of pairs) {
      if (!pair.value.startsWith(YAML_SEALED_PREFIX)) {
        throw new StateBackupError(`credential ${JSON.stringify(`${section}/${pair.key}`)} is not sealed`)
      }
      let envelope: unknown
      try {
        envelope = JSON.parse(Buffer.from(pair.value.slice(YAML_SEALED_PREFIX.length), 'base64').toString('utf8'))
      } catch {
        throw new StateBackupError(`credential ${JSON.stringify(`${section}/${pair.key}`)} is not sealed`)
      }
      if (!isEnvelope(envelope)) {
        throw new StateBackupError(`credential ${JSON.stringify(`${section}/${pair.key}`)} is not sealed`)
      }
      try {
        entries.push({ name: `${section}/${pair.key}`, plaintextUtf8: await backend.unseal(JSON.stringify(envelope)) })
      } catch {
        throw new StateBackupError(`credential ${JSON.stringify(`${section}/${pair.key}`)} could not be unsealed`)
      }
    }
  }
  return entries.length === 0 ? null : { fileName, entries, wrapped: false, kind: 'yaml-document' }
}

function sealEnvelope(backend: OsSealBackend, plaintextUtf8: string, name: string): Promise<SealedCredentialEnvelope> {
  return backend.seal(plaintextUtf8).then(
    (envelopeJson) => {
      let parsed: unknown
      try {
        parsed = JSON.parse(envelopeJson)
      } catch {
        throw new StateBackupError('sealing backend returned a malformed envelope')
      }
      if (!isEnvelope(parsed)) throw new StateBackupError('sealing backend returned a malformed envelope')
      return parsed
    },
    () => {
      // The thrown backend error may quote the plaintext it was given.
      throw new StateBackupError(`credential ${JSON.stringify(name)} could not be sealed`)
    },
  )
}

async function unsealEnvelopeStore(
  fileName: string,
  store: EnvelopeStore,
  backend: OsSealBackend,
): Promise<ArchivedCredentials | null> {
  const entries: { name: string; plaintextUtf8: string }[] = []
  for (const [name, value] of Object.entries(store.entries)) {
    if (!isEnvelope(value)) continue
    try {
      entries.push({ name, plaintextUtf8: await backend.unseal(JSON.stringify(value)) })
    } catch {
      // A backend failure can echo the envelope it was handed; keep it out of the chain.
      throw new StateBackupError(`credential ${JSON.stringify(name)} could not be unsealed`)
    }
  }
  return entries.length === 0 ? null : { fileName, entries, wrapped: store.wrapped, kind: 'envelope-store' }
}

async function unsealVaultRecord(
  fileName: string,
  record: Record<string, unknown>,
  backend: OsSealBackend,
): Promise<ArchivedCredentials> {
  const accountId = String(record['accountId'])
  const envelope = record[VAULT_RECORD_DATA_KEY]
  let plaintextUtf8: string
  try {
    plaintextUtf8 = await backend.unseal(JSON.stringify(envelope))
  } catch {
    throw new StateBackupError(`credential ${JSON.stringify(accountId)} could not be unsealed`)
  }
  let data: unknown
  try {
    data = JSON.parse(plaintextUtf8)
  } catch {
    throw new StateBackupError(`credential ${JSON.stringify(accountId)} does not hold a JSON object`)
  }
  // The record's own fields must survive the restore, so they ride inside the container with
  // the envelope swapped for the plaintext it guards.
  return {
    fileName,
    entries: [{ name: accountId, plaintextUtf8: JSON.stringify({ ...record, [VAULT_RECORD_DATA_KEY]: data }) }],
    wrapped: false,
    kind: 'vault-record',
  }
}

/**
 * Unwrap every sealed credential in a store file, on the machine that produced it.
 * @param fileName - store file path inside the state directory, recorded for the re-seal.
 * @param text - contents of the credentials store file.
 * @param backend - sealing backend of this machine.
 * @returns the named plaintexts, or null when the file holds no envelopes.
 * @throws StateSealUnavailableError when the backend cannot run here.
 * @throws StateBackupError when the store is unreadable or a credential fails to unwrap.
 */
export async function unsealCredentials(
  fileName: string,
  text: string,
  backend: OsSealBackend,
): Promise<ArchivedCredentials | null> {
  if (!(await backend.isAvailable())) {
    throw new StateSealUnavailableError('cannot unseal credentials on this machine: no sealing backend is available')
  }
  if (isYamlCredentialsFile(fileName)) return unsealYamlDocument(fileName, text, backend)
  const parsed = parseStoreText(text)
  const vaultRecord = readVaultRecord(parsed)
  if (vaultRecord !== undefined) return unsealVaultRecord(fileName, vaultRecord, backend)
  const store = readEnvelopeStore(parsed)
  if (store === undefined) throw new StateBackupError('credential store is not an object')
  return unsealEnvelopeStore(fileName, store, backend)
}

async function resealEnvelopeStore(credentials: ArchivedCredentials, backend: OsSealBackend): Promise<string> {
  if (credentials.kind === 'yaml-document') {
    const entries: { name: string; plaintextUtf8: string }[] = []
    for (const entry of credentials.entries) {
      // The carried value is the plaintext; the document's scalar is rebuilt around a fresh
      // envelope so the file the Host reads keeps its `tzs-sealed:<base64>` shape.
      const sealed = await sealEnvelope(backend, entry.plaintextUtf8, entry.name)
      entries.push({
        name: entry.name,
        plaintextUtf8: `${YAML_SEALED_PREFIX}${Buffer.from(JSON.stringify(sealed), 'utf8').toString('base64')}`,
      })
    }
    return renderYamlDocument(entries)
  }
  if (credentials.kind === 'vault-record') {
    const carried = credentials.entries[0]
    if (carried === undefined) throw new StateBackupError('archived vault record carries no account')
    const record = asRecord(JSON.parse(carried.plaintextUtf8))
    if (record === undefined) throw new StateBackupError('archived vault record is not an object')
    // One record per file: put the fresh envelope back in `data` and write it the way
    // `CredentialVault.writeAccount` does, so the receiving Host sees its own format.
    const sealed = await sealEnvelope(backend, JSON.stringify(record[VAULT_RECORD_DATA_KEY]), carried.name)
    return `${JSON.stringify({ ...record, [VAULT_RECORD_DATA_KEY]: sealed }, null, 2)}\n`
  }
  const entries: Record<string, SealedCredentialEnvelope> = {}
  for (const entry of credentials.entries) {
    entries[entry.name] = await sealEnvelope(backend, entry.plaintextUtf8, entry.name)
  }
  // The receiving Host reads the shape it wrote; a wrapper that came in wrapped goes back out
  // wrapped, so a round trip does not silently change the store schema.
  const store = credentials.wrapped ? { [CREDENTIAL_CONTAINER_KEY]: entries } : entries
  return JSON.stringify(store, null, 2)
}

/**
 * Seal archived plaintexts with this machine's backend, producing a store file body.
 * @param credentials - plaintexts carried inside the container, with the source store's shape.
 * @param backend - sealing backend of the machine restoring.
 * @returns credentials store file contents, ready to be swapped into place.
 * @throws StateSealUnavailableError when the backend cannot seal here.
 */
export async function resealCredentials(credentials: ArchivedCredentials, backend: OsSealBackend): Promise<string> {
  if (!(await backend.isAvailable())) {
    throw new StateSealUnavailableError('cannot reseal credentials on this machine: no sealing backend is available')
  }
  return resealEnvelopeStore(credentials, backend)
}
