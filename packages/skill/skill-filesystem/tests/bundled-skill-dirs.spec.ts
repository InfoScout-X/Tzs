/**
 * 复用形态: F4 | 来源: packages/agent/agent-loop/tests/s6-subagent-team-skills-mcp.spec.ts:522
 *
 * T03 / §8.2: bundled preset roots mounted through `bundledSkillDirs` rank below
 * every user root, and `disable-model-invocation` skills stay manual-only in the
 * catalog the model sees.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@tzs/cordis'
import { isModelInvocable, isUserInvocable, SkillService } from '@tzs/skills'
import * as SkillFilesystem from '../src/index.ts'

const cleanups: Array<() => Promise<void> | void> = []

function tempDir(label: string): string {
  const dir = mkdtempSync(join(tmpdir(), `tzs-s35-fs-${label}-`))
  cleanups.push(() => { rmSync(dir, { recursive: true, force: true }) })
  return dir
}

function writeSkill(dir: string, name: string, description: string, manualOnly = false): void {
  const root = join(dir, name)
  mkdirSync(root, { recursive: true })
  writeFileSync(join(root, 'SKILL.md'), [
    '---',
    `name: ${name}`,
    `description: ${description}`,
    ...(manualOnly ? ['disable-model-invocation: true'] : []),
    '---',
    '',
    `# ${name}`,
    '',
  ].join('\n'))
}

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.()
})

describe('§8.2 bundled preset roots rank below user state', () => {
  it('keeps the user copy of a same-name skill and exposes manual-only policy', async () => {
    const stateHome = tempDir('user')
    const bundledRoot = tempDir('bundled')
    writeSkill(join(stateHome, 'skills'), 'review', 'user review')
    writeSkill(join(bundledRoot, 'egm', 'skills'), 'review', 'bundled review')
    writeSkill(join(bundledRoot, 'egm', 'skills'), 'egm-review', 'escalation review', true)

    const ctx = new Context()
    cleanups.push(() => { ctx.fiber.dispose() })
    await ctx.plugin(SkillService)
    await ctx.plugin(SkillFilesystem, {
      tzsHome: stateHome,
      agentsHome: join(stateHome, 'agents'),
      bundledSkillDirs: [join(bundledRoot, 'egm', 'skills')],
      watch: false,
    })

    const list = await ctx.skills.list({})
    const review = list.find((skill) => skill.name === 'review')
    expect(review?.description).toBe('user review')
    expect(review?.source).toBe('user-tzs')

    const manual = list.find((skill) => skill.name === 'egm-review')
    expect(manual).toBeDefined()
    expect(isModelInvocable(manual!)).toBe(false)
    expect(isUserInvocable(manual!)).toBe(true)

    // The model-facing catalog is exactly the model-invocable filter; the bundled
    // skill must not appear there while staying loadable by an explicit `/name`.
    const modelFacing = list.filter(isModelInvocable).map((skill) => skill.name)
    expect(modelFacing).toContain('review')
    expect(modelFacing).not.toContain('egm-review')
  })

  it('still mounts presets when no user root exists', async () => {
    const stateHome = tempDir('empty-user')
    const bundledRoot = tempDir('bundled-only')
    writeSkill(bundledRoot, 'tdd', 'bundled tdd')

    const ctx = new Context()
    cleanups.push(() => { ctx.fiber.dispose() })
    await ctx.plugin(SkillService)
    await ctx.plugin(SkillFilesystem, {
      tzsHome: stateHome,
      agentsHome: join(stateHome, 'agents'),
      bundledSkillDirs: [bundledRoot],
      watch: false,
    })

    const list = await ctx.skills.list({})
    expect(list.map((skill) => skill.name)).toContain('tdd')
    expect(list.find((skill) => skill.name === 'tdd')?.source).toBe('bundled')
  })
})
