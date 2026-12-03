/**
 * 复用形态: F5 | 来源: packages/agent/llm/src/vault.ts:754-829 (sealed envelope exchange)
 * Cross-machine credential handling for a state archive.
 *
 * An OS-sealed envelope is bound to the machine that sealed it: Windows DPAPI ties the key
 * to the user SID, so a container restored on a new machine would hold credentials nobody
 * can unseal. The archive therefore carries *unwrapped* plaintext inside the encrypted
 * container, and the new machine seals it again with its own backend. Plaintext only ever
 * lives in memory here — never a temporary file, never an error message.
 * @module @tzs/state-backup/seal
 */

import type { ArchivedCredentials } from './archive.ts'
import type { OsSealBackend, SealedCredentialEnvelope } from '@tzs/contracts'
import { StateBackupError, StateSealUnavailableError } from './errors.ts'

/** Wrapper key some credential-store writers use: `{ "credentials": { name: envelope } }`. */
const CREDENTIAL_CONTAINER_KEY = 'credentials'

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

/** Whether an object carries the fields of a sealed envelope rather than a map of them. */
function looksSealed(value: Record<string, unknown>): boolean {
  return value.format === 'tzs-os-sealed/v1' || typeof value.payloadBase64 === 'string'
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
 * Unwrap every sealed credential in a store file, on the machine that produced it.
 * @param fileName - store file name inside the state directory, recorded for the re-seal.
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
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    // No `cause`: a JSON syntax error quotes a slice of its input, and that input is the
    // credential store. The message names the file and nothing else.
    throw new StateBackupError('credential store is not valid JSON')
  }
  const store = readEnvelopeStore(parsed)
  if (store === undefined) throw new StateBackupError('credential store is not an object')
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
  return entries.length === 0 ? null : { fileName, entries, wrapped: store.wrapped }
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
  const entries: Record<string, SealedCredentialEnvelope> = {}
  for (const entry of credentials.entries) {
    let envelopeJson: string
    try {
      envelopeJson = await backend.seal(entry.plaintextUtf8)
    } catch {
      // Same reason as above: the thrown backend error may quote the plaintext it was given.
      throw new StateBackupError(`credential ${JSON.stringify(entry.name)} could not be sealed`)
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(envelopeJson)
    } catch {
      throw new StateBackupError('sealing backend returned a malformed envelope')
    }
    if (!isEnvelope(parsed)) throw new StateBackupError('sealing backend returned a malformed envelope')
    entries[entry.name] = parsed
  }
  // The receiving Host reads the shape it wrote; a wrapper that came in wrapped goes back out
  // wrapped, so a round trip does not silently change the store schema.
  const store = credentials.wrapped ? { [CREDENTIAL_CONTAINER_KEY]: entries } : entries
  return JSON.stringify(store, null, 2)
}
