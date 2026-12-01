/**
 * Slice S13 / T7 — the client slot contract is generated from the upstream
 * client tree and must stay aligned with it name by name.
 *
 * The committed pair (`ui-slots/src/contract/slot-map.generated.ts` +
 * `slot-inventory.json`) is the source of truth for `SlotMap`; this spec proves
 * three things that a hand-written table cannot:
 *
 *   1. the `.ts` table and the JSON inventory agree entry for entry;
 *   2. every recorded declaration / render / register site really carries that
 *      slot name in the upstream source (so a rename upstream breaks here, not
 *      silently in a consumer);
 *   3. re-running the scanner reproduces the committed inventory byte for byte,
 *      which is what makes "regenerate, never hand-edit" enforceable.
 *
 * Assertions 2 and 3 need the upstream checkout. It is a sibling of the Tzs
 * working copy on a developer machine and absent in CI, so both skip instead of
 * failing — the committed inventory is still fully validated by assertion 1.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import type { EntryKeyOf, OwnerOf, ScopeOf, SlotMap } from '@tzs/client-ui-slots'

const PACKAGE_ROOT = resolve(import.meta.dirname, '..')
const CONTRACT_DIR = resolve(PACKAGE_ROOT, '../ui-slots/src/contract')
const GENERATED_TS = resolve(CONTRACT_DIR, 'slot-map.generated.ts')
const INVENTORY_JSON = resolve(CONTRACT_DIR, 'slot-inventory.json')
const SCANNER = resolve(PACKAGE_ROOT, '../../../tools/slots/scan-slot-map.mjs')

/** Upstream checkout: `personal-agent/deepseek-harness-master/packages`. */
const UPSTREAM_PACKAGES = resolve(PACKAGE_ROOT, '../../../../deepseek-harness-master/packages')
const UPSTREAM_CLIENT = join(UPSTREAM_PACKAGES, 'client')

interface SlotRecord {
  readonly name: string
  readonly kind: 'single' | 'list' | 'keyed' | 'chain' | 'hoc'
  readonly scope: 'root' | 'session-maybe' | 'session'
  readonly inline: boolean
  readonly owner: boolean
  readonly keyed: boolean
  readonly declaredIn: readonly string[]
  readonly renderedIn: readonly string[]
  readonly registeredIn: readonly string[]
}

interface SlotInventory {
  readonly scannedFiles: number
  readonly slotCount: number
  readonly declaredCount: number
  readonly registeredSlotCount: number
  readonly renderedSlotCount: number
  readonly renderPointCount: number
  readonly dynamicRenderPoints: readonly { readonly file: string; readonly line: number }[]
  readonly chainRenderPoints: readonly { readonly file: string; readonly line: number; readonly name: string | null }[]
  readonly factories: readonly { readonly name: string; readonly declaredIn: readonly string[] }[]
  readonly slots: readonly SlotRecord[]
}

function readInventory(): SlotInventory {
  return JSON.parse(readFileSync(INVENTORY_JSON, 'utf8')) as SlotInventory
}

/** Escape a slot name for use inside a `RegExp` literal. */
function escapePattern(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Parse the generated `SlotMap` table back into `name → entry-body` pairs. */
function readGeneratedTable(): Map<string, string> {
  const text = readFileSync(GENERATED_TS, 'utf8')
  const start = text.indexOf('export interface GeneratedSlotMap {')
  expect(start).toBeGreaterThan(-1)
  const table = new Map<string, string>()
  for (const match of text.slice(start).matchAll(/^ {2}'([^']+)': \{ (.*) \}$/gm)) {
    table.set(match[1]!, match[2]!)
  }
  return table
}

/** The 12 slots §6.3 lists as the third-party-plugin surface, plus the one Tzs renders today. */
const REQUIRED_SLOTS = {
  'sidebar.brand.mark': { kind: 'single', scope: 'root' },
  'sidebar.brand.name': { kind: 'single', scope: 'root' },
  'sidebar.panellist': { kind: 'list', scope: 'root' },
  'conversation.hero.brand.mark': { kind: 'single', scope: 'root' },
  'conversation.input.right': { kind: 'list', scope: 'session' },
  'conversation.input.model.label': { kind: 'single', scope: 'session' },
  'conversation.composer.dock': { kind: 'list', scope: 'session' },
  'shell.quota-notice': { kind: 'chain', scope: 'root' },
  'plugins.bundle.config': { kind: 'keyed', scope: 'root' },
  'plugins.row.config': { kind: 'keyed', scope: 'root' },
  'settings.section': { kind: 'list', scope: 'root' },
  'settings.onboarding': { kind: 'list', scope: 'root' },
} as const

/**
 * Compile-time proof that the generated base table reaches consumers: a wrong
 * kind/scope would make these assignments fail `tsc`, and an unmerged `SlotMap`
 * would make the key argument itself an error.
 */
const INPUT_RIGHT_SCOPE: ScopeOf<'conversation.input.right'> = 'session'
const SETTINGS_SECTION_SCOPE: ScopeOf<'settings.section'> = 'root'
const INPUT_RIGHT_OWNER: OwnerOf<'conversation.input.right'> = {}
/** `plugins.row.config` declares no `keyProps` upstream, so its key domain is any string. */
const ROW_CONFIG_KEY: EntryKeyOf<'plugins.row.config'> = 'dsh-connect-workbuddy::row'

describe('Slice S13 / T7: client slot contract', () => {
  const inventory = readInventory()
  const table = readGeneratedTable()

  it('declares every inventory slot in the generated SlotMap, with matching kind and scope', () => {
    expect(inventory.slotCount).toBe(inventory.slots.length)
    expect(table.size).toBe(inventory.slotCount)
    for (const slot of inventory.slots) {
      const body = table.get(slot.name)
      expect(body, `${slot.name} missing from slot-map.generated.ts`).toBeDefined()
      expect(body).toContain(`kind: '${slot.kind}'`)
      expect(body).toContain(`scope: '${slot.scope}'`)
      expect(body!.includes('inline: true'), `${slot.name} inline flag`).toBe(slot.inline)
      expect(body!.includes('owner: object'), `${slot.name} owner flag`).toBe(slot.owner)
      expect(body!.includes('keyProps: Record<string, object>'), `${slot.name} keyed flag`).toBe(slot.keyed)
    }
  })

  it('carries the 12 plugin-facing slots plus settings.section with the upstream axes', () => {
    for (const [name, expected] of Object.entries(REQUIRED_SLOTS)) {
      const slot = inventory.slots.find((candidate) => candidate.name === name)
      expect(slot, `${name} absent from the inventory`).toBeDefined()
      expect({ kind: slot!.kind, scope: slot!.scope }).toStrictEqual(expected)
      expect(table.has(name), `${name} absent from SlotMap`).toBe(true)
    }
  })

  it('resolves generated keys through the public type aliases, not just at runtime', () => {
    expect(INPUT_RIGHT_SCOPE).toBe('session')
    expect(SETTINGS_SECTION_SCOPE).toBe('root')
    expect(INPUT_RIGHT_OWNER).toStrictEqual({})
    expect(ROW_CONFIG_KEY).toBe('dsh-connect-workbuddy::row')
    // A key that is not in the table must stay a compile error; the expression
    // below only type-checks because the assertion is inside a dead branch.
    type Absent = 'tzs.not.a.real.slot' extends keyof SlotMap ? true : false
    const absent: Absent = false
    expect(absent).toBe(false)
  })

  it('keeps declared names, registered names, rendered names and call sites distinct', () => {
    const rendered = inventory.slots.filter((slot) => slot.renderedIn.length > 0)
    const registered = inventory.slots.filter((slot) => slot.registeredIn.length > 0)
    const renderOnly = inventory.slots.filter(
      (slot) => slot.renderedIn.length > 0 && slot.registeredIn.length === 0,
    )
    expect(inventory.registeredSlotCount).toBe(registered.length)
    expect(inventory.renderedSlotCount).toBe(rendered.length)
    expect(renderOnly.length).toBeGreaterThan(0)
    expect(inventory.declaredCount).toBe(inventory.slots.filter((slot) => slot.declaredIn.length > 0).length)
    const nameFilePairs = rendered.reduce((count, slot) => count + slot.renderedIn.length, 0)
    expect(inventory.renderPointCount).toBeGreaterThanOrEqual(nameFilePairs + inventory.dynamicRenderPoints.length)
    expect(inventory.declaredCount).toBe(121)
    expect(inventory.registeredSlotCount).toBe(98)
    expect(inventory.renderedSlotCount).toBe(115)
    expect(inventory.renderPointCount).toBe(132)
    expect(inventory.dynamicRenderPoints).toHaveLength(1)
    expect(inventory.chainRenderPoints.map((site) => site.name).sort()).toStrictEqual([
      'conversation.chat.user.before',
      'conversation.composer',
      'shell.quota-notice',
      'sidebar.right.tab.guide',
    ])
    expect(inventory.factories).toHaveLength(17)
    expect(new Set(inventory.factories.map((factory) => factory.name)).size).toBe(17)
  })

  it('counts repeated and dynamic calls without counting text that looks like a render call', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tzs-slot-scan-fixture-'))
    try {
      const src = join(dir, 'src')
      const out = join(dir, 'out')
      mkdirSync(src)
      writeFileSync(join(src, 'slots.ts'), [
        "renderSlot('example')",
        "renderSlot('example')",
        'renderSlot(seat)',
        'throw new Error("renderSlot(\'diagnostic\')")',
        "renderSlotChain('example')",
        "interface SlotFactoryMap { 'example.factory': { props: object } }",
      ].join('\n'))
      execFileSync(process.execPath, [SCANNER, '--upstream', src, '--out', out], { stdio: 'pipe' })
      const fixture: SlotInventory = JSON.parse(readFileSync(join(out, 'slot-inventory.json'), 'utf8'))
      expect(fixture.slots.map((slot) => slot.name)).toStrictEqual(['example'])
      expect(fixture.renderedSlotCount).toBe(1)
      expect(fixture.renderPointCount).toBe(3)
      expect(fixture.dynamicRenderPoints).toStrictEqual([{ file: 'slots.ts', line: 3 }])
      expect(fixture.chainRenderPoints).toStrictEqual([{ file: 'slots.ts', line: 5, name: 'example' }])
      expect(fixture.factories).toStrictEqual([{ name: 'example.factory', declaredIn: ['slots.ts'] }])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  describe.skipIf(!existsSync(UPSTREAM_CLIENT))('against the upstream client tree', () => {
    const scratch: string[] = []

    afterAll(() => {
      for (const dir of scratch) rmSync(dir, { recursive: true, force: true })
    })

    it('finds the declared and rendered site of every slot in the real source', () => {
      for (const slot of inventory.slots) {
        for (const rel of slot.declaredIn) {
          const source = readFileSync(join(UPSTREAM_PACKAGES, rel), 'utf8')
          expect(source, `${rel} no longer declares ${slot.name}`).toContain(`'${slot.name}'`)
        }
        for (const rel of slot.renderedIn) {
          const source = readFileSync(join(UPSTREAM_PACKAGES, rel), 'utf8')
          // The scanner accepts both quote styles; mirror it so a formatting-only
          // upstream change cannot fail here.
          expect(source, `${rel} no longer renders ${slot.name}`)
            .toMatch(new RegExp(`renderSlot\\(\\s*['"]${escapePattern(slot.name)}['"]`))
        }
      }
    })

    it('reproduces the committed inventory by re-running the scanner', () => {
      const out = mkdtempSync(join(tmpdir(), 'tzs-slot-scan-'))
      scratch.push(out)
      execFileSync(
        process.execPath,
        [SCANNER, '--upstream', UPSTREAM_PACKAGES, '--scope', UPSTREAM_CLIENT, '--out', out],
        { stdio: 'pipe' },
      )
      const fresh = readFileSync(join(out, 'slot-inventory.json'), 'utf8')
      expect(fresh).toBe(readFileSync(INVENTORY_JSON, 'utf8'))
      expect(readFileSync(join(out, 'slot-map.generated.ts'), 'utf8')).toBe(readFileSync(GENERATED_TS, 'utf8'))
    })

    it('traces the chain, factory and dynamic contracts to their sources', () => {
      for (const site of inventory.chainRenderPoints) {
        const source = readFileSync(join(UPSTREAM_PACKAGES, site.file), 'utf8')
        const call = source.split(/\r?\n/).slice(site.line - 1, site.line + 1).join('\n')
        expect(call).toMatch(new RegExp(`renderSlotChain\\(\\s*['"]${escapePattern(site.name!)}['"]`))
        expect(table.get(site.name!)).toContain("kind: 'chain'")
      }
      for (const factory of inventory.factories) {
        for (const file of factory.declaredIn) {
          const upstream = readFileSync(join(UPSTREAM_PACKAGES, file), 'utf8')
          const local = readFileSync(join(PACKAGE_ROOT, '../..', file), 'utf8')
          for (const source of [upstream, local]) {
            expect(source).toContain('interface SlotFactoryMap')
            expect(source).toContain(`'${factory.name}'`)
          }
        }
      }
      const [dynamic] = inventory.dynamicRenderPoints
      const source = readFileSync(join(UPSTREAM_PACKAGES, dynamic!.file), 'utf8')
      expect(source.split(/\r?\n/)[dynamic!.line - 1]).toContain('renderSlot(seat,')
      const annotation = source.match(/readonly seat: ([^\r\n]+)/)?.[1] ?? ''
      const allowed = [...annotation.matchAll(/'([^']+)'/g)].map((match) => match[1])
      expect(allowed).toStrictEqual(['sidebar.right.pane.tab', 'sidebar.right.pane.tab.title'])
      expect(allowed.every((name) => table.has(name!))).toBe(true)
    })
  })
})
