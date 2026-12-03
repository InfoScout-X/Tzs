import { describe, expect, it } from 'vitest'
import { canonicalArgsHash, canonicalize } from '../src/canonical.ts'
import { extractEvalCaseFromSession } from '../src/extract.ts'
import { API_KEY, HOME, USER, WORKSPACE, buildSessionJsonl } from './fixtures.ts'

const CASES = extractEvalCaseFromSession(buildSessionJsonl())

describe('canonicalArgsHash', () => {
  it('is order independent for object keys and order dependent for arrays', () => {
    expect(canonicalize({ b: 1, a: 2 })).toBe('{"a":2,"b":1}')
    expect(canonicalize([{ b: 1, a: 2 }])).toBe('[{"a":2,"b":1}]')
    expect(canonicalize({ a: 1, b: undefined })).toBe('{"a":1}')
    expect(canonicalize({ a: null })).toBe('{"a":null}')
  })

  it('hashes parsed arguments and the raw JSON string identically', () => {
    const args = { command: 'pwd', description: 'list root' }
    expect(canonicalArgsHash(JSON.stringify(args))).toBe(canonicalArgsHash(args))
  })

  it('accepts a bare non-JSON string without throwing', () => {
    expect(canonicalArgsHash('not json at all')).toMatch(/^[0-9a-f]{64}$/u)
  })
})

describe('extractEvalCaseFromSession', () => {
  it('yields one multi-step case per real turn', () => {
    expect(CASES.length).toBe(6)
    for (const evalCase of CASES) {
      expect(evalCase.version).toBe(1)
      expect(evalCase.toolFixtures.length).toBeGreaterThan(0)
      expect(evalCase.expectedTools.length).toBeGreaterThan(0)
      expect(evalCase.maxSteps).toBeGreaterThanOrEqual(2)
      expect(evalCase.prompt.length).toBeGreaterThan(0)
    }
  })

  it('pairs every recorded call with the result that answered it', () => {
    const multi = CASES.find((evalCase) => evalCase.toolFixtures.length >= 3)
    expect(multi).toBeDefined()
    for (const fixture of multi?.toolFixtures ?? []) {
      expect(fixture.argsHash).toMatch(/^[0-9a-f]{64}$/u)
      expect(fixture.output).not.toBeNull()
    }
  })

  it('takes the human prompt, never the synthetic context message', () => {
    for (const evalCase of CASES) {
      expect(evalCase.prompt).not.toContain('Time sampled while preparing turn')
    }
  })

  it('leaks neither credentials nor machine identity anywhere in the case', () => {
    const serialised = JSON.stringify(CASES)
    expect(serialised).not.toContain(API_KEY)
    expect(serialised).not.toContain('sk-live-')
    expect(serialised.toLowerCase()).not.toContain(HOME.toLowerCase())
    expect(serialised).toContain('<USER_HOME>')
    expect(serialised.includes(`\\${USER}\\`) || serialised.includes(`/${USER}/`)).toBe(false)
  })

  it('generalises the session workspace, which sits outside the home directory', () => {
    // The header records a checkout path no home-directory rule would cover.
    const serialised = JSON.stringify(CASES)
    expect(WORKSPACE).not.toBe(HOME)
    expect(serialised).not.toContain('eval-workspace')
    expect(serialised).toContain('<WORKSPACE>')
  })

  it('generalises identity even when no redaction targets are passed', () => {
    const recorded = CASES.map((evalCase) => JSON.stringify(evalCase)).join('\n')
    expect(recorded).not.toMatch(/[A-Za-z]:\\Users\\/u)
  })
})
