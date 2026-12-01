// Tzs identity codemod — 把 CC 插件层源码改写成 Tzs 自有命名。
// 用法: node codemod.mjs <mods-root>
//
// 设计原则（见 15-cc-reuse-and-naming.md §3）：只改「指涉来源产品」的表面 ——
// 品牌词、包名、配置目录、清单目录、环境变量前缀、插件 id、CLI 名、文件名。
//
// 不改的东西，以及为什么：
//   · tier 五档词（prepend/user/append/builtin/core）——通用英文层级名，且
//     `builtin→core` 会与既有 'core' 撞车；出现形态还有 `next.to(e,'append')`、
//     `Fixtures.linkOf(x,'core')`、数组字面量等，单条正则覆盖不全。
//   · `On` / `Register` / `plugin.json` / `refusal.ts` 这类通用类型名与通用名词。
//     改它们只制造引用断裂，不减少任何来源痕迹 —— 门禁也不查它们。
//
// 幂等（15 §6 验收第 1 项要求重跑输出 0 改动）：所有替换都带左边界断言，
// 已改写的产物不会再被匹配；所有改名在目标已存在时跳过。
import { readdirSync, readFileSync, writeFileSync, statSync, renameSync, existsSync } from 'node:fs'
import { join, extname } from 'node:path'

// —— 1. mod 目录 → Tzs 插件 id（`types/` 是通用名，保留）——
const MOD_DIR_RENAMES = new Map([
  ['privacy', 'tzs-outbound-guard'],
  ['sec-default', 'tzs-policy-seat'],
  ['hipaa-default', 'tzs-compliance'],
  ['agents-md', 'tzs-agents-md'],
  ['diff', 'tzs-diff-view'],
  ['telemetry', 'tzs-telemetry'],
  ['easel', 'tzs-easel'],
])

// —— 2. 插件 id 形态：`cc-plugin-<mod>[@<tier>]` → `<tzs-mod>[@<tier>]` ——
// 必须先于逐条替换，否则 `sec-default→tzs-policy-seat` 会留下 `cc-plugin-` 前缀。
const CC_ID_TIERED = /cc-plugin-([a-z0-9-]+)(@[a-z]+)?/g

// 裸 id 带 tier 的形态（测试 fixture 里成片出现：`'agents-md@builtin'`、
// `'diff@builtin'`、`'sec-default@builtin'`）。一条正则统一处理，而不是给每个
// 插件写死一条替换 —— 写死 `agents-md@builtin` 会撞自己的输出：改写后的
// `tzs-agents-md@builtin` 仍含 `agents-md@builtin` 子串，重跑一次就成了
// `tzs-tzs-agents-md`。`(?<![\w-])` 让已改写的产物不再匹配。
const BARE_ID_TIERED = /(?<![\w-])(privacy|sec-default|hipaa-default|agents-md|diff|telemetry|easel)@(prepend|user|append|builtin|core)\b/g

// 裸 `agents-md` —— 唯一一个 Tzs 名里包含原词的插件 id，只能靠边界断言处理。
// `tzs-md-or-agents-md` 这类选项值里的 `-agents-md` 被 `(?<![\w-])` 挡住。
const BARE_AGENTS_MD = /(?<![\w-])agents-md\b/g

// —— 3. 字面量替换表（顺序敏感：长串在短串前，包名在裸词前）——
const RENAMES = [
  // 具名插件 id（裸 id 不带 tier 时出现）
  ['hipaa-default', 'tzs-compliance'],
  ['sec-default', 'tzs-policy-seat'],

  // mods/ 目录在文档与 CLI 里的写法（`agents-md` 由 BARE_AGENTS_MD 覆盖）
  ['mods/privacy', 'mods/tzs-outbound-guard'],
  ['mods/diff', 'mods/tzs-diff-view'],
  ['mods/easel', 'mods/tzs-easel'],
  ['mods/telemetry', 'mods/tzs-telemetry'],

  // 包名与模块说明符
  ["'claude-code/testing'", "'@tzs/plugin-api/testing'"],
  ["'claude-code/shader'", "'@tzs/plugin-api/shader'"],
  ["'claude-code'", "'@tzs/plugin-api'"],
  ['claude-code.d.ts', 'tzs-plugin-api.d.ts'],

  // 环境变量（长前缀先）
  ['CLAUDE_CODE_', 'TZS_'],
  ['CLAUDE.local.md', 'TZS.local.md'],
  ['CLAUDE.md', 'TZS.md'],
  ['CLAUDECODE', 'TZS'],
  ['CLAUDE_', 'TZS_'],
  ['ANTHROPIC_BASE_URL', 'TZS_LLM_BASE_URL'],
  ['Anthropic_Api_Key', 'Tzs_Api_Key'],

  // 配置目录与清单目录
  ['.claude-plugin/', '.tzs-plugin/'],
  ['.claude-plugin', '.tzs-plugin'],
  ['.claude/', '.tzs/'],
  ['/.claude', '/.tzs'],

  // userConfig 选项值（长值先）
  ['claude-md-and-agents-md', 'tzs-md-and-agents-md'],
  ['claude-md-or-agents-md', 'tzs-md-or-agents-md'],
  ['claude-md', 'tzs-md'],

  // CLI 与脚本
  ['claude --plugin-dir', 'tzs --plugin-dir'],
  ['claude plugin test', 'tzs plugin test'],
  ['bun scripts/generate-plugin-dts.ts', 'node scripts/generate-tzs-plugin-dts.mjs'],

  // 品牌字面量
  ['claudeai-proxy', 'tzs-proxy'],
  ['claude-desktop', 'tzs-desktop'],
  ['claude-vscode', 'tzs-vscode'],
  ['claude-code-github-action', 'tzs-github-action'],
  ['claude-code-action/', 'tzs-action/'],
  ['ClaudeCodeInternalEvent', 'TzsInternalEvent'],
  ['claudeCodeContainerId', 'tzsContainerId'],
  ['claudeCodeRemoteSessionId', 'tzsRemoteSessionId'],
  ['claude_ai_', 'tzs_ai_'],
  ['ClaudeAi', 'TzsAi'],

  // 文件名与 identifier
  ['is-claude-file-on-walk', 'is-tzs-file-on-walk'],
  ['outside-claude-dirs', 'outside-tzs-dirs'],
  ['claude-names', 'tzs-names'],
  ['claudeMd', 'tzsMd'],
  ['ClaudeDirs', 'TzsDirs'],
  ['ClaudeFile', 'TzsFile'],
  ['ClaudeProject', 'TzsProject'],

  // 对外导出的常量
  ['export const REFUSAL', 'export const TZS_OUTBOUND_REFUSAL'],
  ['Outbound.REFUSAL', 'Outbound.TZS_OUTBOUND_REFUSAL'],

  // 拒绝文案里的自指插件名
  ['privacy could not read the identity', 'tzs-outbound-guard could not read the identity'],

  // 裸词（最后）
  ['CLAUDE', 'TZS'],
  ['claude', 'tzs'],
  ['Claude', 'Tzs'],
  ['ANTHROPIC', 'TZS'],
  ['Anthropic', 'Tzs'],
  ['anthropic', 'tzs'],
]

// —— 4. 文件与目录改名 ——
// 只改文件名里带品牌词的。`plugin.json` / `refusal.ts` 是通用名词，保留原名。
const DIR_RENAMES = new Map([['.claude-plugin', '.tzs-plugin']])
const FILE_RENAMES = new Map([
  ['claude-code.d.ts', 'tzs-plugin-api.d.ts'],
  ['claude-names.ts', 'tzs-names.ts'],
  ['is-claude-file-on-walk.ts', 'is-tzs-file-on-walk.ts'],
  ['outside-claude-dirs.ts', 'outside-tzs-dirs.ts'],
])

const TEXT_EXT = new Set([
  '.ts', '.mts', '.cts', '.js', '.mjs', '.json', '.md',
  '.py', '.sh', '.ps1', '.admx', '.adml', '.mobileconfig', '.plist',
])

function walk(dir) {
  const out = []
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) out.push(...walk(p))
    else out.push(p)
  }
  return out
}

// 目标已存在就跳过，源已不在也跳过 —— 让脚本对半改写的树也能重跑。
function safeRename(from, to, kind) {
  if (!existsSync(from) || existsSync(to)) return false
  renameSync(from, to)
  console.log(`${kind} ${from} -> ${to}`)
  return true
}

const root = process.argv[2]
if (!root || !existsSync(root)) {
  console.error('usage: node codemod.mjs <mods-root>')
  process.exit(2)
}

// 1) mod 目录改名为 Tzs 插件 id
for (const [from, to] of MOD_DIR_RENAMES) {
  safeRename(join(root, from), join(root, to), 'moddir')
}

// 2) 内容替换
let changed = 0
let hits = 0
for (const file of walk(root)) {
  if (!TEXT_EXT.has(extname(file)) && !file.endsWith('.d.ts')) continue
  const before = readFileSync(file, 'utf8')
  let after = before
    .replace(CC_ID_TIERED, (_m, mod, tier) => `${MOD_DIR_RENAMES.get(mod) ?? `tzs-${mod}`}${tier ?? ''}`)
    .replace(BARE_ID_TIERED, (_m, mod, tier) => `${MOD_DIR_RENAMES.get(mod)}@${tier}`)
    .replace(BARE_AGENTS_MD, 'tzs-agents-md')
  for (const [from, to] of RENAMES) {
    if (after.includes(from)) {
      hits += after.split(from).length - 1
      after = after.split(from).join(to)
    }
  }
  if (after !== before) {
    writeFileSync(file, after)
    changed++
  }
}

// 3) 插件清单：name 取目录名，author 归一为 Tzs
for (const mod of readdirSync(root)) {
  const p = join(root, mod)
  if (!statSync(p).isDirectory()) continue
  for (const dir of ['.claude-plugin', '.tzs-plugin']) {
    const manifest = join(p, dir, 'plugin.json')
    if (!existsSync(manifest)) continue
    const raw = JSON.parse(readFileSync(manifest, 'utf8'))
    if (raw.name === mod && raw.author?.name === 'Tzs') continue
    raw.name = mod
    raw.author = { name: 'Tzs' }
    writeFileSync(manifest, JSON.stringify(raw, null, 2) + '\n')
    console.log(`manifest ${mod} -> name=${mod}, author=Tzs`)
  }
}

// 4) 先改文件名，再自底向上改目录名
// 目录快照在改名过程中会过期（同层里有别的改名/已在上一轮跑过），所以每步都先确认存在。
function renameFiles(dir) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (!existsSync(p)) continue
    if (statSync(p).isDirectory()) renameFiles(p)
    else if (FILE_RENAMES.has(name)) safeRename(p, join(dir, FILE_RENAMES.get(name)), 'file')
  }
}
function renameDirs(dir) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (!existsSync(p) || !statSync(p).isDirectory()) continue
    renameDirs(p)
    if (DIR_RENAMES.has(name)) safeRename(p, join(dir, DIR_RENAMES.get(name)), 'dir ')
  }
}
renameFiles(root)
renameDirs(root)

console.log(`\nfiles touched: ${changed}, literal replacements: ${hits}`)
