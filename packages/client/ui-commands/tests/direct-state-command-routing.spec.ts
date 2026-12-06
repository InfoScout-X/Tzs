// reuse-exempt: isolated regression for Direct Chat command route selection.
import { describe, expect, it, vi } from 'vitest'
import { CommandUiRuntime } from '../src/client/service.ts'

type Claim = { submit(args: string, context: object, attachments: readonly unknown[]): Promise<{ kind: string; text?: string }> }

function setup() {
  const prompt = vi.fn().mockResolvedValue({ ok: true, value: { accepted: true } })
  const execute = vi.fn().mockResolvedValue({ kind: 'success' })
  const runtime = Object.create(CommandUiRuntime.prototype) as {
    leadingClaim(desc: unknown, session: unknown, shown: string): Claim
    sessions: unknown
    execute: unknown
  }
  runtime.sessions = () => ({ binding: () => ({ session: { prompt } }) })
  runtime.execute = execute
  const session = { sessionId: 'dc-a10' }
  return {
    prompt, execute,
    claim: (name: string, sessionPrompt = true, shown = name) => runtime.leadingClaim({
      name, description: name, input: { hint: 'Text', ...(sessionPrompt ? { sessionPrompt: true } : {}) },
    }, session, shown),
  }
}

describe('Direct state commands after the catalog warms', () => {
  it.each(['goal', 'plan', 'todo'])('uses Session.prompt for /%s with the canonical name', async name => {
    const { claim, prompt, execute } = setup()
    await expect(claim(name, true, 'localized').submit('example', {}, [])).resolves.toEqual({ kind: 'success' })
    expect(prompt).toHaveBeenCalledExactlyOnceWith([{ type: 'text', text: '/' + name + ' example' }], 'queue')
    expect(execute).not.toHaveBeenCalled()
  })

  it('keeps unrelated commands and /plan off on the ordinary command dispatcher', async () => {
    const { claim, prompt, execute } = setup()
    await claim('help', false).submit('test', {}, [])
    await claim('plan').submit(' off ', {}, [])
    expect(execute.mock.calls.map(([, line]) => line)).toEqual(['/help test', '/plan  off '])
    expect(prompt).not.toHaveBeenCalled()
  })

  it('surfaces Host refusal instead of retrying through another route', async () => {
    const { claim, prompt, execute } = setup()
    prompt.mockResolvedValueOnce({ ok: false, error: { message: 'Permission denied' } })
    await expect(claim('todo').submit('add test', {}, [])).resolves.toEqual({ kind: 'error', text: 'Permission denied' })
    expect(execute).not.toHaveBeenCalled()
  })
})
