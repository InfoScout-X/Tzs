# 15 · CC 源码复用范围与 Tzs 标识改写总表

结论先行：**claude-code-main 的插件层源码直接复用，不设"禁止复制"约束；唯一的要求是把指涉来源产品的标识面改写成 Tzs 命名。** 改写不是手工工程，是一个可执行的 codemod 加一道 CI 门禁，已在本仓库跑通（455 文件 / 1213 处替换 / 门禁 0 命中 / 重跑幂等）。

## 1. 复用范围

| 来源 | 内容 | 处理 |
|---|---|---|
| `CC/mods/<七个插件>/` | sec-default 273 文件、diff 846、easel 1786、telemetry 271、agents-md 75、privacy 12、hipaa-default 10 | 整目录搬入 `mods/`，目录名换 Tzs 插件 id，源码标识改写 |
| `CC/mods/types/claude-code.d.ts` | 21695 行 / 898972 字节的插件 API 声明（`EngineInterface`、`On`、`Register`、noun 契约） | 搬为 `types/tzs-plugin-api.d.ts`，模块说明符改为 `@tzs/plugin-api*` |
| `CC/mods/tsconfig.json` | `include: ["types", "*/types/**/*.d.ts", "*/hooks", "*/tests"]` | 原样保留 |
| `CC/examples/` | `hooks/bash_command_validator_example.py`、`settings/*.json`（lax/strict/hipaa/bash-sandbox/managed-mcp-hipaa）、`mdm/`（macos `.mobileconfig`/`.plist`、windows `.admx`/`.adml`/`Set-ClaudeCodePolicy.ps1`）、`gateway/{aws,gcp}/`（Dockerfile + terraform + setup.sh） | 搬入 `examples/`，标识改写（`com.anthropic.claudecode` → `com.tzs.agent` 等） |
| `CC/scripts/` | 8 个仓库维护脚本（issue lifecycle / sweep / gh 包装） | 按需搬，非产品代码 |
| `CC/mods/README.md` | hooks 契约说明、seating 语义、测试与类型生成流程 | 事实来源，改写成 Tzs 文档措辞后并入 05 |

不复用：引擎内核（无源码，`CC/` 内只有二进制分发）。引擎职责由 DSH `ReactLoopAgent` + 工具管线 + subagent provider 承担，见 06。

## 2. 标识改写总表

七条改写轴，逐条给出映射与实测处数。

### 2.1 插件 id 与目录

| 来源 | Tzs |
|---|---|
| `privacy` | `tzs-outbound-guard` |
| `sec-default` | `tzs-policy-seat` |
| `hipaa-default` | `tzs-compliance` |
| `agents-md` | `tzs-agents-md` |
| `diff` | `tzs-diff-view` |
| `telemetry` | `tzs-telemetry` |
| `easel` | `tzs-easel` |

目录名、`plugin.json` 的 `name`、测试 fixture 里的 `plugin@tier` 串、README 的 `tzs --plugin-dir mods/tzs-diff-view` 同步改。`cc-plugin-<id>[@<tier>]` 形态单独先行处理（正则在逐条替换之前跑），否则先换 `sec-default` 会留下 `cc-plugin-` 前缀。

### 2.2 包名与模块说明符

| 来源 | Tzs |
|---|---|
| `'claude-code'` | `'@tzs/plugin-api'` |
| `'claude-code/testing'` | `'@tzs/plugin-api/testing'` |
| `'claude-code/shader'` | `'@tzs/plugin-api/shader'` |
| `claude-code.d.ts` | `tzs-plugin-api.d.ts` |
| `bun scripts/generate-plugin-dts.ts` | `node scripts/generate-tzs-plugin-dts.mjs` |

### 2.3 配置目录、清单目录、文件名

| 来源 | Tzs |
|---|---|
| `.claude/` | `.tzs/` |
| `.claude-plugin/`（插件清单目录） | `.tzs-plugin/` |
| `claude-names.ts` | `tzs-names.ts` |
| `is-claude-file-on-walk.ts` | `is-tzs-file-on-walk.ts` |
| `outside-claude-dirs.ts` | `outside-tzs-dirs.ts` |

清单文件名 `plugin.json` **不改**（理由见 §3）。

### 2.4 环境变量

| 来源 | Tzs |
|---|---|
| `CLAUDE_CODE_*`（约 45 个：`_SESSION_ID`、`_MANAGED_SETTINGS_PATH`、`_DISABLE_ATTACHMENTS`、`_USE_BEDROCK/GATEWAY/VERTEX/FOUNDRY/MANTLE`、`_HOST_PLATFORM` …） | `TZS_*` |
| `CLAUDE_CONFIG_DIR` / `CLAUDE_PLUGIN_ROOT` / `CLAUDE_PLUGIN_DATA` / `CLAUDE_PROJECT_DIR` / `CLAUDE_SECURESTORAGE_CONFIG_DIR` | `TZS_*` |
| `CLAUDECODE` | `TZS` |
| `ANTHROPIC_BASE_URL` | `TZS_LLM_BASE_URL` |
| `Anthropic_Api_Key`（存储键名） | `Tzs_Api_Key` |

`CLAUDE_CODE_` 是 `CLAUDE_` 的前缀超集，替换表里长串在前。

### 2.5 指令文件名与 userConfig 选项值

| 来源 | Tzs |
|---|---|
| `CLAUDE.md` / `CLAUDE.local.md` | `TZS.md` / `TZS.local.md` |
| `claude-md` / `claude-md-or-agents-md` / `claude-md-and-agents-md` | `tzs-md` / `tzs-md-or-agents-md` / `tzs-md-and-agents-md` |

`agents-md` 的 `userConfig.instructionFiles` 默认值随之变为 `tzs-md-or-agents-md`，options 四项同步。`AGENTS.md` / `.tzs/AGENTS.md` 保留（通用文件名，非来源标识）。

### 2.6 品牌字面量与 identifier

`claudeai-proxy`→`tzs-proxy`、`claude-desktop`→`tzs-desktop`、`claude-vscode`→`tzs-vscode`、`claude-code-github-action`→`tzs-github-action`、`claude-code-action/`→`tzs-action/`、`ClaudeCodeInternalEvent`→`TzsInternalEvent`、`claudeCodeContainerId`→`tzsContainerId`、`claudeCodeRemoteSessionId`→`tzsRemoteSessionId`、`claude_ai_*`→`tzs_ai_*`、`ClaudeAi*`→`TzsAi*`、`claudeMd`→`tzsMd`、`ClaudeDirs`→`TzsDirs`、`ClaudeFile`→`TzsFile`、`ClaudeProject`→`TzsProject`、`Claude requested permissions to use …`→`Tzs requested permissions to use …`。

macOS MDM profile 文件名 `com.anthropic.claudecode.mobileconfig` / `.plist`、Windows 策略模板 `ClaudeCode.admx` / `ClaudeCode.adml` / `Set-ClaudeCodePolicy.ps1` 一并改名。

### 2.7 拒绝文案与对外常量

| 来源 | Tzs |
|---|---|
| `export const REFUSAL` | `export const TZS_OUTBOUND_REFUSAL` |
| `Outbound.REFUSAL` | `Outbound.TZS_OUTBOUND_REFUSAL` |
| `'privacy could not read the identity'` | `'tzs-outbound-guard could not read the identity'` |
| 出站拒绝长文案里的产品指涉 | 保留句式，改人称与产品名 |

声明文件 `export type On = {`、`export type Register = (on: On, options: PluginOptions) => unknown;`、mock 的 `clock/store/env/session: (on: On) => …`、`TestBody = ($: Engine, on: On) => unknown` **不改**（理由见 §3）。

## 3. 不改写清单（含理由）

改名收益为零而风险为实的表面，一律保留。这不是遗漏，是判定。

**tier 五档词 `prepend / user / append / builtin / core`** —— 判为通用英文层级名，不指涉来源产品。三条实证理由：① `types/claude-code.d.ts:17686` `const TIERS: readonly ["prepend","user","append","builtin","core"]`，:17677 `Tier = (typeof TIERS)[number]`，:16514 `TargetTier = Exclude<Tier,'prepend'>` —— 来源自带 `core` 与 `builtin` 两档，任何 `builtin→core` 之类映射直接撞车；② 出现形态远不止 `tier: 'x'`：还有 `next.to(e,'append')`（`sec-default/hooks/register.ts:165`）、`Fixtures.linkOf('suite','append',…)`、`(['builtin','user','prepend'] as const).map(…)`（`hipaa-default/tests/register.test.ts:50`）、`{ plugin: 'bundled@builtin', tier: 'bundled' }`、`'diff@builtin': true`（`sec-default/tests/register.test.ts:2512`），单条正则覆盖不全；③ 实测残留里 `append` 157 处绝大多数是 `$.session.append` / `on('session.append')` 事件名词，整表改名必然误伤。

**`On` / `Register` 等通用类型名** —— 通用英文名词。改 `On→TzsOn` 需同步 d.ts 内 8 处声明位与 7 个插件的 `register.ts`，任一处漏改即类型断裂；门禁也不查这些词，因为查它们等于查英文词汇表。

**`plugin.json` / `refusal.ts`** —— 通用名词。`plugin.json` 在 d.ts（:88,:99,:2741,:2745,:2750,:8608,:9762,:9801,:9831,:9939,:9948,:10438,:10443）与 `README.md:18,134` 都是"清单文件"的泛指；`refusal.ts` 是 telemetry 的局部模块（导出 `refusal(what, method)` 返回 `RefusedEntry`），与 privacy 的同名文件无关。

**hook 事件名词（80 个，`agent.call`、`tool.check`、`session.identity`、`ui.toast` …）与 `$.noun` 服务名（30 个：agent/clock/command/config/env/fs/http/mcp/model/plugin/process/prompt/session/settings/state/store/telemetry/tool/turn/ui/vcs …）** —— 它们是 Tzs 与 DSH 共用的领域词汇，不是来源产品的命名指纹。`tool.check`、`session.identity` 这类词在 DSH 侧同样存在，改它们会割裂两套契约（12 R6 的接线正依赖同一批 hook 点）。

判定标准：**一个词如果换掉它不能减少任何"源码来自哪里"的可识别性，就不换。** 品牌词、包名、目录名、环境变量前缀、插件 id 换掉能消除来源指涉；`On`、`append`、`plugin.json` 不能。

## 4. 执行工具

两个脚本，均在 `Tzs/tools/identity/`。

`codemod.mjs` —— 跑一次完成全部改写。用法 `node codemod.mjs <mods-root>`。执行顺序：① 按 `MOD_DIR_RENAMES` 改 mod 目录名（目标已存在则跳过，`safeRename`）→ ② `CC_ID_TIERED = /cc-plugin-([a-z0-9-]+)(@[a-z]+)?/g` 处理 `cc-plugin-<mod>[@<tier>]` → ③ `BARE_ID_TIERED = /(?<![\w-])(privacy|sec-default|hipaa-default|agents-md|diff|telemetry|easel)@(prepend|user|append|builtin|core)\b/g` 处理测试 fixture 里的裸 `id@tier` → ④ `BARE_AGENTS_MD = /(?<![\w-])agents-md\b/g` → ⑤ 按 `RENAMES` 顺序表逐条字面量替换 → ⑥ 读写 `plugin.json`（`name` = 目录名，`author` = `{name:'Tzs'}`，同时认 `.claude-plugin` 与 `.tzs-plugin` 两种目录名）→ ⑦ 先改文件名（递归），再自底向上改目录名 `.claude-plugin`→`.tzs-plugin`。

三个带 `(?<![\w-])` 左边界断言的正则不只为了精确，是为了**幂等**：写死 `['agents-md@builtin', 'tzs-agents-md@builtin']` 这类规则时，改写后的 `tzs-agents-md@builtin` 仍含原词子串，重跑一次就变成 `tzs-tzs-agents-md`。边界断言让产物不再被自己的规则匹配。

实测（七插件全拷、3276 文件入、文本文件筛后）：**files touched 455，literal replacements 1213**；对产物连跑三次均 `files touched: 0, literal replacements: 0`，门禁保持 PASS。

`gate.mjs` —— CI 门禁 `scripts/check-tzs-identity` 的实现体。用法 `node gate.mjs <repo-root>`，命中即 `exit 1`。十条规则：

| # | 规则 | 拦的是 |
|---|---|---|
| 1 | `\bclaude\b/i` | 来源产品名 |
| 2 | `\banthropic\b/i` | 来源厂商名 |
| 3 | `claude-code` | 来源包名 |
| 4 | `\.claude(?![-a-z])` | 来源配置目录 |
| 5 | `\bCLAUDE\.md\b/i` | 来源指令文件名 |
| 6 | `\bsec-default\b` | 来源插件 id |
| 7 | `\bhipaa-default\b` | 来源插件 id |
| 8 | `\bcc-plugin-/i` | 来源插件 id 前缀 |
| 9 | `all rights reserved` | 版权头 |
| 10 | `\bCopyright \(c\) Anthropic\b/i` | 版权行 |

跳目录 `node_modules/.git/dist/lib/coverage/out/.turbo`；扫 `.ts/.mts/.cts/.js/.mjs/.json/.md/.py/.sh/.ps1/.d.ts`。

接入方式：`package.json` 的 `"check:identity": "node tools/identity/gate.mjs ."`，挂进与 `typecheck`、`lint` 同一 CI lane。

## 5. 生成物规则

`types/tzs-plugin-api.d.ts`（898532 字节）是**生成物，不手改**。改名只能改生成器模板再重生成，否则下次生成回退。

- 模板位置（来源侧）：`src/plugins/functionHooks/types/`（noun 契约）。该目录不在 `CC/` 仓库内 —— 仓库只发布生成产物（`mods/README.md` 提及 `bun scripts/generate-plugin-dts.ts`，脚本本身与 `src/` 均未随仓库分发）。
- 推论：Tzs 拿到的是产物而非生成链，因此**必须在 M1 之前自建生成链**，否则 `d.ts` 只能靠一次性替换维护，任何上游 API 增补都要手工重做。自建方式：以现有 d.ts 反向提取类型定义树（`declare module '@tzs/plugin-api'`、`'/testing'`、`'/shader'` 三个块），配 `typedef` 风格的 `.d.ts.txt` 模板 + `scripts/generate-tzs-plugin-dts.mjs` 填充 noun 名与服务签名。
- noun 契约机制保留：插件的名词声明放自己 `types/index.d.ts`（无 import 的声明文件，在 `declare module '@tzs/plugin-api'` 里加 `interface EngineInterface` 成员），`tsconfig.json` 的 `*/types/**/*.d.ts` 负责收进来；外部插件在 `plugin.json` 的 `dependencies` 列出提供方，引擎把契约放到该插件的 `.tzs-plugin/types`。

## 6. 一致性验收

移植一个插件后，以下四项全绿才算完成：

1. `node tools/identity/codemod.mjs mods` 无残留（重跑输出 `files touched: 0`）。
2. `node tools/identity/gate.mjs .` 输出 `GATE PASS — 0 命中`。
3. 引用自洽：`hooks/outbound/index.ts` 的 `export * from './refusal.js'` 指向真实存在的 `refusal.ts`；`tsconfig.json` 的 `include: ["types", …]` 与保留的 `types/` 目录一致。
4. `tzs plugin test mods/<插件>` 通过 —— 契约测试套件（`tier('builtin')` + mock `$`）是移植是否真能跑的判据，不是可选项。

第 3 项是本轮改写的实际教训：机械替换最容易断在这里 —— 改了文件名不改导入、改了目录不改 `include`、改了 type 名不改声明位。codemod 只做字面量，不解析引用图，所以这层检查必须留在验收里。

## 7. 与其它文档的关系

- 复用分级：15 的插件层对应 03 的 A 级（`03:42`、`03:66`）。
- 架构位置：搬入 `mods/` 子树，见 `05-plugin-system.md:47-67`。
- 安全落地：`tzs-outbound-guard` 承担 L7 出站 DLP，`tzs-policy-seat` 承担策略 seating，见 `10-security-and-permission.md:13,18,40`。
- 风险：命名一致性见 12 R15；工具面统一见 12 R6。
- 前提条件：14 §3 第 1 条（门禁必须绿灯）。
