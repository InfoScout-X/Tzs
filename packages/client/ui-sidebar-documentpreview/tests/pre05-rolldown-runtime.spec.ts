/**
 * PRE-05: the browser bundle must never carry a shared rolldown runtime chunk.
 *
 * The package splits into three lazy chunks (excel/pdf/frontmatter), which makes rolldown
 * hoist the CJS interop helpers into `client.rolldown-runtime.js` and have every chunk
 * `require("./client.rolldown-runtime.js")` synchronously. The loader only materialises a
 * package-local chunk through `require.async`, so that require throws `missed the module
 * table` in the browser. These cases pin the transform that folds the helper body back into
 * each consumer.
 */
import { describe, expect, it } from 'vitest'
import { Rolldown } from 'tsdown'
import { inlineRolldownRuntimeChunk, type BundleLike } from './inline-rolldown-runtime.ts'

const RUNTIME_FILE = 'client.rolldown-runtime.js'
const HELPERS = 'var __toESM = (mod) => mod;'

interface Chunk {
  type: 'chunk'
  fileName: string
  code: string
  modules: Record<string, unknown>
  imports: string[]
  dynamicImports: string[]
}

/** A chunk shaped like a real emitted one, with only the fields the transform reads. */
function chunk(fileName: string, code: string, modules: Record<string, unknown> = {}): Chunk {
  return { type: 'chunk', fileName, code, modules, imports: [], dynamicImports: [] }
}

/** The shared runtime chunk rolldown emits once two split chunks need the same helpers. */
function runtimeChunk(): Chunk {
  return chunk(RUNTIME_FILE, [
    'window.__ModuleLoader__.load({',
    '\tid: "@tzs/client-ui-sidebar-documentpreview",',
    `\tchunk: "${RUNTIME_FILE}",`,
    '\tfactory: (require) => {',
    '\t\tvar module = { exports: {} };',
    `\t\t${HELPERS}`,
    '\t\tObject.defineProperty(exports, "__toESM", { get: () => __toESM });',
    '\t\treturn module.exports;',
    '\t}',
    '});',
  ].join('\n'), { [Rolldown.RUNTIME_MODULE_ID]: {} })
}

/** Run the transform over a mutable bundle map, the way rolldown would. */
function run(bundle: Record<string, Chunk>): Record<string, Chunk> {
  inlineRolldownRuntimeChunk(bundle as BundleLike, Rolldown.RUNTIME_MODULE_ID)
  return bundle
}

/** An entry that requires the runtime chunk at its head, as the real bundle does. */
function entryRequiringRuntime(): Chunk {
  const entry = chunk('client.js', [
    'window.__ModuleLoader__.load({',
    '\tid: "@tzs/client-ui-sidebar-documentpreview",',
    '\tfactory: (require) => {',
    '\t\tvar module = { exports: {} };',
    `\t\trequire("./${RUNTIME_FILE}");`,
    '\t\tlet react = require("react");',
    '\t\treturn module.exports;',
    '\t}',
    '});',
    '//# sourceMappingURL=client.js.map',
  ].join('\n'))
  entry.imports = [`./${RUNTIME_FILE}`]
  return entry
}

describe('PRE-05 inline rolldown runtime', () => {
  it('drops the shared runtime chunk and inlines its helpers into every consumer', () => {
    const entry = entryRequiringRuntime()
    const lazy = chunk('client.excel.js', `const rt = require("./${RUNTIME_FILE}");\nrt.__toESM(x);`)
    lazy.imports = [`./${RUNTIME_FILE}`]
    const bundle = run({ [RUNTIME_FILE]: runtimeChunk(), 'client.js': entry, 'client.excel.js': lazy })

    expect(bundle[RUNTIME_FILE]).toBeUndefined()
    expect(entry.code).not.toContain(RUNTIME_FILE)
    expect(lazy.code).not.toContain(RUNTIME_FILE)
    // The requirement is answered by the hoisted accessor, which carries the real helpers.
    expect(entry.code).toContain('__tzsRolldownRuntime()')
    expect(entry.code).toContain(HELPERS)
    expect(lazy.code).toContain(HELPERS)
    // Stale chunk edges would make the loader try to fetch a file that no longer exists.
    expect(entry.imports).toEqual([])
    expect(lazy.imports).toEqual([])
  })

  it('keeps the sourcemap comment last so the map still resolves', () => {
    const entry = entryRequiringRuntime()
    run({ [RUNTIME_FILE]: runtimeChunk(), 'client.js': entry })

    expect(entry.code.endsWith('//# sourceMappingURL=client.js.map')).toBe(true)
    expect(entry.code.indexOf('function __tzsRolldownRuntime')).toBeLessThan(entry.code.indexOf('//# sourceMappingURL='))
  })

  it('leaves a bundle alone when no runtime chunk was emitted', () => {
    const entry = chunk('client.js', 'factory: (require) => { return module.exports; }')
    const bundle = run({ 'client.js': entry })

    expect(bundle['client.js']?.code).toBe(entry.code)
    expect(Object.keys(bundle)).toEqual(['client.js'])
  })

  it('refuses a bundle carrying two runtime chunks', () => {
    const bundle = {
      [RUNTIME_FILE]: runtimeChunk(),
      'client.other.rolldown-runtime.js': runtimeChunk(),
      'client.js': entryRequiringRuntime(),
    }

    expect(() => run(bundle)).toThrow(/2 rolldown runtime chunks in one bundle/u)
  })

  it('refuses a runtime chunk that nothing required, since its helpers would vanish', () => {
    const bundle = { [RUNTIME_FILE]: runtimeChunk(), 'client.js': chunk('client.js', 'factory: (require) => {}') }

    expect(() => run(bundle)).toThrow(/was emitted but nothing required it/u)
  })

  it('refuses a runtime chunk whose factory body cannot be located', () => {
    const bundle = { [RUNTIME_FILE]: chunk(RUNTIME_FILE, 'window.__ModuleLoader__.load({});', { [Rolldown.RUNTIME_MODULE_ID]: {} }) }

    expect(() => run(bundle)).toThrow(/has no factory body/u)
  })
})
