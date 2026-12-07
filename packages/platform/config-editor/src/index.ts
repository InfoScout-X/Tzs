/** Profile-owned configuration edits, serialized with Loader hot reload. */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { Context, FiberState, Service } from '@tzs/cordis'
import { parseEntryYaml, type PatchOptions } from '@tzs/cordis-plugin-include'
import type { Entry, EntryOptions } from '@tzs/cordis-plugin-loader'
import type {} from '@tzs/hmr'
import { composeEntries, loadProfileDirectory, readProfilePatches, reconcileProfilePatches } from '@tzs/app-boot'
import { withFileLock, writeFileAtomic } from '@tzs/atomic-write'
import { isMap, isSeq, parseDocument, Scalar, visit } from 'yaml'
import { commitVolatileConfig, ExternalPluginSettings } from './external-settings.ts'

declare module '@tzs/cordis' {
  interface Context {
    /** Persistent edits to the active profile's plugin configuration. */
    configEditor: ConfigEditor
  }
}

// A settings-only Host plugin can validate and hot-apply its own config through
// the same persistence/revision path as ordinary adopted plugin fibers.
interface AdoptedConfigHooks {
  validate(config: Record<string, unknown>): void
  apply(config: Record<string, unknown>): Promise<void>
}

/** Read settings of an adopted plugin before its Host starts. */
export function readExternalPluginConfig(profileDir: string, id: string): Promise<Record<string, unknown> | undefined> {
  return new ExternalPluginSettings(profileDir).read(id)
}

function flatten(rows: EntryOptions[]): EntryOptions[] {
  return rows.flatMap(row => [row, ...row.group && Array.isArray(row.config) ? flatten(row.config as EntryOptions[]) : []])
}

/** Persist complete raw configs and apply them through the normal Loader path. */
export class ConfigEditor extends Service {
  static inject = ['loader', 'profileContext']

  constructor(private readonly ownerContext: Context) {
    super(ownerContext, 'configEditor')
  }

  /** Settings rows for plugins mounted outside the profile Loader tree. */
  private readonly externalEntries: Entry[] = []
  private readonly externalHooks = new WeakMap<Entry, AdoptedConfigHooks>()

  /** Profile-scoped storage for those rows; they can never be composed into the patch. */
  private externalStore: ExternalPluginSettings | undefined

  private get externalSettings(): ExternalPluginSettings {
    return this.externalStore ??= new ExternalPluginSettings(this.ownerContext.profileContext.dir)
  }

  /** Register an externally mounted plugin fiber as an addressable settings row.
   * @param entry Loader-shaped view of the fiber, keyed by the plugin id it answers as.
   * @param hooks Optional strict validation and transactional live application.
   */
  adopt(entry: Entry, hooks?: AdoptedConfigHooks): void {
    if (this.externalEntries.some(row => row.options.id === entry.options.id)) return
    this.externalEntries.push(entry)
    if (hooks !== undefined) this.externalHooks.set(entry, hooks)
  }

  /** Stored config of an external plugin, for boot-time resolution.
   * @param id - plugin id.
   * @returns the saved raw config, or undefined when the plugin never saved one.
   */
  externalConfig(id: string): Promise<Record<string, unknown> | undefined> {
    return this.externalSettings.read(id)
  }

  /** The profile patch edited by this service. */
  get documentPath(): string { return this.ownerContext.profileContext.patchPath }

  /** Addressable profile rows; nested Includes have independent configuration ownership.
   * @returns Active entries with unique profile patch ids.
   */
  entries(): Entry[] {
    const candidates = [...this.ownerContext.loader.entries()].filter(entry => entry.parent.tree.ctx.fiber.entry?.id === 'include')
    const counts = new Map<string, number>()
    for (const entry of candidates) counts.set(entry.options.id, (counts.get(entry.options.id) ?? 0) + 1)
    const profileRows = candidates.filter(entry => counts.get(entry.options.id) === 1)
    return [...profileRows, ...this.externalEntries.filter(entry => !profileRows.some(row => row.options.id === entry.options.id))]
  }

  /** Read inherited and explicit profile values for the active entries.
   * @returns Detached layer values alongside their Loader entries.
   */
  configuration(): Array<{ entry: Entry; inherited: Record<string, unknown>; override: Record<string, unknown> }> {
    const profile = this.ownerContext.profileContext
    const loaded = loadProfileDirectory('tzs', profile.dir, profile.installAnchor)
    const entries = this.entries()
    // An own config key can replace inherited config even when its value is undefined.
    const overridden = new Set(loaded.patches.filter(patch => patch.insert === undefined && Object.hasOwn(patch, 'config')).map(patch => patch.id))
    const composed = new Map<string, EntryOptions>()
    if (entries.some(entry => !overridden.has(entry.options.id))) {
      for (const row of flatten(composeEntries([...loaded.layers.map(layer => layer.patches), loaded.patches]))) {
        if (!composed.has(row.id)) composed.set(row.id, row)
      }
    }
    return entries.map(entry => ({
      entry,
      inherited: this.externalEntries.includes(entry)
        ? {}
        : overridden.has(entry.options.id)
          ? this.inherited(entry, loaded)
          : structuredClone((composed.get(entry.options.id)?.config ?? {}) as Record<string, unknown>),
      override: structuredClone((loaded.patches.findLast(
        row => row.id === entry.options.id && row.config !== undefined,
      )?.config ?? (this.externalEntries.includes(entry) ? entry.options.config : undefined) ?? {}) as Record<string, unknown>),
    }))
  }

  private inherited(entry: Entry, loaded: ReturnType<typeof loadProfileDirectory>): Record<string, unknown> {
    const patches = loaded.patches.map((patch) => {
      if (patch.id !== entry.options.id || patch.insert !== undefined) return patch
      const rest = { ...patch }; Reflect.deleteProperty(rest, 'config')
      return rest
    })
    const row = flatten(composeEntries([...loaded.layers.map(layer => layer.patches), patches])).find(row => row.id === entry.options.id)
    return structuredClone((row?.config ?? {}) as Record<string, unknown>)
  }

  /** Validate, persist, and reconcile a plugin's next config; ordinary fields keep normal lifecycle rules.
   * @param entry Current Loader entry, also used to detect replacement during the write.
   * @param change Derive a raw config from the current entry and its inherited layer.
   * @returns Fulfillment after Loader reconciliation completes.
   */
  async edit(
    entry: Entry,
    change: (current: Record<string, unknown>, inherited: Record<string, unknown>) => Record<string, unknown>,
  ): Promise<void> {
    if (this.externalEntries.includes(entry)) return this.editExternal(entry, change)
    const run = async (): Promise<void> => {
      const path = this.documentPath
      await withFileLock(join(this.ownerContext.profileContext.dir, 'package.json'), async () => {
        if (!this.entries().includes(entry) || entry.fiber === undefined) throw new Error('Configuration entry is no longer available')
        const beforePatches = readProfilePatches('tzs', this.ownerContext.profileContext)
        await reconcileProfilePatches(this.ownerContext[Context.root], beforePatches, 'tzs')
        if (!this.entries().includes(entry)) throw new Error('Configuration entry changed during reload')
        const current = structuredClone((entry.options.config ?? {}) as Record<string, unknown>)
        const profile = this.ownerContext.profileContext
        const loaded = loadProfileDirectory('tzs', profile.dir, profile.installAnchor, { resolveBundle: profile.resolveBundle })
        const inherited = this.inherited(entry, loaded)
        const next = change(current, inherited)
        const fiber = entry.fiber
        if (fiber.state !== FiberState.ACTIVE) throw new Error('Configuration plugin is no longer active')
        fiber.resolveConfig(next)
        let before: string
        try { before = await readFile(path, 'utf8') }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
          before = '[]\n'
        }
        const document = parseDocument(before, {
          customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: (value: string) => value }],
        })
        if (document.errors[0] !== undefined) throw document.errors[0]
        if (!isSeq(document.contents)) throw new Error('Profile patch must be a YAML sequence')
        document.contents.flow = false
        const index = document.contents.items.findLastIndex((item, index) => isMap(item)
          && document.getIn([index, 'id']) === entry.options.id && !item.has('insert')
          && (!item.has('name') || document.getIn([index, 'name']) === entry.options.name))
        if (isDeepStrictEqual(next, inherited)) {
          for (let index = document.contents.items.length - 1; index >= 0; index--) {
            const row = document.contents.items[index]
            if (!isMap(row) || document.getIn([index, 'id']) !== entry.options.id || row.has('insert')) continue
            row.delete('config')
            if (row.items.length === Number(row.has('id')) + Number(row.has('name'))) document.delete(index)
          }
        } else if (index < 0) document.add(document.createNode({ id: entry.options.id, name: entry.options.name, config: next }))
        else document.setIn([index, 'config'], document.createNode(next))
        visit(document, { Map(_key, node) {
          if (node.items.length !== 1 || typeof node.get('__jsExpr') !== 'string') return
          const expression = new Scalar(node.get('__jsExpr'))
          expression.tag = 'tag:yaml.org,2002:js'
          return expression
        } })
        const patches = readProfilePatches('tzs', profile, { ...loaded, patches: parseEntryYaml(String(document)) as PatchOptions[] })
        const effective = flatten(composeEntries([patches])).find(row => row.id === entry.options.id)
        if (!isDeepStrictEqual(effective?.config ?? {}, next)) {
          throw new Error(`Configuration for "${entry.options.id}" is overridden by a home patch or command-line overlay`)
        }
        await writeFileAtomic(path, String(document), { mode: 0o600 })
        try {
          await reconcileProfilePatches(this.ownerContext[Context.root], patches, 'tzs', [entry.options.id])
        } catch (error) {
          await writeFileAtomic(path, before, { mode: 0o600 })
          await reconcileProfilePatches(this.ownerContext[Context.root], beforePatches, 'tzs')
          throw error
        }
      })
    }
    const hmr = this.ownerContext.get('hmr')
    await (hmr === undefined ? run() : hmr.runExclusive(run))
  }

  /** Persist one external plugin's config without touching the profile patch.
   * The plugin is answering this write, so only its volatile references change.
   * @param entry - Adopted settings row.
   * @param change - Derive the next raw config from the stored value.
   */
  private async editExternal(
    entry: Entry,
    change: (current: Record<string, unknown>, inherited: Record<string, unknown>) => Record<string, unknown>,
  ): Promise<void> {
    const fiber = entry.fiber
    if (fiber === undefined || fiber.state !== FiberState.ACTIVE) {
      throw new Error(`Configuration plugin "${entry.options.id}" is no longer active`)
    }
    const hooks = this.externalHooks.get(entry)
    const stored = await this.externalSettings.update(entry.options.id, (current) => {
      const next = change(current, {})
      hooks?.validate(next)
      fiber.resolveConfig(next)
      return next
    }, hooks === undefined ? undefined : next => hooks.apply(next))
    ;(entry.options as { config?: Record<string, unknown> }).config = stored
    commitVolatileConfig(fiber.effectiveConfig, fiber.resolveConfig(stored))
  }
}

export default ConfigEditor
