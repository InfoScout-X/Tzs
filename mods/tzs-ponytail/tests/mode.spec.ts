/**
 * 复用形态: F4 | 来源: ponytail-main/ponytail-main/skills/ponytail/SKILL.md:1-52
 * 同步: 档位生命周期按 TZS-SPEC-19 附录 D.3 重写为会话级存储，规则文本与上游逐字对齐
 * sync-upstream: no
 */
import { describe, expect, it } from 'vitest'

import {
  DEFAULT_PAGE_SIZE,
  MAX_LEDGER_ENTRIES,
  MAX_PAGE_SIZE,
  mergeLedger,
  normaliseRelPath,
  parseLedger,
  projectLedgerKey,
  queryShortcuts,
  renderDebtLedger,
  scanEntries,
  scanShortcuts,
} from '../hooks/debt'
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
  /** Files the workspace guard lets through, keyed by relative path. */
  readonly files?: Map<string, string>
  /** Paths the guard refuses, which is a refusal and not a deleted file. */
  readonly denied?: readonly string[]
  /** Whether the host mounts a named prompt slot, as production does after S19.2. */
  readonly prompt?: boolean
}

/** One named section the harness accepted, so H-1 can read it back. */
interface NamedSection {
  readonly name: string
  readonly order: number
  readonly text: () => string
}

/**
 * A driver small enough to read: it collects the hooks `register` installs and
 * answers them with a `$` whose store is a Map, so level persistence is
 * observed directly instead of through the engine.
 */
function harness(init: HarnessOptions = {}) {
  const store = init.store ?? new Map<string, unknown>()
  const files = init.files ?? new Map<string, string>()
  const hooks = new Map<string, Hook[]>()
  const registered: string[] = []
  const ranArgv: string[][] = []
  const sections: NamedSection[] = []
  const logged: string[] = []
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
        const relPath = path.replace(/^\.\//u, '')
        if (init.denied?.includes(relPath) === true) {
          // A refusal must never be mistaken for a deleted file: the ledger is
          // keyed by project, so guessing here would clear rows we do not own.
          throw new Error(`sandbox-denied: ${relPath}`)
        }
        const file = files.get(relPath)
        if (file !== undefined) return file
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
    ui: {
      log: (message: string) => {
        logged.push(message)
      },
    },
    settings: { read: async () => ({}) },
    plugin: { root: '/p' },
    ...(init.prompt === true
      ? {
          prompt: {
            order: (name: string) => (name === 'PONYTAIL_RULES' ? 100 : 0),
            section: (name: string, order: number, text: () => string) => {
              sections.splice(0, sections.length, { name, order, text })
            },
          },
        }
      : {}),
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
    files,
    registered,
    ranArgv,
    logged,
    sections,
    setSession: (id: string) => {
      sessionId = id
    },
    start: async (cwd = '/repo'): Promise<void> => {
      await chain('session.start', { cwd })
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
    /** The rendered text of the named section, as an assembly would read it. */
    sectionText: (): string | undefined => sections[0]?.text(),
    /** One post-execute batch, as the host forwards it. */
    postExecute: async (batch: {
      ok: boolean
      relPaths: readonly string[]
      projectRoot?: string
    }): Promise<void> => {
      await chain('tools.post-execute', batch)
    },
    /** One `agent.spawn` dispatch; answers with what the hook passed downstream. */
    spawn: async (intent: Record<string, unknown>): Promise<Record<string, unknown>> =>
      (await chain('agent.spawn', intent)) as Record<string, unknown>,
    /** What the mount does at session end: every binding goes at once. */
    dispose: () => {
      hooks.clear()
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

describe('H-1 walking-style slot', () => {
  /** How many sections the registry would render: the assembler drops empty text. */
  const rendered = (app: { sections: readonly NamedSection[] }): number =>
    app.sections.filter(section => section.text().length > 0).length

  it('toggles 1 → 0 → 1 without ever re-registering the slot', async () => {
    const app = await live({ prompt: true })

    expect(rendered(app)).toBe(1)
    const first = app.sections[0]
    expect(first?.name).toBe('tzs-ponytail:rules')
    expect(first?.order).toBe(100)

    await app.run('ponytail', 'off')
    await app.context([])
    expect(rendered(app)).toBe(0)
    expect(app.sections).toHaveLength(1)

    await app.run('ponytail', 'full')
    await app.context([])
    expect(rendered(app)).toBe(1)

    // One registration, one order, one name: the slot never moves, so nothing
    // around it can be reordered by a level change.
    expect(app.sections).toHaveLength(1)
    expect(app.sections[0]?.name).toBe(first?.name)
    expect(app.sections[0]?.order).toBe(first?.order)
  })

  it('keeps the full rules inside the 4096 byte budget', async () => {
    const app = await live({ prompt: true })

    expect(utf8Bytes(app.sectionText() ?? '')).toBeLessThanOrEqual(PONYTAIL_RULES_MAX_BYTES)
  })

  it('emits the rules exactly once, never a second block beside the slot', async () => {
    const app = await live({ prompt: true })

    const answer = await app.context([{ name: 'harness:identity', text: 'You are an agent.' }])

    expect(answer.blocks).toEqual([{ name: 'harness:identity', text: 'You are an agent.' }])
    expect(app.sectionText()).toBe(PONYTAIL_FULL_RULES)
    expect((app.sectionText() ?? '').split('## 复用判定')).toHaveLength(2)
  })

  it('leaves the static prefix byte-identical when cwd changes', async () => {
    const app = await live()

    const atRepo = await app.block()
    await app.start('D:/somewhere/else')
    const elsewhere = await app.block()

    expect(elsewhere).toBe(atRepo)
    expect(atRepo).not.toContain('D:/somewhere/else')
    expect(atRepo).not.toContain('/repo')
  })

  it('a dynamic item stays out of the slot even at full', async () => {
    const app = await live({ prompt: true })
    const before = app.sectionText()

    await app.start('/moved/workspace')

    expect(app.sectionText()).toBe(before)
  })
})

describe('H-2 isolation and release', () => {
  it('a restarted session still reads off, and its neighbour still reads full', async () => {
    const first = await live({ prompt: true })
    await first.run('ponytail', 'off')

    const restarted = await live({ store: first.store, prompt: true })
    expect(restarted.sectionText()).toBe('')

    restarted.setSession('B')
    await restarted.context([])
    expect(restarted.sectionText()).toBe(PONYTAIL_FULL_RULES)
  })

  it('drops the level for a superagent worker, a reviewer and any read-only child', async () => {
    const app = await live({ prompt: true })

    const worker = await app.spawn({ ownerKind: 'superagent-worker', ponytailLevel: 'off' })
    const reviewer = await app.spawn({ subagentType: 'egm-review', ponytailLevel: 'off' })
    const readOnly = await app.spawn({ readOnly: true, ponytailLevel: 'off' })

    expect(worker).not.toHaveProperty('ponytailLevel')
    expect(reviewer).not.toHaveProperty('ponytailLevel')
    expect(readOnly).not.toHaveProperty('ponytailLevel')
  })

  it('passes the level to a writable child that was handed one explicitly', async () => {
    const app = await live({ prompt: true })

    const child = await app.spawn({ subagentType: 'general', ponytailLevel: 'off' })
    const bare = await app.spawn({ subagentType: 'general' })

    expect(child).toMatchObject({ ponytailLevel: 'off' })
    expect(bare).not.toHaveProperty('ponytailLevel')
  })

  it('learns nothing after the mount is released', async () => {
    const app = await live({ prompt: true })
    app.files.set('src/a.ts', 'const a = 1 // shortcut: single file, split when it grows\n')

    await app.postExecute({ ok: true, relPaths: ['src/a.ts'] })
    const before = app.store.get(projectLedgerKey('/repo'))

    app.dispose()
    await app.postExecute({ ok: true, relPaths: ['src/a.ts'] })

    expect(app.store.get(projectLedgerKey('/repo'))).toBe(before)
    expect(app.logged).toHaveLength(0)
  })
})

describe('T8 incremental ledger', () => {
  const marker = (text: string): string => `const a = 1 // shortcut: ${text}\n`

  it('replaces a file\'s rows instead of appending to them', async () => {
    const app = await live()
    app.files.set('src/a.ts', `${marker('first, revisit later')}// shortcut: second, revisit later\n`)

    await app.postExecute({ ok: true, relPaths: ['src/a.ts'] })
    await app.postExecute({ ok: true, relPaths: ['src/a.ts'] })

    const ledger = parseLedger(app.store.get(projectLedgerKey('/repo')))
    expect(ledger.entries).toHaveLength(2)
  })

  it('updates line numbers when the marker moves', async () => {
    const app = await live()
    app.files.set('src/a.ts', marker('moved, revisit later'))
    await app.postExecute({ ok: true, relPaths: ['src/a.ts'] })

    app.files.set('src/a.ts', `// a\n// b\n${marker('moved, revisit later')}`)
    await app.postExecute({ ok: true, relPaths: ['src/a.ts'] })

    expect(parseLedger(app.store.get(projectLedgerKey('/repo'))).entries).toEqual([
      { relPath: 'src/a.ts', line: 3, text: 'moved, revisit later' },
    ])
  })

  it('clears a file\'s rows when its comment is removed', async () => {
    const app = await live()
    app.files.set('src/a.ts', marker('gone, revisit later'))
    await app.postExecute({ ok: true, relPaths: ['src/a.ts'] })

    app.files.set('src/a.ts', 'const a = 1\n')
    await app.postExecute({ ok: true, relPaths: ['src/a.ts'] })

    expect(parseLedger(app.store.get(projectLedgerKey('/repo'))).entries).toEqual([])
  })

  it('ignores a failed batch and a batch with no files', async () => {
    const app = await live()
    app.files.set('src/a.ts', marker('never read, revisit later'))

    await app.postExecute({ ok: false, relPaths: ['src/a.ts'] })
    await app.postExecute({ ok: true, relPaths: [] })

    expect(app.store.has(projectLedgerKey('/repo'))).toBe(false)
  })

  it('logs and skips a path the guard refused', async () => {
    const app = await live({ denied: ['src/missing.ts'] })

    await app.postExecute({ ok: true, relPaths: ['src/missing.ts'] })

    expect(app.logged).toHaveLength(1)
    expect(app.logged[0]).toContain('src/missing.ts')
    expect(parseLedger(app.store.get(projectLedgerKey('/repo'))).entries).toEqual([])
  })

  it('clears a file\'s rows when the file itself was deleted', async () => {
    const app = await live()
    app.files.set('src/a.ts', marker('deleted, revisit later'))
    await app.postExecute({ ok: true, relPaths: ['src/a.ts'] })
    expect(parseLedger(app.store.get(projectLedgerKey('/repo'))).entries).toHaveLength(1)

    // The next batch names the same path after the file is gone: ENOENT means
    // the rows have no source any more, so they go. A refusal is not that.
    app.files.delete('src/a.ts')
    await app.postExecute({ ok: true, relPaths: ['src/a.ts'] })

    expect(parseLedger(app.store.get(projectLedgerKey('/repo'))).entries).toEqual([])
    expect(app.logged).toHaveLength(0)
  })

  it('caps a 505 row ledger at 500 and says it truncated', async () => {
    const app = await live()
    const rows = Array.from({ length: 505 }, (_, index) => `// shortcut: row ${index + 1}, revisit later`)
    app.files.set('src/big.ts', `${rows.join('\n')}\n`)

    await app.postExecute({ ok: true, relPaths: ['src/big.ts'] })

    const ledger = parseLedger(app.store.get(projectLedgerKey('/repo')))
    expect(ledger.entries).toHaveLength(MAX_LEDGER_ENTRIES)
    expect(ledger.truncated).toBe(true)
    expect(ledger.entries[0]?.text).toBe('row 1, revisit later')
    expect(ledger.entries.at(-1)?.text).toBe('row 500, revisit later')
  })

  it('sorts by path, then line, then text', async () => {
    const app = await live()
    app.files.set('src/b.ts', marker('b, revisit later'))
    app.files.set('src/a.ts', `${marker('z, revisit later')}${marker('a, revisit later')}`)

    await app.postExecute({ ok: true, relPaths: ['src/b.ts', 'src/a.ts'] })

    expect(parseLedger(app.store.get(projectLedgerKey('/repo'))).entries).toEqual([
      { relPath: 'src/a.ts', line: 1, text: 'z, revisit later' },
      { relPath: 'src/a.ts', line: 2, text: 'a, revisit later' },
      { relPath: 'src/b.ts', line: 1, text: 'b, revisit later' },
    ])
  })

  it('renders the ledger in the debt command once it has rows', async () => {
    const app = await live()
    app.files.set('src/a.ts', marker('no retry, add when the API lands'))

    await app.postExecute({ ok: true, relPaths: ['src/a.ts'] })
    const answer = await app.run('ponytail-debt', '')

    expect(answer.text).toContain('src/a.ts:1')
    expect(app.ranArgv).toHaveLength(0)
  })
})

describe('M6 project isolation and paging', () => {
  it('keeps two projects in two ledgers', async () => {
    const app = await live({ prompt: true })
    app.files.set('src/a.ts', '// shortcut: from A, revisit later\n')

    await app.postExecute({ ok: true, relPaths: ['src/a.ts'], projectRoot: '/a' })

    expect(parseLedger(app.store.get(projectLedgerKey('/a'))).entries).toHaveLength(1)
    expect(parseLedger(app.store.get(projectLedgerKey('/b'))).entries).toHaveLength(0)
  })

  it('refuses a path that climbs out of the project', () => {
    expect(() => normaliseRelPath('../etc/passwd')).toThrow(/sandbox-denied/u)
    expect(() => normaliseRelPath('src/../../x')).toThrow(/sandbox-denied/u)
    expect(() => normaliseRelPath('/etc/passwd')).toThrow(/invalid-params/u)
    expect(() => normaliseRelPath('C:\\Windows\\x')).toThrow(/invalid-params/u)
    expect(normaliseRelPath('.\\src\\a.ts')).toBe('src/a.ts')
  })

  it('pages 50 rows at a time by default and stops at the end', () => {
    const entries = Array.from({ length: 120 }, (_, index) => ({
      relPath: 'src/a.ts',
      line: index + 1,
      text: `row ${index + 1}`,
    }))
    const ledger = { entries, truncated: false }

    const first = queryShortcuts(ledger)
    expect(first.entries).toHaveLength(DEFAULT_PAGE_SIZE)
    expect(first.total).toBe(120)
    expect(first.nextCursor).toBe('50')

    const last = queryShortcuts(ledger, { cursor: '100' })
    expect(last.entries).toHaveLength(20)
    expect(last.nextCursor).toBeUndefined()
  })

  it('refuses a page size over 200 and a cursor that is not an offset', () => {
    expect(() => queryShortcuts(undefined, { limit: 201 })).toThrow(/invalid-params: limit/u)
    expect(() => queryShortcuts(undefined, { limit: 0 })).toThrow(/invalid-params: limit/u)
    expect(() => queryShortcuts(undefined, { cursor: 'abc' })).toThrow(/invalid-params: cursor/u)
    expect(() => queryShortcuts(undefined, { cursor: '-1' })).toThrow(/invalid-params: cursor/u)
    expect(() => queryShortcuts(undefined, { cursor: '1' })).toThrow(/past the end/u)
  })

  it('scans only the two comment forms the ledger stores', () => {
    const text = [
      '// shortcut: line comment, revisit later',
      '/* shortcut: block comment, revisit later */',
      '# shortcut: not a ledger row',
      '// ponytail: legacy marker, not a ledger row',
      'const x = 1 // shortcut: trailing, revisit later',
    ].join('\n')

    expect(scanEntries('src/a.ts', text).map(entry => entry.text)).toEqual([
      'line comment, revisit later',
      'block comment, revisit later',
      'trailing, revisit later',
    ])
  })

  it('never stores an absolute path, even if the edit named one', () => {
    expect(() => scanEntries('D:/repo/src/a.ts', '// shortcut: x, revisit later')).toThrow(
      /invalid-params/u,
    )
  })

  it('keeps truncated sticky across a later small edit', () => {
    const previous = { entries: [], truncated: true }

    expect(mergeLedger(previous, 'src/a.ts', []).truncated).toBe(true)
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
