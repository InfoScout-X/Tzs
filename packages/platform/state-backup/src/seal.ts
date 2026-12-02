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

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

/**
 * Accept both store shapes in circulation: a flat `name -> envelope` map, and the
 * `{ credentials: { ... } }` wrapper some writers emit.
 */
function envelopeMap(parsed: unknown): Record<string, unknown> | undefined {
  const root = asRecord(parsed)
  if (root === undefined) return undefined
  const nested = asRecord(root.credentials)
  return nested ?? root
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
  } catch (error) {
    // The message names the file, never its contents.
    throw new StateBackupError('credential store is not valid JSON', { cause: error })
  }
  const map = envelopeMap(parsed)
  if (map === undefined) throw new StateBackupError('credential store is not an object')
  const entries: { name: string; plaintextUtf8: string }[] = []
  for (const [name, value] of Object.entries(map)) {
    if (!isEnvelope(value)) continue
    try {
      entries.push({ name, plaintextUtf8: await backend.unseal(JSON.stringify(value)) })
    } catch (error) {
      throw new StateBackupError(`credential ${JSON.stringify(name)} could not be unsealed`, { cause: error })
    }
  }
  return entries.length === 0 ? null : { fileName, entries }
}

/**
 * Seal archived plaintexts with this machine's backend, producing a store file body.
 * @param credentials - plaintexts carried inside the container.
 * @param backend - sealing backend of the machine restoring.
 * @returns credentials store file contents, ready to be swapped into place.
 * @throws StateSealUnavailableError when the backend cannot seal here.
 */
export async function resealCredentials(credentials: ArchivedCredentials, backend: OsSealBackend): Promise<string> {
  if (!(await backend.isAvailable())) {
    throw new StateSealUnavailableError('cannot reseal credentials on this machine: no sealing backend is available')
  }
  const store: Record<string, SealedCredentialEnvelope> = {}
  for (const entry of credentials.entries) {
    let envelopeJson: string
    try {
      envelopeJson = await backend.seal(entry.plaintextUtf8)
    } catch (error) {
      throw new StateBackupError(`credential ${JSON.stringify(entry.name)} could not be sealed`, { cause: error })
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(envelopeJson)
    } catch (error) {
      throw new StateBackupError('sealing backend returned a malformed envelope', { cause: error })
    }
    if (!isEnvelope(parsed)) throw new StateBackupError('sealing backend returned a malformed envelope')
    store[entry.name] = parsed
  }
  return JSON.stringify(store, null, 2)
}
