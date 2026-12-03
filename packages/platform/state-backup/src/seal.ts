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
 *
 * The Host also stores credentials in `<stateDir>/llm/.credentials.yaml`, where each secret is a
 * `tzs-sealed:<base64 envelope>` scalar rather than a JSON object. That file is carried as raw
 * text with each such scalar swapped for a placeholder: this module has no YAML parser and does
 * not need one, because the placeholder occupies exactly the same scalar shape as the value it
 * replaced, so quotes, comments and indentation are the source file's own.
 * @module @tzs/state-backup/seal
 */

import { SLOT_KEY, type ArchivedCredentialFile } from './archive.ts'
import type { OsSealBackend, SealedCredentialEnvelope } from '@tzs/contracts'
import { StateBackupError, StateSealUnavailableError } from './errors.ts'

/** Prefix of a sealed scalar in `<stateDir>/llm/.credentials.yaml`; mirrors credentials-local. */
const SEALED_PREFIX = 'tzs-sealed:'

/** Prefix of the placeholder that stands in for a sealed scalar while it is in the container. */
const SLOT_PREFIX = 'tzs-slot:'

/** A sealed scalar in the source text. */
const SCALAR_PATTERN = /tzs-sealed:([A-Za-z0-9+/=]+)/g

/** A placeholder standing in for one sealed scalar. */
const PLACEHOLDER_PATTERN = /tzs-slot:([A-Za-z0-9._-]+)/g

/** Credential files with these suffixes hold sealed scalars instead of envelopes. */
const TEXT_STORE_PATTERN = /\.ya?ml$/i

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

/** Does this file look like a store of `tzs-sealed:` scalars rather than a JSON document? */
function isTextStore(fileName: string, text: string): boolean {
  return TEXT_STORE_PATTERN.test(fileName) || text.includes(SEALED_PREFIX)
}

/**
 * Replace every sealed scalar in a text store with a placeholder, unsealing as it goes.
 *
 * Offsets are taken from one pass over the original text and the output is stitched from
 * untouched slices, so a value that happens to contain the prefix cannot shift the next match.
 * @param text - the file's own bytes as text.
 * @param slots - collects slot name to plaintext, in document order.
 * @param backend - sealing backend of this machine.
 * @returns the template text.
 */
async function slotScalars(
  text: string,
  slots: { name: string; plaintextUtf8: string }[],
  backend: OsSealBackend,
): Promise<string> {
  let out = ''
  let cursor = 0
  let index = 0
  for (const match of text.matchAll(SCALAR_PATTERN)) {
    const name = `text-${String(index)}`
    index += 1
    const envelopeJson = Buffer.from(String(match[1]), 'base64').toString('utf8')
    let plaintextUtf8: string
    try {
      if (!isEnvelope(JSON.parse(envelopeJson))) throw new StateBackupError('not an envelope')
      plaintextUtf8 = await backend.unseal(envelopeJson)
    } catch {
      // Same reason as the JSON path: a backend failure can quote what it was handed.
      throw new StateBackupError(`credential ${JSON.stringify(name)} could not be unsealed`)
    }
    slots.push({ name, plaintextUtf8 })
    out += `${text.slice(cursor, match.index)}${SLOT_PREFIX}${name}`
    cursor = match.index + match[0].length
  }
  return out + text.slice(cursor)
}

/**
 * Put a freshly sealed scalar back at every placeholder of an archived text store.
 * @param text - template text.
 * @param sealed - slot name to envelope JSON, all sealed with this machine's backend.
 * @returns the file's restored text, byte-identical outside the sealed values.
 */
function fillScalars(text: string, sealed: ReadonlyMap<string, string>): string {
  return text.replace(
    PLACEHOLDER_PATTERN,
    (_whole: string, name: string): string => {
      const envelopeJson = sealed.get(name)
      if (envelopeJson === undefined) {
        throw new StateBackupError(`credential ${JSON.stringify(name)} is missing from the archive`)
      }
      return `${SEALED_PREFIX}${Buffer.from(envelopeJson, 'utf8').toString('base64')}`
    },
  )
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
  if (isTextStore(fileName, text)) {
    const textSlots: { name: string; plaintextUtf8: string }[] = []
    const template = await slotScalars(text, textSlots, backend)
    if (textSlots.length === 0) return null
    return { fileName, format: 'text', template, slots: textSlots }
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
  if (file.format === 'text') {
    return fillScalars(file.template, sealed)
  }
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
