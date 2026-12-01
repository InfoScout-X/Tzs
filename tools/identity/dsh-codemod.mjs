/**
 * Idempotent codemod replacing remaining `@deepseek-ai/*` package specifiers and
 * source-product brand strings across Tzs source files with `@tzs/*` / `Tzs`.
 *
 * The rename table is derived at runtime from the authoritative alias map in
 * `packages/platform/compat/src/module-aliases.ts` plus every workspace package
 * name, so it stays correct as packages are added. pnpm `npm:` alias targets are
 * masked (they must keep pointing at the upstream registry name).
 *
 * Excludes compatibility shims/alias bridges (`packages/platform/compat`,
 * `packages/client/web/src/compat-aliases.ts`), legal notices, and vendored LICENSEs.
 * Usage: `node tools/identity/dsh-codemod.mjs . [--dry]`
 */

import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { extname, join, relative, resolve } from 'node:path'

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'lib',
  'dist-electron',
  'dist-renderer',
  'dist-runtime',
  'coverage',
  'out',
  '.turbo',
  'feasibility-study',
  'tools',
])

const TEXT_EXTS = new Set([
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.mjs',
  '.cjs',
  '.json',
  '.yml',
  '.yaml',
  '.md',
  '.html',
  '.css',
  '.ps1',
])

const ALIAS_MODULE = 'packages/platform/compat/src/module-aliases.ts'

/**
 * Legacy specifiers with no upstream counterpart in the alias map: the target is
 * a logical bundle name or a package that only exists under another name here.
 */
const EXTRA_RENAMES = [
  ['@deepseek-ai/dsh-web-app', '@tzs/web-app'],
  ['@deepseek-ai/libreoffice-kit', '@tzs/libreoffice-kit'],
  ['@deepseek-ai/dsh-tool-cordis/api-catalog', '@tzs/cordis-client-runner/client/api-catalog'],
]

/** Read `DSH_TO_TZS_PACKAGE_ALIASES` out of the compat module as plain data. */
function readAliasMap(rootDir) {
  const source = readFileSync(join(rootDir, ALIAS_MODULE), 'utf8')
  const start = source.indexOf('DSH_TO_TZS_PACKAGE_ALIASES')
  if (start < 0) throw new Error(`dsh-codemod: ${ALIAS_MODULE} has no DSH_TO_TZS_PACKAGE_ALIASES`)
  const entries = new Map()
  for (const match of source.slice(start).matchAll(/'(@deepseek-ai\/[^']+)':\s*'(@tzs\/[^']+)'/gu)) {
    entries.set(match[1], match[2])
  }
  if (entries.size === 0) throw new Error('dsh-codemod: parsed zero aliases')
  return entries
}

/** Workspace packages whose legacy specifier never made it into the alias map. */
function readWorkspacePackages(rootDir) {
  const names = new Set()
  const collect = (dir) => {
    for (const name of readdirSync(dir)) {
      const abs = join(dir, name)
      if (!statSync(abs).isDirectory()) continue
      if (SKIP_DIRS.has(name)) continue
      const manifest = join(abs, 'package.json')
      try {
        const pkg = JSON.parse(readFileSync(manifest, 'utf8'))
        if (typeof pkg.name === 'string' && pkg.name.startsWith('@tzs/')) {
          names.add(pkg.name.slice('@tzs/'.length))
        }
      } catch {
        // not a package directory
      }
      collect(abs)
    }
  }
  for (const top of ['packages', 'apps', 'vendor']) {
    const abs = join(rootDir, top)
    try {
      collect(abs)
    } catch {
      // absent top-level directory
    }
  }
  return names
}

/** Longest legacy name first so `@deepseek-ai/cordis` never eats `cordis-plugin-*`. */
function buildRenameTable(rootDir) {
  const aliases = readAliasMap(rootDir)
  const suffixes = readWorkspacePackages(rootDir)
  for (const suffix of suffixes) {
    for (const legacy of [`@deepseek-ai/dsh-${suffix}`, `@deepseek-ai/${suffix}`]) {
      if (!aliases.has(legacy)) aliases.set(legacy, `@tzs/${suffix}`)
    }
  }
  for (const [from, to] of EXTRA_RENAMES) aliases.set(from, to)
  return [...aliases].sort((left, right) => right[0].length - left[0].length)
}

function isSkippedRelative(relPath) {
  const norm = relPath.replaceAll('\\', '/')
  if (
    norm === 'THIRD_PARTY_NOTICES.md' ||
    norm === 'pnpm-lock.yaml' ||
    norm.startsWith('packages/platform/compat/') ||
    norm === 'packages/client/web/src/compat-aliases.ts' ||
    norm.startsWith('packages/client/web/src/generated/') ||
    norm.startsWith('packages/client/web/tests/') ||
    norm.startsWith('docs/cordis-api/') ||
    norm === 'docs/persistence-format/baseline.json'
  ) {
    return true
  }
  const base = norm.split('/').pop() ?? ''
  if (/^LICENSE(\.|$)/iu.test(base)) return true
  return false
}

function walkFiles(dir, rootDir, out = []) {
  for (const name of readdirSync(dir)) {
    const abs = join(dir, name)
    const st = statSync(abs)
    if (st.isDirectory()) {
      if (SKIP_DIRS.has(name)) continue
      walkFiles(abs, rootDir, out)
    } else {
      const rel = relative(rootDir, abs)
      if (isSkippedRelative(rel)) continue
      if (TEXT_EXTS.has(extname(name)) || name.endsWith('.d.ts')) out.push({ abs, rel })
    }
  }
  return out
}

/** `"npm:@deepseek-ai/x@1"` targets keep the registry name; hide them from rewriting. */
function maskNpmTargets(text, stash) {
  return text.replace(/npm:@deepseek-ai\/[^"']*/gu, (target) => {
    stash.push(target)
    return `\u0000npm${stash.length - 1}\u0000`
  })
}

function unmaskNpmTargets(text, stash) {
  return text.replace(/\u0000npm(\d+)\u0000/gu, (_, index) => stash[Number(index)])
}

export function runDshCodemod(rootArg, options = {}) {
  const rootDir = resolve(rootArg)
  const dry = options.dry === true
  const renames = buildRenameTable(rootDir)
  const stash = []
  let filesTouched = 0
  let totalReplacements = 0
  const touched = []
  const pairs = new Map()

  for (const { abs, rel } of walkFiles(rootDir, rootDir)) {
    const original = readFileSync(abs, 'utf8')
    let next = maskNpmTargets(original, stash)
    let count = 0

    for (const [from, to] of renames) {
      if (!next.includes(from)) continue
      const parts = next.split(from)
      count += parts.length - 1
      pairs.set(`${from} -> ${to}`, (pairs.get(`${from} -> ${to}`) ?? 0) + parts.length - 1)
      next = parts.join(to)
    }

    if (/DeepSeek Harness/giu.test(next)) {
      next = next.replace(/DeepSeek Harness/giu, () => {
        count += 1
        return 'Tzs'
      })
    }

    if (rel.replaceAll('\\', '/').endsWith('/package.json') && next.includes('github.com/deepseek-ai/deepseek-harness')) {
      const parts = next.split('https://github.com/deepseek-ai/deepseek-harness.git')
      if (parts.length > 1) {
        count += parts.length - 1
        next = parts.join('https://example.invalid/tzs.git')
      }
    }

    next = unmaskNpmTargets(next, stash)

    if (next !== original) {
      touched.push({ rel: rel.replaceAll('\\', '/'), count })
      filesTouched += 1
      totalReplacements += count
      if (!dry) writeFileSync(abs, next, 'utf8')
    }
  }

  return { filesTouched, totalReplacements, touched, renames: renames.length, pairs }
}

if (import.meta.main) {
  const args = process.argv.slice(2)
  const dry = args.includes('--dry')
  const target = args.find((arg) => !arg.startsWith('--')) ?? '.'
  const res = runDshCodemod(target, { dry })
  if (dry) {
    for (const { rel, count } of res.touched.sort((left, right) => right.count - left.count)) {
      console.log(`${String(count).padStart(3)}  ${rel}`)
    }
  }
  const mode = dry ? 'dry run' : 'applied'
  console.log(`dsh-codemod: ${mode} — ${res.renames} rename rules, files touched ${res.filesTouched}, replacements ${res.totalReplacements}`)
  for (const [pair, count] of [...res.pairs].sort((left, right) => right[1] - left[1])) {
    console.log(`  ${String(count).padStart(3)}  ${pair}`)
  }
}
