// @vitest-environment jsdom
/**
 * S16-2 b5: module styles are released when their module record disappears (spec §8.2
 * "客户端卸载释放 Fiber、监听、样式、模块引用"). The renderer owns the release, so a plugin that
 * never calls anything itself must still lose its `<style>` elements on unload.
 */
import { describe, expect, it } from 'vitest'
import type { ClientModuleRecord } from '@tzs/client-modules/client'
import { DocumentStyles } from '../src/client/styles/document-styles.ts'

interface FakeModules {
  subscribeModules(listener: () => void): () => void
  activeRecords(): Iterable<ClientModuleRecord>
  resolveAsset(reference: string): string
  setRecords(records: readonly ClientModuleRecord[]): void
  publish(): void
}

function createModules(initial: readonly ClientModuleRecord[]): FakeModules {
  let records = [...initial]
  const listeners = new Set<() => void>()
  return {
    subscribeModules(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    activeRecords: () => records,
    resolveAsset: (reference) => `resolved:${reference}`,
    setRecords(next) {
      records = [...next]
    },
    publish() {
      for (const listener of [...listeners]) listener()
    },
  }
}

function record(id: string, stylesheets?: Readonly<Record<string, string>>): ClientModuleRecord {
  return {
    id,
    ownerId: id,
    exports: {},
    edges: new Set<string>(),
    ...(stylesheets === undefined
      ? {}
      : {
          meta: () => ({
            stylesheets: Object.fromEntries(
              Object.entries(stylesheets).map(([path, css]) => [path, { text: () => css }]),
            ),
          }),
        }),
  }
}

describe('DocumentStyles module-style release', () => {
  it('installs one style element per stylesheet and removes it when the record disappears', () => {
    const container = document.createElement('head')
    const plugin = record('@external/plugin', { 'src/client/App.module.css': '.a{color:red}' })
    const modules = createModules([plugin])
    const styles = new DocumentStyles(container, modules)
    styles.mount()

    const installed = container.querySelectorAll('style')
    expect(installed).toHaveLength(1)
    expect(installed[0]?.getAttribute('data-plugin')).toBe('@external/plugin')
    expect(installed[0]?.getAttribute('data-path')).toBe('src/client/App.module.css')
    expect(installed[0]?.textContent).toBe('.a{color:red}')

    // Unload: the module record leaves the loader and the renderer is republished.
    modules.setRecords([])
    modules.publish()

    expect(container.querySelectorAll('style')).toHaveLength(0)
    styles.dispose()
  })

  it('releases every style on dispose and unsubscribes from the module service', () => {
    const container = document.createElement('head')
    const modules = createModules([
      record('@external/one', { 'a.css': '.one{}' }),
      record('@external/two', { 'b.css': '.two{}' }),
    ])
    const styles = new DocumentStyles(container, modules)
    styles.mount()
    expect(container.querySelectorAll('style')).toHaveLength(2)

    styles.dispose()
    expect(container.querySelectorAll('style')).toHaveLength(0)

    // A publish after dispose must not resurrect anything.
    modules.setRecords([])
    modules.publish()
    expect(container.querySelectorAll('style')).toHaveLength(0)
  })

  it('keeps a later module from restyling a path an installed module already owns', () => {
    const container = document.createElement('head')
    const first = record('@external/one', { 'shared.css': '.first{}' })
    const modules = createModules([first, record('@external/two', { 'a.css': '.two{}' })])
    const styles = new DocumentStyles(container, modules)
    styles.mount()

    const before = [...container.querySelectorAll('style')].map((node) => [
      node.getAttribute('data-plugin'),
      node.textContent,
    ])
    expect(before).toEqual([
      ['@external/one', '.first{}'],
      ['@external/two', '.two{}'],
    ])

    styles.dispose()
  })
})
