import { describe, expect, it } from 'vitest'
import { containsSecrets } from '@tzs/outbound-guard'
import { extractEvalCaseFromSession } from '../src/extract.ts'
import {
  generalizeText,
  redactEvalValue,
  resolveRedactionTargets,
  USER_HOME_PLACEHOLDER,
  USER_NAME_PLACEHOLDER,
  WORKSPACE_PLACEHOLDER,
} from '../src/redact.ts'

const TARGETS = resolveRedactionTargets({
  homeDir: 'C:\\Users\\alice',
  userName: 'alice',
  paths: ['D:\\srv\\checkout'],
})

describe('generalizeText', () => {
  it('generalises windows paths regardless of case', () => {
    expect(generalizeText('open C:\\USERS\\Alice\\notes.txt', TARGETS)).toBe(
      `open ${USER_HOME_PLACEHOLDER}\\notes.txt`,
    )
    expect(generalizeText('cd d:/SRV/Checkout/src', TARGETS)).toBe(`cd ${WORKSPACE_PLACEHOLDER}/src`)
  })

  it('generalises the account name wherever it appears', () => {
    expect(generalizeText('owner: Alice', TARGETS)).toBe(`owner: ${USER_NAME_PLACEHOLDER}`)
  })

  it('scrubs credentials to a fixpoint', () => {
    // A replacement can shift remaining text into a new match position, so the
    // contract is "no secrets left after generalising", not "one pass".
    for (const line of [
      "password=${process.env['TZS_SHIM_CONFIG'] ?? ''}",
      "api_key='a' secret_key='b' x-api-key='c'",
      'Bearer sk-live-9f8e7d6c5b4a39281706 and password=abc',
    ]) {
      const redacted = generalizeText(line, TARGETS)
      expect(containsSecrets(redacted)).toBe(false)
      expect(redacted).not.toContain('sk-live-')
      expect(redacted).not.toContain("'b'")
    }
  })
})

describe('redactEvalValue', () => {
  it('blanks the value under a credential-named key, whatever its shape', () => {
    const value = redactEvalValue(
      {
        api_key: 'opaque-with-no-prefix',
        apiKey: 'another-opaque-value',
        Authorization: 'Bearer whatever',
        nested: { password: 'hunter2', note: 'keep me' },
      },
      TARGETS,
    )
    const serialised = JSON.stringify(value)
    expect(serialised).not.toContain('opaque-with-no-prefix')
    expect(serialised).not.toContain('another-opaque-value')
    expect(serialised).not.toContain('hunter2')
    expect(serialised).toContain('keep me')
  })

  it('keeps the shape of a container under a credential-named key', () => {
    const value = redactEvalValue({ tokens: ['a', 'b'] }, TARGETS)
    expect(value).toEqual({ tokens: ['[REDACTED]', '[REDACTED]'] })
  })
})

describe('workspace path handling in extraction', () => {
  function session(cwd: string): string {
    return [
      JSON.stringify({ type: 'session', version: 4, id: 'session-x', createdAt: 1, cwd, isSeeded: false, delegationDepth: 0 }),
      JSON.stringify({ type: 'turn/start', seq: 2, time: 1, data: { turn: 1 } }),
      JSON.stringify({
        type: 'user/message',
        seq: 3,
        time: 2,
        data: { role: 'user', content: [{ type: 'text', text: 'list it' }], source: { kind: 'user' } },
      }),
      JSON.stringify({
        type: 'tool/call',
        seq: 4,
        time: 3,
        data: { turn: 1, step: 1, callId: 'c1', name: 'pwsh', arguments: '{"command":"ls"}' },
      }),
      JSON.stringify({
        type: 'tool/result',
        seq: 5,
        time: 4,
        data: {
          turn: 1,
          step: 1,
          message: { role: 'tool', toolCallId: 'c1', isError: false, content: [{ type: 'text', text: `listing ${cwd}` }] },
        },
      }),
    ].join('\n')
  }

  it('still redacts the session cwd when the home directory is unknown', () => {
    const cases = extractEvalCaseFromSession(session('D:\\srv\\checkout'), { redaction: { homeDir: '' } })
    const serialised = JSON.stringify(cases)
    expect(serialised).not.toContain('srv\\\\checkout')
    expect(serialised).toContain(WORKSPACE_PLACEHOLDER)
  })

  it('keeps caller-supplied paths alongside the recorded cwd', () => {
    const cases = extractEvalCaseFromSession(session('D:\\srv\\checkout'), {
      redaction: { paths: ['D:\\srv\\other'] },
    })
    const serialised = JSON.stringify(cases)
    // Both the recorded cwd and the caller's extra path must be gone.
    expect(serialised).not.toContain('srv\\\\checkout')
    expect(serialised).toContain(WORKSPACE_PLACEHOLDER)
    const targets = resolveRedactionTargets({ paths: ['D:\\srv\\other'] })
    expect(generalizeText('see D:\\srv\\other', targets)).toContain(WORKSPACE_PLACEHOLDER)
  })

  it('matches the home directory on a path boundary', () => {
    const cases = extractEvalCaseFromSession(session('C:\\Users\\alice2'), {
      redaction: { homeDir: 'C:\\Users\\alice', userName: '' },
    })
    // `alice2` is a sibling, not the home directory: it must become a workspace
    // path rather than being half-replaced into `<USER_HOME>2`.
    const serialised = JSON.stringify(cases)
    expect(serialised).not.toContain('<USER_HOME>2')
  })
})
