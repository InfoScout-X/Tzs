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
 * A credential file is not always a flat `name -> envelope` map. The Tzs Host keeps each
 * account in its own record (`{schemaVersion, accountId, provider, data: envelope}`) inside a
 * vault directory, so the shape varies per file and must survive the round trip verbatim:
 * every envelope found anywhere in the JSON is replaced by a slot marker, and re-sealing puts
 * a fresh envelope back at exactly that position. Recursing also removes the old need to
 * guess whether `{"credentials": {...}}` is a wrapper or a credential whose name happens to
 * be `credentials`.
 * @module @tzs/state-backup/seal
 */

import { SLOT_KEY, type ArchivedCredentialFile } from './archive.ts'
import type { OsSealBackend, SealedCredentialEnvelope } from '@tzs/contracts'
import { StateBackupError, StateSealUnavailableError } from './errors.ts'

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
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

function isSlot(value: unknown): string | undefined {
  const record = asRecord(value)
  if (record === undefined || Object.keys(record).length !== 1) return undefined
  const name = record[SLOT_KEY]
  return typeof name === 'string' ? name : undefined
}

function joinPath(path: string, key: string): string {
  return path === '' ? key : `${path}.${key}`
}

/**
 * Replace every envelope in a parsed credential file with a slot, unsealing as it goes.
 * @param node - parsed JSON node.
 * @param path - dotted path to this node, used as the slot name and in error messages.
 * @returns the template node and the plaintexts, in document order.
 */
async function slotEnvelopes(
  node: unknown,
  path: string,
  slots: { name: string; plaintextUtf8: string }[],
  backend: OsSealBackend,
): Promise<unknown> {
  if (isEnvelope(node)) {
    const name = path === '' ? 'store' : path
    let plaintextUtf8: string
    try {
      plaintextUtf8 = await backend.unseal(JSON.stringify(node))
    } catch {
      // A backend failure can echo the envelope it was handed; keep it out of the chain.
      throw new StateBackupError(`credential ${JSON.stringify(name)} could not be unsealed`)
    }
    slots.push({ name, plaintextUtf8 })
    return { [SLOT_KEY]: name }
  }
  if (Array.isArray(node)) {
    const items: unknown[] = []
    for (const [index, item] of node.entries()) {
      items.push(await slotEnvelopes(item, `${path}[${String(index)}]`, slots, backend))
    }
    return items
  }
  const record = asRecord(node)
  if (record === undefined) return node
  const copy: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(record)) {
    copy[key] = await slotEnvelopes(value, joinPath(path, key), slots, backend)
  }
  return copy
}

/**
 * Put a freshly sealed envelope back at every slot of an archived template.
 * @param node - parsed template node.
 * @param sealed - slot name to envelope JSON, all sealed with this machine's backend.
 */
async function fillSlots(
  node: unknown,
  path: string,
  sealed: ReadonlyMap<string, string>,
): Promise<unknown> {
  const slot = isSlot(node)
  if (slot !== undefined) {
    const envelopeJson = sealed.get(slot)
    // A template naming a slot the archive did not carry is a tampered header, not a shape
    // this code knows; sealing something else in its place would silently swap credentials.
    if (envelopeJson === undefined) {
      throw new StateBackupError(`credential ${JSON.stringify(slot)} is missing from the archive`)
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(envelopeJson)
    } catch {
      throw new StateBackupError('sealing backend returned a malformed envelope')
    }
    if (!isEnvelope(parsed)) throw new StateBackupError('sealing backend returned a malformed envelope')
    return parsed
  }
  if (Array.isArray(node)) {
    const items: unknown[] = []
    for (const [index, item] of node.entries()) {
      items.push(await fillSlots(item, `${path}[${String(index)}]`, sealed))
    }
    return items
  }
  const record = asRecord(node)
  if (record === undefined) return node
  const copy: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(record)) {
    copy[key] = await fillSlots(value, joinPath(path, key), sealed)
  }
  return copy
}

/**
 * Unwrap every sealed credential in one file, on the machine that produced it.
 * @param fileName - path inside the state directory, recorded so the re-seal lands there.
 * @param text - contents of the credential file.
 * @param backend - sealing backend of this machine.
 * @returns the template and plaintexts, or null when the file holds no envelopes.
 * @throws StateSealUnavailableError when the backend cannot run here.
 * @throws StateBackupError when the file is unreadable or a credential fails to unwrap.
 */
export async function unsealCredentialFile(
  fileName: string,
  text: string,
  backend: OsSealBackend,
): Promise<ArchivedCredentialFile | null> {
  if (!(await backend.isAvailable())) {
    throw new StateSealUnavailableError('cannot unseal credentials on this machine: no sealing backend is available')
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    // No `cause`: a JSON syntax error quotes a slice of its input, and that input is the
    // credential store. The message names the file and nothing else.
    throw new StateBackupError(`credential file ${JSON.stringify(fileName)} is not valid JSON`)
  }
  const slots: { name: string; plaintextUtf8: string }[] = []
  const template = await slotEnvelopes(parsed, '', slots, backend)
  if (slots.length === 0) return null
  return { fileName, template: JSON.stringify(template), slots }
}

/**
 * Seal archived plaintexts with this machine's backend, producing one credential file body.
 * @param file - template and plaintexts carried inside the container.
 * @param backend - sealing backend of the machine restoring.
 * @returns file contents, ready to be swapped into place.
 * @throws StateSealUnavailableError when the backend cannot seal here.
 */
export async function resealCredentialFile(file: ArchivedCredentialFile, backend: OsSealBackend): Promise<string> {
  if (!(await backend.isAvailable())) {
    throw new StateSealUnavailableError('cannot reseal credentials on this machine: no sealing backend is available')
  }
  const sealed = new Map<string, string>()
  for (const slot of file.slots) {
    try {
      sealed.set(slot.name, await backend.seal(slot.plaintextUtf8))
    } catch {
      // Same reason as above: the thrown backend error may quote the plaintext it was given.
      throw new StateBackupError(`credential ${JSON.stringify(slot.name)} could not be sealed`)
    }
  }
  let template: unknown
  try {
    template = JSON.parse(file.template)
  } catch {
    throw new StateBackupError(`credential template for ${JSON.stringify(file.fileName)} is not valid JSON`)
  }
  const filled = await fillSlots(template, '', sealed)
  // The file's own indentation is not meaningful to its reader, but a stable one keeps a
  // restore diffable against the source.
  return JSON.stringify(filled, null, 2)
}
