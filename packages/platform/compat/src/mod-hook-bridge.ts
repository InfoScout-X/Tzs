/**
 * 复用形态: F5 | 来源: mods/tzs-policy-seat/hooks/register.ts:45
 * 同步: 只借「register(on) + 事件名分发」的装配形态；mod 拿不到宿主内部对象，
 *       `$` 由本桥逐个构造（脱敏 settings、logger、路径校验、argv-only 进程调用）。
 * sync-upstream: no
 *
 * The runtime that lets a mod's `hooks/register.ts` take part in real production
 * sessions (SPEC-GAP-01). It is a bridge, not a second plugin system: a mod names
 * its hooks, the bridge owns the binding, and one Cordis effect releases every
 * listener at once.
 *
 * The engine has no Cordis event called `session.start`, `prompt.context`,
 * `agent.spawn` or `tools.post-execute`; the host dispatches those four through
 * {@link ModHookMount}. The bridge binds nothing it cannot unbind.
 * @module @tzs/compat/mod-hook-bridge
 */

import type { Context } from '@tzs/cordis'

/** What a mod's `register` is handed. */
export interface ModRegistrar {
  (event: string, hook: ModHook): () => void
  (event: string, matcher: Readonly<Record<string, string>>, hook: ModHook): () => void
}

/** One hook as a mod writes it: `($, e, next)`, like the engine's own. */
export type ModHook = (
  $: ModHost,
  e: never,
  next: (e: never) => Promise<unknown>,
) => unknown

/** The mod shape the bridge loads; `register` is the only field it reads. */
export interface ModEntry {
  readonly id: string
  /** The mod's own directory, handed back as `$.plugin.root`. */
  readonly root: string
  readonly register: (on: ModRegistrar) => void
}

/** Redacted settings read/write. Values under secret-ish keys read as a marker. */
export interface ModSettingsPort {
  read(key: string): Promise<unknown>
  write(key: string, value: unknown): Promise<void>
  remove(key: string): Promise<void>
  keys(prefix?: string): Promise<readonly string[]>
}

/** Containment checks a mod may ask for; the raw path API never crosses. */
export interface ModWorkspaceGuardPort {
  /**
   * Resolve `relPath` inside `projectRoot`.
   * @returns the absolute path, or `undefined` when it escapes the workspace.
   */
  resolve(projectRoot: string, relPath: string): Promise<string | undefined>
}

/** Process calls, argv-only: a mod never reaches a shell. */
export interface ModProcessPort {
  run(argv: readonly string[], options?: { readonly cwd?: string }): Promise<{ readonly stdout: string }>
}

interface ModPathInfo {
  readonly realPath: string
  readonly isLink: boolean
  readonly kind: 'file' | 'directory' | 'other'
}

/** A slash command a mod registers. */
export interface ModCommandDefinition {
  readonly name: string
  readonly description: string
  readonly argumentHint?: string
}

/** Where a mod's named prompt section sits, and what it renders right now. */
export interface ModPromptPort {
  /** The centrally allocated order of a named slot (`getSectionOrder`). */
  order(name: string): number
  /**
   * Register or replace this mod's named section.
   *
   * `text` runs at every assembly, so the section follows the level without
   * being registered again. Returning an empty string leaves the slot empty and
   * the assembler skips it — that is how `off` costs zero bytes and zero
   * sections while the slot stays where it is.
   */
  section(name: string, order: number, text: () => string): void
}

/** Everything a mod may touch: no host object, no raw fs, no raw process. */
export interface ModHost {
  /** Session-scoped key/value surface; the key namespace is the mod's business. */
  readonly store: {
    get(key: string): Promise<unknown>
    set(key: string, value: unknown): Promise<void>
    delete(key: string): Promise<void>
    keys(prefix?: string): Promise<readonly string[]>
  }
  /** Settings, read through redaction. Writes go through the store, never here. */
  readonly settings: { readonly read: (key: string) => Promise<unknown> }
  readonly session: { readonly id: () => Promise<string>; readonly cwd: () => Promise<string> }
  readonly fs: {
    readonly read: (relPath: string) => Promise<string>
    readonly stat: (path: string, options?: { readonly resolve?: boolean }) => Promise<ModPathInfo | undefined>
  }
  readonly agent: { readonly list: () => Promise<readonly { readonly id: string; readonly parentId?: string }[]> }
  readonly process: ModProcessPort
  readonly command: { readonly register: (definition: ModCommandDefinition) => Promise<void> | void }
  /** Absent when the host has no named-slot registry; a mod must guard for that. */
  readonly prompt?: ModPromptPort
  readonly ui: { readonly log: (message: string) => void }
  readonly plugin: { readonly root: string }
}

/** Ports the host hands the bridge. */
export interface ModHookPorts {
  readonly settings: ModSettingsPort
  readonly workspaceGuard: ModWorkspaceGuardPort
  readonly process: ModProcessPort
  /** Omitted when the host has no named-section registry. */
  readonly prompt?: ModPromptPort
  readonly sessionId: () => Promise<string>
  /** Reads a path the bridge already proved is inside the workspace. */
  readonly readText: (absolutePath: string) => Promise<string>
  readonly registerCommand?: (definition: ModCommandDefinition) => Promise<void> | void
  readonly log?: (message: string) => void
  /** The workspace a session runs in; relative paths resolve against it. */
  readonly projectRoot?: string
  /** Host-owned metadata probe confined to the session workspace. */
  readonly stat?: (path: string) => Promise<ModPathInfo | undefined>
  readonly listAgents?: ModHost['agent']['list']
}

/** One bound listener. */
interface Binding {
  readonly event: string
  readonly matcher: Readonly<Record<string, string>>
  readonly root: string
  readonly hook: ModHook
}

/** What `mountModHooks` answers with. */
export interface ModHookMount {
  /** Dispatch one event through its bindings, in registration order. */
  dispatch(event: string, payload: unknown, terminal?: (payload: unknown) => unknown): Promise<unknown>
  /** Whether the mount still delivers events. */
  readonly live: boolean
  /** Unbind everything now; a late event then finds no listener. */
  dispose(): void
}

/** Keys whose values a mod must not see: redacted by name, one level deep. */
const SECRET_KEY = /(token|secret|password|passwd|api[_-]?key|credential|bearer|cookie)/iu

/**
 * The only key prefixes a mod may reach through `$.store`.
 *
 * A mod's bookkeeping is session- and project-scoped; everything else in the
 * settings store belongs to the harness, so an unlisted key is refused rather
 * than redacted — redaction would still let a mod name `llm.apiKey` and learn
 * whether it exists.
 */
export const MOD_STORE_PREFIXES: readonly string[] = Object.freeze(['tzs.session.', 'tzs.project.'])

/**
 * Replace secret-looking values with a marker.
 * @param value what the setting holds.
 * @returns a value safe to hand a mod.
 */
export function redactSetting(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map(entry => redactSetting(entry))
  const out: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    out[key] = SECRET_KEY.test(key) ? '[redacted]' : redactSetting(entry)
  }
  return out
}

/**
 * Mount a mod's hooks on a Cordis context.
 *
 * The lifetime of the mount is the lifetime of `ctx`: unloading the plugin or
 * ending the session releases every binding through one effect, so nothing the
 * mod registered outlives the session that registered it.
 * @param ctx the context the mods live under.
 * @param entries the mods to load; `register` runs once per entry.
 * @param ports the host capabilities the mods may use.
 * @returns the mount handle.
 */
export function mountModHooks(
  ctx: Context,
  entries: readonly ModEntry[],
  ports: ModHookPorts,
): ModHookMount {
  const bindings: Binding[] = []
  let live = true
  const log = ports.log ?? (() => {})

  const hostFor = (root: string): ModHost => ({
    store: {
      // A mod reaches only its own namespaces: the settings store also holds the
      // harness's credentials, and a redacted `undefined` still tells a mod which
      // keys exist, so an unlisted key is refused outright.
      get: async key => ports.settings.read(assertModKey(key)),
      set: async (key, value) => { await ports.settings.write(assertModKey(key), value) },
      delete: async key => { await ports.settings.remove(assertModKey(key)) },
      keys: async prefix => {
        if (prefix !== undefined) return ports.settings.keys(assertModPrefix(prefix))
        // No prefix means "my keys", never "every key": the two mod namespaces,
        // listed separately, so the settings store is never enumerated wholesale.
        const listed = await Promise.all(MOD_STORE_PREFIXES.map(known => ports.settings.keys(known)))
        return listed.flat()
      },
    },
    settings: { read: async key => redactSetting(await ports.settings.read(key)) },
    session: { id: ports.sessionId, cwd: async () => ports.projectRoot ?? '' },
    agent: { list: ports.listAgents ?? (async () => []) },
    fs: {
      stat: async path => await ports.stat?.(path),
      read: async (relPath) => {
        const projectRoot = ports.projectRoot
        if (projectRoot === undefined) throw new Error(`invalid-params: no workspace root for "${relPath}"`)
        const absolute = await ports.workspaceGuard.resolve(projectRoot, relPath)
        if (absolute === undefined) throw new Error(`sandbox-denied: "${relPath}" is outside the workspace`)
        return ports.readText(absolute)
      },
    },
    process: ports.process,
    command: { register: async definition => { await ports.registerCommand?.(definition) } },
    ...(ports.prompt === undefined ? {} : { prompt: ports.prompt }),
    ui: { log },
    plugin: { root },
  })

  for (const entry of entries) {
    const add = (event: string, matcher: Readonly<Record<string, string>>, hook: ModHook): (() => void) => {
      const binding: Binding = { event, matcher, root: entry.root, hook }
      bindings.push(binding)
      return () => {
        const at = bindings.indexOf(binding)
        if (at >= 0) bindings.splice(at, 1)
      }
    }
    const on = ((event: string, matcherOrHook: unknown, maybeHook?: ModHook): (() => void) =>
      typeof matcherOrHook === 'function'
        ? add(event, {}, matcherOrHook as ModHook)
        : add(event, (matcherOrHook ?? {}) as Record<string, string>, maybeHook as ModHook)) as ModRegistrar
    try {
      entry.register(on)
    } catch (error: unknown) {
      log(`mod "${entry.id}" failed to register: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const clear = (): void => {
    live = false
    bindings.length = 0
  }
  const release = ctx.effect(() => clear, 'compat.mountModHooks()')
  const dispose = (): void => {
    clear()
    void release()
  }

  const dispatch = async (event: string, payload: unknown): Promise<unknown> => {
    let current = payload
    // Matched once, against the payload the host sent: a hook that rewrites the
    // payload must not pull in listeners the host never addressed.
    const matched = bindings.filter(entry => entry.event === event && matches(entry.matcher, payload))
    for (const binding of matched) {
      if (!live) return current
      let advanced = false
      const answer = await binding.hook(
        hostFor(binding.root),
        current as never,
        async (next: never) => { advanced = true; current = next; return current },
      )
      // Not calling `next` is how a hook answers instead of the ones below it:
      // the chain stops here, exactly as the engine's own hooks behave.
      if (!advanced) return answer === undefined ? current : answer
    }
    return current
  }

  return {
    // After release the event is a no-op and the payload passes through
    // untouched, so a late dispatch can never rewrite state.
    async dispatch(event, payload, terminal) {
      if (terminal === undefined) return live ? await dispatch(event, payload) : payload
      const matched = bindings.filter(entry => entry.event === event && matches(entry.matcher, payload))
      const invoke = async (index: number, input: unknown): Promise<unknown> => {
        const binding = live ? matched[index] : undefined
        if (binding === undefined) return await terminal(input)
        let downstream: Promise<unknown> | undefined
        const result = await binding.hook(hostFor(binding.root), input as never, next => {
          downstream ??= invoke(index + 1, next)
          return downstream
        })
        return result === undefined && downstream !== undefined ? await downstream : result
      }
      return await invoke(0, payload)
    },
    dispose,
    get live() { return live },
  }
}

/**
 * Refuse a key outside the mod namespaces.
 * @param key the key a mod asked for.
 * @returns the same key, when a mod owns it.
 */
function assertModKey(key: string): string {
  if (MOD_STORE_PREFIXES.some(prefix => key.startsWith(prefix))) return key
  throw new Error(`sandbox-denied: "${key}" is outside the mod store`)
}

/**
 * Refuse a key listing that could reach outside the mod namespaces.
 * @param prefix the prefix a mod asked for.
 * @returns the same prefix, when it stays inside one mod namespace.
 */
function assertModPrefix(prefix: string): string {
  // `known.startsWith(prefix)` would accept '', 't' and 'tzs.' — and the caller
  // then lists the whole settings store, credentials included. Narrowing from a
  // namespace downwards is the only direction that stays inside it.
  if (MOD_STORE_PREFIXES.some(known => prefix.startsWith(known))) return prefix
  throw new Error(`sandbox-denied: "${prefix}" is outside the mod store`)
}

/**
 * Whether a binding's matcher accepts a payload: every key must equal the
 * payload's value. An empty matcher accepts everything.
 */
function matches(matcher: Readonly<Record<string, string>>, payload: unknown): boolean {
  if (Object.keys(matcher).length === 0) return true
  if (payload === null || typeof payload !== 'object') return false
  const record = payload as Record<string, unknown>
  return Object.entries(matcher).every(([key, value]) => record[key] === value)
}
