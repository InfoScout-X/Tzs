# ponytail-main — 文件夹文档

> 路径：`D:\MyProject\Test.Project\personal-agent\ponytail-main\`
> 真实仓库根：`D:\MyProject\Test.Project\personal-agent\ponytail-main\ponytail-main\`
> 版本：`@dietrichgebert/ponytail` 5.3.3 · MIT · 作者 Dietrich Gebert
> 体积：216 文件 / 11.72 MB，其中 11.31 MB 是图片（占 96%）

---

## 0. 先看这一句

这个文件夹**不是代码库，是一份提示词产品的发行包**。

产品本身是几百行 Markdown 规则（"做个懒的资深工程师，用最少的新代码解决问题"），加上一层把同一份规则塞进 27 个不同 AI 编程宿主的适配器，再加一套证明"这套话术真能省钱"的基准测试。

代码只有 8 个 hook 脚本、6 个命令定义、1 个 Python 插件入口、12 个示例。剩下全是适配胶水、测试、证据图和翻译。

---

## 1. 双层套壳

```
ponytail-main\                  ← 外层，只有一层同名目录
└── ponytail-main\              ← 真实仓库根（以下所有路径相对这里）
    ├── AGENTS.md
    ├── README.md
    ├── INSTALL.md
    └── ...
```

外层是解压残留。**所有操作都要进内层**，否则 `package.json`、`.claude-plugin/` 全部找不到。

---

## 2. 目录清单

### 2.1 根文件

| 文件 | 大小 | 作用 |
|---|---|---|
| `README.md` | 14,837 B | 主文档。卖点、基准数字、命令表、安装方式、FAQ。营销与技术说明混排 |
| `INSTALL.md` | 15,774 B | 21 个宿主的分步安装手册，按产品名分章 |
| `AGENTS.md` | 2,721 B | **规则正本的压缩版**（32 行）。指令型宿主的唯一载体 |
| `LICENSE` | 1,071 B | MIT |
| `package.json` | 1,260 B | npm 包元数据。`main`/`exports` 都指向 `.opencode/plugins/ponytail.mjs`，`files` 白名单决定发布哪些目录 |
| `plugin.json` | 25 B | 只有 `{"name":"ponytail"}` —— 通用插件的占位符 |
| `plugin.yaml` | 467 B | Hermes Agent 的原生插件清单：声明 2 个 hook（`pre_llm_call`、`pre_gateway_dispatch`）、6 个命令、6 个 skill |
| `gemini-extension.json` | 233 B | Gemini CLI 扩展清单，`contextFileName` 指向 `AGENTS.md` |
| `opencode.json` | 51 B | 只有 `$schema` 一行 |
| `__init__.py` | 8,936 B | **Hermes Agent 的 Python 入口**。整个仓库唯一一段 Python 产品代码 |
| `after-install.md` | 662 B | Hermes 安装后提示：`hermes plugins enable ponytail`，并提醒共享网关里 `/ponytail` 要限可信用户（运行时档位是进程内的） |
| `.gitignore` | 615 B | — |

### 2.2 宿主适配目录（每个 1–2 个文件，总共不到 20 KB）

| 目录 | 文件 | 对应宿主 |
|---|---|---|
| `.claude-plugin/` | `plugin.json`、`marketplace.json` | Claude Code（也是 CodeBuddy 的复用格式） |
| `.codex-plugin/` | `plugin.json` | Codex |
| `.devin-plugin/` | `plugin.json` | Devin CLI |
| `.grok-plugin/` | `marketplace.json` | Grok Build |
| `.kimi-plugin/` | `plugin.json` | Kimi Code |
| `.qoder-plugin/` | `plugin.json` | Qoder |
| `.github/plugin/` | `marketplace.json`、`plugin.json` | GitHub Copilot CLI |
| `.agents/` | `rules/ponytail.md`、`plugins/marketplace.json` | 通用 agent 目录约定（Goose、Muse、pi 等） |
| `.openclaw/` | `skills/` 6 个文件 | OpenClaw（由脚本从 `skills/` 生成，不手写） |
| `.opencode/` | `plugins/` 3 个、`command/` 6 个 | OpenCode（Kilo Code 直接复用） |
| `.cursor/` | `rules/ponytail.mdc` | Cursor 指令型回退 |
| `.windsurf/` | `rules/ponytail.md` | Windsurf |
| `.clinerules/` | `ponytail.md` | Cline |
| `.kiro/` | `steering/ponytail.md` | Kiro |
| `.qoder/` | `rules/ponytail.md` | Qoder 项目规则 |

**核心观察**：这 15 个目录里 11 个只有一个文件，内容都是同一份 2.6–2.7 KB 的规则文本换个路径。它们的价值不在内容，在"落在宿主会自动读取的位置上"。

### 2.3 `skills/` — 规则正本（7 文件 / 21 KB）

```
skills/
├── plugin.json                    167 B
├── ponytail/SKILL.md            3,496 B   ← 提示词正本，AGENTS.md 的完整版
├── ponytail-review/SKILL.md     5,143 B   ← 代码审查
├── ponytail-audit/SKILL.md      5,417 B   ← 全仓审计
├── ponytail-help/SKILL.md       3,188 B
├── ponytail-gain/SKILL.md       2,164 B   ← 基准记分板
└── ponytail-debt/SKILL.md       1,769 B   ← 把 shortcut: 注释收成台账
```

`ponytail/SKILL.md` 比 `AGENTS.md` 多一层 frontmatter（`argument-hint: "[lite|full|ultra|off]"`）和三档位定义：

- `lite` — 按需构建，并额外用一句话给出更小的选项让用户自己选
- `full` — 默认档
- `ultra` — 构建前先质疑需求本身该不该存在

### 2.4 `commands/` — 六个 `.toml`（7,682 B）

`ponytail.toml`、`ponytail-review.toml`、`ponytail-audit.toml`、`ponytail-gain.toml`、`ponytail-help.toml`、`ponytail-debt.toml`。

与 `skills/` **内容重复**。原因：有些宿主读 `commands/`（Gemini CLI、Qoder、Antigravity），有些只认 `skills/`，有些两者都读。这是被迫的双份维护，不是冗余设计错误。

### 2.5 `hooks/` — 唯一的真代码（20 文件 / 194 KB）

| 文件 | 大小 | 作用 |
|---|---|---|
| `ponytail-band-import.js` | 14,078 B | 从历史会话记录里回填台账数据 |
| `ponytail-mode-tracker.js` | 9,912 B | 档位状态机，跨轮次持久化 |
| `ponytail-activate.js` | 9,347 B | 会话启动注入 |
| `ponytail-runtime.js` | 7,751 B | **宿主嗅探器**：靠环境变量判断自己跑在哪个 agent 里 |
| `ponytail-config.js` | 5,911 B | `~/.config/ponytail/config.json`、各宿主配置目录解析 |
| `ponytail-instructions.js` | 5,565 B | 规则文本组装器（被所有宿主共用） |
| `ponytail-map.js` | 5,439 B | 与 `ponytail-instructions` 配套的映射层 |
| `ponytail-subagent.js` | 3,462 B | 子代理注入 |
| `ponytail-statusline.ps1` / `.sh` | 885 / 696 B | 状态栏芯片 |
| `claude-codex-hooks.json` | 1,230 B | Claude Code + Codex 共用 hook 表 |
| `copilot-hooks.json` | 1,017 B | Copilot |
| `qoder-hooks.json` | 718 B | Qoder（`UserPromptSubmit` + `PreToolUse` 的 `task|Task` matcher） |
| `cursor-hooks.json` | 322 B | Cursor |
| `claude-band.json` | 64 B | 5.3 新增的 band 面板挂载 |
| `band/board.ts` `logo.ts` `metrics.ts` `register.tsx` `types.d.ts` | — | 本地看板：把每轮成本/轮数/token/复用/测试写成 CSV 再画图 |

`ponytail-runtime.js` 的文件头注释是全仓最有信息量的 20 行：

```js
function isVsCodeCopilotRoot(pluginRoot) { ... }
const isCopilot = Boolean(process.env.COPILOT_PLUGIN_DATA) || isVsCodeCopilotRoot(...)
const isCodex   = !isCopilot && Boolean(process.env.PLUGIN_DATA)
const isQoder   = !isCopilot && !isCodex && Boolean(process.env.QODER_SESSION_ID)
```

它靠**猜环境变量的组合**来识别宿主，每条判断都挂着 GitHub issue 号（#528、#854）。这是"适配 27 个宿主"的真实成本：不是写 27 份实现，是写 27 条 if 和 27 个特例补丁。

### 2.6 `benchmarks/` — 证据链（30 文件 / 261 KB）

```
benchmarks/
├── promptfooconfig*.yaml        promptfoo 评测配置
├── arms/{baseline,ponytail,caveman}.js  三组对照臂
├── behavior.js / behavior.yaml  行为评分
├── correctness.js               正确性评分
├── loc.js                       行数统计
├── agentic/{run,judge,compare,complete,answer,tasks}.py
└── results/  10 份，2026-06 → 2026-10
```

`results/` 十份报告的日期与主题：

| 文件 | 主题 |
|---|---|
| 2026-06-12-caveman-vs-ponytail.md | 与竞品 caveman 对比 |
| 2026-06-12-v4-hardening-vs-caveman.md | v4 加固版 |
| 2026-06-15-llama3.2-local.md | 本地小模型能否承载 |
| 2026-06-16-correctness-gate-fix.md | 正确性门禁修正 |
| 2026-06-16-robustness-audit.md | 鲁棒性审计 |
| 2026-06-17-agentic-safety.md | 安全任务（注入/路径穿越/伪造令牌/限流/坏 CSV/缓存） |
| 2026-06-17-cost-verification.md | 成本核算复现 |
| 2026-06-18-agentic.md | 首轮 agentic 全量 |
| 2026-06-22-issue-245-217-comprehension.md | 两个 issue 的回归 |
| 2026-10-07-agentic.md | v5 最终数字来源 |

**这是整个仓库最值得看的部分**：它把"提示词有效"变成了可复现的对照实验——同一模型、同一批任务、同一次数，有技能 vs 无技能。

### 2.7 `tests/` — 22 文件 / 187 KB

覆盖：`activation-map`、`hooks`、`hooks-windows`、`opencode-plugin`、`copilot-plugin`、`grok-plugin`、`kimi-plugin`、`qoder-plugin`、`gemini-extension`、`hermes-plugin`、`band`、`band-import`、`uninstall`、`package`、`package-scripts`、`loc`、`map`、`behavior`、`correctness`、`commands`、`cursor-hooks`、`openclaw-skills`。

测试对象是**适配器行为**，不是提示词质量。提示词质量靠 benchmarks 验，适配器正确性靠 tests 验——两条线分开。

### 2.8 其余目录

| 目录 | 内容 |
|---|---|
| `assets/` | 55 文件 11.31 MB。logo、基准 SVG、v5 多语言截图、band 面板图、客户 logo。**仓库体积的 96%** |
| `examples/` | 12 篇"最省实现"示例：`csv-sum` `debounce` `deep-clone` `email-validation` `group-by` `infinite-scroll` `modal-dialog` `number-formatting` `rate-limit` `react-countdown` `url-params` + README |
| `i18n/` | 四语 README：`README.es.md` 16,199 / `.ja.md` 18,861 / `.ko.md` 17,218 / `.zh-CN.md` 15,730 |
| `scripts/` | `check-rule-copies.js`、`check-versions.js`、`build-openclaw-skills.js`、`publish-openclaw-skills.js`、`cursor-hooks.js`、`uninstall.js` |
| `pi-extension/` | pi 宿主的 npm 包扩展：`index.js` + `test/` |
| `docs/` | `agent-portability.md`（27 宿主适配矩阵，26 KB）、`cursor-hooks.md` |
| `.github/` | `CONTRIBUTING.md`、`copilot-instructions.md`、`FUNDING.yml`、`plugin/`、`workflows/{test,publish}.yml` |

---

## 3. 它怎么运转

### 3.1 一份规则，三种投递强度

| 档位 | 宿主举例 | 能力 | 实现方式 |
|---|---|---|---|
| **完整插件** | Claude Code、Codex、Qoder、Copilot CLI | 常驻规则 + 档位切换 + 6 个命令 + 状态栏 + 子代理注入 | 生命周期 hook 每轮注入 |
| **skills 档** | pi、Oh My Pi、Kimi、OpenClaw、Goose、Devin | 常驻规则 + 6 个命令，**档位不持久** | 每次调用重新注入 |
| **仅指令** | Cursor 规则、Windsurf、Cline、Kiro、Copilot 仓库文件、DSH、Zed、Amp、Junie | 只有常驻规则 | 宿主自己读 `AGENTS.md` |

降级不是设计选择，是宿主能力逼出来的。文档里写得很直白："No lifecycle hooks, so no persistent /ponytail levels."

### 3.2 核心规则（`AGENTS.md` 原文骨架）

1. 读完任务和它碰到的代码，**列出这次改动必须触达的每一处**：调用方、测试、fixture、配置、导出。这才是范围。额外功能不算。
2. 取第一个能完整工作的方案：需不需要存在 → 代码库已有 → 标准库/平台能力 → 已装依赖 → 能否一行 → 最小可工作实现。
3. 对方案偷懒，不对改动偷懒。调用方、测试、fixture 一个都不能漏。
4. 最短的可工作 diff 才叫短；需要解码的一行不算短。
5. 修 bug 前先 grep 所有调用方，在共享代码里一次修到根因。
6. 新逻辑（分支、循环、解析器、钱、安全）必须留一个小测试。
7. `shortcut: <限制是什么>, <什么时候必须升级>` —— 有已知边界的捷径要落注释。
8. **永不砍**：信任边界校验、防数据丢失的错误处理、安全、可访问性、真实硬件需要的校准、用户明确要求的东西。

每条回复结尾必须有一两行交接信息：跳过了什么、没验证什么、有什么风险。

### 3.3 命令与副作用

| 命令 | 作用 |
|---|---|
| `/ponytail [lite\|full\|ultra\|off]` | 无参数 = 若关闭则按默认档开启，否则报告当前档 |
| `/ponytail band [on\|off\|import]` | 仅 Claude Code。本地看板开关 / 回填历史 |
| `/ponytail-review [target]` | 读**改动涉及的代码**而不是只看 diff；可用 `uncommitted\|staged\|branch\|PR 链接` 限定 |
| `/ponytail-audit [target]` | 全仓同检查，最要紧的排前 |
| `/ponytail-debt` | 把 `shortcut:` 注释收成技术债台账 |
| `/ponytail-gain` | 基准记分板 |
| `/ponytail-help` | 帮助 |

`band` 是 5.3 新增的：每轮往 `~/.config/ponytail/band/<project>.csv` 写一行（成本、轮数、agent 时间、token、复用次数、测试数），可选 webhook 推给团队看板。`webhookUrl` 留空则数据不出本机，`webhookToken` 存系统 keychain。

### 3.4 维护机制（这是工程上最巧的一处）

同一份规则要落在 15 个位置，人工同步必然漂移。所以：

- `scripts/check-rule-copies.js` —— 校验所有副本一致，CI 第一步就跑
- `scripts/check-versions.js` —— 校验 `package.json` / `.claude-plugin/plugin.json` / `plugin.yaml` / `gemini-extension.json` 里的版本号一致
- `scripts/build-openclaw-skills.js` —— `.openclaw/skills/` 是**生成物**，不手改
- `.github/workflows/test.yml` —— Node 22 + Python 3.12 + `pandas`，跑 rule-copies → versions → `npm test` → `python3 benchmarks/agentic/run.py --selftest`
- `.github/workflows/publish.yml` —— tag 触发，走 npm OIDC 可信发布，自动附 provenance，无 token

**"允许复制，但用检查器锁住一致性"** 是一个比"抽象成配置文件"更省事的解法：前者零运行时开销、每个宿主拿到的是纯静态文件；后者要写构建器、要维护模板语法、宿主还不一定认。

### 3.5 安全姿态

README 明写：只从 `DietrichGebert/ponytail`（GitHub）或 `@dietrichgebert/ponytail`（npm）安装；**仓库从不发布 `.exe` 或 `.dll`**；无构建步骤、无二进制产物、无网络回调（webhook 默认关）。

对提示词产品来说这是对的威胁模型：它交付的是要注入模型上下文的文本，最大的风险就是文本被篡改。

---

## 4. 怎么读这个仓库

按信息密度排序：

1. `AGENTS.md`（32 行，规则本体）
2. `benchmarks/results/2026-10-07-agentic.md`（v5 数字的来源与限制）
3. `hooks/ponytail-runtime.js` 头 20 行（适配 27 个宿主的真实代价）
4. `docs/agent-portability.md`（27 行表格，一行一个宿主的坑）
5. `skills/ponytail/SKILL.md`（完整版规则 + 三档位）
6. `scripts/check-rule-copies.js`（怎么防止 15 份副本漂移）
7. `examples/`（12 个"最省实现"的具体样子）

不需要读的：`assets/`（占 96% 体积，全是图）、`i18n/`（四语 README 翻译）。

---

## 5. 这个文件夹和你（boss）的关系

它躺在 `personal-agent\` 这个"参考素材库"里，与 `Tzs` 并列。两个事实值得记一笔：

1. **Tzs 的 `docs/PROJECT-OVERVIEW.md` 与 `feasibility-study/` 20 篇里，一次都没提到 ponytail。** 它是"参考素材"却不是"设计输入"——搬进来大概是因为方法论层面合口味，不是被当作依赖或规格来源。
2. **两者的工程哲学正相反。** ponytail 主张"能不写就不写，一行解决"；Tzs 是 4,421 个 TS 文件、360,582 行、183 个包的重型平台。ponytail 那套阶梯在 Tzs 这种已经建成的代码库里基本无用武之地——它管的是"下一行要不要写"，管不了"已经写了 36 万行"。

它真正能用上的场景只有一个：**给 Tzs 之后的新增改动做约束**，以及 `shortcut:` 台账那套把技术债显性化的做法。

---

## 6. 校验与边界

- 本文所有体积、行数、文件数来自 `Get-ChildItem` / `Measure-Object` 实测，不是估算。
- `hooks/*.js` 只读了文件头与关键判断，**没有逐行执行**；hook 的真实触发行为未在本机验证（无对应宿主环境）。
- `benchmarks/` 只读了 `results/` 的文件名与主题，**没有复跑** `agentic/run.py`，因此 README 里的 `-53% / -41% / -26% / -45%` 是引用作者数据，不是本机复现结果。
- `.openclaw/skills/` 标记为生成物，但**没有运行** `build-openclaw-skills.js` 去验证当前副本是否与 `skills/` 一致（`check-rule-copies.js` 可能覆盖也可能不覆盖这个目录）。
- 风险提示：这套东西的全部效果依赖模型是否遵守 `AGENTS.md`。对弱模型或长上下文场景，规则可能被稀释——作者自己在 `llama3.2-local` 那份报告里测过这件事，具体结论需读原文。
