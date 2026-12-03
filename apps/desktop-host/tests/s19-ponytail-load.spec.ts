// 复用形态: F2 | 来源: packages/platform/compat/tests/mod-hook-bridge.spec.ts:1-70
// 同步: 同一个「真实 `register(on)` + 假端口」的桥接形态；这里只换掉宿主侧的加载入口，
//       端口仍是内存 settings + 真实 WorkspaceGuard，用来证明 mod 真的装上了而不是回退。
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@tzs/cordis'
import { mountModHooks, type ModHookPorts } from '@tzs/compat'
import { WorkspaceGuard } from '@tzs/worker-runtime'
import { loadPonytailMod } from '../src/index.ts'

const CHECKOUT_ROOT = resolve(import.meta.dirname, '../../..')
const REAL_MOD_ROOT = join(CHECKOUT_ROOT, 'mods', 'tzs-ponytail')
const RULES_SECTION = 'tzs-ponytail:rules'
const RULES_CEILING = 4096

const cleanups: (() => void)[] = []
const contexts: Context[] = []
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  for (const cleanup of cleanups.splice(0)) cleanup()
})

/** In-memory settings plus the four ports the mod actually touches. */
function ports(): ModHookPorts & { readonly section: ReturnType<typeof vi.fn>; readonly commands: string[] } {
  const table = new Map<string, unknown>()
  const commands: string[] = []
  const section = vi.fn()
  return {
    section,
    commands,
    settings: {
      read: async (key: string) => table.get(key),
      write: async (key: string, value: unknown) => void table.set(key, value),
      remove: async (key: string) => void table.delete(key),
      keys: async (prefix?: string) =>
        [...table.keys()].filter(key => (prefix === undefined ? true : key.startsWith(prefix))),
    },
    // The mod reads its rules relative to the workspace, so the real guard is what the
    // production wiring uses; a stub here would hide a path that only works on paper.
    workspaceGuard: { resolve: async (root, relPath) => new WorkspaceGuard(root).resolvePath(relPath, { mustExist: false }) },
    process: { run: async () => ({ stdout: '' }) },
    prompt: { order: () => 7, section: (name, order, text) => section(name, order, text) },
    sessionId: async () => 'S19-LOAD',
    readText: async absolutePath => await readFileSync(absolutePath, 'utf8'),
    registerCommand: definition => void commands.push(definition.name),
    projectRoot: CHECKOUT_ROOT,
  }
}

describe('S19.2 the Host loads the real ponytail mod', () => {
  it('returns a usable entry whose rules and slot come from the shipped mod', async () => {
    const mod = await loadPonytailMod()
    expect(mod).toBeDefined()
    const { entry, readRules } = mod!

    expect(entry.id).toBe('tzs-ponytail')
    expect(typeof entry.register).toBe('function')

    // The rules reader must hand back the mod's own body: frontmatter stripped, under the
    // ceiling the mod enforces. An empty or fallback-only read would still pass a slot check,
    // so the marker line is asserted too.
    const rules = await readRules()
    expect(rules.length).toBeGreaterThan(0)
    expect(Buffer.byteLength(rules, 'utf8')).toBeLessThanOrEqual(RULES_CEILING)
    expect(rules).not.toMatch(/^---/u)
    expect(rules).toContain('## The smallest complete change')

    // Mount through the same bridge the Host uses: the entry has to register the named slot
    // and its commands, which is exactly what a silent fallback would not do.
    const ctx = new Context()
    contexts.push(ctx)
    const wired = ports()
    const mount = mountModHooks(ctx, [entry], wired)
    cleanups.push(() => mount.dispose())
    await mount.dispatch('session.start', { cwd: CHECKOUT_ROOT, surface: null, isInteractive: true })

    expect(wired.commands).toContain('ponytail')
    expect(wired.section).toHaveBeenCalledTimes(1)
    expect(wired.section.mock.calls[0]?.[0]).toBe(RULES_SECTION)
    const rendered = (wired.section.mock.calls[0]?.[2] as () => string)()
    expect(rendered).toContain('## The smallest complete change')
  })

  it('degrades to undefined instead of throwing when the mod is not on disk', async () => {
    const missing = mkdtempSync(join(tmpdir(), 'tzs-no-mod-'))
    cleanups.push(() => rmSync(missing, { recursive: true, force: true }))
    await expect(loadPonytailMod(missing)).resolves.toBeUndefined()
    await expect(loadPonytailMod(join(missing, 'absent'))).resolves.toBeUndefined()
    expect(REAL_MOD_ROOT).not.toBe(missing)
  })
})
