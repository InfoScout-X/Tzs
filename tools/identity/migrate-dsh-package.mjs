/**
 * Reusable DSH -> Tzs package migrator for Slices S2-S10.
 *
 * Usage:
 *   node tools/identity/migrate-dsh-package.mjs <srcRelInDsh> <dstRelInTzs> [--with-tests] [--host-only]
 *   node tools/identity/migrate-dsh-package.mjs --batch-s2
 */

import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, extname, join, posix, resolve } from 'node:path'

const REPO_ROOT = resolve(import.meta.dirname, '..', '..')
const DSH_ROOT = resolve(REPO_ROOT, '..', 'deepseek-harness-master')

/** Map DSH repository-relative package dirs to Tzs repository-relative dirs. */
export const DSH_DIR_TO_TZS_DIR = {
  'vendor/cosmokit': 'vendor/cosmokit',
  'vendor/schemastery': 'vendor/schemastery',
  'vendor/cordis': 'vendor/cordis',
  'vendor/loader': 'vendor/loader',
  'vendor/include': 'vendor/include',
  'vendor/group': 'vendor/group',
  'vendor/timer': 'vendor/timer',
  'vendor/hmr': 'vendor/hmr',
  'vendor/logger-console': 'vendor/logger-console',
  'native/system/packages/entry': 'native/system/packages/entry',
  'native/system/packages/darwin-arm64': 'native/system/packages/darwin-arm64',
  'native/system/packages/darwin-x64': 'native/system/packages/darwin-x64',
  'native/system/packages/linux-arm64': 'native/system/packages/linux-arm64',
  'native/system/packages/linux-x64': 'native/system/packages/linux-x64',
  'packages/util/brand': 'packages/util/brand',
  'packages/util/values': 'packages/util/values',
  'packages/util/code-language': 'packages/util/code-language',
  'packages/util/file-drag': 'packages/util/file-drag',
  'packages/util/workspace-path': 'packages/util/workspace-path',
  'packages/util/crypto': 'packages/util/crypto',
  'packages/util/timeout': 'packages/util/timeout',
  'packages/util/output-retention': 'packages/util/output-retention',
  'packages/util/time': 'packages/util/time',
  'packages/util/error': 'packages/platform/error',
  'packages/util/home-paths': 'packages/platform/home-paths',
  'packages/util/package-manifest': 'packages/platform/package-manifest',
  'packages/util/launch-environment': 'packages/platform/launch-environment',
  'packages/util/atomic-write': 'packages/platform/atomic-write',
  'packages/core/scope': 'packages/platform/scope',
  'packages/typert/protocol': 'packages/platform/typert-protocol',
  'packages/attachment/attachment': 'packages/execution/attachment',
  'packages/llm/llm': 'packages/agent/llm',
  'packages/compaction/compaction-image-offload': 'packages/context/compaction-image-offload',
  'packages/storage/storage': 'packages/storage/storage',
  'packages/storage/storage-domain': 'packages/storage/storage-domain',
  'packages/storage/storage-json': 'packages/storage/storage-json',
  'packages/storage/storage-sqlite': 'packages/storage/storage-sqlite',
  'packages/spill/spill': 'packages/spill/spill',
  'packages/spill/spill-local': 'packages/spill/spill-local',
  'packages/core/session': 'packages/session/session',
  'packages/session/session-format': 'packages/session/session-format',
  'packages/session/session-format-v0-to-v1': 'packages/session/session-format-v0-to-v1',
  'packages/session/session-format-v1-to-v2': 'packages/session/session-format-v1-to-v2',
  'packages/session/session-format-v2-to-v3': 'packages/session/session-format-v2-to-v3',
  'packages/session/session-format-v3-to-v4': 'packages/session/session-format-v3-to-v4',
  'packages/session/session-format-catalog': 'packages/session/session-format-catalog',
  'packages/session/session-persistence': 'packages/session/session-persistence',
  'packages/session/session-persistence-jsonl': 'packages/session/session-persistence-jsonl',
  'packages/session/session-persistence-sqlite': 'packages/session/session-persistence-sqlite',
  'packages/session/session-projection': 'packages/session/session-projection',
  'packages/session/session-projection-cache': 'packages/session/session-projection-cache',
  'packages/session/session-stats': 'packages/session/session-stats',
  'packages/session/session-turn-outline': 'packages/session/session-turn-outline',
  'packages/session/session-telemetry': 'packages/session/session-telemetry',
  'packages/session/session-title': 'packages/session/session-title',
  'packages/session/session-title-llm': 'packages/session/session-title-llm',
  'packages/session/session-title-first-prompt-llm': 'packages/session/session-title-first-prompt-llm',
  'packages/session/session-checkpoint-policy': 'packages/session/session-checkpoint-policy',
  'packages/session/message-quotes': 'packages/session/message-quotes',
  'packages/session/working-directory': 'packages/session/working-directory',
  'packages/session-query/session-query': 'packages/session-query/session-query',
  'packages/session-query/session-query-sqlite': 'packages/session-query/session-query-sqlite',
  // S3 Boot, Settings, Workspace, FS, Sandbox, PTC, Interaction & Agent Core
  'packages/boot/cmdline': 'packages/platform/cmdline',
  'packages/boot/hmr': 'packages/platform/hmr',
  'packages/boot/config-editor': 'packages/platform/config-editor',
  'packages/boot/app-boot': 'packages/platform/app-boot',
  'packages/settings/settings': 'packages/platform/settings',
  'packages/workspace/workspace': 'packages/platform/workspace',
  'packages/fs/fs-patch': 'packages/fs/fs-patch',
  'packages/fs/fs': 'packages/fs/fs',
  'packages/sandbox/sandbox': 'packages/sandbox/sandbox',
  'packages/sandbox/sandbox-policy': 'packages/sandbox/sandbox-policy',
  'packages/ptc-runtime/ptc-runtime': 'packages/execution/ptc-runtime',
  'packages/interaction/commands': 'packages/interaction/commands',
  'packages/interaction/user-approval': 'packages/interaction/user-approval',
  'packages/core/system-prompt': 'packages/agent/system-prompt',
  'packages/core/agent': 'packages/agent/agent',
  'packages/core/agent-default-model': 'packages/agent/agent-default-model',
  'packages/core/tools': 'packages/agent/tools',
  'packages/core/tool-executor-native': 'packages/agent/tool-executor-native',
  'packages/core/tool-executor-ptc': 'packages/agent/tool-executor-ptc',
  'packages/core/agent-tool-presentation': 'packages/agent/agent-tool-presentation',
  'packages/core/agent-loop': 'packages/agent/agent-loop',
  'packages/llm/llm-retry': 'packages/agent/llm-retry',
  'packages/llm/token-meter': 'packages/agent/token-meter',
  'packages/compaction/compaction': 'packages/context/compaction',
  'packages/compaction/compaction-tool-result-pruner': 'packages/context/compaction-tool-result-pruner',
  'packages/compaction/compaction-basic': 'packages/context/compaction-basic',
  'packages/compaction/command-compact': 'packages/context/command-compact',
  // S4 Utils, Context, Guards, Spill Policy, Attachment Local
  'packages/util/chunked-list': 'packages/util/chunked-list',
  'packages/util/deque': 'packages/util/deque',
  'packages/util/lazy-require': 'packages/util/lazy-require',
  'packages/util/native-command': 'packages/util/native-command',
  'packages/util/ripgrep': 'packages/util/ripgrep',
  'packages/util/http-proxy': 'packages/util/http-proxy',
  'packages/context/time-context': 'packages/context/time-context',
  'packages/context/agent-instructions': 'packages/context/agent-instructions',
  'packages/context/file-reference': 'packages/context/file-reference',
  'packages/context/file-reference-local': 'packages/context/file-reference-local',
  'packages/guard/repeat-tool-reminder': 'packages/guard/repeat-tool-reminder',
  'packages/guard/timeout-policy': 'packages/guard/tool-call-timeout-policy',
  'packages/spill/spill-policy': 'packages/spill/spill-policy',
  'packages/attachment/attachment-local': 'packages/execution/attachment-local',
  // S4 Subprocess, Terminal (PTY), Shell
  'packages/subprocess/subprocess': 'packages/subprocess/subprocess',
  'packages/subprocess/win32-process': 'packages/subprocess/win32-process',
  'packages/subprocess/subprocess-local': 'packages/subprocess/subprocess-local',
  'packages/terminal/terminal': 'packages/terminal/terminal',
  'packages/terminal/terminal-bash': 'packages/terminal/terminal-bash',
  'packages/shell/shell': 'packages/shell/shell',
  'packages/shell/shell-env': 'packages/shell/shell-env',
  'packages/shell/bash-local': 'packages/shell/bash-local',
  'packages/shell/bash-sandbox': 'packages/shell/bash-sandbox',
  'packages/shell/pwsh-local': 'packages/shell/pwsh-local',
  'packages/shell/pwsh-sandbox': 'packages/shell/pwsh-sandbox',
  'packages/shell/tool-bash': 'packages/shell/tool-bash',
  'packages/shell/tool-bash-persistent': 'packages/shell/tool-bash-persistent',
  'packages/shell/tool-pwsh': 'packages/shell/tool-pwsh',
  'packages/shell/tool-pwsh-persistent': 'packages/shell/tool-pwsh-persistent',
  // S4 FS & PTC Node Runtime
  'packages/fs/fs-local': 'packages/fs/fs-local',
  'packages/fs/fs-observation-policy': 'packages/fs/fs-observation-policy',
  'packages/fs/fs-sandbox': 'packages/fs/fs-sandbox',
  'packages/fs/tool-fs': 'packages/fs/tool-fs',
  'packages/fs/tool-fs-search': 'packages/fs/tool-fs-search',
  'packages/fs/tool-str-replace-editor': 'packages/fs/tool-str-replace-editor',
  'packages/ptc-runtime/ptc-runtime-node': 'packages/execution/ptc-runtime-node',
  // S4 Jobs & Web
  'packages/jobs/jobs': 'packages/jobs/jobs',
  'packages/jobs/jobs-local': 'packages/jobs/jobs-local',
  'packages/jobs/tool-jobs': 'packages/jobs/tool-jobs',
  'packages/web/web': 'packages/web/web',
  'packages/web/web-fetch-http': 'packages/web/web-fetch-http',
  'packages/web/tool-web': 'packages/web/tool-web',
  // S4 Plan, Todo, Goal, Schedule, Deliverables & Required Seams
  'packages/interaction/user-questions': 'packages/interaction/user-questions',
  'packages/subagent/subagent': 'packages/subagent/subagent',
  'packages/plan/plan-mode': 'packages/plan/plan-mode',
  'packages/todo/tool-todo': 'packages/todo/tool-todo',
  'packages/goal/goal': 'packages/goal/goal',
  'packages/goal/goal-round-driver': 'packages/goal/goal-round-driver',
  'packages/goal/command-goal': 'packages/goal/command-goal',
  'packages/goal/tool-goal': 'packages/goal/tool-goal',
  'packages/schedule/schedule': 'packages/schedule/schedule',
  'packages/schedule/tool-schedule': 'packages/schedule/tool-schedule',
  'packages/deliverables/deliverable-file-references': 'packages/deliverables/deliverable-file-references',
  'packages/deliverables/tool-present': 'packages/deliverables/tool-present',
  'packages/deliverables/workspace-changes': 'packages/deliverables/workspace-changes',
  // S5
  'packages/sandbox/sandbox-windows-acl': 'packages/sandbox/sandbox-windows-acl',
  'packages/sandbox/sandbox-local': 'packages/sandbox/sandbox-local',
  'packages/interaction/permission-presets': 'packages/interaction/permission-presets',
  'packages/interaction/tool-ask-user': 'packages/interaction/tool-ask-user',
  'packages/credentials/credentials': 'packages/credentials/credentials',
  'packages/credentials/authorization': 'packages/credentials/authorization',
  'packages/credentials/credentials-local': 'packages/credentials/credentials-local',
  // S6 Host Webserver, Agent Presets, Subagents, Agent Team, Skills & MCP
  'packages/skill/skill': 'packages/context/skills',
  'packages/host/webserver': 'packages/host/webserver',
  'packages/preset/agent-preset-registry': 'packages/preset/agent-preset-registry',
  'packages/preset/agent-preset': 'packages/preset/agent-preset',
  'packages/subagent/subagent-spawn-in-process': 'packages/subagent/subagent-spawn-in-process',
  'packages/subagent/subagent-fork-in-process': 'packages/subagent/subagent-fork-in-process',
  'packages/subagent/tool-subagent': 'packages/subagent/tool-subagent',
  'packages/subagent/tool-subagent-control': 'packages/subagent/tool-subagent-control',
  'packages/team/agent-team': 'packages/team/agent-team',
  'packages/team/tool-agent-team': 'packages/team/tool-agent-team',
  'packages/skill/skill-filesystem': 'packages/skill/skill-filesystem',
  'packages/skill/tool-skill': 'packages/skill/tool-skill',
  'packages/skill/tool-workspace-dependencies': 'packages/skill/tool-workspace-dependencies',
  'packages/mcp/mcp-resources': 'packages/mcp/mcp-resources',
  'packages/mcp/mcp-client': 'packages/mcp/mcp-client',
  'packages/mcp/mcp-manager': 'packages/mcp/mcp-manager',
  // S7 Browser-Use & LSP
  'packages/browser-use/browser-use': 'packages/browser-use/browser-use',
  'packages/experimental/browser-use-runtime': 'packages/experimental/browser-use-runtime',
  'packages/experimental/browser-use-playwright-mcp': 'packages/experimental/browser-use-playwright-mcp',
  'packages/experimental/browser-use-chrome-devtools-mcp': 'packages/experimental/browser-use-chrome-devtools-mcp',
  'packages/lsp/lsp': 'packages/lsp/lsp',
  'packages/lsp/lsp-stdio': 'packages/lsp/lsp-stdio',
  'packages/lsp/tool-lsp': 'packages/lsp/tool-lsp',
}

const EXACT_PACKAGE_RENAMES = new Map([
  ['@deepseek-ai/cordis', '@tzs/cordis'],
  ['@deepseek-ai/cosmokit', '@tzs/cosmokit'],
  ['@deepseek-ai/schemastery', '@tzs/schemastery'],
  ['@deepseek-ai/node-addon-system', '@tzs/node-addon-system'],
  ['@deepseek-ai/node-addon-system-workspace', '@tzs/node-addon-system-workspace'],
  ['@deepseek-ai/dsh-brand', '@tzs/brand'],
  ['@deepseek-ai/dsh-skill', '@tzs/skills'],
  ['@deepseek-ai/dsh-plugin-manager', '@tzs/compat'],
])

export function mapDshPackageName(name) {
  if (EXACT_PACKAGE_RENAMES.has(name)) return EXACT_PACKAGE_RENAMES.get(name)
  if (name.startsWith('@deepseek-ai/cordis-plugin-')) {
    return `@tzs/cordis-plugin-${name.slice('@deepseek-ai/cordis-plugin-'.length)}`
  }
  if (name.startsWith('@deepseek-ai/node-addon-system-')) {
    return `@tzs/node-addon-system-${name.slice('@deepseek-ai/node-addon-system-'.length)}`
  }
  if (name.startsWith('@deepseek-ai/dsh-')) {
    return `@tzs/${name.slice('@deepseek-ai/dsh-'.length)}`
  }
  return name
}

export function transformSourceText(text) {
  let next = text
    .replace(/@deepseek-ai\/(cordis-plugin-[a-z0-9-]+|node-addon-system-[a-z0-9-]+|node-addon-system|cordis|cosmokit|schemastery|dsh-[a-z0-9-]+)/g,
      match => mapDshPackageName(match))
    .replace(/DeepSeek\s+Harness/gi, 'Tzs')
    .replace(/\bHarnessError\b/g, 'TzsError')
    .replace(/\bisHarnessError\b/g, 'isTzsError')
    .replace(/Symbol\('dsh\.scope'\)/g, "Symbol('tzs.scope')")
    .replace(/'dsh-scope:/g, "'tzs-scope:")
    .replace(/dsh-typert-protocol/g, 'tzs-typert-protocol')
    .replace(/@module\s+dsh-([a-z0-9-]+)/g, '@module @tzs/$1')
    .replace(/0x44534851/g, '0x545A5351')
    .replace(/\bresolveDshHome\b/g, 'resolveTzsHome')
    .replace(/\bdshHomeDisplay\b/g, 'tzsHomeDisplay')
    .replace(/\bDEFAULT_DSH_HOME_DISPLAY\b/g, 'DEFAULT_TZS_HOME_DISPLAY')
    .replace(/\bDSH_HOME_ENV\b/g, 'TZS_HOME_ENV')
    .replace(/\bdshCachePath\b/g, 'tzsCachePath')
  return next
}

const TEXT_EXTS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.mjs', '.cjs', '.json', '.md', '.txt', '.yaml', '.yml', '.c', '.h'])

function copyTransformedTree(srcDir, dstDir, options = {}) {
  mkdirSync(dstDir, { recursive: true })
  for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'lib') continue
    if (options.hostOnly && (entry.name === 'client' || entry.name === 'client.ts')) continue
    const sPath = join(srcDir, entry.name)
    const dPath = join(dstDir, entry.name)
    if (entry.isDirectory()) {
      copyTransformedTree(sPath, dPath, options)
    } else if (TEXT_EXTS.has(extname(entry.name)) || /^LICENSE/i.test(entry.name)) {
      const content = readFileSync(sPath, 'utf8')
      writeFileSync(dPath, transformSourceText(content), 'utf8')
    } else {
      cpSync(sPath, dPath)
    }
  }
}

function rewriteDepMap(deps, stripTestOnly = false, stripNames = new Set()) {
  if (!deps || typeof deps !== 'object') return undefined
  const out = {}
  for (const [k, v] of Object.entries(deps)) {
    const mapped = mapDshPackageName(k)
    if (stripTestOnly && stripNames.has(mapped)) continue
    out[mapped] = v === 'workspace:~' ? 'workspace:*' : v
  }
  return Object.keys(out).length > 0 ? out : undefined
}

const TEST_ONLY_DEPS = new Set([
  '@tzs/tool-testkit',
  '@tzs/agent-loop-testkit',
  '@tzs/typert-registry',
  '@tzs/llm-deepseek',
  '@tzs/llm-deepseek-api-key',
  '@tzs/llm-pi-ai',
  '@tzs/llm-mock-server',
  '@tzs/deepseek-auth',
  '@tzs/api-session-controller',
  '@tzs/client-ui-chat',
  '@tzs/client-test-runtime',
  '@tzs/fs-local',
  '@tzs/subprocess-local',
  '@tzs/ptc-runtime-node',
  '@tzs/tool-fs',
  '@tzs/tool-todo',
  '@tzs/attachment-local',
  '@tzs/client-store',
  '@tzs/client-connection',
  '@tzs/plugin-detail',
  '@tzs/client-ui-primitives',
  '@tzs/client-ui-slots',
  '@tzs/client-ui-layout',
  '@tzs/client-ui-commands',
  '@tzs/client-ui-renderer',
  '@tzs/client-ui-message-feedback',
  '@tzs/client-ui-context-menu',
  '@tzs/client-ui-conversation',
  '@tzs/client-locale',
  '@tzs/loader-smoke',
  '@tzs/api-session-controller',
  '@tzs/web-deepseek-api',
  '@modelcontextprotocol/server-everything',
  '@modelcontextprotocol/server-filesystem',
  '@modelcontextprotocol/server',
  '@modelcontextprotocol/node',
])

function stripJsonComments(raw) {
  return raw
    .replace(/^\s*\/\/.*$/gm, '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/,\s*([}\]])/g, '$1')
}

export function migratePackage(srcRel, dstRel, options = {}) {
  const srcDir = resolve(DSH_ROOT, srcRel)
  const dstDir = resolve(REPO_ROOT, dstRel)
  if (!existsSync(srcDir)) throw new Error(`Source not found: ${srcDir}`)
  mkdirSync(dstDir, { recursive: true })

  // 1. Copy src/, locale/, scripts/, LICENSE*
  if (existsSync(join(srcDir, 'src'))) {
    copyTransformedTree(join(srcDir, 'src'), join(dstDir, 'src'), options)
  }
  if (existsSync(join(srcDir, 'locale'))) {
    copyTransformedTree(join(srcDir, 'locale'), join(dstDir, 'locale'), options)
  }
  if (existsSync(join(srcDir, 'scripts'))) {
    copyTransformedTree(join(srcDir, 'scripts'), join(dstDir, 'scripts'), options)
  }
  if (existsSync(join(srcDir, 'assets'))) {
    copyTransformedTree(join(srcDir, 'assets'), join(dstDir, 'assets'), options)
  }
  if (options.withTests && existsSync(join(srcDir, 'tests'))) {
    copyTransformedTree(join(srcDir, 'tests'), join(dstDir, 'tests'), options)
  }
  for (const name of readdirSync(srcDir)) {
    if (/^LICENSE/i.test(name) && statSync(join(srcDir, name)).isFile()) {
      cpSync(join(srcDir, name), join(dstDir, name))
    }
  }

  // 2. Transform package.json
  const pkgPath = join(srcDir, 'package.json')
  if (existsSync(pkgPath)) {
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
    const nextPkg = {
      name: mapDshPackageName(pkg.name),
      description: pkg.description ? transformSourceText(pkg.description) : undefined,
      version: '0.0.0',
      private: true,
      type: pkg.type ?? 'module',
      ...(pkg.main ? { main: pkg.main } : {}),
      ...(pkg.types ? { types: pkg.types } : {}),
      ...(pkg.exports ? { exports: pkg.exports } : {}),
      ...(pkg.files ? { files: pkg.files } : {}),
      license: pkg.license ?? 'MIT',
    }
    if (options.hostOnly && nextPkg.exports && typeof nextPkg.exports === 'object') {
      delete nextPkg.exports['./client']
    }
    const deps = rewriteDepMap(pkg.dependencies, !options.withTests, TEST_ONLY_DEPS)
    const peerDeps = rewriteDepMap(pkg.peerDependencies, !options.withTests, TEST_ONLY_DEPS)
    const devDeps = rewriteDepMap(pkg.devDependencies, true, TEST_ONLY_DEPS)
    const optDeps = rewriteDepMap(pkg.optionalDependencies)
    if (deps) nextPkg.dependencies = deps
    if (peerDeps) nextPkg.peerDependencies = peerDeps
    if (devDeps) nextPkg.devDependencies = devDeps
    if (optDeps) nextPkg.optionalDependencies = optDeps
    if (pkg.scripts) nextPkg.scripts = pkg.scripts
    if (pkg.engines) nextPkg.engines = pkg.engines
    writeFileSync(join(dstDir, 'package.json'), `${JSON.stringify(nextPkg, null, 2)}\n`, 'utf8')
  }

  // 3. Transform tsconfig.json
  const tscPath = join(srcDir, 'tsconfig.json')
  if (existsSync(tscPath)) {
    const tsc = JSON.parse(stripJsonComments(readFileSync(tscPath, 'utf8')))
    const depth = dstRel.split('/').length
    const rootRel = '../'.repeat(depth) + 'tsconfig.base.json'
    tsc.extends = rootRel
    if (Array.isArray(tsc.references)) {
      const nextRefs = []
      for (const ref of tsc.references) {
        const refTargetFromDsh = posix.normalize(posix.join(srcRel.replaceAll('\\', '/'), ref.path))
        const mappedTzsDir = DSH_DIR_TO_TZS_DIR[refTargetFromDsh]
        if (!mappedTzsDir) continue
        if (!options.withTests && !existsSync(resolve(REPO_ROOT, mappedTzsDir)) && !DSH_DIR_TO_TZS_DIR[refTargetFromDsh]) {
          continue
        }
        nextRefs.push({ path: posix.relative(dstRel.replaceAll('\\', '/'), mappedTzsDir) })
      }
      if (nextRefs.length > 0) tsc.references = nextRefs
      else delete tsc.references
    }
    writeFileSync(join(dstDir, 'tsconfig.json'), `${JSON.stringify(tsc, null, 2)}\n`, 'utf8')
  }

  // 4. Copy & transform tsdown.config.ts if present (skip clientBundle under hostOnly)
  const tsdownPath = join(srcDir, 'tsdown.config.ts')
  if (existsSync(tsdownPath)) {
    const rawTsdown = readFileSync(tsdownPath, 'utf8')
    if (options.hostOnly && rawTsdown.includes('tsdown.client.ts')) {
      writeFileSync(
        join(dstDir, 'tsdown.config.ts'),
        `import { defineConfig } from 'tsdown'\n\nexport default defineConfig([\n  {\n    entry: ['lib/types/index.js'],\n    outDir: 'lib',\n    format: ['esm'],\n    platform: 'node',\n    target: 'es2024',\n    fixedExtension: false,\n    dts: false,\n    clean: false,\n  },\n])\n`,
        'utf8',
      )
    } else {
      writeFileSync(join(dstDir, 'tsdown.config.ts'), transformSourceText(rawTsdown), 'utf8')
    }
  }
  console.log(`migrated: ${srcRel} -> ${dstRel}`)
}

if (import.meta.main) {
  const args = process.argv.slice(2)
  if (args.includes('--batch-s2')) {
    const batch = [
      // Leaf utils & core primitives
      ['packages/util/crypto', 'packages/util/crypto'],
      ['packages/util/timeout', 'packages/util/timeout'],
      ['packages/util/output-retention', 'packages/util/output-retention'],
      ['packages/util/time', 'packages/util/time'],
      ['packages/core/scope', 'packages/platform/scope'],
      ['packages/typert/protocol', 'packages/platform/typert-protocol'],
      ['packages/attachment/attachment', 'packages/execution/attachment'],
      // Storage & Spill
      ['packages/storage/storage', 'packages/storage/storage'],
      ['packages/storage/storage-domain', 'packages/storage/storage-domain'],
      ['packages/storage/storage-json', 'packages/storage/storage-json'],
      ['packages/storage/storage-sqlite', 'packages/storage/storage-sqlite'],
      ['packages/spill/spill', 'packages/spill/spill'],
      ['packages/spill/spill-local', 'packages/spill/spill-local'],
      // Session & Session Query
      ['packages/core/session', 'packages/session/session'],
      ['packages/compaction/compaction-image-offload', 'packages/context/compaction-image-offload'],
      ['packages/session/session-format', 'packages/session/session-format'],
      ['packages/session/session-format-v0-to-v1', 'packages/session/session-format-v0-to-v1'],
      ['packages/session/session-format-v1-to-v2', 'packages/session/session-format-v1-to-v2'],
      ['packages/session/session-format-v2-to-v3', 'packages/session/session-format-v2-to-v3'],
      ['packages/session/session-format-v3-to-v4', 'packages/session/session-format-v3-to-v4'],
      ['packages/session/session-format-catalog', 'packages/session/session-format-catalog'],
      ['packages/session/session-persistence', 'packages/session/session-persistence'],
      ['packages/session/session-persistence-jsonl', 'packages/session/session-persistence-jsonl'],
      ['packages/session/session-persistence-sqlite', 'packages/session/session-persistence-sqlite'],
      ['packages/session/session-projection', 'packages/session/session-projection'],
      ['packages/session/session-projection-cache', 'packages/session/session-projection-cache'],
      ['packages/session/session-stats', 'packages/session/session-stats', { hostOnly: true }],
      ['packages/session/session-turn-outline', 'packages/session/session-turn-outline', { hostOnly: true }],
      ['packages/session/session-telemetry', 'packages/session/session-telemetry'],
      ['packages/session/session-title', 'packages/session/session-title'],
      ['packages/session-query/session-query', 'packages/session-query/session-query'],
      ['packages/session-query/session-query-sqlite', 'packages/session-query/session-query-sqlite'],
    ]
    for (const [src, dst, opts] of batch) {
      migratePackage(src, dst, opts)
    }
  } else if (args.includes('--batch-s3')) {
    const batch = [
      // Thin service seams & boot/settings contracts
      ['packages/boot/cmdline', 'packages/platform/cmdline'],
      ['packages/boot/hmr', 'packages/platform/hmr'],
      ['packages/boot/config-editor', 'packages/platform/config-editor'],
      ['packages/settings/settings', 'packages/platform/settings'],
      ['packages/workspace/workspace', 'packages/platform/workspace'],
      ['packages/fs/fs-patch', 'packages/fs/fs-patch'],
      ['packages/fs/fs', 'packages/fs/fs'],
      ['packages/sandbox/sandbox', 'packages/sandbox/sandbox'],
      ['packages/sandbox/sandbox-policy', 'packages/sandbox/sandbox-policy'],
      ['packages/ptc-runtime/ptc-runtime', 'packages/execution/ptc-runtime'],
      ['packages/interaction/commands', 'packages/interaction/commands'],
      ['packages/interaction/user-approval', 'packages/interaction/user-approval'],
      ['packages/session/working-directory', 'packages/session/working-directory'],
      // Agent Core, Prompt, Tools & Executors
      ['packages/core/system-prompt', 'packages/agent/system-prompt'],
      ['packages/core/agent', 'packages/agent/agent'],
      ['packages/core/agent-default-model', 'packages/agent/agent-default-model'],
      ['packages/core/tools', 'packages/agent/tools'],
      ['packages/core/tool-executor-native', 'packages/agent/tool-executor-native'],
      ['packages/core/tool-executor-ptc', 'packages/agent/tool-executor-ptc', { hostOnly: true }],
      ['packages/core/agent-tool-presentation', 'packages/agent/agent-tool-presentation'],
      ['packages/core/agent-loop', 'packages/agent/agent-loop'],
      // Retry, Token Meter, Compaction & Session Extensions
      ['packages/llm/llm-retry', 'packages/agent/llm-retry'],
      ['packages/llm/token-meter', 'packages/agent/token-meter', { hostOnly: true }],
      ['packages/compaction/compaction', 'packages/context/compaction'],
      ['packages/compaction/compaction-tool-result-pruner', 'packages/context/compaction-tool-result-pruner'],
      ['packages/compaction/compaction-image-offload', 'packages/context/compaction-image-offload'],
      ['packages/compaction/compaction-basic', 'packages/context/compaction-basic'],
      ['packages/compaction/command-compact', 'packages/context/command-compact'],
      ['packages/session/session-telemetry', 'packages/session/session-telemetry'],
      ['packages/session/session-title', 'packages/session/session-title'],
      ['packages/session/session-title-llm', 'packages/session/session-title-llm'],
      ['packages/session/session-title-first-prompt-llm', 'packages/session/session-title-first-prompt-llm'],
      ['packages/session/session-checkpoint-policy', 'packages/session/session-checkpoint-policy'],
      ['packages/session/message-quotes', 'packages/session/message-quotes', { hostOnly: true }],
    ]
    for (const [src, dst, opts] of batch) {
      migratePackage(src, dst, opts)
    }
  } else if (args.includes('--batch-s4')) {
    const batch = [
      // S4 Utils, Context, Guards, Spill Policy, Attachment Local
      ['packages/util/chunked-list', 'packages/util/chunked-list'],
      ['packages/util/deque', 'packages/util/deque'],
      ['packages/util/lazy-require', 'packages/util/lazy-require'],
      ['packages/util/native-command', 'packages/util/native-command'],
      ['packages/util/ripgrep', 'packages/util/ripgrep'],
      ['packages/util/http-proxy', 'packages/util/http-proxy'],
      ['packages/context/time-context', 'packages/context/time-context'],
      ['packages/context/agent-instructions', 'packages/context/agent-instructions'],
      ['packages/context/file-reference', 'packages/context/file-reference'],
      ['packages/context/file-reference-local', 'packages/context/file-reference-local'],
      ['packages/guard/repeat-tool-reminder', 'packages/guard/repeat-tool-reminder'],
      ['packages/guard/timeout-policy', 'packages/guard/tool-call-timeout-policy'],
      ['packages/spill/spill-policy', 'packages/spill/spill-policy'],
      ['packages/attachment/attachment-local', 'packages/execution/attachment-local'],
      // S4 Subprocess, Terminal (PTY), Shell
      ['packages/subprocess/subprocess', 'packages/subprocess/subprocess'],
      ['packages/subprocess/win32-process', 'packages/subprocess/win32-process'],
      ['packages/subprocess/subprocess-local', 'packages/subprocess/subprocess-local'],
      ['packages/terminal/terminal', 'packages/terminal/terminal'],
      ['packages/terminal/terminal-bash', 'packages/terminal/terminal-bash'],
      ['packages/shell/shell', 'packages/shell/shell'],
      ['packages/shell/shell-env', 'packages/shell/shell-env'],
      ['packages/shell/bash-local', 'packages/shell/bash-local'],
      ['packages/shell/bash-sandbox', 'packages/shell/bash-sandbox'],
      ['packages/shell/pwsh-local', 'packages/shell/pwsh-local'],
      ['packages/shell/pwsh-sandbox', 'packages/shell/pwsh-sandbox'],
      ['packages/shell/tool-bash', 'packages/shell/tool-bash'],
      ['packages/shell/tool-bash-persistent', 'packages/shell/tool-bash-persistent'],
      ['packages/shell/tool-pwsh', 'packages/shell/tool-pwsh'],
      ['packages/shell/tool-pwsh-persistent', 'packages/shell/tool-pwsh-persistent'],
      // S4 FS & PTC Node Runtime
      ['packages/fs/fs-local', 'packages/fs/fs-local'],
      ['packages/fs/fs-observation-policy', 'packages/fs/fs-observation-policy'],
      ['packages/fs/fs-sandbox', 'packages/fs/fs-sandbox'],
      ['packages/fs/tool-fs', 'packages/fs/tool-fs'],
      ['packages/fs/tool-fs-search', 'packages/fs/tool-fs-search'],
      ['packages/fs/tool-str-replace-editor', 'packages/fs/tool-str-replace-editor'],
      ['packages/ptc-runtime/ptc-runtime-node', 'packages/execution/ptc-runtime-node'],
      // S4 Jobs & Web
      ['packages/jobs/jobs', 'packages/jobs/jobs'],
      ['packages/jobs/jobs-local', 'packages/jobs/jobs-local'],
      ['packages/jobs/tool-jobs', 'packages/jobs/tool-jobs'],
      ['packages/web/web', 'packages/web/web'],
      ['packages/web/web-fetch-http', 'packages/web/web-fetch-http'],
      ['packages/web/tool-web', 'packages/web/tool-web'],
      // S4 Plan, Todo, Goal, Schedule, Deliverables & Required Seams
      ['packages/interaction/user-questions', 'packages/interaction/user-questions', { hostOnly: true }],
      ['packages/subagent/subagent', 'packages/subagent/subagent', { hostOnly: true }],
      ['packages/plan/plan-mode', 'packages/plan/plan-mode', { hostOnly: true }],
      ['packages/todo/tool-todo', 'packages/todo/tool-todo', { hostOnly: true }],
      ['packages/goal/goal', 'packages/goal/goal', { hostOnly: true }],
      ['packages/goal/goal-round-driver', 'packages/goal/goal-round-driver'],
      ['packages/goal/command-goal', 'packages/goal/command-goal'],
      ['packages/goal/tool-goal', 'packages/goal/tool-goal'],
      ['packages/schedule/schedule', 'packages/schedule/schedule', { hostOnly: true }],
      ['packages/schedule/tool-schedule', 'packages/schedule/tool-schedule'],
      ['packages/deliverables/deliverable-file-references', 'packages/deliverables/deliverable-file-references'],
      ['packages/deliverables/tool-present', 'packages/deliverables/tool-present'],
      ['packages/deliverables/workspace-changes', 'packages/deliverables/workspace-changes'],
    ]
    for (const [src, dst, opts] of batch) {
      migratePackage(src, dst, opts)
    }
  } else if (args.includes('--batch-s5')) {
    const batch = [
      ['packages/sandbox/sandbox-windows-acl', 'packages/sandbox/sandbox-windows-acl'],
      ['packages/sandbox/sandbox-local', 'packages/sandbox/sandbox-local'],
      ['packages/interaction/permission-presets', 'packages/interaction/permission-presets', { hostOnly: true }],
      ['packages/interaction/tool-ask-user', 'packages/interaction/tool-ask-user'],
      ['packages/credentials/credentials', 'packages/credentials/credentials'],
      ['packages/credentials/authorization', 'packages/credentials/authorization'],
      ['packages/credentials/credentials-local', 'packages/credentials/credentials-local'],
    ]
    for (const [src, dst, opts] of batch) {
      migratePackage(src, dst, opts)
    }
  } else if (args.includes('--batch-s6')) {
    const batch = [
      ['packages/host/webserver', 'packages/host/webserver'],
      ['packages/preset/agent-preset-registry', 'packages/preset/agent-preset-registry', { hostOnly: true }],
      ['packages/preset/agent-preset', 'packages/preset/agent-preset'],
      ['packages/subagent/subagent-spawn-in-process', 'packages/subagent/subagent-spawn-in-process'],
      ['packages/subagent/subagent-fork-in-process', 'packages/subagent/subagent-fork-in-process'],
      ['packages/subagent/tool-subagent', 'packages/subagent/tool-subagent'],
      ['packages/subagent/tool-subagent-control', 'packages/subagent/tool-subagent-control'],
      ['packages/team/agent-team', 'packages/team/agent-team', { hostOnly: true }],
      ['packages/team/tool-agent-team', 'packages/team/tool-agent-team'],
      ['packages/skill/skill-filesystem', 'packages/skill/skill-filesystem'],
      ['packages/skill/tool-skill', 'packages/skill/tool-skill'],
      ['packages/skill/tool-workspace-dependencies', 'packages/skill/tool-workspace-dependencies'],
      ['packages/mcp/mcp-resources', 'packages/mcp/mcp-resources'],
      ['packages/mcp/mcp-client', 'packages/mcp/mcp-client'],
      ['packages/mcp/mcp-manager', 'packages/mcp/mcp-manager'],
    ]
    for (const [src, dst, opts] of batch) {
      migratePackage(src, dst, opts)
    }
  } else if (args.includes('--batch-s7')) {
    const batch = [
      ['packages/browser-use/browser-use', 'packages/browser-use/browser-use'],
      ['packages/experimental/browser-use-runtime', 'packages/experimental/browser-use-runtime'],
      ['packages/experimental/browser-use-playwright-mcp', 'packages/experimental/browser-use-playwright-mcp'],
      ['packages/experimental/browser-use-chrome-devtools-mcp', 'packages/experimental/browser-use-chrome-devtools-mcp'],
      ['packages/lsp/lsp', 'packages/lsp/lsp'],
      ['packages/lsp/lsp-stdio', 'packages/lsp/lsp-stdio'],
      ['packages/lsp/tool-lsp', 'packages/lsp/tool-lsp'],
    ]
    for (const [src, dst, opts] of batch) {
      migratePackage(src, dst, opts)
    }
  } else if (args.length >= 2) {
    migratePackage(args[0], args[1], {
      withTests: args.includes('--with-tests'),
      hostOnly: args.includes('--host-only'),
    })
  } else {
    console.error('Usage: node tools/identity/migrate-dsh-package.mjs <src> <dst> | --batch-s2')
    process.exit(1)
  }
}
