/**
 * S13 / T11 — the `configForms` service contract (spec §6.2, R14).
 *
 * `ctx.remote.settings` has no transport in Tzs yet (spec §6.2), so the Host RPC
 * layer that fills the seam in S15 is stood in for here by a scripted
 * `describe`/`mutate` pair forged straight onto the Cordis context. That keeps the
 * suite on the real `SettingsDescribeMirror` / `ConfigForms` / `ConfigFormController`
 * classes instead of a bespoke port: the shapes asserted below are the ones the
 * Host answer has to satisfy, not a private contract of the test.
 */
import { describe, expect, it } from 'vitest'
import { Context } from '@tzs/cordis'
import z from '@tzs/schemastery'
import type {
  SettingsDescribeValue,
  SettingsNamespaceView,
  SettingsPathOpView,
} from '@tzs/settings/types'
import type { RemoteResult } from '@tzs/typert-protocol'
import type { JsonValue } from '@tzs/util-values'
import { SettingsSchemaService } from '../../ui-settings/src/client/schema.ts'
import { SettingsDescribeMirror } from '../../ui-settings/src/client/settings-mirror.ts'
import { ConfigForms } from '../../ui-settings/src/client/config-form.ts'

const THEME_ENVELOPE = z.object({ preference: z.string().default('system') }).toJSON() as unknown as JsonValue
const DEVELOPER_ENVELOPE = z.object({ enabled: z.boolean().default(true) }).toJSON() as unknown as JsonValue

function namespaceView(overrides: Partial<SettingsNamespaceView> = {}): SettingsNamespaceView {
  return {
    autoGenerate: true,
    ns: 'ui-theme',
    schema: THEME_ENVELOPE,
    value: { preference: 'dark' },
    applies: 'live',
    secrets: [],
    revision: 1,
    ...overrides,
  }
}

/** The Host answer, scripted: every read is counted so a second read is visible. */
class ScriptedSettings {
  describes = 0
  readonly writes: Array<{ ns: string; ops: readonly SettingsPathOpView[]; expectedRevision: number | undefined }> = []
  view: SettingsDescribeValue = { writable: true, hasDocument: true, namespaces: [namespaceView()] }

  async describe(): Promise<RemoteResult<SettingsDescribeValue>> {
    this.describes += 1
    return { ok: true, value: structuredClone(this.view) }
  }

  async mutate(
    ns: string,
    ops: readonly SettingsPathOpView[],
    expectedRevision?: number,
  ): Promise<RemoteResult<SettingsNamespaceView>> {
    this.writes.push({ ns, ops, expectedRevision })
    const current = this.view.namespaces.find((row) => row.ns === ns)
    if (current === undefined) throw new Error(`scripted settings: "${ns}" is not described`)
    const value: Record<string, JsonValue> = { ...(current.value as Record<string, JsonValue>) }
    for (const op of ops) {
      const field = op.path[0]
      if (field === undefined) continue
      if (op.op === 'set') value[field] = op.value
      else delete value[field]
    }
    const next: SettingsNamespaceView = { ...current, value, revision: current.revision + 1 }
    this.view = { ...this.view, namespaces: this.view.namespaces.map((row) => (row.ns === ns ? next : row)) }
    return { ok: true, value: next }
  }
}

async function mount() {
  const settings = new ScriptedSettings()
  const ctx = new Context()
  ctx.provide('remote', { settings } as never)
  const schema = new SettingsSchemaService(ctx)
  const mirror = new SettingsDescribeMirror(ctx)
  const fiber = ctx.plugin(ConfigForms, { mirror, schema })
  await fiber
  await mirror.ensure()
  return { ctx, settings, mirror, forms: ctx.get('configForms')!, fiber }
}

describe('@tzs/client-ui-settings configForms service (R14 / T11)', () => {
  it('describe() is the one read face, and ensure() never opens a second read', async () => {
    const { ctx, settings, forms } = await mount()
    const face = forms.describe()
    expect(['idle', 'loading', 'ready']).toContain(face.getSnapshot().status)
    await face.ensure()
    const snapshot = face.getSnapshot()
    expect(snapshot.status).toBe('ready')
    expect(snapshot.error).toBeNull()
    expect(snapshot.view?.writable).toBe(true)
    expect(snapshot.view?.hasDocument).toBe(true)
    expect(snapshot.view?.namespaces.map((row) => row.ns)).toStrictEqual(['ui-theme'])
    expect(settings.describes).toBe(1)
    await ctx.fiber.dispose()
  })

  it('get(ns) decodes one shared form per namespace and reports an unserved namespace as unavailable', async () => {
    const { ctx, settings, forms } = await mount()
    await forms.describe().ensure()
    const form = forms.get<{ preference: string }>('ui-theme')
    const snapshot = form.getSnapshot()
    expect(snapshot.status).toBe('ready')
    expect(snapshot.value).toStrictEqual({ preference: 'dark' })
    expect(snapshot.revision).toBe(1)
    expect(snapshot.writable).toBe(true)
    expect(forms.get('ui-theme')).toBe(form)
    const absent = forms.get('nope')
    expect(absent.getSnapshot().status).toBe('unavailable')
    expect(absent.getSnapshot().value).toBeUndefined()
    expect(settings.describes).toBe(1)
    await ctx.fiber.dispose()
  })

  it('get(ns).set() carries the current revision and folds the Host answer back into the mirror', async () => {
    const { ctx, settings, forms } = await mount()
    await forms.describe().ensure()
    const form = forms.get<{ preference: string }>('ui-theme')
    const written = await form.set('preference', 'light')
    expect(written).toBe(true)
    expect(settings.writes).toStrictEqual([
      { ns: 'ui-theme', ops: [{ op: 'set', path: ['preference'], value: 'light' }], expectedRevision: 1 },
    ])
    expect(form.getSnapshot().value).toStrictEqual({ preference: 'light' })
    expect(form.getSnapshot().revision).toBe(2)
    expect(forms.describe().getSnapshot().view?.namespaces[0]?.revision).toBe(2)
    expect(settings.describes).toBe(1)
    await ctx.fiber.dispose()
  })

  it('whileServed() registers only while a watched namespace is served, and the disposer stops it', async () => {
    const { ctx, forms } = await mount()
    const seen: Array<ReadonlySet<string>> = []
    const off = forms.whileServed(['ui-theme'], (served) => {
      seen.push(served)
      return () => {
        seen.pop()
      }
    })
    expect(seen).toHaveLength(1)
    expect([...seen[0]!]).toStrictEqual(['ui-theme'])
    let never = 0
    const offAbsent = forms.whileServed(['tzs.absent'], () => {
      never += 1
      return () => {}
    })
    expect(never).toBe(0)
    off()
    offAbsent()
    expect(seen).toHaveLength(0)
    await ctx.fiber.dispose()
  })

  it('developerTools.enabled reads the ui-settings namespace and writes through its form', async () => {
    const { ctx, settings, mirror, forms } = await mount()
    settings.view = {
      ...settings.view,
      namespaces: [
        ...settings.view.namespaces,
        namespaceView({ ns: 'ui-settings', schema: DEVELOPER_ENVELOPE, value: { enabled: true } }),
      ],
    }
    await mirror.load()
    expect(forms.developerTools.enabled.getSnapshot()).toBe(true)
    const seen: boolean[] = []
    const unsubscribe = forms.developerTools.enabled.subscribe(() => {
      seen.push(forms.developerTools.enabled.getSnapshot())
    })
    await forms.developerTools.setEnabled(false)
    expect(seen).toStrictEqual([false])
    expect(forms.developerTools.enabled.getSnapshot()).toBe(false)
    unsubscribe()
    await ctx.fiber.dispose()
  })

  it('disposing the providing fiber unregisters the service', async () => {
    const { ctx, fiber } = await mount()
    expect(ctx.get('configForms')).toBeDefined()
    await fiber.dispose()
    expect(ctx.get('configForms')).toBeUndefined()
    await ctx.fiber.dispose()
  })
})
