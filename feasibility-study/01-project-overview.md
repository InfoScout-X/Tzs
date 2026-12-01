# 01 · 项目总览与总体可行性结论

> 研究日期：2026-11-26 · 研究性质：源码级技术可行性研究（未修改任何原项目源码，未开始产品实施）
> 证据约定：本文所有源码路径均为本地真实路径。`DSH/` = `D:\MyProject\Test.Project\personal-agent\deepseek-harness-master\`；`SIG/` = `D:\MyProject\Test.Project\personal-agent\sig-main\`；`CC/` = `D:\MyProject\Test.Project\personal-agent\claude-code-main\`；`SA/` = `D:\DeepSeek_Harness_tools\plugins\superagent\dsh-superagent-prototype-main\`；`SA2/` = `D:\DeepSeek_Harness_tools\plugins\superagent\dsh-superagent-v2-dev\`；`CF/` = `D:\DeepSeek_Harness_tools\plugins\ContextForge\`；`AME/` = `D:\DeepSeek_Harness_tools\plugins\AME\`。

## 1. 项目定位

开发一个**独立的、Cordis 原生的桌面端 AI Agent**：

- 以 DSH 的 Cordis 插件化架构为运行时基础，坚持 Everything is a Plugin。
- 复用多个成熟开源项目的核心源码与设计，而非拼接多个完整 Agent。
- 不依赖 DSH 主程序持续更新，但兼容 DSH 插件生态（分级兼容，见 07）。
- 继承 SuperAgent Prototype 的编排理念：单写者事务内核、持久副作用队列、Worker/Assignment 执行模型、最小化人类注意力（`SA/docs/000-philosophy.md`）。

## 2. 总体可行性结论

**可行，且复用成本显著低于预期。** 核心依据：

1. **Cordis 运行时已被 DSH 完整 vendor 化，全部 MIT。** `DSH/vendor/` 含 cordis、loader、include、group、hmr、timer、logger-console、cosmokit、schemastery 九个包，上游 commit 与本地修改逐条记录（`DSH/vendor/README.md`）。独立产品可直接以这套 vendor 源码为运行时地基，**天然不依赖 DSH 主程序**。
2. **DSH 本体即是一个"一切皆插件"的完整实现**（MIT，`DSH/LICENSE`）：Agent Loop、LLM、工具、会话、沙箱、审批、子代理、MCP、压缩、技能等全部是可替换插件（`DSH/packages/core|llm|shell|sandbox|interaction|subagent|mcp|compaction/`）。新产品可以"继承插件集 + 自建编排层"的方式独立，而不是重写基础设施。
3. **DSH 桌面端已实现目标产品要求的进程解耦**：Electron 壳 + 独立 Host 子进程（Node IPC），Cordis 运行时在 Host 中，UI 只是 Web 客户端（`DSH/apps/desktop-host/src/index.ts:21-65`、`DSH/apps/desktop/package.json` electron ^44.7.0）。该模式可直接继承。
4. **SuperAgent Prototype 的编排内核与 Cordis/DSH 服务边界清晰**，其 `src/core` 零 I/O、零外部依赖（`SA/docs/007-architecture.md` 依赖规则），移植到新运行时不需要改动领域逻辑，只需替换 Executor 适配层。

**主要条件与风险**（详见 12）：

- **CC 源码直接复用 + 标识改写**：claude-code-main 的 `mods/`（7 个内置插件）、`mods/types/`（插件 API 声明）与 `examples/`、`scripts/` 可直接移植进 Tzs。移植后**标识性代码必须改写**：包名、插件 id、事件名词、`tier` 取值、配置目录与环境变量、拒绝文案、注释，统一换成 Tzs 自己的命名（改写表见 15）。
- **ContextForge 与 AME 没有源码**，只有实施级规格书。它们是"待实现的蓝图"，不是"可复用的实现"（`CF/`、`AME/` 目录全量核实）。
- **Watchdog 需区分三个事实**：SA 原型无名为 Watchdog 的组件（监督由 HealthBoard/Passes/Effects 重试/后台时限承担）；SA2 规格定义了完整 Watchdog 契约但源码仅存错误码常量（`SA2/src/core/coordinator.ts:46`）；SIG connector 有一个**已实现且有测试**的进程级 StallWatchdog（`SIG/apps/connector/src/watchdog.ts`），但仅支持 macOS/Linux。
- **兼容层是最大工程成本**：DSH 插件依赖的服务面很宽（SuperAgent 一个插件就 inject 了 11 个服务，`SA/src/index.ts:8`）。兼容策略必须是"保留 DSH 服务契约"而非"翻译 DSH 服务"。

## 3. 候选项目形态速览（源码核实）

| 项目 | 实际形态 | 许可证 | 对目标产品的价值 |
|---|---|---|---|
| SIG | Cloudflare Workers/Durable Objects 云端个人 Agent（steward）+ 本地 connector 守护进程 + zod WS 协议包 | MIT（根与 connector；关键依赖 pi 系列待确认） | connector 的 WorkerManager、StallWatchdog、配对/心跳/断线协议；多机协同设计 |
| Claude Code (CC) | 官方支持仓库：7 个内置 mods 源码（sec-default/diff/easel/telemetry/agents-md/privacy/hipaa-default）+ 插件 API 类型（`mods/types/claude-code.d.ts`，21695 行）+ 示例/脚本；引擎本体闭源 | 源码直接复用（标识改写为 Tzs 命名，见 15） | hooks 中间件 `register(on)` + `($, e, next)`、mod 分层 seating、出站 DLP、插件契约测试套件，整体可移植 |
| DeepSeek Harness | 完整 pnpm monorepo：vendor Cordis 栈 + 56 个包组 + CLI/Web/Desktop 应用 | MIT（vendor 均 MIT 且保留上游 LICENSE） | 运行时地基 + 绝大多数基础设施插件 + 桌面进程模型 + 插件生态契约 |
| ContextForge | 仅规格：V1/V2 规格书 + DSH 生态审查报告 | 用户自有文档 | Context 工程七模块（M1–M7）实施蓝图 |
| AME | 仅规格：V1 规格书 + 任务拆解 + 审查报告 + DSH 文档转储（_scratch） | 用户自有文档 | 记忆引擎九能力（S1–S9）实施蓝图；_scratch/docs 是高价值 DSH 中文架构参考 |
| SuperAgent（架构参考） | 原型：完整 DSH bundle 源码 + 9 篇编号设计文档 + ~50 个测试文件；v2-dev：演进中源码 + 事件驱动规格 v2.0.5 | MIT | 编排内核（Engine/Effects/Ticket/Assignment）、Worker 执行模型、Source 协议、面板模式 |

## 4. 设计原则（继承 + 修正）

1. **Cordis 是实际运行时**，不是插件加载器：所有能力通过 Service/Event/Effect/Inject 组织（理论依据：arXiv:2608.25512 的 revertible effects + reactive coeffects，已核实论文存在）。
2. **单一 Agent Runtime**：统一在 DSH 的 `Agent` 抽象 + `ReactLoopAgent` 实现上（`DSH/packages/core/agent/`、`DSH/packages/core/agent-loop/src/agent.ts:112`）。SIG 的 worker-manager 不引入第二套运行时，外部 CLI Agent（pi/Claude Code）走 DSH 已有的 subagent provider 通道（`DSH/packages/subagent/subagent-claude-code|codex/`）。
3. **单写者 + 事务 + 持久副作用**：继承 SA 的 Engine/Store/Effects 三件套（`SA/src/core/engine.ts`、`SA/src/app/store.ts`、`SA/src/app/effects.ts`）。
4. **Context ≠ Memory**：ContextForge 管"这一次构建选什么"，AME 管"跨会话沉淀什么"，边界与通信见 09。
5. **UI 不承载 Agent 逻辑**：Host 独立生命周期，UI 关闭按任务策略决定后台任务去留（继承 DSH desktop-host 模型 + SA 的 resume 语义）。
6. **复用即改造**：CC 源码直接复用，但标识性代码一律改写为 Tzs 命名（15）；SIG steward 云端运行时不移植；复用分级见 03。

## 5. 报告索引

| 文件 | 内容 |
|---|---|
| 02-source-code-analysis.md | 五候选项目 + SuperAgent 的源码分析（调用链级） |
| 03-capability-mapping.md | 能力映射表 + A/B/C/D 复用分级 |
| 04-architecture-design.md | 目标整体架构 |
| 05-plugin-system.md | 插件体系设计 |
| 06-agent-runtime.md | Agent Runtime 与编排内核设计 |
| 07-dsh-compatibility.md | DSH 插件兼容方案与兼容等级 |
| 08-desktop-application.md | 桌面技术选型与进程模型 |
| 09-context-and-memory.md | 上下文工程与记忆系统 |
| 10-security-and-permission.md | 安全、权限、沙箱 |
| 11-technology-stack.md | 技术栈与版本建议 |
| 12-risk-assessment.md | 风险与架构冲突 |
| 13-development-roadmap.md | 开发路线 |
| 14-final-feasibility-report.md | 最终结论与推荐方案 |
| 15-cc-reuse-and-naming.md | CC 源码复用范围 + Tzs 标识改写总表 + 一致性门禁 |

## 6. 无法确认事项（汇总，详见各报告）

- SIG 依赖 `@earendil-works/pi-ai`、`pi-coding-agent`、`pi-durable`、`agents` 的许可证未逐一核实（本地无其 LICENSE 全文）→ **待确认**，影响 SIG 相关代码的分发。
- SA2（v2-dev）处于开发中，含大量 `.bak`/shadow 快照与临时脚本，其"已实现"边界以 src 现存代码为准；Watchdog/Lease 等契约**规格已定义、实现未落地**。
- DSH 版本为 0.2.2-rc.5（预发布），服务契约在 0.2.x 内仍有破坏性变更先例（`SA/src/executor/background.ts:19-28` 记录了 subagents API 在 0.2.2 的变形）→ 兼容层必须锁定版本基线。