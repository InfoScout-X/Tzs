import { describe, expect, it } from 'vitest'
import * as React from 'react'
import { Context } from '@tzs/cordis'
import * as UiPrimitives from '@tzs/client-ui-primitives'
import {
  PLATFORM_MODULES,
  TzsLocaleService,
  TzsSlotService,
  createClientModuleLoader,
  getStaticModules,
  installGlobalClientModuleLoader,
} from '../src/index.ts'

/**
 * The canonical platform module list. Pinned literally (not derived from
 * `PLATFORM_MODULES`) so that dropping a module from the table fails here
 * instead of silently shrinking both sides of the comparison.
 */
const CANONICAL_PLATFORM_MODULES = [
  'react',
  'react/jsx-runtime',
  'react-dom',
  'react-dom/client',
  '@tzs/cordis',
  'zod',
  '@tanstack/react-virtual',
  '@tzs/client-store',
  '@tzs/client-ui-slots',
  '@tzs/client-ui-primitives',
  '@tzs/client-ui-dockkit',
  '@tzs/client-locale',
  '@tzs/client-ui-theme',
  '@tzs/client-modules',
  '@tzs/client-connection',
  '@tzs/typert-protocol',
] as const

describe('@tzs/client-web platform seed and __TZS_MODULE_LOADER__', () => {
  it('freezes all 16 canonical @tzs/* platform modules with a single shared React 18 identity', () => {
    const seeds = getStaticModules()
    expect(Object.isFrozen(seeds)).toBe(true)
    expect([...PLATFORM_MODULES]).toStrictEqual([...CANONICAL_PLATFORM_MODULES])
    expect(seeds.map((s) => s.id)).toStrictEqual([...CANONICAL_PLATFORM_MODULES])

    const reactSeed = seeds.find((s) => s.id === 'react')
    expect(reactSeed?.exports).toBe(React)
    expect(String((reactSeed?.exports as { version?: string }).version)).toMatch(/^18\./u)

    // Every seat must hand a real module namespace to a plugin: an empty `{}`
    // here means the table lists a module the bundle does not actually carry.
    for (const seed of seeds) {
      expect(Object.keys(seed.exports).length, `${seed.id} exports`).toBeGreaterThan(0)
    }
  })

  it('installs global __TZS_MODULE_LOADER__ plus legacy DSH compat aliases sharing identical exports', () => {
    const loader = installGlobalClientModuleLoader()
    const g = globalThis as Record<string, unknown>
    expect(g['__TZS_MODULE_LOADER__']).toBe(loader)
    expect(g['__ModuleLoader__']).toBe(loader)

    const compatPrimitives = loader.require('@deepseek-ai/dsh-client-ui-primitives')
    expect(compatPrimitives['Button']).toBe(UiPrimitives.Button)
    expect(compatPrimitives['FishLogo']).toBe(UiPrimitives.TzsEmblem)
    expect(loader.require('@deepseek-ai/cordis')['Context']).toBe(Context)
  })

  it('loads a DSH-format dynamic plugin bundle and wires slots.inject and locale services', async () => {
    const loader = createClientModuleLoader()
    const mod = loader.load({
      id: '@external/mock-plugin',
      factory: (req) => {
        const ui = req('@deepseek-ai/dsh-client-ui-primitives')
        const reactMod = req('react') as typeof React
        expect(reactMod).toBe(React)
        expect(ui['Button']).toBeDefined()
        expect(ui['MarkdownText']).toBeDefined()
        expect(ui['DiffBlock']).toBeDefined()
        expect(ui['TerminalBlock']).toBeDefined()
        return {
          name: 'mock-external-plugin',
          inject: ['slots', 'locale'],
          apply(ctx: Context) {
            // A `string`-typed namespace selects the untyped arm: this fixture
            // deliberately lives outside `LocaleNamespaceMap`.
            const namespace: string = 'settings.mock'
            const t = ctx.locale.bind(namespace)
            // `settings.mock` is outside `LocaleNamespaceMap`, so the typed
            // all-locales overload cannot take it: register one locale per call
            // through the single-locale arm meant for language packs.
            ctx.effect(() => {
              const offZh = ctx.locale.register('settings.mock', 'zh', { nav: '模拟插件' })
              const offEn = ctx.locale.register('settings.mock', 'en', { nav: 'Mock Plugin' })
              return () => {
                offZh()
                offEn()
              }
            })
            ctx.slots.inject('settings.section', () =>
              ctx.slots.register({ name: 'settings.section', id: 'mock-ext', label: () => t('nav') }, () =>
                reactMod.createElement('div', null, t('nav')),
              ),
            )
          },
        }
      },
    })

    const ctx = new Context()
    ctx.plugin(TzsSlotService)
    ctx.plugin(TzsLocaleService)
    ctx.plugin(mod as unknown as Parameters<Context['plugin']>[0])
    await new Promise<void>((resolve) => setTimeout(resolve, 20))
    // Node offers no `navigator.languages`, so the runtime resolves to
    // `FALLBACK_LOCALE`. Pinning the switch here is what makes the label
    // assertion below a test of the shared dictionary rather than of the
    // fallback: `bind` reads the active locale on every call, so the already
    // captured `t` follows the switch.
    ctx.locale.setLocale('zh')
    expect(loader.loadedIds()).toContain('@external/mock-plugin')
    const entries = ctx.slots.listEntries('settings.section')
    expect(entries.map((e) => e.id)).toContain('mock-ext')
    const labelFn = entries.find((e) => e.id === 'mock-ext')?.label
    expect(typeof labelFn === 'function' ? labelFn() : labelFn).toBe('模拟插件')
    await ctx.fiber.dispose()
  })
})
