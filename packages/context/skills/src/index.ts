/**
 * Public API for `@tzs/skills`: YAML frontmatter parsing, skill directory linting,
 * skill/persona/standard discovery registry, Goldfish review isolation guard,
 * and Cordis `ctx.skills` service provider registry.
 * @module @tzs/skills
 */

export {
  KEBAB_CASE_NAME_PATTERN,
  SKILL_FRONTMATTER_INVALID,
  SkillFrontmatterError,
  extractFrontmatterBlock,
  isKebabCaseName,
  parseSkillFrontmatter,
  stripUtf8Bom,
  type ParsedSkillDocument,
  type SkillFrontmatter,
} from './frontmatter.ts'

export {
  lintSkillDirectory,
  type SkillLintError,
  type SkillLintIssueCode,
  type SkillLintResult,
} from './lint.ts'

export {
  SkillRegistry,
  type DiscoverySummary,
  type PersonaEntry,
  type SkillEntry,
  type StandardEntry,
} from './registry.ts'

export {
  GOLDFISH_ISOLATION_VIOLATED,
  GoldfishIsolationError,
  assertGoldfishIsolation,
  isGoldfishIsolated,
  type GoldfishIsolationViolation,
  type GoldfishReviewContext,
} from './goldfish.ts'

export {
  SKILL_ERROR_CODES,
  SkillError,
  type SkillErrorCode,
} from './skill-error.ts'

export {
  BUNDLED_SKILL_RANK,
  isSkillName,
  isModelInvocable,
  isUserInvocable,
  renderSkillContent,
  escapeText,
  SkillRegistry as SkillService,
  default,
  type SkillSource,
  type SkillResourceBase,
  type SkillInvocationPolicy,
  type SkillSummary,
  type SkillCandidate,
  type SkillDefinition,
  type SkillRegistration,
  type SkillLookupOptions,
  type SkillViewOptions,
  type SkillInvocationSource,
  type SkillCatalogSnapshot,
  type SkillProviderObservation,
  type SkillProvider,
  type SkillProviderControl,
  type Config,
} from './service.ts'
