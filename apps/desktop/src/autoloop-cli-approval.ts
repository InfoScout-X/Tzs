// reuse-exempt: Shell-only approval for the chosen Feishu CLI executable.
import { createHash, randomBytes } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { basename, isAbsolute } from 'node:path'

export interface LarkCliApproval {
  readonly path: string
  readonly sha256: string
}
interface Storage {
  isEncryptionAvailable(): boolean
  encryptString(value: string): Buffer
  decryptString(value: Buffer): string
  getSelectedStorageBackend?(): string
}
// The Renderer credential bridge only seals frames beginning with a 64-byte hex digest.
const FRAME = 'Tzs/Shell/Feishu CLI authorization/v1\n'

function isCliPath(path: string): boolean {
  if (!isAbsolute(path) || path.length > 1_024 || /^[\\/]{2}/u.test(path) || /[\u0000-\u001F]/u.test(path)) return false
  if (process.platform === 'win32') {
    return /^[A-Za-z]:[\\/]/u.test(path) && !path.slice(2).includes(':') && basename(path).toLowerCase() === 'lark-cli.exe'
  }
  return basename(path) === 'lark-cli'
}

export async function fingerprintLarkCli(input: string): Promise<LarkCliApproval> {
  if (!isCliPath(input)) throw new Error('Select a local lark-cli executable')
  const path = await realpath(input)
  const before = await lstat(path)
  if (!isCliPath(path) || !before.isFile() || before.size > 256 * 1024 * 1024) throw new Error('Invalid lark-cli executable')
  const hash = createHash('sha256')
  for await (const bytes of createReadStream(path)) hash.update(bytes as Buffer)
  const after = await lstat(path)
  if (before.ino !== after.ino || before.size !== after.size || before.mtimeMs !== after.mtimeMs || !after.isFile()) {
    throw new Error('The lark-cli executable changed during verification')
  }
  return { path, sha256: hash.digest('hex') }
}

function available(storage: Storage): boolean {
  return storage.isEncryptionAvailable() && storage.getSelectedStorageBackend?.() !== 'basic_text'
}

export async function readLarkCliApproval(file: string, storage: Storage): Promise<LarkCliApproval | undefined> {
  try {
    if (!available(storage)) return undefined
    const stat = await lstat(file)
    if (!stat.isFile() || stat.size > 8_192) return undefined
    const frame = storage.decryptString(await readFile(file))
    if (!frame.startsWith(FRAME)) return undefined
    const value = JSON.parse(frame.slice(FRAME.length)) as Partial<LarkCliApproval>
    if (typeof value.path !== 'string' || !isCliPath(value.path) ||
      typeof value.sha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(value.sha256)) return undefined
    return { path: value.path, sha256: value.sha256 }
  } catch { return undefined }
}

export async function writeLarkCliApproval(file: string, storage: Storage, pin: LarkCliApproval): Promise<boolean> {
  const temp = file + '.' + randomBytes(8).toString('hex') + '.tmp'
  try {
    if (!available(storage)) return false
    await writeFile(temp, storage.encryptString(FRAME + JSON.stringify(pin)), { flag: 'wx', mode: 0o600 })
    await rename(temp, file)
    return true
  } catch { return false } finally { await rm(temp, { force: true }).catch(() => {}) }
}
