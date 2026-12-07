// Tzs identity gate — scripts/check-tzs-identity 的实现体。
// 用法: node gate.mjs <repo-root>   —— 命中任一禁用标识即 exit 1。
//
// 只查「标识性」表面。tier 五档词、'user' 这类通用词不在规则内（见 15 §3）。
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, extname, relative, resolve } from 'node:path'

const CC_RULES = [
  [/\bclaude\b/i, '来源产品名 claude'],
  [/\banthropic\b/i, '来源厂商名 anthropic'],
  [/claude-code/i, '来源包名 claude-code'],
  [/\.claude(?![-a-z])/, '来源配置目录 .claude'],
  [/\bCLAUDE\.md\b/i, '来源指令文件名 CLAUDE.md'],
  [/\bsec-default\b/, '来源插件 id sec-default'],
  [/\bhipaa-default\b/, '来源插件 id hipaa-default'],
  [/\bcc-plugin-/i, '来源插件 id 前缀 cc-plugin-'],
  [/all rights reserved/i, '版权头 all rights reserved'],
  [/\bCopyright \(c\) Anthropic\b/i, '版权行 Copyright Anthropic'],
]

const DSH_BRAND_RULES = [
  [/@deepseek-ai\//, '遗留来源包作用域 @deepseek-ai/'],
  [/DeepSeek\s+Harness/i, '遗留来源产品名 DeepSeek Harness'],
  [/\bFishLogo\b|\bFISH_LOGO_PATH\b|\bFISH_LOGO_VIEWBOX\b/, '遗留鲸鱼图形标识 FishLogo'],
  [/\b__DSH_BOOT__\b/, '遗留全局启动对象 __DSH_BOOT__'],
]

const TEXT_EXT = new Set([
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.mjs',
  '.cjs',
  '.json',
  '.md',
  '.html',
  '.css',
  '.py',
  '.sh',
  '.ps1',
])
const SKIP_DIR = new Set(['node_modules', '.git', 'dist', 'lib', 'dist-electron', 'dist-renderer', 'dist-runtime', 'coverage', 'out', '.turbo'])
// 可行性研究文档与工具本身会合法地提到来源产品名（讲清"改什么、为什么"必须点名），
// 所以门禁只扫产品树。换成产品仓库根目录跑时这些目录本来不存在。
const SKIP_TOP = new Set(['feasibility-study', 'tools'])

// A dependency written with pnpm's `npm:` protocol names a package that belongs
// to another publisher: the alias key is ours, the target is theirs and cannot be
// respelled. Strip those targets before matching so only real imports are judged.
const NPM_ALIAS_TARGET = /"npm:@[a-z0-9-]+\/[^"]+"/gi

// Third-party vocabulary: the few surfaces where `anthropic` / `claude` name the
// *external* protocol or CLI a person connects to, never the source repository
// this tree was derived from. `https://api.deepseek.com/anthropic` is a literal
// endpoint, `anthropic-messages` is a wire protocol id, `Anthropic Messages` is
// the protocol's own name, and `Claude Code` is the CLI the subagent bundle
// drives — respelling any of them would make the settings surface describe
// something that does not exist. Entries are scoped to one path prefix, one rule
// label, and one token pattern, so any other occurrence of the word still fails.
const THIRD_PARTY_VOCAB = [
  {
    prefix: 'packages/agent/llm-providers/',
    rules: ['来源厂商名 anthropic'],
    tokens: /(?<![\w-])(?:Anthropic|anthropic-messages|anthropic-version|x-api-key)(?![\w-])/gu,
  },
  {
    prefix: 'packages/agent/llm-provider-byok/',
    rules: ['来源厂商名 anthropic'],
    tokens: /(?<![\w-])(?:Anthropic|anthropic-messages|anthropic-version|x-api-key)(?![\w-])/gu,
  },
  {
    prefix: 'packages/client/ui-settings-models/',
    rules: ['来源厂商名 anthropic'],
    tokens: /Anthropic|anthropic-messages|api\.deepseek\.com\/anthropic|customAnthropicBaseUrlPlaceholder|protocolAnthropicMessages|`anthropic`/gu,
  },
  {
    prefix: 'packages/util/official-bundles/',
    rules: ['来源产品名 claude', '来源包名 claude-code'],
    tokens: /Claude Code|subagent-claude-code/gu,
  },
  {
    prefix: 'packages/client/ui-plugin-manager/',
    rules: ['来源产品名 claude'],
    tokens: /Claude Code/gu,
  },
  {
    prefix: 'packages/workflow/workflow/',
    rules: ['来源产品名 claude'],
    tokens: /Claude Code/gu,
  },
  {
    prefix: 'packages/extensions/cordis-client-runner/',
    rules: ['来源产品名 claude', '来源包名 claude-code'],
    tokens: /claude-code-mods/gu,
  },
]

/**
 * Blank out the allowed external-protocol spellings for this path before a rule
 * runs, so the rest of the line is still judged: an allowed `Claude Code` next to
 * a leaked `.claude/` on the same line still fails on the leak.
 */
function scrubThirdPartyVocabulary(relPath, why, line) {
  const norm = relPath.replaceAll('\\', '/')
  let out = line
  for (const entry of THIRD_PARTY_VOCAB) {
    if (!norm.startsWith(entry.prefix)) continue
    if (!entry.rules.includes(why)) continue
    out = out.replace(entry.tokens, '')
  }
  return out
}

function isDshCompatAllowlisted(relPath) {
  const norm = relPath.replaceAll('\\', '/')
  if (norm === 'THIRD_PARTY_NOTICES.md') return true
  if (norm.startsWith('packages/platform/compat/')) return true
  if (norm === 'packages/client/web/src/compat-aliases.ts') return true
  // The browser alias table is generated from the Node-side table and is the one
  // file whose whole job is to spell the legacy scope out.
  if (norm.startsWith('packages/client/web/src/generated/')) return true
  if (norm.startsWith('packages/client/web/tests/')) return true
  const base = norm.split('/').pop() ?? ''
  if (/^LICENSE(\.|$)/i.test(base)) return true
  return false
}

function walk(dir, isRoot = false) {
  const out = []
  for (const name of readdirSync(dir)) {
    if (SKIP_DIR.has(name)) continue
    if (isRoot && SKIP_TOP.has(name)) continue
    const p = join(dir, name)
    if (statSync(p).isDirectory()) out.push(...walk(p))
    else out.push(p)
  }
  return out
}

const root = process.argv[2]
if (!root) {
  console.error('usage: node gate.mjs <repo-root>')
  process.exit(2)
}

const rootAbs = resolve(root)
let bad = 0
for (const file of walk(rootAbs, true)) {
  if (!TEXT_EXT.has(extname(file)) && !file.endsWith('.d.ts')) continue
  const rel = relative(rootAbs, file)
  const rules = isDshCompatAllowlisted(rel) ? CC_RULES : [...CC_RULES, ...DSH_BRAND_RULES]
  const text = readFileSync(file, 'utf8').replace(NPM_ALIAS_TARGET, '""')
  text.split(/\r?\n/).forEach((line, i) => {
    for (const [re, why] of rules) {
      if (!re.test(scrubThirdPartyVocabulary(rel, why, line))) continue
      bad++
      console.log(`${file}:${i + 1}  [${why}]  ${line.trim().slice(0, 110)}`)
      break
    }
  })
}
console.log(bad === 0 ? '\nGATE PASS — 0 命中' : `\nGATE FAIL — ${bad} 处命中`)
process.exit(bad === 0 ? 0 : 1)
