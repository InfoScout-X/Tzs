import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { buildSync } from 'esbuild'
import { expect, it } from 'vitest'
import { AutoloopKernel, type AutoloopRule } from '../src/index.ts'

it('loses neither half of a committed fact when SIGKILL interrupts the next SQLite commit', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'tzs-autoloop-crash-'))
  const output = join(folder, 'writer.mjs')
  const root = fileURLToPath(new URL('../../../../', import.meta.url))
  const source = fileURLToPath(new URL('./fixtures/crash-writer.ts', import.meta.url))
  try {
    buildSync({
      absWorkingDir: root, entryPoints: [source], outfile: output, bundle: true,
      platform: 'node', format: 'esm', tsconfig: 'tsconfig.base.json', logLevel: 'silent',
      banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
    })
    const child = spawn(process.execPath, [output, folder], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    let stdout = ''
    let stderr = ''
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk })
    const closed = new Promise<void>(resolve => { child.once('close', () => { resolve() }) })
    try {
      await new Promise<void>((resolve, reject) => {
        child.once('error', reject)
        child.once('close', () => { reject(new Error(`Crash fixture exited before the transaction marker: ${stderr}`)) })
        child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
          stdout += chunk
          if (stdout.includes('append-before-commit')) resolve()
        })
      })
      expect(child.kill('SIGKILL')).toBe(true)
    } finally {
      if (child.exitCode === null && child.signalCode === null && !child.killed) child.kill('SIGKILL')
      await closed
    }
    const db = new DatabaseSync(join(folder, 'autoloop.sqlite'))
    const rules: AutoloopRule[] = [{ name: 'write', agent: 'worker', prompt: 'Work.', when: { source: 'app', type: 'work' } }]
    const kernel = new AutoloopKernel(folder, { database: db, rules })
    try {
      const recovered = kernel.snapshot()
      expect(Object.values(recovered.events).map(event => event.key)).toEqual(['committed'])
      expect(Object.keys(recovered.runs)).toHaveLength(1)
      expect(db.prepare('PRAGMA user_version').get()?.['user_version']).toBe(1)
      expect(db.prepare('PRAGMA journal_mode').get()?.['journal_mode']).toBe('wal')
      expect(db.prepare('PRAGMA synchronous').get()?.['synchronous']).toBe(2)
      expect(() => db.exec('DELETE FROM event_log')).toThrow(/append-only/u)
      db.exec('DELETE FROM events; DELETE FROM runs')
      kernel.rebuild()
      expect(kernel.snapshot()).toEqual(recovered)
    } finally { kernel.close() }
  } finally {
    rmSync(folder, { recursive: true, force: true, maxRetries: 3 })
  }
}, 30_000)
