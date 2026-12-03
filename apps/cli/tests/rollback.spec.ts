/**
 * `tzs rollback`: the checkpoint recorder owns the transaction, so these cases build a
 * real session on disk and then drive the CLI's own argv handling over it.
 * @module @tzs/cli/tests/rollback
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { TurnCheckpointRecorder } from '@tzs/turn-checkpoint'
import { V03_ERROR_CODES } from '@tzs/contracts'
import { jsonOf, runMain, scratchDirs } from './helpers/run.ts'

const SESSION = 'session-rollback'
let scratch: ReturnType<typeof scratchDirs>
let workspace: string
let stateDir: string

/** Record one turn: capture the file, then move it forward and commit. */
async function recordTurn(recorder: TurnCheckpointRecorder, turnSeq: number, content: string): Promise<void> {
  const checkpointId = await recorder.beginTurn(SESSION, turnSeq, workspace)
  await recorder.captureBeforeEdit(checkpointId, ['note.txt'])
  await writeFile(join(workspace, 'note.txt'), content, 'utf8')
  await recorder.commitTurn(checkpointId)
}

beforeEach(async () => {
  scratch = scratchDirs()
  workspace = await scratch.create('workspace')
  stateDir = await scratch.create('state')
  await writeFile(join(workspace, 'note.txt'), 'first', 'utf8')
  const recorder = new TurnCheckpointRecorder({ stateDir })
  await recordTurn(recorder, 1, 'second')
  await recordTurn(recorder, 2, 'third')
})

afterEach(async () => {
  await scratch.cleanup()
})

describe('tzs rollback', () => {
  it('restores the files a cancelled turn touched', async () => {
    const result = await runMain(['rollback', SESSION, '--turn', '2', '--state-dir', stateDir, '--json'])

    expect(result.code).toBe(0)
    expect(await readFile(join(workspace, 'note.txt'), 'utf8')).toBe('second')
    const payload = jsonOf(result)
    expect(payload['ok']).toBe(true)
    expect(payload['sessionId']).toBe(SESSION)
    expect(payload['restoredFiles']).toEqual(['note.txt'])
  })

  it('reports a dirty file as E16 and suggests --force', async () => {
    await writeFile(join(workspace, 'note.txt'), 'edited-outside-any-turn', 'utf8')

    const result = await runMain(['rollback', SESSION, '--turn', '2', '--state-dir', stateDir, '--json'])

    expect(result.code).toBe(1)
    const payload = jsonOf(result)
    expect(payload['ok']).toBe(false)
    expect(payload['code']).toBe(V03_ERROR_CODES.E16)
    expect(String(payload['error'])).toContain('note.txt')
    expect(String(payload['hint'])).toContain('--force')
    expect(await readFile(join(workspace, 'note.txt'), 'utf8')).toBe('edited-outside-any-turn')
  })

  it('overwrites the dirty file when --force is given', async () => {
    await writeFile(join(workspace, 'note.txt'), 'edited-outside-any-turn', 'utf8')

    const result = await runMain(['rollback', SESSION, '--turn', '2', '--state-dir', stateDir, '--json', '--force'])

    expect(result.code).toBe(0)
    const payload = jsonOf(result)
    expect(payload['conflicts']).toEqual([{ path: 'note.txt', reason: 'modified-externally' }])
    expect(await readFile(join(workspace, 'note.txt'), 'utf8')).toBe('second')
  })

  it('prints the conflict on stderr without --json', async () => {
    await writeFile(join(workspace, 'note.txt'), 'edited-outside-any-turn', 'utf8')

    const result = await runMain(['rollback', SESSION, '--turn', '2', '--state-dir', stateDir])

    expect(result.code).toBe(1)
    expect(result.stderr).toContain(V03_ERROR_CODES.E16)
    expect(result.stderr).toContain('note.txt')
    expect(result.stderr).toContain('--force')
  })

  it('reports a missing checkpoint as E17', async () => {
    const result = await runMain(['rollback', SESSION, '--turn', '9', '--state-dir', stateDir, '--json'])

    expect(result.code).toBe(1)
    expect(jsonOf(result)['code']).toBe(V03_ERROR_CODES.E17)
  })

  it('replays a safety snapshot with --redo and no --turn', async () => {
    const rolledBack = await runMain(['rollback', SESSION, '--turn', '2', '--state-dir', stateDir, '--json'])
    const undoCheckpointId = String(jsonOf(rolledBack)['undoCheckpointId'])
    expect(await readFile(join(workspace, 'note.txt'), 'utf8')).toBe('second')

    const redone = await runMain(['rollback', SESSION, '--redo', undoCheckpointId, '--state-dir', stateDir, '--json'])

    expect(redone.code).toBe(0)
    expect(await readFile(join(workspace, 'note.txt'), 'utf8')).toBe('third')
  })

  it('limits the rollback to --file', async () => {
    await writeFile(join(workspace, 'other.txt'), 'untouched', 'utf8')

    const result = await runMain([
      'rollback',
      SESSION,
      '--turn',
      '2',
      '--state-dir',
      stateDir,
      '--files',
      'other.txt',
      '--json',
    ])

    expect(result.code).toBe(0)
    expect(jsonOf(result)['restoredFiles']).toEqual([])
    expect(await readFile(join(workspace, 'note.txt'), 'utf8')).toBe('third')
  })

  it('rejects a missing session id, a missing --turn, and a bad --turn', async () => {
    const noSession = await runMain(['rollback', '--turn', '1', '--state-dir', stateDir])
    expect(noSession.code).toBe(2)
    expect(noSession.stderr).toContain('a session id is required')

    const noTurn = await runMain(['rollback', SESSION, '--state-dir', stateDir])
    expect(noTurn.code).toBe(2)
    expect(noTurn.stderr).toContain('--turn is required')

    const badTurn = await runMain(['rollback', SESSION, '--turn', 'later', '--state-dir', stateDir])
    expect(badTurn.code).toBe(2)
    expect(badTurn.stderr).toContain('--turn must be a non-negative integer')

    const negative = await runMain(['rollback', SESSION, '--turn', '-1', '--state-dir', stateDir])
    expect(negative.code).toBe(2)
  })

  it('reports an unknown session as E17 rather than crashing', async () => {
    await mkdir(join(stateDir, 'sessions'), { recursive: true })

    const result = await runMain(['rollback', 'never-existed', '--turn', '1', '--state-dir', stateDir, '--json'])

    expect(result.code).toBe(1)
    expect(jsonOf(result)['code']).toBe(V03_ERROR_CODES.E17)
  })
})
