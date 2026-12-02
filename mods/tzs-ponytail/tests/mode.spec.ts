/**
 * 复用形态: F4 | 来源: ponytail-main/ponytail-main/skills/ponytail/SKILL.md:1-52
 * 同步: 档位生命周期按 TZS-SPEC-19 附录 D.3 重写为会话级存储，规则文本与上游逐字对齐
 * sync-upstream: no
 */
import { describe, expect, it } from 'vitest'

import { renderDebtLedger, scanShortcuts } from '../hooks/debt'
import { DEFAULT_PONYTAIL_LEVEL, levelKeyOf, parsePonytailLevel } from '../hooks/mode'
import { register } from '../hooks/register'
import {
  PONYTAIL_FULL_RULES,
  PONYTAIL_RULES_FALLBACK,
  PONYTAIL_RULES_MAX_BYTES,
  PONYTAIL_RULES_PATH,
  loadPonytailRules,
  utf8Bytes,
} from '../hooks/rules'

type Hook = (
  $: unknown,
  e: unknown,
  next: (e: unknown) => Promise<unknown>,
) => unknown

interface Block {
  name: string
  text: string
}

interface HarnessOptions {
  readonly store?: Map<string, unknown>
  /** Absent means the file is not there; empty means it is there and blank. */
  readonly rulesText?: string
  readonly options?: Record<string, string>
  /** What `git grep` prints; the argv it was called with lands in `ranArgv`. */
  readonly grep?: string
}

/**
 * A driver small enough to read: it collects the hooks `register` installs and
 * answers them with a `$` whose store is a Map, so level persistence is
 * observed directly instead of through the engine.
 */
function harness(init: HarnessOptions = {}) {
  const store = init.store ?? new Map<string, unknown>()
  const hooks = new Map<string, Hook[]>()
  const registered: string[] = []
  const ranArgv: string[][] = []
  let sessionId = 'A'

  const on = (pattern: string, matcherOrHook: unknown, maybeHook?: Hook): void => {
    const hook =
      typeof matcherOrHook === 'function' ? (matcherOrHook as Hook) : (maybeHook as Hook)
    const key =
      typeof matcherOrHook === 'function'
        ? pattern
        : `${pattern}:${String((matcherOrHook as { command?: string }).command ?? '')}`
    const bucket = hooks.get(key)
    if (bucket === undefined) hooks.set(key, [hook])
    else bucket.push(hook)
  }

  const $ = {
    store: {
      get: async (key: string) => store.get(key),
      set: async (key: string, value: unknown) => {
        store.set(key, value)
      },
      delete: async (key: string) => {
        store.delete(key)
      },
      keys: async () => [...store.keys()],
    },
    session: { id: async () => sessionId },
    command: {
      register: async (spec: { name: string }) => {
        registered.push(spec.name)
      },
    },
    fs: {
      read: async (path: string) => {
        if (path !== PONYTAIL_RULES_PATH || init.rulesText === undefined) {
          throw new Error(`ENOENT: ${path}`)
        }
        return init.rulesText
      },
    },
    process: {
      run: async (argv: readonly string[]) => {
        ranArgv.push([...argv])
        return { exitCode: 0, stdout: init.grep ?? '', stderr: '' }
      },
    },
    ui: { log: () => undefined },
    settings: { read: async () => ({}) },
    plugin: { root: '/mods/tzs-ponytail' },
  }

  const chain = async (key: string, e: unknown): Promise<unknown> => {
    const bucket = hooks.get(key) ?? []
    const next = async (current: unknown) => current
    let answer: unknown = e
    for (const hook of bucket) answer = await hook($, answer, next)
    return answer
  }

  return {
    store,
    registered,
    ranArgv,
    setSession: (id: string) => {
      sessionId = id
    },
    start: async (): Promise<void> => {
      await chain('session.start', { cwd: '/repo' })
    },
    run: async (command: string, args: string): Promise<{ text?: string }> =>
      (await chain(`command.run:${command}`, {
        command,
        args,
        origin: { kind: 'composer' },
        presentation: { isFullscreen: false, columns: 80 },
      })) as { text?: string },
    context: async (blocks: readonly Block[]): Promise<{ blocks: readonly Block[] }> =>
      (await chain('prompt.context', { blocks })) as { blocks: readonly Block[] },
    block: async (): Promise<string | undefined> => {
      const answer = await chain('prompt.context', { blocks: [] })
      return (answer as { blocks: Block[] }).blocks.find(block => block.name === 'ponytail')
        ?.text
    },
    load: (): void => {
      register(on as never, (init.options ?? {}) as never)
    },
  }
}

/** One live mod instance, as `session.start` would wire it. */
async function live(init: HarnessOptions = {}) {
  const app = harness(init)
  app.load()
  await app.start()
  return app
}

describe('mode', () => {
  it('a new session runs at full', async () => {
    const app = await live()

    expect(DEFAULT_PONYTAIL_LEVEL).toBe('full')
    expect(await app.block()).toBe(PONYTAIL_FULL_RULES)
    expect(app.store.size).toBe(0)
  })

  it('registers the level command and the three reports', async () => {
    const app = await live()

    expect(app.registered).toEqual([
      'ponytail',
      'ponytail-review',
      'ponytail-audit',
      'ponytail-debt',
    ])
  })

  it('off persists under the session key alone', async () => {
    const app = await live()

    const answer = await app.run('ponytail', 'off')

    expect(answer.text).toContain('off')
    expect([...app.store.keys()]).toEqual([levelKeyOf('A')])
    expect(app.store.get(levelKeyOf('A'))).toBe('off')
    expect(await app.block()).toBeUndefined()
  })

  it('setting the same level twice changes nothing', async () => {
    const app = await live()

    await app.run('ponytail', 'off')
    const again = await app.run('ponytail', 'off')

    expect(again.text).toContain('off')
    expect([...app.store.entries()]).toEqual([[levelKeyOf('A'), 'off']])
  })

  it.each(['lite', 'ultra', ''])('refuses %o', async args => {
    const app = await live()

    await expect(app.run('ponytail', args)).rejects.toThrow(/invalid-params/u)
    expect(app.store.size).toBe(0)
  })

  it('one session leaving full leaves the other at full', async () => {
    const app = await live()

    app.setSession('B')
    expect(await app.block()).toBe(PONYTAIL_FULL_RULES)

    app.setSession('A')
    await app.run('ponytail', 'off')

    app.setSession('B')
    expect(await app.block()).toBe(PONYTAIL_FULL_RULES)
    expect(await app.run('ponytail', 'full')).toMatchObject({ text: expect.stringContaining('full') })
  })

  it('a restarted instance still reads off', async () => {
    const first = await live()
    await first.run('ponytail', 'off')

    const second = await live({ store: first.store })

    expect(await second.block()).toBeUndefined()
    expect(second.store.get(levelKeyOf('A'))).toBe('off')
  })

  it('an empty or missing rules file falls back instead of failing', async () => {
    const empty = await live({ rulesText: '' })
    const missing = await live({ rulesText: undefined })

    expect(await empty.block()).toBe(PONYTAIL_RULES_FALLBACK)
    expect(await missing.block()).toBe(PONYTAIL_RULES_FALLBACK)
  })

  it('reads the rules the mod ships when it is there', async () => {
    const app = await live({ rulesText: '# custom rules\n' })

    expect(await app.block()).toBe('# custom rules\n')
  })

  it('configures the default level from plugin options', async () => {
    const off = await live({ options: { level: 'off' } })
    const junk = await live({ options: { level: 'ultra' } })

    expect(await off.block()).toBeUndefined()
    expect(await junk.block()).toBe(PONYTAIL_FULL_RULES)
  })
})

describe('rules', () => {
  it('fits the 4096 byte budget', () => {
    expect(utf8Bytes(PONYTAIL_FULL_RULES)).toBeLessThanOrEqual(PONYTAIL_RULES_MAX_BYTES)
    expect(utf8Bytes(PONYTAIL_RULES_FALLBACK)).toBeLessThanOrEqual(PONYTAIL_RULES_MAX_BYTES)
  })

  it('keeps the mandatory reuse rewrite', () => {
    expect(PONYTAIL_FULL_RULES).toContain('不以名字像为准')
    expect(PONYTAIL_FULL_RULES).toContain('shortcut: <the limit>, <when to upgrade>')
    expect(PONYTAIL_FULL_RULES).toContain('Never cut:')
  })

  it('carries no level table beyond off and full', () => {
    expect(PONYTAIL_FULL_RULES).not.toContain('| **lite** |')
    expect(PONYTAIL_FULL_RULES).not.toContain('| **ultra** |')
  })

  it('falls back when the file is over budget', async () => {
    const huge = await loadPonytailRules(async () => 'x'.repeat(PONYTAIL_RULES_MAX_BYTES + 1))

    expect(huge).toBe(PONYTAIL_RULES_FALLBACK)
  })

  it('injects the body only, never the loader frontmatter', async () => {
    const file = [
      '---',
      'name: ponytail',
      'description: lazy senior dev mode',
      '# 复用形态: F4 | 来源: presets/skills/ponytail/skills/ponytail/SKILL.md:15-46',
      '---',
      '# Ponytail',
      'body rules',
      '',
    ].join('\n')

    const loaded = await loadPonytailRules(async () => file)

    expect(loaded).toBe('# Ponytail\nbody rules\n')
    expect(loaded).not.toContain('---')
    expect(loaded).not.toContain('复用形态')
  })

  it('counts the byte budget after the frontmatter is gone', async () => {
    const padding = `---\nname: ponytail\ndescription: ${'x'.repeat(2000)}\n---\n`
    const loaded = await loadPonytailRules(async () => `${padding}small body\n`)

    expect(loaded).toBe('small body\n')
  })
})

describe('level parsing', () => {
  it('accepts exactly two levels', () => {
    expect(parsePonytailLevel('off')).toBe('off')
    expect(parsePonytailLevel(' full ')).toBe('full')
  })

  it('names the field it refused', () => {
    expect(() => parsePonytailLevel('lite')).toThrow(/invalid-params/u)
    expect(() => parsePonytailLevel('')).toThrow(/invalid-params/u)
  })

  it('namespaces the key by session', () => {
    expect(levelKeyOf('abc')).toBe('tzs.session.abc')
  })
})

describe('debt', () => {
  it('lists every shortcut comment with its line', () => {
    const text = [
      'export const a = 1',
      '// shortcut: no retry, add when the API stabilises',
      '  /* ponytail: sync read, move to async when large */',
      'const b = 2 // shortcut: single file only, split when it grows',
      '# shortcut: shell only, port when needed',
      'const c = 3',
    ].join('\n')

    expect(scanShortcuts('src/a.ts', text)).toEqual([
      { file: 'src/a.ts', line: 2, text: 'no retry, add when the API stabilises' },
      { file: 'src/a.ts', line: 3, text: 'sync read, move to async when large' },
      { file: 'src/a.ts', line: 4, text: 'single file only, split when it grows' },
      { file: 'src/a.ts', line: 5, text: 'shell only, port when needed' },
    ])
  })

  it('renders a clean ledger when nothing is deferred', () => {
    expect(renderDebtLedger([])).toContain('No shortcut debt')
  })

  it('reports the count and the untriggered ones', () => {
    const ledger = renderDebtLedger([
      { file: 'src/a.ts', line: 2, text: 'no retry, add when the API stabilises' },
      { file: 'src/b.ts', line: 9, text: 'single file only' },
    ])

    expect(ledger).toContain('src/a.ts:2')
    expect(ledger).toContain('2 markers, 1 with no trigger')
  })

  it('the debt command renders what git grep printed', async () => {
    const app = await live({
      grep: [
        'src/b.ts:9:  // shortcut: single file only',
        'src/a.ts:2:  // shortcut: no retry, add when stable',
      ].join('\n'),
    })

    const answer = await app.run('ponytail-debt', '')

    expect(answer.text).toContain('src/a.ts:2')
    expect(answer.text).toContain('src/b.ts:9')
    expect(answer.text).toContain('2 markers, 1 with no trigger')
  })

  it('escapes the marker the user typed so it cannot become a regex', async () => {
    const app = await live()

    await app.run('ponytail-debt', '(a[bc')

    expect(app.ranArgv).toHaveLength(1)
    expect(app.ranArgv[0]?.at(-1)).toBe('(#|//|/\\*) ?(\\(a\\[bc):')
  })

  it('sorts the ledger by path and line no matter what grep printed', () => {
    const ledger = renderDebtLedger([
      { file: 'src/b.ts', line: 2, text: 'second, when the API lands' },
      { file: 'src/a.ts', line: 9, text: 'later, when the API lands' },
      { file: 'src/a.ts', line: 2, text: 'first, when the API lands' },
    ])

    expect(ledger.split('\n').slice(0, 3)).toEqual([
      'src/a.ts:2, first. ceiling: first. upgrade: when the API lands.',
      'src/a.ts:9, later. ceiling: later. upgrade: when the API lands.',
      'src/b.ts:2, second. ceiling: second. upgrade: when the API lands.',
    ])
  })

  it('caps the ledger at 500 rows and says how many it hid', () => {
    const hits = Array.from({ length: 502 }, (_, index) => ({
      file: 'src/a.ts',
      line: index + 1,
      text: 'deferred, revisit later',
    }))

    const ledger = renderDebtLedger(hits)

    expect(ledger).toContain('… 2 more not shown')
    expect(ledger).toContain('502 markers, 0 with no trigger')
    expect(ledger.split('\n').filter(line => line.startsWith('src/a.ts:'))).toHaveLength(500)
  })
})
