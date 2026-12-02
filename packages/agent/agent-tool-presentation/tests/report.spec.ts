import { describe, expect, it } from 'vitest'

import {
  EMPTY_WORK_REPORT,
  buildWorkReport,
  isValidationTool,
  parseWorkReportBlocks,
// Through the package entry, so the re-export this slice added is what the
// tests actually depend on.
} from '../src/index.ts'

describe('parseWorkReportBlocks', () => {
  it('reads the three Chinese labels with their bullets', () => {
    const reply = [
      '改完了。',
      '',
      '跳过项：移动端布局',
      '- 未验证项：离线路径',
      '确认风险：队列重启时仍会丢一条',
    ].join('\n')

    expect(parseWorkReportBlocks(reply)).toEqual({
      skipped: ['移动端布局'],
      unverified: ['离线路径'],
      risks: ['队列重启时仍会丢一条'],
    })
  })

  it('reads the English labels and semicolon-separated items', () => {
    const reply = ['Skipped: the mobile layout; the retry banner', 'Risks: restart drops one job'].join('\n')

    expect(parseWorkReportBlocks(reply)).toEqual({
      skipped: ['the mobile layout', 'the retry banner'],
      unverified: [],
      risks: ['restart drops one job'],
    })
  })

  it('continues a block from the bullets under it', () => {
    const reply = ['Unverified:', '- the streaming path', '1. the retry budget'].join('\n')

    expect(parseWorkReportBlocks(reply).unverified).toEqual(['the streaming path', 'the retry budget'])
  })

  it('ends a block at a sentence that is not a bullet', () => {
    const reply = ['Skipped: the layout', 'Then I ran the tests.'].join('\n')

    expect(parseWorkReportBlocks(reply)).toEqual({
      skipped: ['the layout'],
      unverified: [],
      risks: [],
    })
  })

  it('yields nothing for a reply with no labels', () => {
    const reply = 'I fixed the bug and ran vitest. Everything passes.'

    expect(parseWorkReportBlocks(reply)).toEqual({ skipped: [], unverified: [], risks: [] })
  })

  it('ignores a label that is longer than a label', () => {
    const reply = `${'x'.repeat(40)}: not a label`

    expect(parseWorkReportBlocks(reply).skipped).toEqual([])
  })
})

describe('buildWorkReport', () => {
  it('always returns the three blocks, even when nobody wrote one', () => {
    const report = buildWorkReport({ reply: 'done', edits: [], ranValidation: false })

    expect(report.skipped).toEqual([])
    expect(report.unverified).toEqual([])
    expect(report.risks).toEqual([])
    expect(report.editedWithoutValidation).toBe(false)
  })

  it('flags an edit that no validation followed', () => {
    const report = buildWorkReport({ reply: 'done', edits: ['src/a.ts'], ranValidation: false })

    expect(report.editedWithoutValidation).toBe(true)
    expect(report.editedFiles).toBe(1)
  })

  it('does not flag a turn that proved its edit', () => {
    const report = buildWorkReport({ reply: 'done', edits: ['src/a.ts'], ranValidation: true })

    expect(report.editedWithoutValidation).toBe(false)
  })

  it('does not flag a turn that changed nothing', () => {
    const report = buildWorkReport({ reply: 'nothing to do', edits: [], ranValidation: false })

    expect(report.editedWithoutValidation).toBe(false)
  })

  it('carries the ledger rows and the truncation flag through', () => {
    const report = buildWorkReport({
      reply: '',
      edits: [],
      ranValidation: false,
      shortcuts: [{ relPath: 'src/a.ts', line: 4, text: 'no retry' }],
      truncated: true,
    })

    expect(report.shortcuts).toHaveLength(1)
    expect(report.truncated).toBe(true)
  })

  it('starts from a shape a fresh turn can render', () => {
    expect(EMPTY_WORK_REPORT.shortcuts).toEqual([])
    expect(EMPTY_WORK_REPORT.truncated).toBe(false)
  })
})

describe('isValidationTool', () => {
  it('counts a language server and a test run', () => {
    expect(isValidationTool('lsp', '{}', true)).toBe(true)
    expect(isValidationTool('run_tests', '{}', true)).toBe(true)
  })

  it('counts a shell command that reads like a check', () => {
    expect(isValidationTool('run_command', '{"command":"pnpm exec vitest run"}', true)).toBe(true)
    expect(isValidationTool('run_command', '{"command":"pnpm run lint"}', true)).toBe(true)
    expect(isValidationTool('pwsh', '{"command":"npx tsc -b tsconfig.host.json"}', true)).toBe(true)
    expect(isValidationTool('bash', '{"command":"node --test"}', true)).toBe(true)
  })

  it('does not count a shell command that only looked around', () => {
    expect(isValidationTool('run_command', '{"command":"ls -la"}', true)).toBe(false)
    expect(isValidationTool('run_command', '{"command":"git status"}', true)).toBe(false)
  })

  it('does not count an observation or a failure', () => {
    expect(isValidationTool('read_file', '{"path":"src/a.ts"}', true)).toBe(false)
    expect(isValidationTool('run_command', '{"command":"pnpm test"}', false)).toBe(false)
    expect(isValidationTool('run_command', 'not json', true)).toBe(false)
    expect(isValidationTool('run_command', '{"command":42}', true)).toBe(false)
  })
})
