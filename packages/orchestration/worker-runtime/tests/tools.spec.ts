import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  CODING_TOOL_NAMES,
  CodingToolExecutor,
  WorkspaceGuard,
  WorkspacePathError,
  buildSanitizedChildEnv,
  executeWorkspaceCommand,
} from '../src/tools/index.ts'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('WorkspaceGuard and child environment sanitization', () => {
  it('blocks path traversal, sibling prefix collisions, and reserved Windows names', async () => {
    const workspace = makeTempDir('tzs-tools-ws-')
    const sibling = `${workspace}-sibling`
    const guard = new WorkspaceGuard(workspace)

    await expect(guard.resolvePath('../../outside.txt')).rejects.toBeInstanceOf(WorkspacePathError)
    await expect(guard.resolvePath(join(sibling, 'secret.txt'))).rejects.toBeInstanceOf(WorkspacePathError)
    await expect(guard.resolvePath('a\0b.txt')).rejects.toBeInstanceOf(WorkspacePathError)

    if (process.platform === 'win32') {
      await expect(guard.resolvePath('src/CON.java')).rejects.toBeInstanceOf(WorkspacePathError)
      await expect(guard.resolvePath('NUL')).rejects.toBeInstanceOf(WorkspacePathError)
    }

    const inside = await guard.resolvePath('src/main/App.java')
    expect(inside).toContain('App.java')
  })

  it('blocks symlink escapes pointing outside the workspace root', async () => {
    const workspace = makeTempDir('tzs-tools-sym-')
    const outside = makeTempDir('tzs-tools-out-')
    const outsideFile = join(outside, 'secret.txt')
    writeFileSync(outsideFile, 'top-secret', 'utf8')

    const linkPath = join(workspace, 'escape-dir')
    let createdLink = false
    try {
      symlinkSync(outside, linkPath, process.platform === 'win32' ? 'junction' : 'dir')
      createdLink = true
    } catch {
      createdLink = false
    }

    if (createdLink) {
      const guard = new WorkspaceGuard(workspace)
      await expect(guard.resolvePath('escape-dir/secret.txt', { mustExist: true })).rejects.toBeInstanceOf(
        WorkspacePathError,
      )
      await expect(guard.resolvePath('escape-dir/new-file.txt', { mustExist: false })).rejects.toBeInstanceOf(
        WorkspacePathError,
      )
    }
  })

  it('strips host secrets from child env and enforces UTF-8 Java encoding', () => {
    const env = buildSanitizedChildEnv({
      baseEnv: {
        PATH: 'C:\\Windows\\System32',
        TZS_SECRET: 'super-secret-handshake',
        TZS_TOKEN: 'bearer-123',
        OPENAI_API_KEY: 'sk-1234567890abcdef',
        NORMAL_VAR: 'keep-me',
      },
    })

    expect(env['TZS_SECRET']).toBeUndefined()
    expect(env['TZS_TOKEN']).toBeUndefined()
    expect(env['OPENAI_API_KEY']).toBeUndefined()
    expect(env['NORMAL_VAR']).toBe('keep-me')
    expect(env['JAVA_TOOL_OPTIONS']).toContain('-Dfile.encoding=UTF-8')
    expect(env['NO_COLOR']).toBe('1')
  })
})

describe('CodingToolExecutor filesystem, search, git, and shell tools', () => {
  it.each([
    ['Owned spill is unavailable', 'Owned spill is unavailable'],
    ['private resolver diagnostic for the fixture', 'Spill is unavailable'],
  ])('sanitizes spill lookup failure for workspace preflight (%s)', async (detail, expected) => {
    const executor = new CodingToolExecutor(makeTempDir('tzs-tools-ws-'), {
      resolveSpillReadPath: () => { throw new Error(detail) },
    })
    await expect(executor.preflightWorkspacePath('read_file', { path: 'fixture.txt' })).resolves.toEqual({
      reason: expected, info: { name: 'SpillStore', code: 'spill/unavailable' },
    })
  })

  it('enforces ticket presets before side effects and never grants approvals', async () => {
    const workspace = makeTempDir('tzs-tools-permission-')
    const readOnly = new CodingToolExecutor(workspace, { permissionPreset: 'read-only' })
    const write = { path: 'fixture.txt', content: 'fixture' }
    for (const tool of ['write_file', 'edit_file', 'run_command', 'git_status_diff']) {
      await expect(readOnly.execute(tool, write)).resolves.toMatchObject({
        status: 'denied', errorCode: 'WORKER_READ_ONLY', policyId: 'worker-permission-preset',
      })
    }
    expect(existsSync(join(workspace, write.path))).toBe(false)

    const workspaceWrite = new CodingToolExecutor(workspace, { permissionPreset: 'workspace-write' })
    await expect(workspaceWrite.execute('write_file', write, {
      approvalRequiredTools: new Set(['write_file']),
    })).resolves.toMatchObject({ status: 'denied', errorCode: 'WORKER_APPROVAL_REQUIRED' })
    expect(existsSync(join(workspace, write.path))).toBe(false)
    await expect(workspaceWrite.execute('run_command', { command: 'echo fixture' })).resolves.toMatchObject({
      status: 'denied', errorCode: 'WORKER_APPROVAL_REQUIRED',
    })
    await expect(workspaceWrite.execute('git_status_diff', {})).resolves.toMatchObject({
      status: 'denied', errorCode: 'WORKER_APPROVAL_REQUIRED',
    })
    await expect(workspaceWrite.execute('write_file', { ...write, path: '../outside.txt' })).resolves.toMatchObject({
      status: 'denied', errorCode: 'SANDBOX_PATH_DENIED',
    })
    await expect(workspaceWrite.execute('write_file', write)).resolves.toMatchObject({ status: 'succeeded' })
    await expect(readOnly.execute('read_file', { path: write.path })).resolves.toMatchObject({
      status: 'succeeded', output: expect.stringContaining('fixture'),
    })
  })

  it('supports write_file, read_file, edit_file, list_dir, and search_text safely', async () => {
    const workspace = makeTempDir('tzs-tools-fs-')
    const executor = new CodingToolExecutor(workspace)

    expect(executor.definitions().map((d) => d.name)).toEqual([...CODING_TOOL_NAMES])

    const writeRes = await executor.execute('write_file', {
      path: 'src/Main.java',
      content: 'public class Main {\n  public static void main(String[] args) {\n    System.out.println("hello");\n  }\n}\n',
    })
    expect(writeRes.ok).toBe(true)

    // Create ignored target directory content to ensure list_dir & search_text skip build artifacts.
    await executor.execute('write_file', {
      path: 'target/Main.class.txt',
      content: 'hello from target',
    })

    const readRes = await executor.execute('read_file', {
      path: 'src/Main.java',
      startLine: 2,
      endLine: 4,
    })
    expect(readRes.ok).toBe(true)
    expect(readRes.output).toContain('2:   public static void main')
    expect(readRes.output).toContain('3:     System.out.println("hello");')

    const editRes = await executor.execute('edit_file', {
      path: 'src/Main.java',
      target: 'System.out.println("hello");',
      replacement: 'System.out.println("hello tzs");',
    })
    expect(editRes.ok).toBe(true)

    const listRes = await executor.execute('list_dir', {})
    expect(listRes.ok).toBe(true)
    expect(listRes.output).toContain('src/Main.java')
    expect(listRes.output).not.toContain('target/')

    const searchRes = await executor.execute('search_text', {
      query: 'hello tzs',
      extension: '.java',
    })
    expect(searchRes.ok).toBe(true)
    expect(searchRes.output).toContain('src/Main.java:3:')
    expect(searchRes.output).not.toContain('target/')

    // Reject path escape through executor without throwing uncaught exceptions.
    const escapeRes = await executor.execute('read_file', { path: '../outside.txt' })
    expect(escapeRes.ok).toBe(false)
    expect(escapeRes.error).toContain('escapes workspace root')

    // Enforce physical tool surface allowlist.
    const deniedRes = await executor.execute(
      'write_file',
      { path: 'x.txt', content: 'nope' },
      { allowedTools: new Set(['read_file']) },
    )
    expect(deniedRes.ok).toBe(false)
    expect(deniedRes.error).toContain('not permitted')
  })

  it('executes commands, redacts secrets, caps oversized output, and terminates timed-out trees', async () => {
    const workspace = makeTempDir('tzs-tools-cmd-')
    const guard = new WorkspaceGuard(workspace)

    const okRes = await executeWorkspaceCommand(guard, 'node -e "console.log(\'ok-\' + process.version)"')
    expect(okRes.exitCode).toBe(0)
    expect(okRes.timedOut).toBe(false)
    expect(okRes.stdout).toContain('ok-v')

    const secretRes = await executeWorkspaceCommand(
      guard,
      'node -e "console.log(\'token=sk-proj-abcdefghijklmnopqrstuvwxyz1234567890\')"',
    )
    expect(secretRes.exitCode).toBe(0)
    expect(secretRes.stdout).not.toContain('sk-proj-abcdefghijklmnopqrstuvwxyz1234567890')

    const bigRes = await executeWorkspaceCommand(
      guard,
      'node -e "console.log(\'A\'.repeat(60000))"',
      { maxOutputBytes: 4_096 },
    )
    expect(bigRes.exitCode).toBe(0)
    expect(bigRes.truncated).toBe(true)
    expect(bigRes.stdout.length).toBeLessThan(6_000)

    const timeoutRes = await executeWorkspaceCommand(
      guard,
      'node -e "setTimeout(() => {}, 30000)"',
      { timeoutMs: 400 },
    )
    expect(timeoutRes.timedOut).toBe(true)
    expect(timeoutRes.durationMs).toBeLessThan(5_000)
  })

  it('inspects git status and unified diff inside a git workspace and handles non-git directories', async () => {
    const nonGit = makeTempDir('tzs-tools-nongit-')
    const nonGitExec = new CodingToolExecutor(nonGit)
    const nonGitOut = await nonGitExec.execute('git_status_diff', {})
    expect(nonGitOut.ok).toBe(true)
    expect(nonGitOut.output).toContain('not a git repository')

    const gitDir = makeTempDir('tzs-tools-git-')
    execFileSync('git', ['init'], { cwd: gitDir, windowsHide: true })
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: gitDir, windowsHide: true })
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: gitDir, windowsHide: true })
    writeFileSync(join(gitDir, 'README.md'), 'line 1\n', 'utf8')
    execFileSync('git', ['add', 'README.md'], { cwd: gitDir, windowsHide: true })
    execFileSync('git', ['commit', '-m', 'init'], { cwd: gitDir, windowsHide: true })
    writeFileSync(join(gitDir, 'README.md'), 'line 1\nline 2\n', 'utf8')

    const gitExec = new CodingToolExecutor(gitDir)
    const diffOut = await gitExec.execute('git_status_diff', {})
    expect(diffOut.ok).toBe(true)
    expect(diffOut.output).toContain('README.md')
    expect(diffOut.output).toContain('+line 2')
  })
})
