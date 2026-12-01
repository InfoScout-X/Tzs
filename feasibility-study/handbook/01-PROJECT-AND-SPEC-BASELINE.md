# 卷一 · 项目现状深度调查、原规格全量映射与差距分析

> 所属手册：[总目录](./00-INDEX.md) · 主规格：[TZS-SPEC-19 v1.4](../19-dsh-ecosystem-integration-and-ponytail-spec.md) · 上位规格：[00-specification-v3.md](../00-specification-v3.md)
> 证据原则：本文所有现状、版本号、行号、门禁退出码均来自本轮直接读取源码与执行命令的实测结果；未经运行确认的条目明确标注 `[待确认]`。

---

## 1. 现有项目全面调查

### 1.1 工作区拓扑与 `Tzs/` 目录结构

工作区 `D:\MyProject\Test.Project\personal-agent\` 共含 15 个平级目录（**全部无 `.git` 目录**，无法使用 `git log` / `git diff` 回溯变更历史）：
- **唯一自研本体**：`Tzs/`（`@tzs/root`，剪枝后 9,540 个文件）。
- **14 个上游参考目录**：`deepseek-harness-master`、`superagent`、`claude-code-main`、`sig-main`、`Context-Engineering`、`Memory-Engineering`、`Orchestration-Engineering`、`Execution-Engineering`、`Feedback-Engineering`、`prompt-engineering`、`plugins-main`、`skills-main`、`elephant-goldfish-model-main`、`ponytail-main`（研究结论见 [卷二](./02-UPSTREAM-SOURCE-RESEARCH.md)）。
- **只读外部操作者目录（不属于仓库）**：`D:\DeepSeek_Harness` 与 `D:\DeepSeek_Harness_tools`。

`Tzs/` 真实结构（实测）：
- **`apps/`（4 个可执行应用）**：
  - `apps/cli`（`@tzs/cli`，`bin: tzs`，入口 `src/bin.ts`）
  - `apps/desktop-host`（`@tzs/desktop-host`，`bin: tzs-desktop-host`，入口 `src/index.ts`）
  - `apps/desktop`（`@tzs/desktop`，Electron 主进程 `electron/main.ts` + 封装 `src/index.ts`）
  - `apps/web`（`@tzs/web-frontend`，Vite SPA `src/main.tsx` + `client-packages.json` 77 模块清单）
- **`packages/`（46 组 / 288 个 workspace 包）**：涵盖 `orchestration/*`、`agent/*`、`context/*`、`session/*`、`session-query/*`、`api/*`、`typert/*`、`platform/*`、`boot/*`、`execution/*`、`fs/*`、`shell/*`、`sandbox/*`、`terminal/*`、`jobs/*`、`interaction/*`、`subagent/*`、`team/*`、`mcp/*`、`lsp/*`、`browser-use/*`、`spill/*`、`storage/*`、`client/*`（72 包）、`experimental/*`（3 个包在当前树）、`document/office-kit` 等。
- **`vendor/`（9 个 source-vendored Cordis 内核包）**：`cordis`、`cosmokit`、`schemastery`、`loader`、`include`、`group`、`timer`、`hmr`、`logger-console`（全部 `@tzs/*` 作用域，V1–V30 补丁日志见 `vendor/README.md`）。
- **`mods/`（7 个治理扩展模块，非 workspace 包，无 `package.json`）**：`tzs-agents-md`、`tzs-compliance`、`tzs-diff-view`、`tzs-easel`、`tzs-outbound-guard`、`tzs-policy-seat`、`tzs-telemetry`，契约形式为 `.tzs-plugin/plugin.json` + `hooks/hooks.json` + `hooks/register.ts`（导出 `register(on: On)`，类型源自根 `types/tzs-plugin-api.d.ts`）。
- **其他重要目录**：`native/system/`（C11 + TS N-API 子仓）、`profiles/`（`cordis.yml`、`llm.yml`）、`presets/`（40 份 `SKILL.md` + 142 条 MCP 预设 `catalog.json`）、`scripts/`（构建/生成/打包/门禁）、`tools/`（`identity/`、`slots/`、`port/`、`aliases/`）、`docs/`、`feasibility-study/`。
- **根目录缺口与残留**：无 `.git`、无 `README.md`、无 `AGENTS.md`/`TZS.md`；存在 8 个残留 `tsconfig*.tsbuildinfo`、9 个临时 `_slot*.mjs` 探针文件（8 个 `_slot-*.mjs` 与 `_slotmap-ast.mjs`）、48 个 `scripts/.probe*` 探针及 18 个残留 `*.dsh-bak*` 备份文件。

### 1.2 技术栈与实测版本

| 层级 | 选型与版本（实测） | 关键实现约束 |
|---|---|---|
| 运行时 | Node.js `v24.22.3`（要求 `>=24.9.0`） | 依赖内置 `node:sqlite` (`DatabaseSync`) 与原生 TS 类型擦除 |
| 包管理 | `package.json` 锁 `pnpm@11.28.5`；本机实装 `12.14.0` | **版本不一致**；S22.1 必须用 `11.28.5` 复现发布门禁 |
| 语言与模块 | TypeScript `6.0.3`，ESM only (`"type": "module"`) | `allowImportingTsExtensions` + `rewriteRelativeImportExtensions`；TS6 移除了 `baseUrl` |
| 微内核 | Cordis `4.0.0-rc.12` + Schemastery `3.18.0` + Cosmokit `1.8.1`（vendored） | 对象身份决定服务单例，`pnpm-workspace.yaml` 用 `overrides` 强制单份 link |
| 构建与校验 | `tsdown 0.22.2` + `tsc -b` + `oxlint 1.81.0` + `oxlint-tsgolint 7.0.2001` | Windows 16 GiB 内存必须 `--serial` |
| 测试框架 | `vitest 4.1.11`（unit / contract / conformance / e2e 四条 lane） | unit lane 排除 `mods/` 与 `contract/conformance/e2e` |
| 桌面与打包 | Electron `44.7.0`（本机 `D:\PATH\electron`，`node_modules/electron` 不存在）+ NSIS `v3.11` | `scripts/package-win-exe.ts` 负责离线 `.exe` 组装 |
| 原生与前端 | `koffi 3.1.1`、`sharp 0.35.5`、`node-pty 1.2.0-beta.15`、React `18.3.1` + Vite `8.2.2` + zustand `~4.5.7` | `xlsx` 来自直链 CDN tarball（离线无法安装）；`@tzs/libreoffice-kit` 指向 MPL-2.0 包 |

### 1.3 核心模块职责、依赖扇出与体量重心

- **被依赖扇出 Top 6**：`@tzs/agent-loop`（110）、`@tzs/api-session-controller`（92）、`@tzs/client-ui-chat`（84）、`@tzs/api-remotes`（79）、`@tzs/client-ui-conversation`（77）、`@tzs/client-ui-workspace`（64）。
- **单文件复杂度重心**：
  - `apps/desktop-host/src/direct-chat.ts`（3,101 行）：Direct Chat 会话管理器、独立 Cordis `Context`、工具/审批/提问/流式投影。
  - `packages/orchestration/core/src/engine.ts`（2,468 行）：单写者工单与触发器事务状态机。
  - `packages/orchestration/api/src/routes.ts`（2,372 行）：Loopback `/api/v1` HTTP 路由分发器（鉴权/限流/超时/JSON 错误信封）。
  - `packages/api/gateway/src/index.ts`（1,741 行）：Typert RPC Gateway 与 `$events` StreamMux。
  - `packages/session/session/src/index.ts`（1,565 行）：Session v4 事件日志、Header 校验与 v0→v4 迁移链。
  - `packages/agent/llm/src/registry.ts`（1,494 行）：`LlmRegistry` + `LlmService` + 上下文画像计算。
  - `packages/boot/plugin-manager/src/index.ts`（1,469 行）：`PluginManager`（pnpm 子进程、`RESTORED_FILES`、`selectBundle`、`bundleRows`）。

### 1.4 核心业务流程、数据流与控制流

1. **三库四域存储边界（`apps/desktop-host/src/index.ts`）**：
   - **域 A（Session v4）**：`<stateDir>/sessions/*.jsonl` + `sessions.sqlite`，由 `ownerKind`（`direct` / `superagent-router` / `superagent-worker`）隔离。
   - **域 B（Orchestrator SQLite v11）**：`<stateDir>/orchestrator.sqlite`，由 `@tzs/core` `Engine` 同步单写者独占写入，16 张 `STRICT` 表 + 部分唯一索引。
   - **域 C（Workbench & Runtime）**：`<stateDir>/agent-runs.sqlite`（运行事件、工作区、模型默认、偏好、外部插件启用态）+ `<stateDir>/memory/ame.sqlite`（AME FTS5 Trigram 记忆）。
   - **域 D（Spill & Credentials）**：`<stateDir>/spill/` + `<stateDir>/llm/`（`0o600` `CredentialVault` 与账号池探针）。
2. **Single-Port Loopback 流量分发链（`apps/desktop-host/src/index.ts:560-656`）**：
   - HTTP：`POST/GET /api/v1/*`（`routes.ts` 鉴权） → 未命中进 `combinedFallback` → ① `DesktopPluginHost.handleRpc`（Typert `/api/<ns>/<method>` + 上传）→ ② `DesktopPluginHost.handleHttp`（外部插件 `ctx.webServer`）→ ③ `webFallback`（Vite SPA + combo JS）。
   - WebSocket：同端口挂载 `Typert StreamMux`（`REMOTE_STREAM_MUX_PATH`）与 `Terminal PTY WS`（`directChat.attachWebSocketServer`）。
3. **统一 Agent 执行流（`packages/agent/agent-loop/src/agent.ts`）**：
   - `ReactLoopAgent` 驱动 Direct Chat（`maxSteps = 100`）与 `ReactLoopWorkerAdapter`（`maxSteps = 48`）。
   - 流程：`inbox.claim` → `preStep`（`tools.resolve` → `systemPrompt.assemble` → `agent/pre-step` waterfall）→ `step`（`prepareRequest` → `buildRequest` 冻结消息 → `llm.stream` → `AssistantStreamAttempt` 落盘 → `contextForge.observeAssistantUsage` → `tools.execute` + `ToolCallRecovery`）。

### 1.5 现状分类总表（已实现 / 需修改 / 需补充 / 需重写）

| 子系统 | 判定 | 源码证据与根因分析 |
|---|---|---|
| Cordis vendor 9 包 + `app-boot` + `profile.ts` | **已实现（部分需衔接）** | `app-boot/profile.ts` 已完全实现 `tzs.bundle.patch` / `tzs.profile.bundles` 层叠；无需重写 |
| Orchestrator Core/Store/Watchdog/Sources | **已实现（严禁破坏）** | Schema v11、8 状态机、`Decider`、Passes/Effects/Outbox 均已闭环；S17–S22 不得修改 Schema v11 |
| S13–S16 槽位/引导图/Typert RPC/插件热加载 | **已验收通过** | `tzs-spec-19-s16-review-v1.4.txt` 已通过真实 Electron 全项验收 |
| `PluginManager` + `PluginInstaller` + Bundle 路由 | **需修改 + 需补充（S17）** | `PluginManager` 存在但写死了 `dsh.profile.bundles` / `manifest.dsh?.bundle`；`desktop-host` 只用审批桩 `PluginInstaller`；缺少 `D1 bundle-installer.ts` 版本化 WAL 操作日志与 `/api/v1/plugins/bundles` 三接口 |
| `SettingsForms` + `DesktopPluginHost` 设置可见性 | **需修改 + 需补充（S18.1）** | `SettingsForms` 缺类型化只读方法 `settings.get(ns)`；`plugin-host.ts:366` 的 `availableServices` 未包含 `'settings'`，且无 `tzs.plugins` 只读投影插件 |
| ContextForge + Compaction + `/compact` + AME | **需修改 + 需补充（S18.2–S18.6）** | `SelectionLedger` 从未在生产路径实例化；`direct-chat.ts:2253` 的 `/compact` 仍用 `events.length * 42` 假压缩；`DirectChatService` 与 `ReactLoopWorkerAdapter` 未挂 `BasicCompactionEngine` / `ToolResultPruner` / `spill-policy`；`context-ame-bridge.ts` 未强制要求可信 `scope` |
| `mods/` 加载器与 `mods/tzs-ponytail` | **需补充（S19）** | 实测全仓 `packages/` 与 `apps/` 无扫描 `.tzs-plugin` / `hooks.json` 的运行期加载器；需新建最小 Cordis Mod Hook Bridge 与 `mods/tzs-ponytail` |
| `check:reuse` 复用门禁与独立性清理 | **需修改 + 需补充（S20）** | 缺 `scripts/check-reuse-evidence.ts`；存在 `packages/client/locale/src/locales/{de,en,es,fr,ja,pt,ru,zh}.ts` 8 份语种的 DSH `brand.localBuild`（含 `zh.ts:34`）、`DSH_CLIENT_*` 构建期注入/多端消费链路、`llm-runtime.ts:227` 硬编码路径、`package-win-exe.ts` 工具环境变量名不对齐等 |
| `tzs-base` 内置 Bundle 与默认 Profile | **需补充（S21）** | `profiles/cordis.yml` 仅含 `@tzs/echo`，内置能力尚未组装为可卸载的 `tzs-base` bundle |

### 1.6 实测前置技术债务清单（`PRE-01`–`PRE-05`）

| 编号 | 实测命令与结果 | 精确源码位置与根因 | 处置归属 |
|---|---|---|---|
| **PRE-01** | `pnpm run verify:third-party-notices` 与 `pnpm test` 中 `gen-third-party-notices.spec.ts` **FAIL (exit 1)** | `packages/document/office-kit/package.json:39,56` 依赖 `npm:@deepseek-ai/libreoffice-kit@0.2.4`（**MPL-2.0**），触发 `scripts/gen-third-party-notices.ts:250` 非宽松许可证拒绝；而 `office-kit` 已被规格 §2.2 明确排除 | 须在 `S20.3` / `S22.1` 前移除 `office-kit` 从 workspace 或隔离其依赖并重生成 `THIRD_PARTY_NOTICES.md` |
| **PRE-02** | `pnpm run lint` **FAIL (exit 1)**: 4 errors, 199 warnings | 4 errors 均继承自 `packages/typert/generator/tests/fixtures/type-model/tsconfig.base.json:9-10`（`"noEmit": true`、`"baseUrl": "."` 被 `packages/{write,client,host}/tsconfig.json` 继承）：含 3 条 `Option 'baseUrl' has been removed` 与 1 条 `Referenced project '.../packages/host' may not disable emit`（指向 `packages/client/tsconfig.json:9`）；另 199 warnings 为 `unused oxlint-disable` | 须在 `S22.1` 门禁全绿前清理（移除 `tsconfig.base.json` 废弃 `baseUrl` 并同步调整相对 `paths`，且在 `packages/host/tsconfig.json` 单独覆盖 `"noEmit": false`；逐条清理过期 disable 注释） |
| **PRE-03** | `pnpm run typecheck` / `build` **FAIL (exit 1)**: 13 条 TS 错误（5 个文件，`npx tsc -b tsconfig.host.json` 实测） | ① `apps/desktop-host/tests/s10-direct-chat-fullstack.spec.ts`：3 条（`:638` TS2769 `Buffer`→`BodyInit`，`:870,871` TS2379 `exactOptionalPropertyTypes`）；② `packages/api/session-controller/tests/continuation.host.spec.ts`：1 条（`:11` TS6307 跨端引用）；③ `packages/api/session-controller/tests/remote-access.host.spec.ts`：6 条（`:203,204,220,227,228,256` 过期 mock 形状）；④ `packages/api/session-controller/tests/session-cold.host.spec.ts`：2 条（`:624,633` 过期 mock 形状）；⑤ `packages/api/session-controller/tests/session-skills.host.spec.ts`：1 条（`:8` TS2307 `Cannot find module '@tzs/skill'`） | 须修复过期测试夹具与 tsconfig 引用，严禁删测试或降标准（见质量控制第 6 条） |
| **PRE-04** | `node tools/identity/gate.mjs .` **FAIL (exit 1)**: **2,604 处命中** | 实测命中源：① `.tmp-qa/s166-v14/`（S16 验收遗留副本未清理，占 2,500+ 条）；② 48 个 `scripts/.probe*` 临时探针（含命中门禁的 `.probe-s16-gap.mjs`、`.probe-wb-shadow.mjs` 等）及 18 个 `*.dsh-bak*` 备份文件；③ `scripts/bundle-desktop-host.ts:152` 注释；④ 根目录 9 个 `_slot*.mjs`（其中 6 个命中 identity 门禁）；⑤ `packages/client/web/src/index.ts:358,375` `__DSH_BOOT__`。<br>**门禁漏检项**：`packages/client/locale/src/locales/{de,en,es,fr,ja,pt,ru,zh}.ts` 全部 8 份语种 `brand.localBuild`（含 `zh.ts:34`）；`DSH_CLIENT_*` 构建联动链路（`packages/client/tsdown.client.ts:97` 构建期注入前缀 `CLIENT_BUILD_ENV_PREFIXES = ['TZS_CLIENT_', 'DSH_CLIENT_']` + 6 个客户端消费文件 + 1 个 Node 侧消费文件 `packages/client/modules/src/index.ts:698` 及单测 `node-half.client.spec.ts:369` + 5 组中英文 README 共 10 文件）；`apps/desktop-host/src/llm-runtime.ts:227`（硬编码 `D:\DeepSeek_Harness_tools`） | 清理 `.tmp-qa`、9 个 `_slot*.mjs`、48 个 `.probe*` 与 18 个 `*.dsh-bak*`，并在 `S20.3` 逐项收敛（兼容白名单外全清） |
| **PRE-05** | S16 实机已知噪音与版本偏差 | ① `client-ui-sidebar-documentpreview` 报 `require("./client.rolldown-runtime.js") missed the module table`；② `dynamicCordisRunner/{syncInspectManifest,inventory}` HTTP 404；③ 本机 `pnpm 12.14.0` vs `11.28.5`；④ `docs/PROJECT-OVERVIEW.md` 停留在 38 包描述；⑤ `packages/client`（72 包）仅 13 测试、`packages/session`（21 包）仅 3 测试 | `S21`/`S22` 集成排查；`S22.1` 用 `pnpm 11.28.5` 复跑；补齐薄弱端回归 |

---

## 2. 原规格说明书完整映射

### 2.1 目标、范围与非功能硬约束（最高执行依据）

- **六大目标（`G1–G6`）**：`G1` 第三方 DSH 插件前后端全栈激活；`G2` 内置能力均表达为 bundle（`tzs-base` 可禁用仅留 `echo`）；`G3` 新增源文件强制走 F1–F6 复用评估并过 `check:reuse`；`G4` Direct Chat 与 SuperAgent 共享真实 CF+AME+Compaction 出站链；`G5` 会话级 ponytail 规则注入 + `shortcut:` 台账呈现；`G6` 零 DSH 安装依赖、零硬编码盘符、零产品源码越界探测。
- **十大纳入项（`N1–N10`）与排除红线**：严格遵守 `TZS-SPEC-19 §2.1–2.2` 与 `00-specification-v3 §2.2`（剥离 DeepSeek 云端账号/遥测；排除实验 66 包、向量检索/Embedding、DO 云端 `steward`、SIG `WorkerManager`、`office-kit`、`ponytail lite/ultra` 档位等）。
- **20 条系统边界（`TZS-SPEC-19 §9`）**：单插件 ≤50 MiB、patch ≤8、bundles ≤64、`client.js` ≤8 MiB、combo URL ≤3 KB (3072 UTF-8 B)、客户端模块 ≤200、单槽条目 ≤100、Direct Chat 100 步/4 并发、SuperAgent 48 步/`maxWorkersGlobal=3`、Subagent 并发 ≤4/深度 2、PTY ≤4/工作区、LSP 按 `(workspace,language)` 复用、附件 ≤50 MiB/10 个、API body ≤1 MiB、分页 ≤200、AME 1024 token、ponytail ≤4 KB、`shortcut:` ≤500。
- **5 项硬指标（`§12.4–12.5`）**：10 次连续装入 ≥9/10；首屏去重 JS（未 gzip）≤6,000,000 B；SSD 冷启 ≤4 s（连续 3 次达标）；`/compact` token 降幅 `(initial-final)/initial >= 30%`；双平台 13 道门禁总耗时 ≤12 min。

### 2.2 十三项业务铁律（`R1–R15`）映射表

| 规则 | 核心约束 | 本手册对应落点 |
|---|---|---|
| `R1` 一切皆插件 | `tzs-base` 组装完整桌面；可 `disabled: true` 关闭仅留 `echo` | `S21.1–S21.2`（卷六） |
| `R2` 双模式隔离 | `direct` vs `superagent-*` 不互写；切换模式不中断运行中任务 | `S18.2–S18.6`（卷五） |
| `R3` 单写者纪律 | Ticket/Assignment 仅经 `Engine`；Bundle 选择仅经 S17 写锁事务 | `S17.1–S17.4`（卷四） |
| `R4` 真预算与 AME | 两链路同走 `planModelContextBudget → buildContextForModel → SelectionLedger`；AME 先过可信 `scope` | `S18.2–S18.3`（卷五） |
| `R5` 真压缩与外置 | `/compact` 走 `BasicCompactionEngine`；删伪造 token；工具结果区分内联/外置/pruner | `S18.4–S18.5`（卷五） |
| `R6` 档位跟会话 | `tzs.session.<id>` 默认 `full` 可改 `off`；Worker 与只读子代理不继承 | `S19.1–S19.2`（卷五） |
| `R7` 复用优先 | 新 `.ts`/`.tsx` 必答四问并写 `复用形态: F1–F6`；禁四类假复用 | `S20.1–S20.2`（卷六） |
| `R8` 门禁不可绕过 | `check:reuse` 与 `check:identity` 同级 | `S20.2`（卷六） |
| `R9` 安装审批 | `requiresInstallApproval` 为真时锁外 `pending_approval`，`approved !== true` 禁加载 | `S17.2`（卷四） |
| `R10` 单向别名 | `@deepseek-ai/* → @tzs/*` 单向，仅限兼容白名单 | `S20.3`（卷六） |
| `R11` 槽位开放 | `SlotMap` 仅作 TS 补全，运行时开放注册 | `S13.1`（卷四） |
| `R12` 不绑盘符 | 源码零 `D:\`/`C:\`，使用 `TZS_LSP_TOOLS_DIR`/`TZS_ELECTRON_PATH`/`TZS_MAKENSIS_PATH` | `S20.3`（卷六） |
| `R13` LLM 双表合并 | `listModels` 按 `(provider,id)` 合并 canonical 与 adapter，canonical 优先 | `S16.5`（卷四） |
| `R14` 客户端七键 | 同客户端 `ctx` 具备 `configForms`/`layout`/`pluginNavigation`/`clientModules`/`remote`/`typert`/`remoteAccess` | `S16.2`（卷四） |
| `R15` DSH 目录只读 | 禁改写 `D:\DeepSeek_Harness*`；借用必复制到隔离目录；`importExistingPools` 兜底收敛 | 全程铁律 + `S20.3`（卷六） |

---

## 3. 现有实现与目标状态差距分析

| 域 | 目标终态（`TZS-SPEC-19`） | 当前代码实测状态 | 差距根因与收敛动作 |
|---|---|---|---|
| **插件包层事务** | `POST/DELETE /api/v1/plugins/bundles` + 幂等键 + `If-Match` + `.plugin-manager/operations.json` WAL + 快照补偿 + 兼容 `POST /plugins/install` | `PluginManager` 写 `dsh.profile.bundles`；`PluginInstaller` 仅内存审批桩；无 `operations.json` | 补 `D1 bundle-installer.ts`，统一 `tzs/dsh` 清单解析优先序（§5.3），接通 `routes.ts` 三接口 |
| **宿主运行时整合** | 共享 `LlmService`、`settings` 服务对外部插件可见、统一 CF + AME + Compaction | `desktop-host` 内 `DesktopPluginHost`、`DirectChatService`、`ReactLoopWorkerAdapter` **各自创建独立 `Context`** | 在 `S18.1–S18.2` 明确通过 `unwrapTraceable` 共享 `LlmService`/`TokenCalibrator`/`SelectionLedger`；`plugin-host` 补挂 `SettingsForms` + `tzs.plugins` + `availableServices` |
| **上下文与压缩** | 真实预算、M1 Ledger 落盘、真实 `/compact` checkpoint + 幂等补账、真实外置与 Unicode 裁剪 | `direct-chat.ts:2253` `/compact` 伪造 `events.length * 42`；`SelectionLedger` 零生产调用；`BasicCompactionEngine` 未挂载 | 删伪代码，接入 `@tzs/compaction-basic` + `@tzs/command-compact` + `@tzs/compaction-tool-result-pruner` + `@tzs/spill-policy` |
| **ponytail 与 mods 激活** | `mods/tzs-ponytail` 在生产会话按 `session.start`/`prompt.context`/`agent.spawn`/`tools.post-execute` 运行，带 UI 台账 | 全仓 7 个 `mods/` 均无运行期加载器扫描 `.tzs-plugin`/`hooks.json`；`mods/` 测试未进 `vitest.config.ts` | 新增轻量 Cordis Mod Hook Bridge 对接 `ReactLoopAgent`/`SystemPrompt`/`ToolsService`；落盘 `mods/tzs-ponytail` 并登记测试 |
| **工程治理与打包** | 13 道门禁全绿、0.2.0 安装器、无 `D:\` 与 DSH 泄露 | 当前 4 道门禁红（`lint` / `typecheck` / `verify:third-party-notices` / `check:identity`）；`package-win-exe.ts` 写死 `0.1.0` 与旧环境变量名 | 推进 `S20` 落地 `check:reuse` + 清理 `PRE-01`–`PRE-04`；`S21` 组装 `tzs-base`；`S22` 升级 `0.2.0` 全验 |

---

## 4. 独立章节：原规格说明书遗漏、矛盾与风险评审建议

> **声明**：以下 7 项是本轮源码核验中发现的原规格遗漏或实现矛盾，**属于工程评审建议，严禁伪装成原规格既有条文**。在对应切片施工触发前，应按 [卷七 §7](./07-RISKS-QA-OPS-AND-QUALITY.md#7-开发过程质量控制机制) 走规格评审签字确认。

| 建议编号 | 原规格条文定位 | 源码实测矛盾 / 遗漏 | 修正与处置建议（不擅改原验收标准） |
|---|---|---|---|
| **SPEC-GAP-01** | `TZS-SPEC-19 §6.7, §8.3, S19.2` | 原规格假设生产环境已有 `session.start`、`prompt.context`、`agent.spawn`、`tools.post-execute` 供 `mods/` 挂钩，但全仓 `packages/` 与 `apps/` 搜索 `.tzs-plugin` / `hooks.json` 为 **0 命中**，`mods/` 尚未接入运行时。 | 建议在 `S19.1–S19.2` 明确授权于 `packages/platform/app-boot` 或 `apps/desktop-host` 新增最小 Mod Hook Bridge（仅承载 `mods/` 的 `register(on)` 四类事件映射，不造第二套插件系统）。 |
| **SPEC-GAP-02** | `TZS-SPEC-19 §5.3` vs `plugin-manager/src/index.ts` | `app-boot/profile.ts` 只读写 `tzs.profile.bundles` / `tzs.bundle`，而 `PluginManager` 全文硬编码读 `dsh.profile.bundles` / `dsh.bundle`。直接合流会造成写读不同字段的“假选择”。 | 建议在 `S17.3` 显式要求修改 `PluginManager` 或在 `D1 bundle-installer.ts` 统一调用 `@tzs/package-manifest` 的“Tzs 优先、缺字段回退 DSH”读取器，写 `tzs.profile.bundles`（同时兼容仅含 `dsh` 的外部 profile）。 |
| **SPEC-GAP-03** | `00-spec-v3 §2.2` vs `packages/document/office-kit` | `office-kit` 已被排除在交付范围之外，但它仍留在 `pnpm-workspace.yaml` 扫描域内并引入 MPL-2.0 `@tzs/libreoffice-kit`，导致 `pnpm test` 与 `verify:third-party-notices` 必然失败。 | 建议在 `S20.3` / `S22.1` 前将该排除包从 workspace 构建/发布依赖树移出（或改为可选且移除默认依赖），同步重生成 `THIRD_PARTY_NOTICES.md`。 |
| **SPEC-GAP-04** | `TZS-SPEC-19 §7 R12` vs `scripts/package-win-exe.ts:37-38` | R12 规定环境变量名为 `TZS_ELECTRON_PATH` 与 `TZS_MAKENSIS_PATH`，而现打包脚本使用 `TZS_ELECTRON_DIST` 与 `TZS_MAKENSIS` 并有 `D:\PATH\` 默认值。 | 建议按 §7 R12 原文在 `S20.3` 优先读取 `TZS_ELECTRON_PATH` / `TZS_MAKENSIS_PATH`，兼容回读旧名，同时彻底移除 `D:\PATH\` 默认字符串。 |
| **SPEC-GAP-05** | `TZS-SPEC-19 §12.0.2` vs `vitest.config.ts` | 根 `vitest.config.ts` 未收集 `mods/*/tests/**`。规格要求登记 T8 (`mods/tzs-ponytail/tests/mode.spec.ts`)，但未说明其余 6 个 mod 的 47 个现有测试是否一并纳入单元 lane。 | 建议在 `S19.1` 先严格按原要求登记 `mods/tzs-ponytail/tests/mode.spec.ts`，并提交一次专项确认是否将 `mods/*/tests/**/*.test.ts` 全部纳入 `vitest.config.ts`。 |
| **SPEC-GAP-06** | `TZS-SPEC-19 §3.1` vs `tzs-spec-19-s16-review-v1.4.txt:16` | 规格锁定 `pnpm 11.28.5`，本机实装 `12.14.0`；`S16` 在 `12.14.0` 下通过但记录了偏差。 | 不修改规格基线；强制在 `S22.1` 发布验收前通过 `corepack` 或切换工具链使用 `pnpm@11.28.5` 完整复跑 13 道门禁。 |
| **SPEC-GAP-07** | `TZS-SPEC-19 §4.1 D6, S18.2` | `DirectChatService`（`direct-chat.ts:2787`）、`ReactLoopWorkerAdapter` 与 `DesktopPluginHost` 各自独立 `new Context()`，若不共享实例，`SelectionLedger`、`TokenCalibrator` 与 `LlmService` 会在运行时分裂。 | 建议在 `S18.2` 统一由 `apps/desktop-host/src/index.ts` 持有唯一共享 `TokenCalibrator` + `SelectionLedger` 实例并透传注入两套适配器（保持双方 `Session` 存储域按 `ownerKind` 绝对隔离）。 |
