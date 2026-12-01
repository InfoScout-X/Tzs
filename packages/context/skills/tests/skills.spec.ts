import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { TzsError } from '@tzs/error'
import { afterEach, describe, expect, it } from 'vitest'
import {
  GOLDFISH_ISOLATION_VIOLATED,
  GoldfishIsolationError,
  SKILL_FRONTMATTER_INVALID,
  SkillFrontmatterError,
  SkillRegistry,
  assertGoldfishIsolation,
  isGoldfishIsolated,
  lintSkillDirectory,
  parseSkillFrontmatter,
} from '../src/index.ts'

const REPO_ROOT = resolve(fileURLToPath(new URL('../../../..', import.meta.url)))
const PRESETS_SKILLS_DIR = join(REPO_ROOT, 'presets', 'skills')

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

describe('parseSkillFrontmatter', () => {
  it('parses valid YAML frontmatter, optional metadata, and markdown body', () => {
    const markdown = [
      '\uFEFF---',
      'name: red-green-tdd',
      'license: MIT',
      'disable-model-invocation: true',
      'description: >-',
      '  Test-driven workflow triggered by "red-green-refactor".',
      '---',
      '',
      '# Red-Green TDD',
      '',
      'Write a failing test first.',
    ].join('\n')

    const parsed = parseSkillFrontmatter(markdown)
    expect(parsed.frontmatter.name).toBe('red-green-tdd')
    expect(parsed.frontmatter.description).toBe(
      'Test-driven workflow triggered by "red-green-refactor".',
    )
    expect(parsed.frontmatter.license).toBe('MIT')
    expect(parsed.frontmatter.disableModelInvocation).toBe(true)
    expect(parsed.body).toContain('# Red-Green TDD')
  })

  it('rejects missing frontmatter, malformed YAML, invalid names, missing description, and empty body', () => {
    expect(() => parseSkillFrontmatter('# No frontmatter here')).toThrow(SkillFrontmatterError)

    try {
      parseSkillFrontmatter('# No frontmatter here')
    } catch (err: unknown) {
      expect(err).toBeInstanceOf(TzsError)
      expect(err).toBeInstanceOf(SkillFrontmatterError)
      if (err instanceof SkillFrontmatterError) {
        expect(err.code).toBe(SKILL_FRONTMATTER_INVALID)
      }
    }

    expect(() =>
      parseSkillFrontmatter('---\nname: bad: yaml: [unclosed\ndescription: oops\n---\nBody'),
    ).toThrow(/Invalid YAML frontmatter/i)

    expect(() =>
      parseSkillFrontmatter('---\nname: NotKebabCase\ndescription: Valid description\n---\nBody'),
    ).toThrow(/kebab-case/i)

    expect(() =>
      parseSkillFrontmatter('---\nname: snake_case\ndescription: Valid description\n---\nBody'),
    ).toThrow(/kebab-case/i)

    expect(() =>
      parseSkillFrontmatter('---\nname: valid-name\ndescription: "   "\n---\nBody'),
    ).toThrow(/description/i)

    expect(() =>
      parseSkillFrontmatter('---\nname: valid-name\ndescription: Valid description\n---\n   \n'),
    ).toThrow(/non-empty markdown body/i)
  })
})

describe('lintSkillDirectory', () => {
  it('passes with ok: true and 0 errors across the entire seeded presets/skills directory', () => {
    const result = lintSkillDirectory(PRESETS_SKILLS_DIR)
    expect(result.errors).toEqual([])
    expect(result.ok).toBe(true)
    expect(result.skillCount).toBe(44)
  })

  it('detects missing frontmatter, invalid names, missing description, empty body, and duplicate names', () => {
    const root = makeTempDir('tzs-skills-lint-')

    const writeSkill = (relDir: string, content: string): void => {
      const dir = join(root, relDir)
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'SKILL.md'), content, 'utf8')
    }

    writeSkill('valid-a', '---\nname: alpha-skill\ndescription: First valid skill.\n---\n# Alpha')
    writeSkill('dup-a', '---\nname: alpha-skill\ndescription: Duplicate skill name.\n---\n# Dup')
    writeSkill('no-fm', '# Missing Frontmatter')
    writeSkill('bad-yaml', '---\nname: [unclosed\n---\n# Broken')
    writeSkill('bad-fields', '---\nname: Bad_Name\ndescription: ""\n---\n   ')

    const result = lintSkillDirectory(root)
    expect(result.ok).toBe(false)
    expect(result.skillCount).toBe(5)

    const codes = result.errors.map(err => err.code)
    expect(codes).toContain('duplicate-name')
    expect(codes).toContain('missing-frontmatter')
    expect(codes).toContain('invalid-yaml')
    expect(codes).toContain('invalid-name')
    expect(codes).toContain('missing-description')
    expect(codes).toContain('empty-body')
  })

  it('reports a read-error when the target directory does not exist', () => {
    const missing = join(tmpdir(), 'tzs-skills-nonexistent-root-999999')
    const result = lintSkillDirectory(missing)
    expect(result.ok).toBe(false)
    expect(result.skillCount).toBe(0)
    expect(result.errors).toHaveLength(1)
    expect(result.errors[0]?.code).toBe('read-error')
  })
})

describe('SkillRegistry', () => {
  it('discovers all seeded MS general skills, EGM skills/personas/standards, and CP thermos personas/skills', () => {
    const registry = new SkillRegistry()
    const summary = registry.discover(PRESETS_SKILLS_DIR)

    // 25 MS + 8 EGM + 3 Thermos + 4 CP + 1 ponytail 主技能 + 3 ponytail 子命令 = 44 skills；13 personas；5 EGM doc standards。
    expect(summary).toEqual({
      skills: 44,
      personas: 13,
      standards: 5,
    })

    // Confirm MS excluded skills per feasibility-study/17 §3 are NOT present.
    expect(registry.getSkill('ask-matt')).toBeUndefined()
    expect(registry.getSkill('setup-matt-pocock-skills')).toBeUndefined()

    // Verify all 18 MS engineering + 7 MS productivity skills are present.
    const expectedMsSkills = [
      'code-review',
      'codebase-design',
      'diagnosing-bugs',
      'domain-modeling',
      'grill-with-docs',
      'implement',
      'implement-spec',
      'improve-codebase-architecture',
      'pr',
      'prototype',
      'research',
      'retro',
      'tdd',
      'to-spec',
      'to-tickets',
      'triage',
      'wayfinder',
      'wizard',
      'grill-me',
      'grilling',
      'handoff',
      'teach',
      'to-questionnaire',
      'wait-what',
      'writing-for-agents',
    ]
    for (const name of expectedMsSkills) {
      expect(registry.getSkill(name), `expected MS skill "${name}"`).toBeDefined()
    }

    // Verify all 8 EGM skills.
    const expectedEgmSkills = [
      'egm-bootstrap',
      'egm-brainstorm',
      'egm-draft',
      'egm-drift-report',
      'egm-lite',
      'egm-resolve',
      'egm-review',
      'egm-review-loop',
    ]
    for (const name of expectedEgmSkills) {
      expect(registry.getSkill(name), `expected EGM skill "${name}"`).toBeDefined()
    }

    // Verify all 10 EGM personas.
    const expectedEgmPersonas = [
      'egm-bootstrap-orchestrator',
      'egm-codebase-details',
      'egm-comprehension',
      'egm-design',
      'egm-implementation-readiness',
      'egm-inventive-catalyst',
      'egm-structural',
      'egm-style',
      'egm-synthesizer',
      'egm-zoom-out',
    ]
    for (const name of expectedEgmPersonas) {
      expect(registry.getPersona(name), `expected EGM persona "${name}"`).toBeDefined()
    }

    // Verify all 5 EGM document standards.
    const expectedStandards = [
      'feature-spec-standard',
      'heilmeier-standard',
      'implementation-readiness-standard',
      're-implementation-standard',
      'zoom-out-standard',
    ]
    for (const name of expectedStandards) {
      const standard = registry.getStandard(name)
      expect(standard, `expected document standard "${name}"`).toBeDefined()
      expect(standard?.content.length).toBeGreaterThan(0)
    }

    // Verify CP thermos skills and both review personas.
    expect(registry.getSkill('thermos')).toBeDefined()
    expect(registry.getSkill('thermo-nuclear-review')).toBeDefined()
    expect(registry.getSkill('thermo-nuclear-code-quality-review')).toBeDefined()
    expect(registry.getPersona('thermo-nuclear-review-subagent')).toBeDefined()
    expect(registry.getPersona('thermo-nuclear-code-quality-review-subagent')).toBeDefined()

    // Verify CP advisor & ralph-loop skills and advisor-subagent persona.
    expect(registry.getSkill('advisor')).toBeDefined()
    expect(registry.getSkill('ralph-loop')).toBeDefined()
    expect(registry.getSkill('cancel-ralph')).toBeDefined()
    expect(registry.getSkill('ralph-loop-help')).toBeDefined()
    expect(registry.getPersona('advisor-subagent')).toBeDefined()

    // Verify upstream LICENSE attributions are preserved.
    expect(readFileSync(join(PRESETS_SKILLS_DIR, 'ms', 'LICENSE'), 'utf8')).toContain('Matt Pocock')
    expect(readFileSync(join(PRESETS_SKILLS_DIR, 'egm', 'LICENSE'), 'utf8')).toContain('Apache License')
    expect(readFileSync(join(PRESETS_SKILLS_DIR, 'thermos', 'LICENSE'), 'utf8')).toContain('MIT License')
    expect(existsSync(join(PRESETS_SKILLS_DIR, 'cp', 'LICENSE'))).toBe(true)
    expect(existsSync(join(PRESETS_SKILLS_DIR, 'egm', 'resources', 'execution_instructions.md'))).toBe(true)

    expect(registry.listSkills()).toHaveLength(44)
    expect(registry.listPersonas()).toHaveLength(13)
    expect(registry.listStandards()).toHaveLength(5)
  })

  it('matches "red-green-refactor" to tdd and "goldfish" to egm-review', () => {
    const registry = new SkillRegistry()
    registry.discover(PRESETS_SKILLS_DIR)

    const tddMatches = registry.matchSkills('red-green-refactor')
    expect(tddMatches.length).toBeGreaterThan(0)
    expect(tddMatches[0]?.name).toBe('tdd')

    const goldfishMatches = registry.matchSkills('goldfish')
    expect(goldfishMatches.length).toBeGreaterThan(0)
    expect(goldfishMatches[0]?.name).toBe('egm-review')
    expect(goldfishMatches.map(skill => skill.name)).toContain('egm-review')

    const limited = registry.matchSkills('goldfish', 2)
    expect(limited).toHaveLength(2)
    expect(registry.matchSkills('   ')).toEqual([])
    expect(registry.matchSkills('goldfish', 0)).toEqual([])
  })

  it('supports discovering across multiple roots and clearing state', () => {
    const registry = new SkillRegistry()
    registry.discover([
      join(PRESETS_SKILLS_DIR, 'ms'),
      join(PRESETS_SKILLS_DIR, 'thermos'),
    ])
    expect(registry.listSkills()).toHaveLength(28)
    expect(registry.listPersonas()).toHaveLength(2)
    expect(registry.listStandards()).toHaveLength(0)

    registry.clear()
    expect(registry.listSkills()).toEqual([])
    expect(registry.listPersonas()).toEqual([])
    expect(registry.listStandards()).toEqual([])
  })
})

describe('assertGoldfishIsolation', () => {
  it('accepts an isolated, zero-history, strictly read-only subagent review context', () => {
    const validContext = {
      isolatedSubagent: true,
      priorConversationTurns: 0,
      readOnly: true,
      persona: 'egm-design',
    } as const

    expect(isGoldfishIsolated(validContext)).toBe(true)
    expect(() => assertGoldfishIsolation(validContext)).not.toThrow()
  })

  it('rejects same-context reviews without subagent isolation', () => {
    const context = {
      isolatedSubagent: false,
      priorConversationTurns: 0,
      readOnly: true,
      persona: 'egm-design',
    } as const

    expect(isGoldfishIsolated(context)).toBe(false)
    let caught: unknown
    try {
      assertGoldfishIsolation(context)
    } catch (err: unknown) {
      caught = err
    }

    expect(caught).toBeInstanceOf(TzsError)
    expect(caught).toBeInstanceOf(GoldfishIsolationError)
    if (caught instanceof GoldfishIsolationError) {
      expect(caught.code).toBe(GOLDFISH_ISOLATION_VIOLATED)
      expect(caught.violations).toEqual(['not-isolated-subagent'])
      expect(caught.message).toContain('Same-context review is not an isolated Goldfish review')
      expect(caught.message).toContain('egm-design')
    }
  })

  it('rejects reviews with non-zero prior conversation history or write access', () => {
    const withHistory = {
      isolatedSubagent: true,
      priorConversationTurns: 3,
      readOnly: true,
    } as const

    expect(isGoldfishIsolated(withHistory)).toBe(false)
    try {
      assertGoldfishIsolation(withHistory)
      expect.unreachable('Expected GoldfishIsolationError')
    } catch (err: unknown) {
      expect(err).toBeInstanceOf(GoldfishIsolationError)
      if (err instanceof GoldfishIsolationError) {
        expect(err.code).toBe('goldfish-isolation-violated')
        expect(err.violations).toEqual(['non-zero-prior-history'])
        expect(err.message).toContain('Same-context review is not an isolated Goldfish review')
      }
    }

    const writable = {
      isolatedSubagent: true,
      priorConversationTurns: 0,
      readOnly: false,
    } as const

    expect(isGoldfishIsolated(writable)).toBe(false)
    try {
      assertGoldfishIsolation(writable)
      expect.unreachable('Expected GoldfishIsolationError')
    } catch (err: unknown) {
      expect(err).toBeInstanceOf(GoldfishIsolationError)
      if (err instanceof GoldfishIsolationError) {
        expect(err.code).toBe('goldfish-isolation-violated')
        expect(err.violations).toEqual(['not-read-only'])
      }
    }

    const allViolated = {
      isolatedSubagent: false,
      priorConversationTurns: -1,
      readOnly: false,
    } as const

    try {
      assertGoldfishIsolation(allViolated)
      expect.unreachable('Expected GoldfishIsolationError')
    } catch (err: unknown) {
      expect(err).toBeInstanceOf(GoldfishIsolationError)
      if (err instanceof GoldfishIsolationError) {
        expect(err.violations).toEqual([
          'not-isolated-subagent',
          'non-zero-prior-history',
          'not-read-only',
        ])
      }
    }
  })
})
