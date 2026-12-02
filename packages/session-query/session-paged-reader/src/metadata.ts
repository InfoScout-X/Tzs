// 复用形态: F4 | 来源: dsh-synapse-main/index.js:498 (MIT)
// sync-upstream: no
import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import { open, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { hostname } from 'node:os'
import { V03_ERROR_CODES, type PagedSessionIndexEntry } from '@tzs/contracts'
import { TzsError } from '@tzs/error'
import { readPinned, SESSION_LOG_LIMITS } from './log.ts'
import { asRecord, copyPreview, isSequence } from './values.ts'

export interface PagedSessionMetadata {
  readonly version: 1
  readonly entries: readonly PagedSessionIndexEntry[]
}

type MetadataEntryInput = Omit<PagedSessionIndexEntry, 'parentSeq'> & { readonly parentSeq?: number | undefined }

interface LockOwner {
  readonly pid: number
  readonly host: string
  readonly token: string
}

const localHost = hostname()
const lockRecordBytes = 1024
const utf8 = new TextDecoder('utf-8', { fatal: true })

function errorCode(cause: unknown): string | undefined {
  const code = asRecord(cause)?.code
  return typeof code === 'string' ? code : undefined
}

async function readBounded(path: string, limit: number): Promise<unknown> {
  const file = await open(path, 'r').catch((error: unknown) => {
    if (errorCode(error) === 'ENOENT') return undefined
    throw error
  })
  if (file === undefined) return undefined
  try {
    const snapshot = await file.stat()
    if (!snapshot.isFile() || snapshot.size > limit) return null
    const bytes = await readPinned(file, snapshot.size)
    try {
      return JSON.parse(utf8.decode(bytes)) as unknown
    } catch (error: unknown) {
      if (error instanceof SyntaxError || error instanceof TypeError) return null
      throw error
    }
  } finally {
    await file.close()
  }
}

function corruptMetadata(): TzsError {
  return new TzsError('Session metadata is malformed.', V03_ERROR_CODES.E32)
}

function validMetadata(value: unknown): value is PagedSessionMetadata {
  const data = asRecord(value)
  if (data?.version !== 1 || !Array.isArray(data.entries) || Object.keys(data).length !== 2) return false
  let previous = -1
  for (const input of data.entries as readonly unknown[]) {
    const entry = asRecord(input)
    if (entry === undefined || !isSequence(entry.seq) || entry.seq <= previous
      || typeof entry.kind !== 'string' || entry.kind.length === 0 || entry.kind.length > 128
      || typeof entry.preview !== 'string' || copyPreview(entry.preview) !== entry.preview
      || Object.keys(entry).length !== 3 + Number(Object.hasOwn(entry, 'parentSeq'))
      || (entry.parentSeq !== undefined && (!isSequence(entry.parentSeq) || entry.parentSeq >= entry.seq))) return false
    previous = entry.seq
  }
  return true
}

/** A missing optional sidecar is allowed. A present invalid sidecar is an error. */
export async function readSessionMetadata(path: string): Promise<PagedSessionMetadata | undefined> {
  const value = await readBounded(path, SESSION_LOG_LIMITS.decoded)
  if (value === undefined) return undefined
  if (!validMetadata(value)) throw corruptMetadata()
  return value
}

async function readOwner(path: string): Promise<LockOwner | undefined> {
  const value = asRecord(await readBounded(path, lockRecordBytes))
  if (value === undefined || !isSequence(value.pid) || value.pid === 0 || value.pid > 0x7fffffff
    || typeof value.host !== 'string' || typeof value.token !== 'string'
    || !/^[\w-]{1,64}$/u.test(value.token)) return undefined
  return { pid: value.pid, host: value.host, token: value.token }
}

function pidIsGone(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return false
  } catch (error: unknown) {
    return errorCode(error) === 'ESRCH'
  }
}

async function createOwner(path: string, owner: LockOwner): Promise<boolean> {
  try {
    await writeFile(path, JSON.stringify(owner), { flag: 'wx', mode: 0o600 })
    return true
  } catch (error: unknown) {
    if (errorCode(error) === 'EEXIST') return false
    throw error
  }
}

async function removeIfPresent(path: string): Promise<void> {
  try { await unlink(path) } catch (error: unknown) {
    if (errorCode(error) !== 'ENOENT') throw error
  }
}

async function reapExpiredOwner(path: string, staleMs: number, reaper: LockOwner): Promise<void> {
  const owner = await readOwner(path)
  if (owner?.host !== localHost || !pidIsGone(owner.pid)) return
  const guardPath = `${path}.${owner.token}.reap`
  if (!await createOwner(guardPath, reaper)) return
  try {
    // Each token has a single reaper. Recheck under that guard before unlinking.
    const current = await readOwner(path)
    if (current?.token !== owner.token) return
    const snapshot = await stat(path).catch((error: unknown) => {
      if (errorCode(error) === 'ENOENT') return undefined
      throw error
    })
    if (snapshot !== undefined && Date.now() - snapshot.mtimeMs >= staleMs && pidIsGone(owner.pid)) {
      await removeIfPresent(path)
    }
  } finally {
    await removeIfPresent(guardPath)
  }
}

/** Acquire an exclusive sidecar lock. Live or unverified owners are never reaped. */
export async function acquireSessionIndexLock(
  metadataPath: string,
  { staleMs = 60_000 }: { readonly staleMs?: number } = {},
): Promise<{ release(): Promise<void> }> {
  if (!Number.isSafeInteger(staleMs) || staleMs < 1) throw new RangeError('Invalid session index lock expiry.')
  const path = metadataPath + '.lock'
  const owner = { pid: process.pid, host: localHost, token: randomUUID() }
  if (!await createOwner(path, owner)) {
    await reapExpiredOwner(path, staleMs, owner)
    if (!await createOwner(path, owner)) throw new TzsError('Session index already has a writer.', 'SESSION_INDEX_LOCKED')
  }
  let released: Promise<void> | undefined
  return {
    release: () => released ??= (async () => {
      if ((await readOwner(path))?.token === owner.token) await removeIfPresent(path)
    })(),
  }
}

/** Validate the previous sidecar before atomically publishing a new index. */
export async function writeSessionMetadata(path: string, entries: readonly MetadataEntryInput[]): Promise<void> {
  const data = { version: 1, entries }
  if (!validMetadata(data)) throw corruptMetadata()
  const content = Buffer.from(JSON.stringify(data), 'utf8')
  if (content.length > SESSION_LOG_LIMITS.decoded) throw corruptMetadata()
  const lock = await acquireSessionIndexLock(path)
  const temp = `${path}.${randomUUID()}.tmp`
  try {
    await readSessionMetadata(path)
    const file = await open(temp, 'wx', 0o600)
    try {
      await file.writeFile(content)
      await file.sync()
    } finally {
      await file.close()
    }
    await rename(temp, path)
  } finally {
    try { await removeIfPresent(temp) } finally { await lock.release() }
  }
}
