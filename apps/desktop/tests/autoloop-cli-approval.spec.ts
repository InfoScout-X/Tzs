// reuse-exempt: Contract tests for Shell-only Feishu CLI approval storage.
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { fingerprintLarkCli, readLarkCliApproval, writeLarkCliApproval } from '../src/autoloop-cli-approval.ts'

it('rejects relative and network CLI paths without opening them', async () => {
  await expect(fingerprintLarkCli('lark-cli.exe')).rejects.toThrow('local lark-cli')
  await expect(fingerprintLarkCli('//example/share/lark-cli.exe')).rejects.toThrow('local lark-cli')
})

it('keeps the fingerprint approval separate from the Renderer credential frame', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tzs-approved-cli-'))
  try {
    const cli = join(dir, process.platform === 'win32' ? 'lark-cli.exe' : 'lark-cli')
    const file = join(dir, 'approval.bin')
    const storage = { isEncryptionAvailable: () => true, encryptString: (s: string) => Buffer.from(s), decryptString: (buf: Buffer) => buf.toString() }
    await writeFile(cli, 'fixture binary')
    const pin = await fingerprintLarkCli(cli)
    expect(pin.sha256).toMatch(/^[a-f0-9]{64}$/u)
    expect(await writeLarkCliApproval(file, storage, pin)).toBe(true)
    expect(await readLarkCliApproval(file, storage)).toEqual(pin)
    await writeFile(file, '0'.repeat(64) + JSON.stringify(pin))
    expect(await readLarkCliApproval(file, storage)).toBeUndefined()
    expect(await writeLarkCliApproval(file, { ...storage, getSelectedStorageBackend: () => 'basic_text' }, pin)).toBe(false)
    await writeFile(cli, 'replacement fixture')
    expect((await fingerprintLarkCli(cli)).sha256).not.toBe(pin.sha256)
  } finally { await rm(dir, { recursive: true, force: true }) }
})
