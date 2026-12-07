/**
 * 复用形态: F6 | 四问全否：Q1 仓内没有"Loader 树之外的插件配置"持久化位置，profile patch 只组合已声明的行 / Q2 属于 config-editor 的持久化职责 / Q3 每个 profile 一份，随 ConfigEditor 单例 / Q4 无可跟随的上游实现
 *
 * Configuration storage for plugins mounted outside the profile Loader tree
 * (`desktop-plugin-host` external packages). Those fibers own no Loader entry,
 * so a profile patch row can never be composed for them; their live values are
 * kept in one profile-scoped JSON document instead. Values are validated by the
 * plugin's own schema before they reach this store.
 */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { withFileLock, writeFileAtomic } from '@tzs/atomic-write'

/** File name inside the profile directory. */
const FILE_NAME = 'external-plugin-settings.json'

/** Protocol shared with `@tzs/cosmokit` volatile references (same `Symbol.for` key). */
const WRITE = Symbol.for('cosmokit.volatile.write')

interface StoreDocument {
  readonly version: 1
  readonly plugins: Record<string, Record<string, unknown>>
}

function empty(): StoreDocument {
  return { version: 1, plugins: {} }
}

/**
 * One profile's external-plugin settings: read, replace, and parse back.
 */
export class ExternalPluginSettings {
  private readonly path: string

  constructor(dir: string) {
    this.path = join(dir, FILE_NAME)
  }

  /** The document this store owns. */
  get documentPath(): string { return this.path }

  private async readDocument(): Promise<StoreDocument> {
    try {
      const parsed = JSON.parse(await readFile(this.path, 'utf8')) as Partial<StoreDocument>
      if (parsed.version !== 1 || typeof parsed.plugins !== 'object' || parsed.plugins === null) return empty()
      return { version: 1, plugins: parsed.plugins }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return empty()
      throw error
    }
  }

  /**
   * Read one plugin's stored config.
   * @param id - plugin id (also its settings namespace).
   * @returns the stored raw config, or undefined when nothing was saved yet.
   */
  async read(id: string): Promise<Record<string, unknown> | undefined> {
    const document = await this.readDocument()
    return document.plugins[id]
  }

  /**
   * Replace one plugin's stored config atomically.
   * @param id - plugin id.
   * @param config - schema-validated raw config.
   */
  async write(id: string, config: Record<string, unknown>): Promise<void> {
    await withFileLock(this.path, async () => {
      const document = await this.readDocument()
      const next: StoreDocument = { version: 1, plugins: { ...document.plugins, [id]: config } }
      await writeFileAtomic(this.path, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 })
    })
  }

  /**
   * Read-modify-write one plugin's config under the same lock as {@link write},
   * so two saves of the same plugin never interleave their reads.
   * @param id - plugin id.
   * @param change - Derive the next config from the stored one.
   * @param apply - Optional live activation, with persisted rollback if it rejects. It must not re-enter this store.
   * @returns the config that was written.
   */
  async update(
    id: string,
    change: (current: Record<string, unknown>) => Record<string, unknown>,
    apply?: (next: Record<string, unknown>) => Promise<void>,
  ): Promise<Record<string, unknown>> {
    let written: Record<string, unknown> | undefined
    await withFileLock(this.path, async () => {
      const document = await this.readDocument()
      const value = change(structuredClone(document.plugins[id] ?? {}))
      const next: StoreDocument = { version: 1, plugins: { ...document.plugins, [id]: value } }
      await writeFileAtomic(this.path, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 })
      if (apply !== undefined) {
        try {
          await apply(value)
        } catch (error: unknown) {
          await writeFileAtomic(this.path, `${JSON.stringify(document, null, 2)}\n`, { mode: 0o600 })
          throw error
        }
      }
      written = value
    })
    return written ?? {}
  }
}

/**
 * Commit a validated candidate's volatile values into a running fiber's references.
 * Mirrors the Loader's volatile-only update, without restarting the plugin that is
 * currently answering the request which produced the candidate.
 * @param target - running fiber's effective config.
 * @param candidate - fresh resolution of the next raw config.
 * @returns the object-key paths that were updated.
 */
export function commitVolatileConfig(target: unknown, candidate: unknown): string[][] {
  const updated: string[][] = []
  const visit = (running: unknown, next: unknown, path: string[]): void => {
    if (typeof running === 'object' && running !== null && WRITE in running) {
      const writable = running as { [WRITE]: (value: unknown) => void }
      writable[WRITE]((next as { get(): unknown } | undefined)?.get?.())
      updated.push(path)
      return
    }
    if (!running || typeof running !== 'object' || !next || typeof next !== 'object') return
    const record = running as Record<string, unknown>
    const source = next as Record<string, unknown>
    for (const key of Object.keys(record)) visit(record[key], source[key], [...path, key])
  }
  visit(target, candidate, [])
  return updated
}
