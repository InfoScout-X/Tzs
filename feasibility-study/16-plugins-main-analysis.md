# 16 · plugins-main（Cursor 官方插件集）源码分析

> 研究规范同 01–14。本文档独立成篇，不改动原有报告。
> 路径缩写：`CP/` = `D:\MyProject\Test.Project\personal-agent\plugins-main\`。
> 与目标产品（Orbit Agent）的关系：**工作流插件与集成资产仓库**。一方插件提供编排/评审/记忆工作流设计，third_party 提供现成 MCP 集成配置；均非 Cordis 运行时实现。

## 1. 项目定位与形态

- **身份**：Cursor 官方插件仓库（github.com/cursor/plugins，`CP/README.md:1-3`）。每个插件是根目录下独立目录，自带 `.cursor-plugin/plugin.json` 清单。
- **规模核实**：一方插件 20 个（advisor、agent-compatibility、cli-for-agent、continual-learning、create-plugin、cursor-sdk、cursor-team-kit、docs-canvas、dyl-stack、grok-voice、orchestrate、origin-apps、pr-review-canvas、pstack、ralph-loop、teaching、thermos 等）+ `third_party/` **142 个** SaaS 集成插件 + `schemas/`（plugin/marketplace JSON Schema）+ `harness/`（pstack 的 claude-code 移植版）+ `scripts/`。
- **插件解剖**（以 advisor 为例，全目录核实）：`.cursor-plugin/plugin.json`（name/version/license/skills/agents/hooks 指针）+ `skills/*/SKILL.md` + `agents/*.md`（子代理定义）+ `hooks/hooks.json` + shell 脚本 + LICENSE + CHANGELOG。
- **清单 schema**（`CP/schemas/plugin.schema.json`，draft-07）：required 仅 name（kebab-case 正则）；组件指针 skills/agents/hooks；`minClientVersions` 按客户端标识声明最低版本——与 DSH manifest 的 `engines.dsh` 预检思想同构。

## 2. 关键机制（源码核实）

### 2.1 hooks 协议（advisor，`CP/advisor/hooks/hooks.json` 全文）

- 事件：`afterFileEdit` / `afterAgentResponse` / `subagentStop`（带 matcher `^advisor-subagent$`）/ `stop`（带 `loop_limit: 3`）。
- 执行体：**shell 命令**（`bash "${CURSOR_PLUGIN_ROOT}/hooks/*.sh"`）——mark-pending / capture-response / record-consult / stop-hook 四脚本构成"编辑后标记→响应捕获→子代理咨询记录→停机前强制咨询"闭环。
- 工作流语义：advisor = 在重大决策前/卡壳时/宣布完成前咨询更强模型；advisor 子代理拿完整 briefing + 对话转录，返回指导，主模型继续干活（plugin.json description）。
- **对照 Cordis**：这些事件对应 DSH 的 session/tool 事件流；shell hook 是跨进程弱契约，Cordis 事件是进程内强契约（5 种 dispatch）。移植时 hook 逻辑应改写为插件内事件监听，而非保留 shell 桥。

### 2.2 orchestrate——文件状态驱动的并行编排（已实现，含真实 CLI）

- 提示词层：`skills/orchestrate/prompts/`（root/subplanner/worker/verifier + andon-block/slack-block/failure-handoff/empty-error-handoff/finished-no-handoff/loop-hygiene）+ `references/`（dispatcher/handoffs/planner/spawning）。
- **代码层**：`scripts/cli.ts`（Bun 入口）→ `cli/`：task.ts 20.2KB、util.ts 17.1KB、inspect.ts 7.6KB、comments.ts 10KB、forensics.ts 5.3KB、andon.ts 3.8KB——**约 65KB 真实 TypeScript 实现**，不是纯提示词。
- 状态契约：`schemas/state.schema.json`（rootSlug + tasks[]：name/type∈{worker,subplanner,verifier}/branch/startingRef/dependsOn…，注释明示"Live task rows; read-only unless you must edit by hand to unstick state"）+ `plan.schema.json`。**每任务一个 git branch**，依赖图驱动 dispatch。
- 与 SA 编排的本质差异：orchestrate 是**提示词+文件状态+git 分支**的轻编排（宿主云代理执行），SA 是**单写者事务内核+持久副作用队列**的重编排。二者理念互补（handoff 契约/andon 阻塞/verifier 角色），但**状态机不可混用**——Orbit 已有 SA Engine，orchestrate 只借鉴契约设计。

### 2.3 ralph-loop——自参照迭代循环（`CP/ralph-loop/skills/ralph-loop/SKILL.md` 头 30 行）

- 机制：同一任务提示词每轮喂回，Agent 看见自己上一轮产出；状态文件 `.cursor/ralph/scratchpad.md`（frontmatter：iteration/max_iterations/completion_promise）；完成判据是显式"completion promise"文本。
- 风险特征：max_iterations 默认 0=无限——成本失控风险由宿主 stop hook 类机制兜底。Orbit 若引入此技能，必须接 Watchdog 的 no_progress/budget 契约（06 §5）。

### 2.4 continual-learning——转录挖掘→AGENTS.md 记忆（全文核实）

- 父技能只做编排：调用 `agents-memory-updater` 子代理挖掘历史转录、以高信号 bullet 更新 AGENTS.md；guardrails 明确"父流程不挖转录不改文件、不绕过子代理"（SKILL.md:20-25）。
- **与 AME 的冲突点**：AME 规格明确"不自动改 AGENTS.md"（02 §6）。借鉴其"挖掘委托给隔离子代理"的模式，落点改为 AME Operation 受控写入，而非直接编辑项目文件。

### 2.5 thermos / pstack / dyl-stack——评审与工程风格

- thermos：两个评审子代理（thermo-nuclear-review / code-quality-review）+ 三个技能，并行子代理深审（安全/正确性/严苛质量 rubric），可选 merge-ready PR 流（README 表 + agents 目录核实）。
- pstack/dyl-stack：工程方法论技能集（根因优先、设计前算法、 terse verified delivery）；`harness/pstack/claude-code/` 是同一内容的 Claude Code 移植（含 10 章 guide）——**一份内容多宿主分发**的实例，与 EGM 打包模式互证。

### 2.6 third_party——MCP 包装器（142 个）

- 解剖（github 为例，全目录核实）：`mcp.json` + `.cursor-plugin/plugin.json` + LICENSE + README + logo，**无代码**。
- `mcp.json`：`{"mcpServers":{"github":{"type":"http","url":"https://api.githubcopilot.com/mcp/","headers":{"Authorization":"Bearer ${GITHUB_PERSONAL_ACCESS_TOKEN}"}}}}`——HTTP MCP + 环境变量凭据。
- 覆盖：Google 全家桶、GitHub、Playwright、Salesforce、HubSpot、Zoom、X、Todoist、Calendly、Coda、Semrush、Xero 等（README 表 80+ 行核实）。
- **对 Orbit 的价值最直接**：DSH mcp-client 本就支持 MCP，这些 mcp.json 可作为**MCP 服务器预设目录**几乎原样引入（改凭据注入为 DSH credentials 服务）。

## 3. 能力映射与复用分级

| 能力 | 源码位置 | 实现方式 | 复用程度 | 分级 | 方案 |
|---|---|---|---|---|---|
| MCP 集成预设（142 个） | `third_party/*/mcp.json` | HTTP/stdio MCP 配置 | 高 | **A/B** | 配置内容直接入库为 MCP 预设；凭据改 DSH credentials；逐个核实 LICENSE 与服务 ToS |
| advisor 咨询工作流 | `advisor/skills+agents+hooks` | 技能+子代理+shell hooks | 高 | **B** | 技能/人格内容移植；hooks 改写为 Cordis 事件监听；接 Orbit assessor/多模型路由 |
| orchestrate 契约设计 | `orchestrate/schemas/*.json`、`prompts/`、`references/` | plan/state schema + handoff 提示词 | 中 | **C** | 借鉴 handoff/andon/verifier 契约丰富 SA 编排；**不引入其文件状态机**（单写者冲突） |
| orchestrate CLI 实现 | `orchestrate/scripts/cli/`（65KB TS） | Bun CLI + git 分支 | 低 | **C/D** | Bun 运行时+云代理绑定+与 SA Engine 职责重叠；不移植 |
| ralph-loop 迭代技能 | `ralph-loop/skills/ralph-loop/SKILL.md` | scratchpad 状态文件 | 中 | **B** | 移植为 Orbit 技能，强制接 Watchdog 预算/进展契约 |
| continual-learning 挖掘模式 | `continual-learning/skills+agents` | 子代理委托 | 中 | **C** | 借鉴委托模式；写入落点改 AME Operation（不改 AGENTS.md） |
| thermos 评审人格 | `thermos/agents/*.md` | 评审子代理提示词 | 高 | **B** | 并入 Orbit 评审人格库（与 EGM 人格互补） |
| 插件清单 schema | `schemas/plugin.schema.json` | JSON Schema draft-07 | 中 | **C** | 参考 minClientVersions/组件指针设计；Orbit 清单以 DSH manifest v1 为准（07） |
| hooks 协议 | `advisor/hooks/hooks.json` | shell 事件桥 | 低 | **C** | 事件语义映射到 Cordis events；不保留 shell 桥 |
| cursor-sdk/origin-apps/grok-voice | 各目录 | Cursor 专有 SDK/API 技能 | 低 | **D** | 平台绑定，与 Orbit 无关 |

## 4. 许可证审查

- **根目录无 LICENSE**（仅 .gitattributes/.gitignore/README.md，已核实）——许可以**每插件目录**为准。
- 已抽样核实：advisor/LICENSE = MIT（Copyright (c) 2026 Cursor）；thermos 有 LICENSE；third_party 142 目录各有 LICENSE 文件（142 个，计数核实）。作者含 Cursor、Eric Zakariasson、Lauren Tan、Dylan Gattey 等（README 表）。
- **待确认**：未逐一读取全部 162 份 LICENSE 文本；引入任一插件前必须读其 LICENSE（尤其个人作者插件与 third_party）。third_party 的 MCP 服务端是各厂商 SaaS，**服务 ToS/凭据授权独立于仓库许可证**。
- 义务：MIT 保留版权与许可声明；无根许可证意味着"仓库整体聚合"的再分发需按插件粒度处理。

## 5. 风险与待确认

1. **编排双状态机风险**（最高）：orchestrate 的文件状态+git 分支模型与 SA 单写者内核不可并存于同一任务域；只取契约设计（C 级），已在 12 R19 单写者纪律覆盖。
2. hooks 的 shell 执行体在 Windows 需 bash 依赖——Orbit 改写为进程内事件监听后消除此问题。
3. ralph-loop 无限迭代成本——必须接 Watchdog（06 §5）后才可上架。
4. third_party MCP 端点可用性/认证方式随厂商变化（如 github 用 api.githubcopilot.com 端点）——引入时逐个连通性验证。
5. orchestrate CLI 为 Bun 运行时（bun.lock），与 Orbit Node 基线不同——不移植即无冲突。
6. 全部 162 份 LICENSE 未逐读（抽样 MIT）——**引入前逐读**，标记待确认。