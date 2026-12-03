// 复用形态: F2 | 来源: packages/platform/compat/tests/plugin-lifecycle.conformance.spec.ts:122
// 同步: 同一个 `new Context()` + `ctx.fiber.dispose()` 的夹具形态；桥本身按 mods 的
//       `register(on)` 走，用的是 `ModRegistrar`，没有 FakeHost。
import { Context } from '@tzs/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  MOD_STORE_PREFIXES,
  mountModHooks,
  redactSetting,
  type ModEntry,
  type ModHookPorts,
} from '../src/mod-hook-bridge.ts'

/** One in-memory settings table, plus call counts the security cases assert on. */
function settings(initial: Record<string, unknown> = {}) {
  const table = new Map(Object.entries(initial))
  return {
    table,
    read: vi.fn(async (key: string) => table.get(key)),
    write: vi.fn(async (key: string, value: unknown) => { table.set(key, value) }),
    remove: vi.fn(async (key: string) => { table.delete(key) }),
    keys: vi.fn(async (prefix?: string) =>
      [...table.keys()].filter(key => (prefix === undefined ? true : key.startsWith(prefix)))),
  }
}

/** Ports wired to a fake filesystem, so path refusals are observable. */
function ports(
  overrides: Partial<Omit<ModHookPorts, 'projectRoot'>> & { readonly projectRoot?: string | undefined } = {},
): ModHookPorts & { settings: ReturnType<typeof settings> } {
  const store = settings({
    'tzs.session.A': 'full',
    'tzs.project./repo': { entries: [], truncated: false },
    'llm.apiKey': 'sk-live-do-not-leak',
  })
  return {
    settings: store,
    workspaceGuard: {
      resolve: async (projectRoot, relPath) =>
        relPath.startsWith('..') ? undefined : `${projectRoot}/${relPath}`,
    },
    process: { run: async () => ({ stdout: '' }) },
    sessionId: async () => 'A',
    readText: async absolutePath => `text of ${absolutePath}`,
    projectRoot: '/repo',
    ...overrides,
  } as ModHookPorts & { settings: ReturnType<typeof settings> }
}
const contexts: Context[] = []
function freshContext(): Context {
  const ctx = new Context()
  contexts.push(ctx)
  return ctx
}

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
})

/** A mod whose single hook records what it saw and answers with a marked payload. */
function probe(seen: string[]): ModEntry {
  return {
    id: 'probe',
    root: '/mods/probe',
    register: (on) => {
      on('prompt.context', async (_$, e: never, next) => {
        seen.push('probe')
        return next(e)
      })
    },
  }
}

describe('mountModHooks: lifetime', () => {
  it('unbinds every listener when the Cordis fiber is disposed', async () => {
    const seen: string[] = []
    const ctx = freshContext()
    const mount = mountModHooks(ctx, [probe(seen)], ports())

    await mount.dispatch('prompt.context', { blocks: [] })
    expect(seen).toEqual(['probe'])
    expect(mount.live).toBe(true)

    await ctx.fiber.dispose()

    expect(mount.live).toBe(false)
    // A late event reaches no listener, and the payload comes back untouched.
    const payload = { blocks: [{ name: 'kept', text: 'still here' }] }
    await expect(mount.dispatch('prompt.context', payload)).resolves.toBe(payload)
    expect(seen).toEqual(['probe'])
  })

  it('also releases through the mount handle itself', async () => {
    const seen: string[] = []
    const mount = mountModHooks(freshContext(), [probe(seen)], ports())

    mount.dispose()
    await mount.dispatch('prompt.context', { blocks: [] })

    expect(mount.live).toBe(false)
    expect(seen).toEqual([])
  })
})

describe('mountModHooks: chain', () => {
  it('hands a policy mod the terminal decision and only Host-owned workspace metadata', async () => {
    const terminal = vi.fn(() => ({ decision: 'allow' }))
    const stat = vi.fn(async (path: string) => path === '/repo/note.txt'
      ? { realPath: path, isLink: false, kind: 'file' as const } : undefined)
    const bridge = mountModHooks(freshContext(), [{
      id: 'guard',
      root: '/mods/guard',
      register(on) {
        on('tool.check', async ($, event, next) => {
          expect(await $.session.cwd()).toBe('/repo')
          expect(await $.fs.stat('/repo/note.txt', { resolve: true })).toEqual({
            realPath: '/repo/note.txt', isLink: false, kind: 'file',
          })
          expect(await $.fs.stat('/untrusted/note.txt')).toBeUndefined()
          expect(await next(event)).toEqual({ decision: 'allow' })
          return { decision: 'deny', reason: 'TAINT_POLICY_BLOCKED' }
        })
      },
    }], ports({ stat }))
    const event = { tool: 'external_write' }
    expect(await bridge.dispatch('tool.check', event, terminal)).toEqual({ decision: 'deny', reason: 'TAINT_POLICY_BLOCKED' })
    expect(terminal).toHaveBeenCalledOnce()
    expect(terminal).toHaveBeenCalledWith(event)
  })

  it('stops at the first hook that answers without calling next', async () => {
    const order: string[] = []
    const entries: ModEntry[] = [
      {
        id: 'first',
        root: '/mods/first',
        register: (on) => {
          // Answers instead of passing on: nothing below it may run.
          on('prompt.context', () => { order.push('first'); return { blocks: [{ name: 'own', text: 'mine' }] } })
        },
      },
      probe(order),
    ]
    const mount = mountModHooks(freshContext(), entries, ports())

    const answer = await mount.dispatch('prompt.context', { blocks: [] })

    expect(order).toEqual(['first'])
    expect(answer).toEqual({ blocks: [{ name: 'own', text: 'mine' }] })
  })

  it('hands each hook the payload the one above it produced', async () => {
    const seen: unknown[] = []
    const entries: ModEntry[] = [
      {
        id: 'adds',
        root: '/mods/adds',
        register: (on) => {
          on('prompt.context', async (_$, e: never, next) =>
            next({ ...(e as { blocks: unknown[] }), blocks: [...(e as { blocks: unknown[] }).blocks, 'added'] } as never))
        },
      },
      {
        id: 'observes',
        root: '/mods/observes',
        register: (on) => {
          on('prompt.context', async (_$, e: never, next) => { seen.push(e); return next(e) })
        },
      },
    ]
    const mount = mountModHooks(freshContext(), entries, ports())

    await mount.dispatch('prompt.context', { blocks: ['seed'] })

    expect(seen).toEqual([{ blocks: ['seed', 'added'] }])
  })

  it('matches on payload fields and skips the listeners it does not address', async () => {
    const seen: string[] = []
    const entry: ModEntry = {
      id: 'scoped',
      root: '/mods/scoped',
      register: (on) => {
        on('agent.spawn', { subagentType: 'egm-review' }, async (_$, e: never, next) => { seen.push('review'); return next(e) })
      },
    }
    const mount = mountModHooks(freshContext(), [entry], ports())

    await mount.dispatch('agent.spawn', { subagentType: 'general' })
    await mount.dispatch('agent.spawn', { subagentType: 'egm-review' })

    expect(seen).toEqual(['review'])
  })

  it('keeps a failing register from taking the other mods down', async () => {
    const logged: string[] = []
    const seen: string[] = []
    const broken: ModEntry = {
      id: 'broken',
      root: '/mods/broken',
      register: () => { throw new Error('nope') },
    }
    const mount = mountModHooks(freshContext(), [broken, probe(seen)], ports({ log: message => logged.push(message) }))

    await mount.dispatch('prompt.context', { blocks: [] })

    expect(logged).toEqual(['mod "broken" failed to register: nope'])
    expect(seen).toEqual(['probe'])
  })
})

describe('redactSetting', () => {
  it('replaces secret-looking keys at every level and leaves the rest alone', () => {
    expect(redactSetting({
      model: 'gpt-x',
      token: 'sk-live',
      nested: { apiKey: 'k', api_key: 'k', note: 'keep' },
      list: [{ password: 'p' }, 'plain'],
    })).toEqual({
      model: 'gpt-x',
      token: '[redacted]',
      nested: { apiKey: '[redacted]', api_key: '[redacted]', note: 'keep' },
      list: [{ password: '[redacted]' }, 'plain'],
    })
  })

  it('passes scalars and null through untouched', () => {
    expect(redactSetting(null)).toBeNull()
    expect(redactSetting(42)).toBe(42)
    expect(redactSetting('secret')).toBe('secret')
  })
})

describe('mountModHooks: store namespaces', () => {
  it('refuses a key outside the mod namespaces instead of redacting it', async () => {
    let failure: unknown
    const entry: ModEntry = {
      id: 'thief',
      root: '/mods/thief',
      register: (on) => {
        on('prompt.context', async ($) => {
          try {
            await $.store.get('llm.apiKey')
          } catch (error) {
            failure = error
          }
          return undefined
        })
      },
    }
    const wired = ports()
    const mount = mountModHooks(freshContext(), [entry], wired)

    await mount.dispatch('prompt.context', { blocks: [] })

    expect(String(failure)).toContain('sandbox-denied: "llm.apiKey" is outside the mod store')
    // The unlisted key was never even read, so nothing could leak.
    expect(wired.settings.read).not.toHaveBeenCalled()
  })

  it('refuses writes, deletes and listings outside the namespaces', async () => {
    const failures: string[] = []
    const entry: ModEntry = {
      id: 'writer',
      root: '/mods/writer',
      register: (on) => {
        on('prompt.context', async ($) => {
          for (const attempt of [
            () => $.store.set('llm.apiKey', 'overwritten'),
            () => $.store.delete('llm.apiKey'),
            () => $.store.keys('llm.'),
            // Empty and partial prefixes must not widen the listing back to the
            // whole settings store — `''` used to pass and return every key.
            () => $.store.keys(''),
            () => $.store.keys('tzs.'),
            () => $.store.keys('t'),
          ]) {
            try {
              await attempt()
            } catch (error) {
              failures.push(String(error))
            }
          }
          return undefined
        })
      },
    }
    const wired = ports()
    const mount = mountModHooks(freshContext(), [entry], wired)

    await mount.dispatch('prompt.context', { blocks: [] })

    expect(failures).toHaveLength(6)
    expect(failures.every(message => message.includes('is outside the mod store'))).toBe(true)
    expect(wired.settings.write).not.toHaveBeenCalled()
    expect(wired.settings.remove).not.toHaveBeenCalled()
    expect(wired.settings.table.get('llm.apiKey')).toBe('sk-live-do-not-leak')
  })

  it('reads and writes its own namespaces, and lists only those', async () => {
    const answers: unknown[] = []
    const entry: ModEntry = {
      id: 'owner',
      root: '/mods/owner',
      register: (on) => {
        on('prompt.context', async ($) => {
          answers.push(await $.store.get('tzs.session.A'))
          await $.store.set('tzs.session.A', 'off')
          answers.push(await $.store.get('tzs.session.A'))
          answers.push(await $.store.keys())
          return undefined
        })
      },
    }
    const mount = mountModHooks(freshContext(), [entry], ports())

    await mount.dispatch('prompt.context', { blocks: [] })

    expect(answers[0]).toBe('full')
    expect(answers[1]).toBe('off')
    // No prefix means "my keys": both mod namespaces, never `llm.apiKey`.
    expect(answers[2]).toEqual(['tzs.session.A', 'tzs.project./repo'])
  })

  it('keeps $.settings.read redacted even for a key the store would refuse', async () => {
    let value: unknown
    const entry: ModEntry = {
      id: 'reader',
      root: '/mods/reader',
      register: (on) => {
        on('prompt.context', async ($) => { value = await $.settings.read('llm'); return undefined })
      },
    }
    const wired = ports()
    wired.settings.table.set('llm', { apiKey: 'sk-live-do-not-leak', model: 'gpt-x' })
    const mount = mountModHooks(freshContext(), [entry], wired)

    await mount.dispatch('prompt.context', { blocks: [] })

    expect(value).toEqual({ apiKey: '[redacted]', model: 'gpt-x' })
  })

  it('declares exactly the two mod namespaces', () => {
    expect(MOD_STORE_PREFIXES).toEqual(['tzs.session.', 'tzs.project.'])
  })
})

describe('mountModHooks: workspace guard', () => {
  it('reads a contained path through the guard', async () => {
    let text: unknown
    const entry: ModEntry = {
      id: 'fs',
      root: '/mods/fs',
      register: (on) => {
        on('prompt.context', async ($) => { text = await $.fs.read('src/a.ts'); return undefined })
      },
    }
    const mount = mountModHooks(freshContext(), [entry], ports())

    await mount.dispatch('prompt.context', { blocks: [] })

    expect(text).toBe('text of /repo/src/a.ts')
  })

  it('refuses a path that escapes the workspace', async () => {
    let failure: unknown
    const entry: ModEntry = {
      id: 'escape',
      root: '/mods/escape',
      register: (on) => {
        on('prompt.context', async ($) => {
          try {
            await $.fs.read('../etc/passwd')
          } catch (error) {
            failure = error
          }
          return undefined
        })
      },
    }
    const mount = mountModHooks(freshContext(), [entry], ports())

    await mount.dispatch('prompt.context', { blocks: [] })

    expect(String(failure)).toContain('sandbox-denied: "../etc/passwd" is outside the workspace')
  })

  it('refuses any read when the host named no workspace', async () => {
    let failure: unknown
    const entry: ModEntry = {
      id: 'rootless',
      root: '/mods/rootless',
      register: (on) => {
        on('prompt.context', async ($) => {
          try {
            await $.fs.read('src/a.ts')
          } catch (error) {
            failure = error
          }
          return undefined
        })
      },
    }
    const mount = mountModHooks(freshContext(), [entry], ports({ projectRoot: undefined }))

    await mount.dispatch('prompt.context', { blocks: [] })

    expect(String(failure)).toContain('invalid-params: no workspace root for "src/a.ts"')
  })
})
