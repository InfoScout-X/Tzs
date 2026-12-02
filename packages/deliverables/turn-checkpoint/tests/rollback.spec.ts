/**
 * 复用形态: F5 | 来源: packages/platform/atomic-write/src/index.ts:260
 *
 * Turn checkpoint behaviour: pre-edit capture, three-turn time travel, external
 * dirty-change protection, partial and forced rollback, mid-write recovery,
 * redo symmetry, path admission and retention GC.
 */

import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { V03_ERROR_CODES } from '@tzs/contracts'
import { CHECKPOINT_PATH_ESCAPE } from '../src/layout.ts'
import { CHECKPOINT_BLOB_MISSING } from '../src/rollback.ts'
import { TurnCheckpointRecorder } from '../src/recorder.ts'
import type { PersistedTurn } from '../src/layout.ts'

const roots: string[] = []

/** A throwaway directory this test owns and cleans up. */
async function makeRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'tzs-s23-turn-'))
  roots.push(root)
  return root
}

/** A workspace plus the state directory beside it. */
async function makeWorkspace(): Promise<{ root: string; workspace: string; stateDir: string }> {
  const root = await makeRoot()
  const workspace = join(root, 'workspace')
  await mkdir(workspace, { recursive: true })
  return { root, workspace, stateDir: join(root, 'state') }
}

/** Write one file, creating parents. */
async function put(path: string, body: string | Uint8Array): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, body)
}

/** SHA-256 of a file's bytes. */
async function hashOf(path: string): Promise<string> {
  return createHash('sha256').update(await readFile(path)).digest('hex')
}

/** SHA-256 of every file under `dir`, keyed by `/`-separated relative path. */
async function treeHashes(dir: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {}
  async function walk(absolute: string, prefix: string): Promise<void> {
    for (const entry of await readdir(absolute, { withFileTypes: true })) {
      const relative = prefix === '' ? entry.name : `${prefix}/${entry.name}`
      const next = join(absolute, entry.name)
      if (entry.isDirectory()) await walk(next, relative)
      else if (entry.isFile()) out[relative] = await hashOf(next)
    }
  }
  await walk(dir, '')
  return out
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe('TurnCheckpointRecorder golden sample K', () => {
  it('restores a 3-turn, 20-file workspace to the state before Turn 1', async () => {
    const { root, workspace, stateDir } = await makeWorkspace()
    const recorder = new TurnCheckpointRecorder({ stateDir })
    const texts = Array.from({ length: 20 }, (_, index) => `f${String(index).padStart(2, '0')}.txt`)
    for (const [index, name] of texts.entries()) await put(join(workspace, name), `v0 ${String(index)}\n`)
    await put(join(workspace, '.git', 'config'), '[core]\n\trepositoryformatversion = 0\n')
    const before = await treeHashes(workspace)

    const turn1 = await recorder.beginTurn('s-1', 1, workspace)
    await recorder.captureBeforeEdit(turn1, texts.slice(0, 10))
    for (const name of texts.slice(0, 10)) await put(join(workspace, name), `v1 ${name}\n`)
    const binary = Buffer.from([0x00, 0x01, 0x02, 0xfe, 0xff])
    await recorder.captureBeforeEdit(turn1, ['assets/new.bin'])
    await put(join(workspace, 'assets', 'new.bin'), binary)
    await recorder.captureBeforeEdit(turn1, [texts[18] ?? ''])
    await rm(join(workspace, texts[18] ?? ''), { force: true })
    await recorder.commitTurn(turn1)

    const turn2 = await recorder.beginTurn('s-1', 2, workspace)
    await recorder.captureBeforeEdit(turn2, texts.slice(10, 15))
    for (const name of texts.slice(10, 15)) await put(join(workspace, name), `v2 ${name}\n`)
    await recorder.commitTurn(turn2)

    const turn3 = await recorder.beginTurn('s-1', 3, workspace)
    const repeated = texts[0] ?? ''
    for (let edit = 1; edit <= 3; edit += 1) {
      await recorder.captureBeforeEdit(turn3, [repeated])
      await put(join(workspace, repeated), `v${String(edit)} ${repeated}\n`)
    }
    await recorder.captureBeforeEdit(turn3, texts.slice(15, 18))
    for (const name of texts.slice(15, 18)) await put(join(workspace, name), `v3 ${name}\n`)
    const manifest = await recorder.commitTurn(turn3)

    const repeatedEntry = manifest.entries.find((entry) => entry.path === repeated)
    // Turn 1 already rewrote f00, so Turn 3 must start from the v1 body, not the v0 one.
    expect(repeatedEntry?.preHash).toBe(createHash('sha256').update(`v1 ${repeated}\n`).digest('hex'))
    expect(repeatedEntry?.postHash).toBe(createHash('sha256').update(`v3 ${repeated}\n`).digest('hex'))
    expect(manifest.entries.some((entry) => entry.path === '.git/config')).toBe(false)

    const outcome = await recorder.rollback('s-1', 1)

    expect(outcome.conflicts).toEqual([])
    expect(outcome.deletedFiles).toContain('assets/new.bin')
    expect(outcome.restoredFiles).toContain(texts[18] ?? '')
    expect(await treeHashes(workspace)).toEqual(before)
    expect(await readFile(join(workspace, 'assets', 'new.bin')).catch(() => undefined)).toBeUndefined()
    expect(await readdir(join(workspace, 'assets')).catch(() => 'pruned')).toBe('pruned')
    expect(root).not.toBe(workspace)
  })

  it('keeps Redo symmetric: undoing a rollback restores the Turn 3 tree', async () => {
    const { workspace, stateDir } = await makeWorkspace()
    const recorder = new TurnCheckpointRecorder({ stateDir })
    await put(join(workspace, 'a.txt'), 'a0\n')
    await put(join(workspace, 'b.txt'), 'b0\n')

    const turn1 = await recorder.beginTurn('s-2', 1, workspace)
    await recorder.captureBeforeEdit(turn1, ['a.txt', 'b.txt'])
    await put(join(workspace, 'a.txt'), 'a1\n')
    await put(join(workspace, 'b.txt'), 'b1\n')
    await recorder.commitTurn(turn1)

    const turn2 = await recorder.beginTurn('s-2', 2, workspace)
    await recorder.captureBeforeEdit(turn2, ['b.txt'])
    await put(join(workspace, 'b.txt'), 'b2\n')
    await recorder.commitTurn(turn2)
    const afterTurn2 = await treeHashes(workspace)

    const rollbackOutcome = await recorder.rollback('s-2', 1)
    expect(await treeHashes(workspace)).toEqual({ 'a.txt': await hashOfBody('a0\n'), 'b.txt': await hashOfBody('b0\n') })

    const redoOutcome = await recorder.redo('s-2', rollbackOutcome.undoCheckpointId)

    expect(redoOutcome.conflicts).toEqual([])
    expect(redoOutcome.undoCheckpointId).not.toBe(rollbackOutcome.undoCheckpointId)
    expect(await treeHashes(workspace)).toEqual(afterTurn2)
  })
})

/** SHA-256 of a body the test builds in memory, to compare against file hashes. */
function hashOfBody(body: string): string {
  return createHash('sha256').update(body).digest('hex')
}

describe('TurnCheckpointRecorder dirty-change protection', () => {
  it('aborts with E16 and leaves the disk untouched when a file was edited outside the turns', async () => {
    const { workspace, stateDir } = await makeWorkspace()
    const recorder = new TurnCheckpointRecorder({ stateDir })
    await put(join(workspace, 'a.txt'), 'a0\n')
    await put(join(workspace, 'b.txt'), 'b0\n')
    for (const seq of [1, 2, 3]) {
      const turn = await recorder.beginTurn('s-3', seq, workspace)
      await recorder.captureBeforeEdit(turn, ['a.txt'])
      await put(join(workspace, 'a.txt'), `a${String(seq)}\n`)
      await recorder.commitTurn(turn)
    }
    await put(join(workspace, 'a.txt'), 'manual\n')
    const dirty = await treeHashes(workspace)

    await expect(recorder.rollback('s-3', 1)).rejects.toMatchObject({ code: V03_ERROR_CODES.E16 })
    expect(await treeHashes(workspace)).toEqual(dirty)

    const forced = await recorder.rollback('s-3', 1, { force: true })

    expect(forced.conflicts).toEqual([{ path: 'a.txt', reason: 'modified-externally' }])
    expect(await readFile(join(workspace, 'a.txt'), 'utf8')).toBe('a0\n')
  })

  it('touches only the requested files on a partial rollback', async () => {
    const { workspace, stateDir } = await makeWorkspace()
    const recorder = new TurnCheckpointRecorder({ stateDir })
    await put(join(workspace, 'a.ts'), 'a0\n')
    await put(join(workspace, 'b.ts'), 'b0\n')
    const turn = await recorder.beginTurn('s-4', 1, workspace)
    await recorder.captureBeforeEdit(turn, ['a.ts', 'b.ts'])
    await put(join(workspace, 'a.ts'), 'a1\n')
    await put(join(workspace, 'b.ts'), 'b1\n')
    await recorder.commitTurn(turn)

    const outcome = await recorder.rollback('s-4', 1, { files: ['a.ts'] })

    expect(outcome.restoredFiles).toEqual(['a.ts'])
    expect(await readFile(join(workspace, 'a.ts'), 'utf8')).toBe('a0\n')
    expect(await readFile(join(workspace, 'b.ts'), 'utf8')).toBe('b1\n')
  })
})

describe('TurnCheckpointRecorder mid-write recovery', () => {
  it('restores the files it already moved when a later write fails', async () => {
    const { workspace, stateDir } = await makeWorkspace()
    let writes = 0
    const recorder = new TurnCheckpointRecorder({
      stateDir,
      io: {
        writeTarget: async () => {
          writes += 1
          if (writes === 3) throw Object.assign(new Error('EBUSY: resource busy'), { code: 'EBUSY' })
        },
      },
    })
    const names = Array.from({ length: 10 }, (_, index) => `file${String(index).padStart(2, '0')}.txt`)
    for (const name of names) await put(join(workspace, name), `v0 ${name}\n`)
    const turn = await recorder.beginTurn('s-5', 1, workspace)
    await recorder.captureBeforeEdit(turn, names)
    for (const name of names) await put(join(workspace, name), `v1 ${name}\n`)
    await recorder.commitTurn(turn)
    const beforeRollback = await treeHashes(workspace)

    await expect(recorder.rollback('s-5', 1)).rejects.toMatchObject({ code: 'EBUSY' })

    expect(writes).toBe(3)
    expect(await treeHashes(workspace)).toEqual(beforeRollback)
  })
})

describe('TurnCheckpointRecorder security and boundaries', () => {
  it('refuses a path that resolves outside the workspace', async () => {
    const { root, workspace, stateDir } = await makeWorkspace()
    const recorder = new TurnCheckpointRecorder({ stateDir })
    const outside = join(root, 'outside.txt')
    await put(outside, 'secret\n')
    const turn = await recorder.beginTurn('s-6', 1, workspace)

    await expect(recorder.captureBeforeEdit(turn, ['../outside.txt'])).rejects.toMatchObject({
      code: CHECKPOINT_PATH_ESCAPE,
    })
  })

  it('refuses a symlink that points outside the workspace', async () => {
    const { root, workspace, stateDir } = await makeWorkspace()
    const recorder = new TurnCheckpointRecorder({ stateDir })
    const outside = join(root, 'outside')
    await mkdir(outside, { recursive: true })
    await put(join(outside, 'secret.txt'), 'secret\n')
    try {
      await symlink(outside, join(workspace, 'link'), 'dir')
    } catch {
      // Creating a symlink needs a privilege this host may withhold; the escape
      // check itself is covered by the relative-path case above.
      return
    }
    const turn = await recorder.beginTurn('s-7', 1, workspace)

    await expect(recorder.captureBeforeEdit(turn, ['link/secret.txt'])).rejects.toMatchObject({
      code: CHECKPOINT_PATH_ESCAPE,
    })
  })

  it('ignores repository metadata and dependency trees', async () => {
    const { workspace, stateDir } = await makeWorkspace()
    const recorder = new TurnCheckpointRecorder({ stateDir })
    await put(join(workspace, '.git', 'config'), '[core]\n')
    await put(join(workspace, 'node_modules', 'dep', 'index.js'), 'module.exports = 1\n')
    await put(join(workspace, 'a.ts'), 'a0\n')
    const turn = await recorder.beginTurn('s-8', 1, workspace)

    await recorder.captureBeforeEdit(turn, ['.git/config', 'node_modules/dep/index.js', 'a.ts'])
    await put(join(workspace, 'a.ts'), 'a1\n')
    const manifest = await recorder.commitTurn(turn)

    expect(manifest.entries.map((entry) => entry.path)).toEqual(['a.ts'])
  })

  it('records an oversize body as skippedTooLarge without copying it', async () => {
    const { workspace, stateDir } = await makeWorkspace()
    const recorder = new TurnCheckpointRecorder({ stateDir, maxFileBytes: 16 })
    const body = Buffer.alloc(4096, 0x41)
    await put(join(workspace, 'big.bin'), body)
    const turn = await recorder.beginTurn('s-9', 1, workspace)

    await recorder.captureBeforeEdit(turn, ['big.bin'])
    const manifest = (await recorder.commitTurn(turn)) as PersistedTurn

    expect(manifest.skippedTooLarge).toEqual(['big.bin'])
    expect(manifest.entries[0]?.preHash).toBe(createHash('sha256').update(body).digest('hex'))
    expect(await readdir(join(stateDir, 'sessions', 's-9', 'checkpoints', 'objects')).catch(() => [])).toHaveLength(0)
  })

  it('reports an unknown turn and an unknown snapshot as E17', async () => {
    const { workspace, stateDir } = await makeWorkspace()
    const recorder = new TurnCheckpointRecorder({ stateDir })
    await put(join(workspace, 'a.ts'), 'a0\n')
    const turn = await recorder.beginTurn('s-10', 1, workspace)
    await recorder.captureBeforeEdit(turn, ['a.ts'])
    await recorder.commitTurn(turn)

    await expect(recorder.rollback('s-10', 99)).rejects.toMatchObject({ code: V03_ERROR_CODES.E17 })
    await expect(recorder.redo('s-10', 'undo-missing')).rejects.toMatchObject({ code: V03_ERROR_CODES.E17 })
  })

  it('rejects a snapshot id that would leave the undo directory', async () => {
    const { workspace, stateDir } = await makeWorkspace()
    const recorder = new TurnCheckpointRecorder({ stateDir })
    await put(join(workspace, 'a.ts'), 'a0\n')
    const turn = await recorder.beginTurn('s-11', 1, workspace)
    await recorder.captureBeforeEdit(turn, ['a.ts'])
    await recorder.commitTurn(turn)

    for (const id of ['../turns/1', '../../escape', 'undo/../../x']) {
      await expect(recorder.redo('s-11', id)).rejects.toMatchObject({ code: V03_ERROR_CODES.E17 })
    }
  })

  it('re-checks a recorded path against a link added after the turn was captured', async () => {
    const { root, workspace, stateDir } = await makeWorkspace()
    const recorder = new TurnCheckpointRecorder({ stateDir })
    await put(join(workspace, 'dir', 'a.ts'), 'a0\n')
    const turn = await recorder.beginTurn('s-12', 1, workspace)
    await recorder.captureBeforeEdit(turn, ['dir/a.ts'])
    await put(join(workspace, 'dir', 'a.ts'), 'a1\n')
    await recorder.commitTurn(turn)

    const outside = join(root, 'outside')
    await mkdir(outside, { recursive: true })
    await put(join(outside, 'a.ts'), 'outside\n')
    await rm(join(workspace, 'dir'), { recursive: true, force: true })
    try {
      await symlink(outside, join(workspace, 'dir'), 'dir')
    } catch {
      // A host without symlink privilege cannot build this attack; the relative
      // path case above already covers admission itself.
      return
    }

    await expect(recorder.rollback('s-12', 1)).rejects.toMatchObject({ code: CHECKPOINT_PATH_ESCAPE })
    expect(await hashOf(join(outside, 'a.ts'))).toBe(createHash('sha256').update('outside\n').digest('hex'))
  })

  it('re-checks a recorded path when a redo replays a safety snapshot', async () => {
    const { root, workspace, stateDir } = await makeWorkspace()
    const recorder = new TurnCheckpointRecorder({ stateDir })
    await put(join(workspace, 'dir', 'a.ts'), 'a0\n')
    const turn = await recorder.beginTurn('s-13', 1, workspace)
    await recorder.captureBeforeEdit(turn, ['dir/a.ts'])
    await put(join(workspace, 'dir', 'a.ts'), 'a1\n')
    await recorder.commitTurn(turn)

    const outcome = await recorder.rollback('s-13', 1)
    const outside = join(root, 'outside-redo')
    await mkdir(outside, { recursive: true })
    await put(join(outside, 'a.ts'), 'outside\n')
    await rm(join(workspace, 'dir'), { recursive: true, force: true })
    try {
      await symlink(outside, join(workspace, 'dir'), 'dir')
    } catch {
      return
    }

    const redo = recorder.redo('s-13', outcome.undoCheckpointId)
    await expect(redo).rejects.toMatchObject({ code: CHECKPOINT_PATH_ESCAPE })
    expect(await hashOf(join(outside, 'a.ts'))).toBe(createHash('sha256').update('outside\n').digest('hex'))
  })

  it('fails a rollback whose body was never copied, with the disk untouched', async () => {
    const { workspace, stateDir } = await makeWorkspace()
    const recorder = new TurnCheckpointRecorder({ stateDir, maxFileBytes: 16 })
    const first = Buffer.alloc(4096, 0x41)
    const second = Buffer.alloc(4096, 0x42)
    await put(join(workspace, 'big.bin'), first)
    const turn = await recorder.beginTurn('s-14', 1, workspace)
    await recorder.captureBeforeEdit(turn, ['big.bin'])
    await put(join(workspace, 'big.bin'), second)
    await recorder.commitTurn(turn)

    await expect(recorder.rollback('s-14', 1)).rejects.toMatchObject({ code: CHECKPOINT_BLOB_MISSING })

    expect(await hashOf(join(workspace, 'big.bin'))).toBe(createHash('sha256').update(second).digest('hex'))
    const checkpoints = join(stateDir, 'sessions', 's-14', 'checkpoints')
    expect(await readdir(join(checkpoints, 'undo')).catch(() => [])).toHaveLength(0)
  })
})

describe('TurnCheckpointRecorder retention GC', () => {
  it('drops manifests past the window and keeps bodies a pending Redo still needs', async () => {
    const { workspace, stateDir } = await makeWorkspace()
    const recorder = new TurnCheckpointRecorder({ stateDir, retainTurns: 2 })
    await put(join(workspace, 'f1.txt'), 'c0\n')
    await put(join(workspace, 'f2.txt'), 'd0\n')
    await put(join(workspace, 'f3.txt'), 'e0\n')

    const first = await recorder.beginTurn('s-11', 1, workspace)
    await recorder.captureBeforeEdit(first, ['f1.txt'])
    await put(join(workspace, 'f1.txt'), 'c1\n')
    await recorder.commitTurn(first)

    const second = await recorder.beginTurn('s-11', 2, workspace)
    await recorder.captureBeforeEdit(second, ['f2.txt'])
    await put(join(workspace, 'f2.txt'), 'd2\n')
    await recorder.commitTurn(second)

    const third = await recorder.beginTurn('s-11', 3, workspace)
    await recorder.captureBeforeEdit(third, ['f3.txt'])
    await put(join(workspace, 'f3.txt'), 'e3\n')
    await recorder.commitTurn(third)

    const rollbackOutcome = await recorder.rollback('s-11', 2)
    expect(rollbackOutcome.conflicts).toEqual([])
    // The safety snapshot must survive later GC so Redo still has the Turn 3 bodies.
    const undoHashes = [await hashOfBody('d2\n'), await hashOfBody('e3\n')]

    const fourth = await recorder.beginTurn('s-11', 4, workspace)
    await recorder.captureBeforeEdit(fourth, ['f4.txt'])
    await put(join(workspace, 'f4.txt'), 'n4\n')
    await recorder.commitTurn(fourth)

    const remaining = await readdir(join(stateDir, 'sessions', 's-11', 'checkpoints', 'turns'))
    expect(remaining.sort()).toEqual(['3.json', '4.json'])
    for (const hash of undoHashes) {
      const objectPath = join(stateDir, 'sessions', 's-11', 'checkpoints', 'objects', hash)
      expect(await readFile(objectPath).then(() => true, () => false)).toBe(true)
    }
    const redo = await recorder.redo('s-11', rollbackOutcome.undoCheckpointId)
    expect(redo.restoredFiles).toContain('f2.txt')
    expect(await readFile(join(workspace, 'f2.txt'), 'utf8')).toBe('d2\n')
  })
})

describe('TurnCheckpointRecorder turn identity', () => {
  it('rejects a checkpoint id that is not an open turn', async () => {
    const { stateDir } = await makeWorkspace()
    const recorder = new TurnCheckpointRecorder({ stateDir })

    await expect(recorder.captureBeforeEdit('turn-missing', ['a.ts'])).rejects.toMatchObject({
      code: 'CHECKPOINT_UNKNOWN',
    })
    await expect(recorder.commitTurn('turn-missing')).rejects.toMatchObject({ code: 'CHECKPOINT_UNKNOWN' })
  })
})
