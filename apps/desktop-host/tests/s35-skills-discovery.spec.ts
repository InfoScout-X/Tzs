/**
 * 复用形态: F4 | 来源: packages/skill/skill-filesystem/tests/skills.spec.ts:1
 *
 * T03 / §4.1 / §7.4 / §8.2 / G-SKILLS: skill resource roots resolve without an
 * `import.meta.dirname` depth guess, the catalog ranks user state above project
 * presets above packaged presets, and every failure stays per entry.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AgentRunStore } from '@tzs/worker-runtime'
import {
  buildSkillCatalog,
  presentSkillCatalog,
  SKILLS_PAGE_MAX_LIMIT,
  SkillCatalogCursorError,
} from '../src/skill-catalog.ts'
import {
  findResourceRoot,
  resolveBundledPresetDirs,
  resolveProjectSkillDirs,
  RESOURCE_ROOT_ENV,
  selectProjectRoot,
  skillCatalogRoots,
  type SkillCatalogRoot,
} from '../src/skill-resources.ts'
import { createDesktopWorkbench } from '../src/workbench.ts'

const cleanups: Array<() => void> = []

function tempDir(label: string): string {
  const dir = mkdtempSync(join(tmpdir(), `tzs-s35-${label}-`))
  cleanups.push(() => { rmSync(dir, { recursive: true, force: true }) })
  return dir
}

function writeSkill(
  dir: string,
  name: string,
  options: { description?: string; manualOnly?: boolean } = {},
): string {
  const root = join(dir, name)
  mkdirSync(root, { recursive: true })
  const body = [
    '---',
    `name: ${name}`,
    `description: ${options.description ?? `${name} description`}`,
    ...(options.manualOnly === true ? ['disable-model-invocation: true'] : []),
    '---',
    '',
    `# ${name}`,
    '',
  ].join('\n')
  writeFileSync(join(root, 'SKILL.md'), body)
  return root
}

/** Close a run store when the case ends; SQLite keeps the temp dir locked otherwise. */
function cleanupStore(store: AgentRunStore): void {
  cleanups.push(() => { store.close() })
}

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.()
})

describe('§4.1 skill resource root resolution', () => {
  it('finds the packaged resources root from resources/primary-runtime without assuming a depth', () => {
    const resources = tempDir('packaged')
    mkdirSync(join(resources, 'presets', 'skills', 'egm', 'skills'), { recursive: true })
    const runtimeDir = join(resources, 'primary-runtime')
    mkdirSync(runtimeDir, { recursive: true })

    expect(findResourceRoot(runtimeDir, {})).toBe(resources)
  })

  it('finds the checkout root from a deeper source directory and honors the explicit env root', () => {
    const root = tempDir('checkout')
    mkdirSync(join(root, 'presets', 'skills'), { recursive: true })
    const deepSource = join(root, 'apps', 'desktop-host', 'src')
    mkdirSync(deepSource, { recursive: true })
    expect(findResourceRoot(deepSource, {})).toBe(root)

    const override = tempDir('override')
    mkdirSync(join(override, 'presets', 'skills'), { recursive: true })
    expect(findResourceRoot(deepSource, { [RESOURCE_ROOT_ENV]: override })).toBe(override)
    expect(findResourceRoot(deepSource, { [RESOURCE_ROOT_ENV]: join(root, 'missing') })).toBe(root)
  })

  it('returns undefined instead of guessing when no ancestor carries presets/skills', () => {
    const root = tempDir('empty')
    const deep = join(root, 'a', 'b', 'c')
    mkdirSync(deep, { recursive: true })
    expect(findResourceRoot(deep, { [RESOURCE_ROOT_ENV]: '' })).toBeUndefined()
    expect(resolveBundledPresetDirs(deep, {})).toEqual([])
  })

  it('returns only the preset leaf directories that exist in the shipped tree', () => {
    const root = tempDir('presets')
    mkdirSync(join(root, 'presets', 'skills', 'egm', 'skills'), { recursive: true })
    mkdirSync(join(root, 'presets', 'skills', 'ms', 'engineering'), { recursive: true })
    mkdirSync(join(root, 'presets', 'skills', 'ms', 'productivity'), { recursive: true })

    const dirs = resolveBundledPresetDirs(root, {})
    expect(dirs.map((dir) => dir.slice(root.length + 1).replace(/\\/gu, '/'))).toEqual([
      'presets/skills/egm/skills',
      'presets/skills/ms/engineering',
      'presets/skills/ms/productivity',
    ])
  })

  it('orders catalog roots user > project presets > packaged presets', () => {
    const state = tempDir('state')
    const project = tempDir('project')
    const resources = tempDir('resources')
    mkdirSync(join(project, 'presets', 'skills'), { recursive: true })
    mkdirSync(join(resources, 'presets', 'skills'), { recursive: true })

    const roots = skillCatalogRoots({
      stateDir: state,
      agentsHome: join(state, 'agents'),
      projectRoot: project,
      startDir: resources,
      env: {},
    })
    expect(roots.map((root) => root.tier)).toEqual(['user', 'user', 'project', 'bundled'])
    expect(roots.map((root) => root.path)).toEqual([
      join(state, 'skills'),
      join(state, 'agents', 'skills'),
      join(project, 'presets', 'skills'),
      join(resources, 'presets', 'skills'),
    ])
  })

  it('expands preset groups to the shipped leaf directories the runtime mounts', () => {
    const state = tempDir('state-leaf')
    const resources = tempDir('resources-leaf')
    const egmLeaf = join(resources, 'presets', 'skills', 'egm', 'skills')
    mkdirSync(egmLeaf, { recursive: true })
    mkdirSync(join(resources, 'presets', 'skills', 'ms', 'engineering'), { recursive: true })

    const roots = skillCatalogRoots({ stateDir: state, startDir: resources, env: {} })
    expect(roots.map((root) => root.path)).toEqual([
      join(state, 'skills'),
      egmLeaf,
      join(resources, 'presets', 'skills', 'ms', 'engineering'),
    ])
    expect(roots.every((root) => root.tier === 'user' || root.tier === 'bundled')).toBe(true)
  })
})

describe('§8.2 / G-SKILLS catalog precedence and per-entry isolation', () => {
  function rootsFor(state: string, project: string, bundledLeaf: string): SkillCatalogRoot[] {
    return [
      { tier: 'user', path: join(state, 'skills') },
      { tier: 'project', path: join(project, 'presets', 'skills') },
      { tier: 'bundled', path: bundledLeaf },
    ]
  }

  it('lets the user copy win a same-name clash and reports both sources', () => {
    const state = tempDir('state-a')
    const project = tempDir('project-a')
    const bundled = tempDir('bundled-a')
    writeSkill(join(state, 'skills'), 'tdd', { description: 'user tdd' })
    writeSkill(join(project, 'presets', 'skills'), 'tdd', { description: 'project tdd' })
    const bundledDir = join(bundled, 'presets', 'skills', 'ms', 'engineering')
    writeSkill(bundledDir, 'tdd', { description: 'bundled tdd' })

    const catalog = buildSkillCatalog(rootsFor(state, project, bundledDir))
    const tdd = catalog.skills.filter((skill) => skill.name === 'tdd')
    expect(tdd).toHaveLength(1)
    expect(tdd[0]?.description).toBe('user tdd')
    expect(tdd[0]?.tier).toBe('user')

    const conflicts = catalog.diagnostics.filter((entry) => entry.code === 'source-conflict')
    expect(conflicts.map((entry) => entry.chosenSource)).toEqual([join(state, 'skills'), join(state, 'skills')])
    const shadowed = conflicts.flatMap((entry) => entry.shadowedSources ?? [])
    expect(shadowed).toContain(join(project, 'presets', 'skills'))
    expect(shadowed).toContain(bundledDir)
  })

  it('keeps valid siblings when one SKILL.md is broken, and reports only that entry', () => {
    const state = tempDir('state-b')
    const skillsDir = join(state, 'skills')
    writeSkill(skillsDir, 'good-one')
    writeSkill(skillsDir, 'good-two')
    const brokenDir = join(skillsDir, 'broken')
    mkdirSync(brokenDir, { recursive: true })
    writeFileSync(join(brokenDir, 'SKILL.md'), '---\nname: [not-a-string\n---\n')

    const catalog = buildSkillCatalog([{ tier: 'user', path: skillsDir }])
    expect(catalog.skills.map((skill) => skill.name).sort()).toEqual(['good-one', 'good-two'])
    const invalid = catalog.diagnostics.filter((entry) => entry.code === 'invalid-skill')
    expect(invalid).toHaveLength(1)
    expect(invalid[0]?.path).toBe(join(brokenDir, 'SKILL.md'))
    expect(catalog.sources[0]?.skillCount).toBe(2)
  })

  it('reports a missing root without failing the scan', () => {
    const state = tempDir('state-c')
    writeSkill(join(state, 'skills'), 'present')
    const catalog = buildSkillCatalog([
      { tier: 'user', path: join(state, 'skills') },
      { tier: 'bundled', path: join(state, 'absent') },
    ])
    expect(catalog.skills.map((skill) => skill.name)).toEqual(['present'])
    expect(catalog.sources[1]).toEqual({ tier: 'bundled', path: join(state, 'absent'), exists: false, skillCount: 0 })
    expect(catalog.diagnostics.some((entry) => entry.code === 'missing-root')).toBe(true)
  })

  it('marks disable-model-invocation skills as manual-only in the catalog view', () => {
    const state = tempDir('state-d')
    writeSkill(join(state, 'skills'), 'auto-ok')
    writeSkill(join(state, 'skills'), 'manual-only', { manualOnly: true })

    const catalog = buildSkillCatalog([{ tier: 'user', path: join(state, 'skills') }])
    const manual = catalog.skills.find((skill) => skill.name === 'manual-only')
    expect(manual?.disableModelInvocation).toBe(true)
    expect(catalog.skills.find((skill) => skill.name === 'auto-ok')?.disableModelInvocation).toBe(false)
  })
})

describe('§7.4 catalog pagination, filtering, and error visibility', () => {
  function manySkills(count: number): { state: string; roots: SkillCatalogRoot[] } {
    const state = tempDir('page')
    for (let index = 0; index < count; index += 1) {
      writeSkill(join(state, 'skills'), `skill-${String(index).padStart(2, '0')}`)
    }
    return { state, roots: [{ tier: 'user', path: join(state, 'skills') }] }
  }

  it('pages deterministically and keeps a stable cursor across pages', () => {
    const { roots } = manySkills(5)
    const catalog = buildSkillCatalog(roots)
    const first = presentSkillCatalog(catalog, { limit: 2 })
    expect(first.skills.map((skill) => skill.name)).toEqual(['skill-00', 'skill-01'])
    expect(first.total).toBe(5)
    expect(first.nextCursor).not.toBeNull()

    const second = presentSkillCatalog(catalog, { limit: 2, cursor: first.nextCursor! })
    expect(second.skills.map((skill) => skill.name)).toEqual(['skill-02', 'skill-03'])
    const third = presentSkillCatalog(catalog, { limit: 2, cursor: second.nextCursor! })
    expect(third.skills.map((skill) => skill.name)).toEqual(['skill-04'])
    expect(third.nextCursor).toBeNull()
  })

  it('refuses a cursor minted for another filter and a malformed cursor', () => {
    const { roots } = manySkills(3)
    const catalog = buildSkillCatalog(roots)
    const first = presentSkillCatalog(catalog, { limit: 1 })
    expect(() => presentSkillCatalog(catalog, { limit: 1, source: 'bundled', cursor: first.nextCursor! }))
      .toThrow(SkillCatalogCursorError)
    expect(() => presentSkillCatalog(catalog, { cursor: 'not-a-cursor' })).toThrow(SkillCatalogCursorError)
  })

  it('filters by tier and hides error diagnostics when includeErrors is false', () => {
    const state = tempDir('filter')
    writeSkill(join(state, 'skills'), 'user-skill')
    const bundledDir = join(state, 'bundled')
    writeSkill(bundledDir, 'bundled-skill')
    const catalog = buildSkillCatalog([
      { tier: 'user', path: join(state, 'skills') },
      { tier: 'bundled', path: join(state, 'absent') },
      { tier: 'bundled', path: bundledDir },
    ])

    const onlyBundled = presentSkillCatalog(catalog, { source: 'bundled' })
    expect(onlyBundled.skills.map((skill) => skill.name)).toEqual(['bundled-skill'])
    expect(onlyBundled.diagnostics.some((entry) => entry.code === 'missing-root')).toBe(true)

    const quiet = presentSkillCatalog(catalog, { includeErrors: false })
    expect(quiet.diagnostics.some((entry) => entry.severity === 'error')).toBe(false)
  })

  it('clamps the page size to the §6.1 ceiling', () => {
    const { roots } = manySkills(2)
    const page = presentSkillCatalog(buildSkillCatalog(roots), { limit: 10_000 })
    expect(page.skills).toHaveLength(2)
    expect(SKILLS_PAGE_MAX_LIMIT).toBe(200)
  })
})

describe('§4.1 installed runtime: the bound workspace supplies the project tier', () => {
  it('discovers the bound workspace with no repo cwd and keeps user > project > packaged', () => {
    // Shipped payload: the installer's own `resources/presets/skills`.
    const resources = tempDir('installed-resources')
    const packagedLeaf = join(resources, 'presets', 'skills', 'ms', 'engineering')
    writeSkill(packagedLeaf, 'shared-probe', { description: 'packaged copy' })
    writeSkill(join(resources, 'presets', 'skills', 'egm', 'skills'), 'packaged-only')

    // Bound workspace: same group layout the bundle uses, so `resolveBundledSkillDirs` sees it.
    const workspace = tempDir('installed-workspace')
    const projectLeaf = join(workspace, 'presets', 'skills', 'ms', 'engineering')
    writeSkill(projectLeaf, 'shared-probe', { description: 'project copy' })
    writeSkill(projectLeaf, 'project-only')

    // The user's own state outranks both.
    const state = tempDir('installed-state')
    writeSkill(join(state, 'skills'), 'shared-probe', { description: 'user copy' })
    const agentsHome = join(resources, 'agents')
    mkdirSync(join(agentsHome, 'skills'), { recursive: true })

    const store = new AgentRunStore(join(state, 'runs.sqlite'))
    cleanupStore(store)
    store.addWorkspace(workspace)
    expect(store.listWorkspaces()[0]?.path).toBe(workspace)
    expect(selectProjectRoot({ boundWorkspace: store.listWorkspaces()[0]?.path })).toBe(workspace)
    expect(resolveProjectSkillDirs(workspace)).toEqual([projectLeaf])

    const workbench = createDesktopWorkbench({
      stateDir: state,
      runStore: store,
      repoRoot: () => selectProjectRoot({ boundWorkspace: store.listWorkspaces()[0]?.path }),
      agentsHome,
      resourceRootEnv: { [RESOURCE_ROOT_ENV]: resources },
    })
    const page = workbench.listSkillCatalog({ limit: 200 })
    const byName = new Map(page.items.map((entry) => [entry.name, entry]))

    expect(byName.get('shared-probe')?.tier).toBe('user')
    expect(byName.get('shared-probe')?.description).toBe('user copy')
    expect(byName.get('project-only')?.tier).toBe('project')
    expect(byName.get('project-only')?.source).toBe(projectLeaf)
    expect(byName.get('packaged-only')?.tier).toBe('bundled')

    // `sources` names the project layer and the shipped layer as separate roots.
    expect(page.sources.filter((source) => source.tier === 'project')).toEqual([
      { tier: 'project', path: projectLeaf, exists: true, skillCount: 2 },
    ])
    expect(page.sources).toContainEqual({
      tier: 'bundled',
      path: join(resources, 'presets', 'skills', 'egm', 'skills'),
      exists: true,
      skillCount: 1,
    })

    // One conflict per shadowed tier, each naming the winner and the losers.
    expect(
      page.diagnostics
        .filter((entry) => entry.code === 'source-conflict' && entry.name === 'shared-probe')
        .map((entry) => [entry.chosenSource, entry.shadowedSources]),
    ).toEqual([
      [join(state, 'skills'), [projectLeaf]],
      [join(state, 'skills'), [packagedLeaf]],
    ])
    expect(page.diagnostics.some((entry) => entry.code === 'missing-root')).toBe(false)
  })

  it('omits the tier for a plain workspace and keeps an explicit absent root diagnosable', () => {
    const plain = tempDir('plain-workspace')
    expect(selectProjectRoot({ boundWorkspace: plain })).toBeUndefined()

    const named = join(tempDir('explicit-root'), 'no-such-project')
    expect(selectProjectRoot({ explicit: named, boundWorkspace: plain })).toBe(named)
  })
})

