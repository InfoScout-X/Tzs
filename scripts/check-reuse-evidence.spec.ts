/**
 * 复用形态: F2 | 来源: tools/identity/gate.mjs:120
 *
 * T9 — `check:reuse` 的证据行解析、文件盘点与来源行真实性校验。
 * 规格依据：TZS-SPEC-19 §7 R7、附录 E.1/E.1b/E.2；handbook/06 S20.1/S20.2。
 */
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  collectTargets,
  countMeaningfulLines,
  countPhysicalLines,
  extractHeaderComment,
  isExcludedPath,
  parseDeclaration,
  runCheck,
  skipReuseNotice,
} from './check-reuse-evidence.ts'

const roots: string[] = []

function fixture(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'tzs-reuse-'))
  roots.push(root)
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel)
    mkdirSync(dirname(abs), { recursive: true })
    writeFileSync(abs, content)
  }
  return root
}

function body(count: number): string {
  const lines: string[] = []
  for (let i = 0; i < count; i += 1) lines.push(`export const v${String(i)} = ${String(i)}`)
  return `${lines.join('\n')}\n`
}

/** 一个 ≥ 20 物理行的受检文件：首行证据 + 若干语句。 */
function checked(header: string, size = 25): string {
  return `${header}\n${body(size)}\n`
}

function messagesOf(root: string, files: readonly string[]): string[] {
  return runCheck({ root, files }).issues.map((issue) => issue.message)
}

afterEach(() => {
  for (;;) {
    const root = roots.pop()
    if (!root) break
    rmSync(root, { recursive: true, force: true })
  }
})

describe('physical line counting', () => {
  it('counts CRLF and LF identically and ignores the trailing newline', () => {
    const lf = 'a\nb\nc\n'
    const crlf = 'a\r\nb\r\nc\r\n'
    expect(countPhysicalLines(lf)).toBe(3)
    expect(countPhysicalLines(crlf)).toBe(3)
    expect(countPhysicalLines('a')).toBe(1)
    expect(countPhysicalLines('')).toBe(0)
  })

  it('strips a UTF-8 BOM before counting', () => {
    expect(countPhysicalLines('\uFEFFa\nb\n')).toBe(2)
    expect(countMeaningfulLines('\uFEFF// note\n\na\n')).toBe(1)
  })

  it('ignores blank and pure comment lines when counting meaningful lines', () => {
    const text = ['// header', '//', '', '   ', 'const a = 1', '/* block */', 'const b = 2', '\t// tail'].join('\n')
    expect(countMeaningfulLines(text)).toBe(2)
  })
})

describe('exclusion rules (附录 E.2)', () => {
  it.each([
    ['feasibility-study/19-spec/a.ts', true],
    ['tools/identity/gate.ts', true],
    ['docs/demo/a.ts', true],
    ['packages/agent/agent/tests/a.ts', true],
    ['packages/agent/agent/src/a.spec.ts', true],
    ['packages/agent/agent/lib/a.ts', true],
    ['packages/agent/agent/src/a.d.ts', true],
    ['docs/cordis-api/catalog.txt', true],
    ['packages/agent/agent/src/a.ts', false],
    ['mods/tzs-ponytail/hooks/rules.ts', false],
  ])('isExcludedPath(%s) === %s', (path, expected) => {
    expect(isExcludedPath(path)).toBe(expected)
  })
})

describe('header comment extraction', () => {
  it('skips a shebang line', () => {
    const text = '#!/usr/bin/env node\n// 复用形态: F2 | 来源: a/b:c.ts:1\nconst x = 1\n'
    expect(extractHeaderComment(text)).toContain('复用形态: F2')
  })

  it('reads a leading block comment', () => {
    const text = '/**\n * 复用形态: F5 | 来源: a/b:c.ts:3\n */\nexport const x = 1\n'
    expect(extractHeaderComment(text)).toContain('复用形态: F5')
  })

  it('collects consecutive line comments and stops at code', () => {
    const text = '\n\n// one\n// two\nconst x = 1\n// three\n'
    const block = extractHeaderComment(text)
    expect(block).toContain('one')
    expect(block).toContain('two')
    expect(block).not.toContain('three')
  })

  it('returns an empty string when the file opens with code', () => {
    expect(extractHeaderComment('export const x = 1\n// 复用形态: F2 | 来源: a/b:c.ts:1\n')).toBe('')
  })
})

describe('declaration parsing (附录 E.1)', () => {
  it('parses the two-colon workspace form', () => {
    const decl = parseDeclaration('// 复用形态: F2 | 来源: packages/context/context-forge:src/budget.ts:112')
    expect(decl.kind).toBe('form')
    if (decl.kind !== 'form') return
    expect(decl.form).toBe('F2')
    expect(decl.source).toEqual({
      path: 'packages/context/context-forge/src/budget.ts',
      startLine: 112,
      endLine: 112,
      upstream: false,
    })
  })

  it('parses a full-path form with a line range', () => {
    const decl = parseDeclaration('/* 复用形态: F5 | 来源: tools/identity/gate.mjs:120-145 */')
    expect(decl.kind).toBe('form')
    if (decl.kind !== 'form') return
    expect(decl.source).toEqual({
      path: 'tools/identity/gate.mjs',
      startLine: 120,
      endLine: 145,
      upstream: false,
    })
  })

  it('parses F4 with a leading version and commit prefix', () => {
    const decl = parseDeclaration(
      '// 复用形态: F4 | 来源: DSH 0.2.2-rc.5 @01b3962 packages/client/ui-conversation:src/skeleton/InputBar.tsx:540\n// sync-upstream: no',
    )
    expect(decl.kind).toBe('form')
    if (decl.kind !== 'form') return
    expect(decl.form).toBe('F4')
    expect(decl.source?.path).toBe('packages/client/ui-conversation/src/skeleton/InputBar.tsx')
    expect(decl.source?.startLine).toBe(540)
    expect(decl.source?.upstream).toBe(true)
  })

  it('rejects F4 without an explicit sync-upstream verdict', () => {
    const decl = parseDeclaration('// 复用形态: F4 | 来源: packages/credentials/credentials:src/api-key.ts:37')
    expect(decl.kind).toBe('invalid')
    if (decl.kind !== 'invalid') return
    expect(decl.reason).toContain('sync-upstream')
  })

  it('marks a source outside the repo as upstream, not as a missing file', () => {
    const decl = parseDeclaration('// 复用形态: F5 | 来源: SA 原型 src/core/stage.ts:9-21（仅取分类表，代码全新）')
    expect(decl.kind).toBe('form')
    if (decl.kind !== 'form') return
    expect(decl.source?.upstream).toBe(true)
  })

  it('reads Q1–Q4 inside a multi-line block comment', () => {
    const block = [
      '/**',
      ' * 复用形态: F6 | 四问全否：',
      ' * Q1 语义不同：上游按流式分片，这里按整轮。',
      ' * Q2 依赖方向相反：这里是被依赖方。',
      ' * Q3 实例唯一：不涉及。',
      ' * Q4 不跟随上游：契约不同。',
      ' */',
    ].join('\n')
    const decl = parseDeclaration(block)
    expect(decl.kind).toBe('form')
    if (decl.kind !== 'form') return
    expect(Object.keys(decl.questions ?? {}).sort()).toEqual(['Q1', 'Q2', 'Q3', 'Q4'])
  })

  it('accepts F6 only when Q1–Q4 all carry a non-empty reason', () => {
    const ok = parseDeclaration('// 复用形态: F6 | 四问全否：Q1 语义不同 / Q2 逆流 / Q3 非单例 / Q4 不跟随')
    expect(ok.kind).toBe('form')
    if (ok.kind !== 'form') return
    expect(ok.form).toBe('F6')
    expect(Object.keys(ok.questions ?? {}).sort()).toEqual(['Q1', 'Q2', 'Q3', 'Q4'])

    const missing = parseDeclaration('// 复用形态: F6 | 四问全否：Q1 语义不同 / Q2 逆流 / Q4 不跟随')
    expect(missing.kind).toBe('invalid')

    const empty = parseDeclaration('// 复用形态: F6 | 四问全否：Q1 语义不同 / Q2 逆流 / Q3 / Q4 不跟随')
    expect(empty.kind).toBe('invalid')
  })

  it('parses reuse-exempt and rejects a reason shorter than 10 characters', () => {
    const ok = parseDeclaration('// reuse-exempt: 目录规范要求的哑导出，无上游实现')
    expect(ok.kind).toBe('exempt')
    if (ok.kind !== 'exempt') return
    expect(ok.reason).toContain('哑导出')

    expect(parseDeclaration('// reuse-exempt: 太短').kind).toBe('invalid')
  })

  it('reports missing when the block carries no declaration', () => {
    expect(parseDeclaration('// a plain header with nothing else').kind).toBe('missing')
    expect(parseDeclaration('').kind).toBe('missing')
  })
})

describe('file discovery', () => {
  it('uses explicit --files and normalizes separators', () => {
    const root = fixture({ 'packages/x/y/src/a.ts': body(30), 'packages/x/y/src/b.ts': body(30) })
    const files = collectTargets({ root, files: ['packages/x/y/src/a.ts', 'packages\\x\\y\\src\\b.ts'] })
    expect(files).toEqual(['packages/x/y/src/a.ts', 'packages/x/y/src/b.ts'])
  })

  it('merges staged additions with untracked files through git', () => {
    const root = fixture({ 'packages/x/y/src/staged.ts': body(30), 'packages/x/y/src/untracked.ts': body(30) })
    const calls: string[][] = []
    const files = collectTargets({
      root,
      gitRunner: (args) => {
        calls.push([...args])
        if (args[0] === 'diff') return 'packages/x/y/src/staged.ts\n'
        return 'packages/x/y/src/untracked.ts\nscripts/plain.mjs\n'
      },
    })
    expect(files).toEqual(['packages/x/y/src/staged.ts', 'packages/x/y/src/untracked.ts'])
    expect(calls).toHaveLength(2)
  })

  it('falls back to an mtime window when the directory has no .git', () => {
    const root = fixture({ 'packages/x/y/src/new.ts': body(30), 'packages/x/y/src/old.ts': body(30) })
    const old = new Date('2020-01-01T00:00:00Z')
    utimesSync(join(root, 'packages/x/y/src/old.ts'), old, old)
    const files = collectTargets({ root, since: '2024-01-01T00:00:00Z' })
    expect(files).toEqual(['packages/x/y/src/new.ts'])
  })

  it('drops excluded paths and non-TypeScript members after discovery', () => {
    const root = fixture({
      'packages/x/y/src/a.ts': body(30),
      'packages/x/y/tests/a.ts': body(30),
      'packages/x/y/src/b.spec.ts': body(30),
      'packages/x/y/src/c.mjs': body(30),
    })
    const files = collectTargets({ root, files: [] })
    expect(files).toEqual(['packages/x/y/src/a.ts'])
  })

  it('applies the same exclusions to explicit --files', () => {
    const root = fixture({
      'packages/x/y/src/a.ts': body(30),
      'packages/x/y/tests/a.ts': body(30),
      'docs/a.ts': body(30),
    })
    const files = collectTargets({
      root,
      files: ['packages/x/y/src/a.ts', 'packages/x/y/tests/a.ts', 'docs/a.ts', 'TZS.md'],
    })
    expect(files).toEqual(['packages/x/y/src/a.ts'])
  })
})

describe('runCheck verdicts', () => {
  it('passes a resolvable F2 declaration', () => {
    const root = fixture({
      'tools/identity/gate.mjs': body(145),
      'packages/x/y/src/a.ts': checked('// 复用形态: F2 | 来源: tools/identity/gate.mjs:120'),
    })
    const report = runCheck({ root, files: ['packages/x/y/src/a.ts'] })
    expect(report.issues).toEqual([])
    expect(report.exitCode).toBe(0)
  })

  it('passes F6 and reuse-exempt and lists both in the summary', () => {
    const root = fixture({
      'packages/x/y/src/f6.ts': checked('// 复用形态: F6 | 四问全否：Q1 语义不同 / Q2 逆流 / Q3 非单例 / Q4 不跟随'),
      'packages/x/y/src/exempt.ts': checked('// reuse-exempt: 纯再导出，无可复用的上游实现'),
    })
    const report = runCheck({ root, files: ['packages/x/y/src/f6.ts', 'packages/x/y/src/exempt.ts'] })
    expect(report.issues).toEqual([])
    expect(report.selfBuilt).toEqual(['packages/x/y/src/f6.ts'])
    expect(report.exempted).toEqual([
      { file: 'packages/x/y/src/exempt.ts', reason: '纯再导出，无可复用的上游实现' },
    ])
  })

  it('fails a ≥20-line file without evidence and names the accepted forms', () => {
    const root = fixture({ 'packages/x/y/src/a.ts': `${body(30)}\n` })
    const [message] = messagesOf(root, ['packages/x/y/src/a.ts'])
    expect(message).toContain('F1–F6')
    expect(message).toContain('Q1–Q4')
    expect(runCheck({ root, files: ['packages/x/y/src/a.ts'] }).exitCode).toBe(1)
  })

  it('skips files below 20 meaningful lines', () => {
    const root = fixture({ 'packages/x/y/src/a.ts': checked('// nothing here', 5) })
    const report = runCheck({ root, files: ['packages/x/y/src/a.ts'] })
    expect(report.issues).toEqual([])
    expect(report.skipped).toEqual(['packages/x/y/src/a.ts'])
  })

  it('rejects a source file that does not exist', () => {
    const root = fixture({
      'packages/x/y/src/a.ts': checked('// 复用形态: F2 | 来源: packages/x/z:src/missing.ts:1'),
    })
    const [message] = messagesOf(root, ['packages/x/y/src/a.ts'])
    expect(message).toContain('packages/x/z/src/missing.ts')
    expect(runCheck({ root, files: ['packages/x/y/src/a.ts'] }).exitCode).toBe(1)
  })

  it('rejects a source line beyond the end of the file', () => {
    const root = fixture({
      'packages/x/z/src/missing.ts': body(10),
      'packages/x/y/src/a.ts': checked('// 复用形态: F2 | 来源: packages/x/z:src/missing.ts:99'),
    })
    const [message] = messagesOf(root, ['packages/x/y/src/a.ts'])
    expect(message).toContain('99')
    expect(runCheck({ root, files: ['packages/x/y/src/a.ts'] }).exitCode).toBe(1)
  })

  it('rejects an end line beyond the file even when the start line is valid', () => {
    const root = fixture({
      'packages/x/z/src/missing.ts': body(10),
      'packages/x/y/src/a.ts': checked('// 复用形态: F5 | 来源: packages/x/z:src/missing.ts:3-40'),
    })
    expect(messagesOf(root, ['packages/x/y/src/a.ts'])).toHaveLength(1)
  })

  it('only lets F4/F5 treat an out-of-repo source as upstream', () => {
    const root = fixture({
      'packages/x/y/src/a.ts': checked('// 复用形态: F2 | 来源: SA 原型 src/core/stage.ts:9'),
      'packages/x/y/src/b.ts': checked('// 复用形态: F5 | 来源: SA 原型 src/core/stage.ts:9'),
      'packages/x/y/src/c.ts': checked('// 复用形态: F4 | 来源: 上游 0.2.2 @01b3962 SA 原型:src/core/stage.ts:9\n// sync-upstream: no'),
    })
    const [message] = messagesOf(root, ['packages/x/y/src/a.ts'])
    expect(message).toContain('来源文件不存在')
    expect(messagesOf(root, ['packages/x/y/src/b.ts'])).toEqual([])
    expect(messagesOf(root, ['packages/x/y/src/c.ts'])).toEqual([])
  })

  it('treats feasibility-study as a repo path rather than an upstream one', () => {
    const root = fixture({
      'feasibility-study/spec.md': body(10),
      'packages/x/y/src/a.ts': checked('// 复用形态: F5 | 来源: feasibility-study:spec.md:3-5'),
    })
    expect(messagesOf(root, ['packages/x/y/src/a.ts'])).toEqual([])
  })

  it('rejects F3 outside the compat allowlist and accepts it inside', () => {
    const root = fixture({
      'packages/x/z/src/missing.ts': body(10),
      'packages/x/y/src/a.ts': checked('// 复用形态: F3 | 来源: packages/x/z:src/missing.ts:1'),
      'packages/platform/compat/src/alias.ts': checked('// 复用形态: F3 | 来源: packages/x/z:src/missing.ts:1'),
    })
    const [message] = messagesOf(root, ['packages/x/y/src/a.ts'])
    expect(message).toContain('别名不是移植')
    expect(messagesOf(root, ['packages/platform/compat/src/alias.ts'])).toEqual([])
  })

  it.each([
    ['packages/util/tool/src/a.ts', 'packages/agent/agent:src/x.ts:1'],
    ['packages/agent/plugin/src/a.ts', 'apps/cli:src/bin.ts:1'],
    ['packages/shared/kit/src/a.ts', 'apps/cli:src/bin.ts:1'],
    ['packages/platform/kit/src/a.ts', 'packages/agent/agent:src/x.ts:1'],
  ])('rejects reverse-flow F2 declared by %s', (file, source) => {
    const root = fixture({
      'packages/agent/agent/src/x.ts': body(30),
      'apps/cli/src/bin.ts': body(30),
      [file]: checked(`// 复用形态: F2 | 来源: ${source}`),
    })
    const [message] = messagesOf(root, [file])
    expect(message).toContain('F2 形态非法')
    expect(message).toContain('为逆流复用')
  })

  it('accepts a forward-flow F2 between distinct util packages', () => {
    const root = fixture({
      'packages/util/bar/src/y.ts': body(30),
      'packages/util/tool/src/a.ts': checked('// 复用形态: F2 | 来源: packages/util/bar:src/y.ts:5'),
    })
    expect(messagesOf(root, ['packages/util/tool/src/a.ts'])).toEqual([])
  })

  it('rejects a CRLF file that hides the evidence line, then passes after normalizing', () => {
    const root = fixture({ 'packages/x/y/src/a.ts': `${body(30)}` })
    const abs = join(root, 'packages/x/y/src/a.ts')
    writeFileSync(abs, `${checked('// 复用形态: F6 | 四问全否：Q1 语义不同 / Q2 逆流 / Q3 非单例 / Q4 不跟随').replace(/\n/gu, '\r\n')}`)
    const report = runCheck({ root, files: ['packages/x/y/src/a.ts'] })
    expect(report.issues).toEqual([])
    expect(report.checked).toEqual(['packages/x/y/src/a.ts'])
  })

  it('collects every failure instead of stopping at the first one', () => {
    const root = fixture({
      'packages/x/y/src/a.ts': `${body(30)}\n`,
      'packages/x/y/src/b.ts': `${body(30)}\n`,
    })
    const report = runCheck({ root, files: ['packages/x/y/src/a.ts', 'packages/x/y/src/b.ts'] })
    expect(report.issues.map((issue) => issue.file)).toEqual(['packages/x/y/src/a.ts', 'packages/x/y/src/b.ts'])
    expect(report.exitCode).toBe(1)
  })

  it('treats an unreadable member as a failure rather than skipping it', () => {
    const root = fixture({
      'tools/identity/gate.mjs': body(145),
      'packages/x/y/src/a.ts': checked('// 复用形态: F2 | 来源: tools/identity/gate.mjs:1'),
    })
    const report = runCheck({ root, files: ['packages/x/y/src/a.ts', 'packages/x/y/src/gone.ts'] })
    expect(report.issues.map((issue) => issue.file)).toEqual(['packages/x/y/src/gone.ts'])
    expect(report.exitCode).toBe(1)
  })

  it('falls back to discovery when --files is empty instead of checking nothing', () => {
    const root = fixture({ 'packages/x/y/src/a.ts': `${body(30)}\n` })
    const report = runCheck({ root, files: [] })
    expect(report.issues.map((issue) => issue.file)).toEqual(['packages/x/y/src/a.ts'])
    expect(report.exitCode).toBe(1)
  })

  it('rejects a reversed line range that would otherwise pass the bounds check', () => {
    const root = fixture({
      'tools/identity/gate.mjs': body(145),
      'packages/x/y/src/a.ts': checked('// 复用形态: F2 | 来源: tools/identity/gate.mjs:50-10'),
    })
    const [message] = messagesOf(root, ['packages/x/y/src/a.ts'])
    expect(message).toContain('来源行号倒序')
  })

  it('does not resolve a source outside the repo against the working tree', () => {
    const root = fixture({
      'packages/x/y/src/a.ts': checked(
        '// 复用形态: F4 | 来源: 上游 0.2.2-rc.5 @01b3962 packages/client/ui:src/InputBar.tsx:540\n// sync-upstream: no',
      ),
    })
    expect(messagesOf(root, ['packages/x/y/src/a.ts'])).toEqual([])
  })
})

describe('SKIP_REUSE 说明（§7 R8）', () => {
  it('stays silent when the variable is absent or blank', () => {
    expect(skipReuseNotice(undefined)).toBeUndefined()
    expect(skipReuseNotice('  ')).toBeUndefined()
  })

  it('explains that the exemption covers only the two already-excluded trees', () => {
    const notice = skipReuseNotice('1')
    expect(notice).toContain('SKIP_REUSE=1')
    expect(notice).toContain('feasibility-study/')
    expect(notice).toContain('tools/')
  })
})
