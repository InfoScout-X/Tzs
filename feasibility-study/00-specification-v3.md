# Tzs v3.0 桌面 AI Agent 完整规格说明书（全量对标 DSH + SuperAgent 双模独立版）

> **版本**：v3.0 · **日期**：2026-11-27 · **性质**：工程实施规格（演进承接并升级 [00-specification.md](./00-specification.md) v2.0）
> **改造底座**：在现有 `D:\MyProject\Test.Project\personal-agent\Tzs` 仓库演进改造（保留已验证的 Orchestrator Schema v11 / AME / ContextForge / 双源 LLM / CC mods / 离线打包链），迁入并 Tzs 化改造 DSH 真实基础设施与 UI 插件，淘汰当前临时自研的 7 工具循环与单体前端。
> **复用参考源**：`DSH/`（`deepseek-harness-master`）、`SA/`（`superagent/dsh-superagent-prototype-main`）、`SA2/`（`superagent`）、`CC/`（`claude-code-main`）、`SIG/`（`sig-main`）、`EGM/`（`elephant-goldfish-model-main`）、`CP/`（`plugins-main`）、`MS/`（`skills-main`）。
> **硬性口径**：本文所有“必须 / 不得”均为可自动化判定断言，每条在 §12 均有对应验收用例或门禁命令；系统提示词、`reasonText` 与错误/健康模板一律英文，界面与用户提示按界面语言（`zh-Hans` / `en`）本地化，出站回复随线程语言。

---

## 1. 目标（Goals）

### 1.1 产品总目标
在现有 `Tzs` 仓库上，以全量改造去品牌化的 DSH 基础设施与前端插件体系为统一底座，构建一个**独立、全栈、插件化的 Windows 桌面 AI Agent**：
- 支持 **Direct Chat（原生 DSH 即时多轮对话）** 与 **SuperAgent（异步工单编排）** **双模式独立切换**，两套模式互不污染状态域；
- **全量对标 DSH 实战能力**：完整接入 `ReactLoopAgent`、`session v4`、全量工程工具、真实交互 PTY 终端、`browser-use` 浏览器操控、`lsp` 语义引擎、`sandbox-windows-acl` + `native/system` 系统沙箱、`subagent` / `agent-team`、真实 `mcp-manager` + `skills` 执行环、命令级审批与 `ask_user`、全套客户端插件交互；
- **全仓彻底 Tzs 命名清洗**（`@tzs/*`、`~/.tzs`、`window.__TZS_BOOT__`），同时在 `@tzs/compat` 提供 Host + Client 双向兼容别名层，**原生全栈运行外部 DSH 插件**（如 `dsh-our-free-model`、`billion-context-master`）；
- **无损保留 Tzs 差异化优势**：内置 WorkBuddy（CN/Global 扫码，优先 `hy4flash`/`hy4-flash`/`hy4-preview`）+ Our-Free-Model（`qoder`/`qodercn`/`trae`/`zcode`）双源免费模型池、SQLite AME 长期记忆、ContextForge 动态上下文预算与离线 NSIS `.exe` 打包链。

---

## 2. 范围（Scope）

### 2.1 本次纳入（V3 全量交付范围）

| # | 能力域 | 复用来源 | 改造落点 |
|---|---|---|---|
| 1 | **Cordis 运行时与插件装载基座** | `DSH/vendor/*`（九包）+ `DSH/packages/boot/{app-boot,cmdline,config-editor,hmr,plugin-manager,plugin-market}` | 全量改名为 `@tzs/*`；`@tzs/compat` 提供 Host ESM loader 与 Client 模块/服务别名，实现外部插件前后端双端动态加载 |
| 2 | **唯一 Agent Loop 与工具管线** | `DSH/packages/core/{agent,agent-default-model,agent-loop,agent-tool-presentation,scope,session,system-prompt,tools,tool-executor-native,tool-executor-ptc}` + `ptc-runtime` | 取代现 `CodingAgentSessionAdapter` 成为唯一执行循环；Direct Chat 与 SuperAgent Worker 均复用同一 `ReactLoopAgent`，差异由 Session Preset 决定 |
| 3 | **Session v4 持久化与投影查询** | `DSH/packages/session/*`（22 包）+ `session-query/*` + `spill/*` + `storage/*` | 完整保留 format v4 与 v0→v4 迁移指纹；新增 `ownerKind` 隔离 Direct Chat 与 SuperAgent Worker 会话 |
| 4 | **全量工程工具与交互终端** | `DSH/packages/{fs,shell,terminal,jobs,web,todo,plan,goal,schedule,deliverables,guard,context,attachment}` | 文件/Ripgrep/Patch、持久 pwsh/bash、真实交互式 PTY（WebSocket 双向流）、后台 Jobs、Web Fetch、Plan/Todo/Goal/Schedule、Deliverables、文件与图片附件 |
| 5 | **Browser-Use 浏览器操控** | `DSH/packages/browser-use/browser-use` + `packages/experimental/{browser-use-playwright-mcp,browser-use-chrome-devtools-mcp,browser-use-runtime}` | 提供 `ctx.browserUse`、Playwright/CDP 驱动与右侧内置浏览器预览面板，支撑前端联调与页面巡检 |
| 6 | **LSP 语义引擎** | `DSH/packages/lsp/{lsp,lsp-stdio,tool-lsp}` | 提供 `ctx.lsp`（stdio JSON-RPC 语言服务管理，自动发现 `D:\Tools\lsp` 与 `PATH` 中的 Java/TS/Go/Python LSP）及 `definition/references/implementation/hover` 工具 |
| 7 | **系统级沙箱与原生基建** | `DSH/packages/sandbox/{sandbox,sandbox-local,sandbox-policy,sandbox-windows-acl}` + `packages/subprocess/*` + `DSH/native/system` | **Windows**：基于 `koffi@3.1.1` Win32 FFI 的 `sandbox-windows-acl`（受限令牌 + Capability SID 写白名单）+ `pwsh-sandbox` + `win32-process`；**Linux/macOS**：保留 `native/system`（`landlock-run` + `flock` N-API，Windows 端 `--host-addon-only` 退出 0） |
| 8 | **权限七层、审批与交互追问** | `DSH/packages/interaction/{commands,permission-presets,tool-ask-user,user-approval,user-questions}` + `credentials/*` + `mods/tzs-*`（源自 `CC/mods`） | ReadOnly / WorkspaceWrite / AutoReview / FullAccess 四档预设、命令级审批弹窗、`ask_user` 结构化提问、`tzs-policy-seat` + `tzs-outbound-guard` 安全闭环 |
| 9 | **Subagent 与 Agent Team** | `DSH/packages/subagent/*` + `packages/team/*` | 进程内 `spawn`/`fork`、外部 CLI provider（可选探测）、`waitForTreeWork`/`drainDescendants`、Goldfish 零历史严格只读评审子代理 |
| 10 | **MCP 真实执行环与 Skills 注入** | `DSH/packages/mcp/{mcp-client,mcp-manager,mcp-resources}` + `DSH/packages/skill/*` + 现 `@tzs/skills` + `@tzs/mcp-presets`（CP 142 预设）+ `EGM/` + `MS/` + `CP/` | MCP Client 真实连接并向 `ctx.tools` 注册工具；MS 23 技能 + EGM 8 技能/10 评审人格 + CP advisor/thermos/ralph-loop 经 `tool-skill` 渐进式注入执行环 |
| 11 | **SuperAgent 独立异步编排模式** | 现 `packages/orchestration/{core,store,api,contracts,sources}`（`SA/`+`SA2/`）+ `SIG/` StallWatchdog | 保留 Schema v11 单写者内核、Effects、Outbox、local/GitHub/Feishu Sources；Worker Runtime 改接统一 `ReactLoopAgent` + Worker Preset；Windows Watchdog 改用 `koffi` `GetProcessTimes` 采样 |
| 12 | **ContextForge + AME + 双源免费 LLM** | 现 `@tzs/{context-forge,ame-memory,llm,llm-workbuddy,llm-our-free-model}` + `DSH/packages/compaction/*` | 统一挂载至 `ReactLoopAgent` 管线；双源账号池自由切换与池内故障轮换 |
| 13 | **全量 DSH 风格插件化客户端** | `DSH/packages/client/*`（全量核心 `ui-*` 改造为 `@tzs/client-*`）+ `DSH/packages/api/*` + `host/webserver` | 完整具备：**Direct Chat ⇄ SuperAgent 双模式独立切换器**、图片/文件附件、`@file`/`@session` 补全、`/` 斜杠命令、思考强度切换、权限预设切换、命令审批与 `ask_user` 弹窗、LLM 自动会话标题/重命名/删除、右侧真实 PTY / 文件树 / Diff / 文档预览 / 内置浏览器、800×800 设置中心 |
| 14 | **全仓 Tzs 命名清洗与离线安装包** | 扩展 `tools/identity/{codemod,gate}.mjs` + `scripts/package-win-exe.ts` | 剔除所有源仓品牌标识，仅留 Tzs 品牌与圆形耳机 Logo；产出离线 `Tzs-Setup-<ver>-x64.exe` |

### 2.2 本次明确不做（Out of Scope）
- **DeepSeek 云端专有生态**：`deepseek-account`、`deepseek-auth`、`llm-deepseek-account`、`plugin-package-inventory-deepseek`、`deepseek-chat-import`、`web-search-deepseek` 云端专有服务一律剥离（`@tzs/compat` 仅提供显式降级 shim）。
- **云端/多机/非核心实验模块**：`SIG` Cloudflare Durable Object `steward`、`SIG` 第二套 `WorkerManager`、`CP/orchestrate` 文件+Git 分支双状态机、`DSH/packages/ssh`、`DSH/packages/computer-use`、`liveshare*`、`office-kit`、`speech-to-text*`。
- **向量库 / Embedding / 记忆物理删除**：沿用 AME v1（SQLite FTS5 + Trigram + LIKE，只 Archive 不物理删除）。
- **进程级不可信插件硬沙箱**：采用权限声明 + 安装审批 + Guard/Intercept + Fiber 异常隔离。

### 2.3 全仓 Tzs 命名清洗与兼容别名规则
- **全仓自有与改造代码**：
  - NPM Scope：`@deepseek-ai/dsh-*` / `@deepseek-ai/cordis*` → `@tzs/*`；
  - 目录与配置：`~/.dsh` / `.claude` / `.cursor-plugin` → `~/.tzs` / `.tzs` / `.tzs-plugin`；指令文件 `TZS.md` / `TZS.local.md` / `AGENTS.md`；
  - 环境变量：`DSH_*` / `CLAUDE_CODE_*` → `TZS_*`；
  - 前端全局符号：`window.__TZS_BOOT__`、`window.__TZS_MODULE_LOADER__`；清单字段优先 `package.json.tzs`；
  - 视觉品牌：标题、图标、托盘、快捷键、NSIS 安装/卸载界面一律 `Tzs` + 官方圆形耳机 Logo，彻底删除 `FishLogo` 鲸鱼图形与 `DeepSeek Harness` 文案。
- **外部 DSH 插件双向兼容（限定在 `@tzs/compat` 与客户端兼容别名表内）**：
  - **Host 端**：通过 Node `registerHooks` 加载器将外部插件导入的 `@deepseek-ai/cordis`、`@deepseek-ai/dsh-*` 透明映射到进程内对应的 `@tzs/*` 单例模块，并兼容读取 `package.json.dsh` 清单；
  - **Client 端**：`window.__ModuleLoader__` 指向 `window.__TZS_MODULE_LOADER__` 同一实例，平台模块表同时注册 `@tzs/*` 与 `@deepseek-ai/*` 别名键，CSS 变量同步镜像 `--dsw-*`；
  - **许可证合规**：MIT / Apache-2.0 / BSD-3-Clause 上游版权声明完整保留在 `THIRD_PARTY_NOTICES.md` 与 `vendor/` 许可证文件中。

---

## 3. 假设与依赖（Assumptions & Dependencies）

### 3.1 系统与本地工具链依赖

| 依赖 | 基线版本 / 路径 | 用途 | 缺失降级 |
|---|---|---|---|
| Node.js / pnpm | Node `24.22.3`（`D:\PATH\node\node.exe`）、pnpm `11.28.5` | Host 运行时、`node:sqlite`、workspace | 无（硬依赖） |
| TypeScript / tsdown / Vite | TS `6.0.x` / tsdown / Vite `8.2.x`（强制 `RAYON_NUM_THREADS=1`, `TOKIO_WORKER_THREADS=1`） | 串行构建与前端打包 | 无 |
| Electron + NSIS | `D:\PATH\electron`（v44.7.0）+ `D:\PATH\NSIS\makensis.exe`（v3.11） | 100% 离线桌面壳与 Windows 安装包 | 无 |
| `koffi@3.1.1`（Win32 FFI） | 预编译 Win32/x64 `.node` 二进制 | `sandbox-windows-acl`（受限令牌 + SID）、`win32-process`、`GetProcessTimes` 采样 | 加载异常时退回 `WorkspaceGuard` 并在 `/health` 标 `degraded`（禁止假装 ACL 生效） |
| `native/system`（C11） | Linux `musl-gcc`/`cc`、macOS `cc`（Windows `--host-addon-only` 空操作退出 0） | Linux Landlock / POSIX `flock` | Windows 走 `sandbox-windows-acl` + `proper-lockfile` |
| 本地开发与 LSP 工具链 | `D:\PATH\{Java,Gradle,Go,Python,Rust,Git,msvc}`、`D:\Tools\lsp` | 工程构建测试与 LSP 语言服务器 | 缺某语言服务器返回 `lsp-server-unavailable`，自动回退文本搜索 |
| 浏览器驱动 | 本机 Chrome/Edge 或 Playwright Chromium | `browser-use`（CDP / Playwright MCP 驱动） | 未检测到浏览器时标 `degraded` 并提示配置路径 |
| `gh` / `lark` CLI | 用户自装（可选） | SuperAgent GitHub / 飞书 Source | 对应 Source 健康降级，不阻塞本地与 Direct Chat |

### 3.2 宿主机约束与定时任务依赖
- **16 GiB RAM Windows 构建约束**：构建走 `scripts/build.ts --serial`，测试走 `pnpm vitest run --pool=threads --maxWorkers=2`，Vite 打包固定单线程环境变量。
- **后台定时任务**：Passes 2s + 命令触发评估、Effects 15/30/60s full-jitter 退避重试、Watchdog 8min 静默起测 + 2.5s CPU 双采样、Worker 心跳 15s、Schedule Cron/单次引擎、AME `memory-consolidate` 整理、30s stale 目录锁巡检。

### 3.3 本机 DSH 环境只读约束

`D:\DeepSeek_Harness`（Electron 分发安装目录）与 `D:\DeepSeek_Harness_tools`（DSH 工作根，含 `plugins/`、`backup/`、`backups/`、`baselines/`、`state/`、`logs/`、`ledger.jsonl`）是操作者的既有环境，不是本项目的依赖目录、构建输出或工作区。开发、测试、打包、探针与一次性脚本一律不得移动、重命名、删除、覆盖或原地改写其中任何文件。

需要借用其中的插件工件、备份或快照时，复制到隔离目录（`.tmp-qa/`、临时目录或规格许可的 fixture 目录）后在副本上操作，证据同时记来源路径与副本路径。产品源码不得把这两个路径写成默认兜底探测；`apps/desktop-host/src/llm-runtime.ts` 的 `importExistingPools` 对 `D:\DeepSeek_Harness_tools` 的既有兜底只允许只读扫描账号 JSON，S20.3 按 19 号规格 R12/R15 收敛为显式配置来源。完整口径见 19 号规格 §7 R15。

---

## 4. 交付物（Deliverables）

| 类别 | 内容 | 仓库位置 |
|---|---|---|
| **Runtime & Compat** | Tzs 化 Cordis 九包 + `@tzs/compat`（Host 别名加载器、Client 模块/服务别名、预检、降级 Shim）+ `app-boot` | `vendor/`、`packages/platform/{compat,app-boot}/` |
| **Agent Core** | `@tzs/{agent,agent-loop,tools,tool-executor-native,tool-executor-ptc,system-prompt,token-meter,llm-retry,llm,llm-workbuddy,llm-our-free-model}` | `packages/agent/*` |
| **Session & Context** | Session v4（jsonl/sqlite/projection/query）+ `@tzs/{compaction,context-forge,ame-memory,skills,spill,storage}` | `packages/session/*`、`packages/context/*` |
| **Execution** | `@tzs/{fs,shell,terminal,jobs,sandbox,sandbox-windows-acl,interaction,subagent,agent-team,mcp,mcp-presets,browser-use,lsp,web,plan,todo,goal,schedule,deliverables,attachment}` + `native/system` | `packages/execution/*`、`native/system/` |
| **Orchestration** | 保留并升级的 SuperAgent 单写者内核（Schema v11）+ `worker-runtime`（对接统一 `ReactLoopAgent`）+ `watchdog`（`koffi` Windows 采样）+ `sources` | `packages/orchestration/*` |
| **CC 改名安全插件** | `mods/tzs-{policy-seat,outbound-guard,compliance,agents-md,diff-view,telemetry,easel}` + `types/tzs-plugin-api.d.ts` 生成器 | `mods/`、`types/` |
| **Desktop Host / Shell / UI** | 支持双模式与外部插件全栈运行的 `desktop-host` + Electron 主进程 + 基于 DSH `ui-*` 全量改造的 `@tzs/web-frontend` | `apps/{desktop-host,desktop,web,cli}/`、`packages/client/*` |
| **治理与安装包** | 扩展版 `tools/identity/{dsh-codemod,gate}.mjs`、`THIRD_PARTY_NOTICES.md`、`apps/desktop/dist/Tzs-Setup-0.1.0-x64.exe`、`SHA256SUMS.txt` | `tools/identity/`、`apps/desktop/dist/` |

---

## 5. 数据契约（Data Contracts）

### 5.1 持久化四域分治（双模式绝对隔离）

| 存储域 | 路径（默认 `~/.tzs/state/`） | 写者 | 承载数据与隔离规则 |
|---|---|---|---|
| **域 A：Session v4** | `sessions/*.jsonl` + `sessions.sqlite` | `@tzs/session-persistence` | 统一会话日志（保留 format v4 与 v0→v4 迁移链）；每条 Session 强制带 `ownerKind: 'direct' \| 'superagent-router' \| 'superagent-worker'`。Direct Chat 只读写 `direct`，SuperAgent 只读写 `superagent-*` |
| **域 B：Orchestrator SQLite** | `orchestrator.sqlite`（**Schema v11 严格不变**） | `@tzs/orchestrator-core` Engine 单写者 | **仅供 SuperAgent 模式使用**：Trigger / Thread / Decision / Ticket / Assignment / Effect / Outbox / WatchdogFinding / InterventionRequest / Residual |
| **域 C：Workbench & StorageDomain** | `agent-runs.sqlite` + `storage/<domain>.sqlite` | `@tzs/storage` / `desktop-host` | AME Memory（FTS5 + Trigram）、ContextForge SelectionLedger、工作区列表、双模式偏好（`defaultMode` / `lastActiveMode`）、插件注册表与启停态、Schedule 定时任务 |
| **域 D：Spill & Credentials** | `spill/` + `llm/`（受限权限/OS Keychain） | `@tzs/spill` / `@tzs/credentials` | >1 MiB 大工具输出与上传附件；WorkBuddy / Our-Free-Model / MCP 凭据（严禁入日志或配置补丁） |

### 5.2 核心枚举、精度、分页、空值与命名映射
- **V3 新增枚举**：`AgentMode`（`'direct-chat' | 'superagent'`）、`SessionOwnerKind`（`'direct' | 'superagent-router' | 'superagent-worker'`）、`PermissionPreset`（`'read-only' | 'workspace-write' | 'auto-review' | 'full-access'`）、`ToolDecision`（`'allow' | 'deny' | 'ask'`）、`ApprovalOutcome`（`'approve-once' | 'approve-session' | 'deny' | 'timeout-deny'`）、`ExternalPluginState`。
- **既有枚举完整继承**：`FiberState`、`TriggerStatus`、`TicketStage`、`AssignmentState`、`ReportState`、`InputDeliveryStatus`、`EffectKind`、`EffectStatus`、`OutboxStatus`、`FindingStatus`、`FindingKind`、`InterventionAction`、`MemoryStatus`、`CompatLevel`。
- **时间 / 精度 / 编码 / 分页 / 空值**：ISO 8601 UTC 存储、单调时钟超时、Token 非负整数、成本 6 位存储 / 4 位展示（缺单价返 `null`）、UTF-8 无 BOM + NFC 归一、中文 ≥3 字 FTS5 trigram / ≤2 字 LIKE、游标分页上限 200、`0`/`""` 不得冒充 `null`。

---

## 6. 接口契约（Interface Contracts）

### 6.1 传输总则与错误码矩阵
- 基址：`http://127.0.0.1:<port>`（loopback only + `Authorization: Bearer <token>` + `X-Tzs-Request: 1`；JSON ≤1 MiB，附件上传 ≤50 MiB）。
- 错误信封：`{"error":{"code":"<code>","message":"<localized>","traceId":"<uuid>","details":{}}}`。
- 完整错误码：继承 v2.0 全部 20 个错误码 + 新增 5 个 V3 执行码：`approval-timeout(408)`、`sandbox-denied(403)`、`lsp-server-unavailable(503)`、`browser-driver-unavailable(503)`、`plugin-host-load-failed(422)`。

### 6.2 Direct Chat 模式、SuperAgent 模式、共享平台及 IPC 接口
- **Direct Chat 接口族**：`/api/v1/sessions`（`GET/POST`）、`/api/v1/sessions/:id`（`GET/PATCH/DELETE`）、`/sessions/:id/messages`（支持 `prompt`/`steer`/`followup` 与附件/`@file`）、`/sessions/:id/cancel`、`/sessions/:id/stream`（SSE）、`/sessions/:id/approvals/:approvalId`、`/sessions/:id/questions/:questionId`、`/attachments`、`/terminals` + `WS /terminals/:id/ws`、`/browser/sessions`、`/lsp/status`、`/schedules`。
- **SuperAgent 接口族**：100% 兼容保留 `/triggers`、`/tasks`、`/tickets*`、`/watchdog/findings`、`/watchdog/interventions/:requestId/decide`、`/memory/search`、`/health`、`/state`。
- **共享平台 / MCP / Skills / 插件全栈**：`/llm/*`、`/workspaces*`、`/skills`、`/mcp` + `POST /mcp/servers`、`/plugins*`（支持 Host Fiber + Client Slot 联动启停与 `/api/<plugin>/*` 路由动态挂载）。
- **Host↔Shell IPC**：`starting` → `secret` → `url` → `shutdown`/`shutdown-complete`；`window.tzsShell` 暴露 `pickDirectory`、`pickFiles`、`openInApp`、`openExternal`、`setTitleBarTheme`、`getHostConnection`。

---

## 7. 业务规则（Business Rules）

1. **双模式独立与互不中断**：Direct Chat 输入只写 Session v4（`ownerKind='direct'`），绝不写 `orchestrator.sqlite`；SuperAgent 输入只走 `Engine.intake`。UI 模式切换绝不中断另一模式中的流式 Turn 或后台 Assignment。
2. **权限七层（Deny 绝对优先）**：`tzs-policy-seat` (L1) > `tzs-outbound-guard` (L7) > Session Preset 物理裁剪 > 用户/工作区规则 × `PermissionPreset` > `allow` 放行至 L4 `sandbox-windows-acl`。
3. **双源 LLM 路由**：显式 `(provider, modelId, reasoningEffort)` > WorkBuddy CN `hy4flash`/`hy4-flash` > WorkBuddy Global `hy4flash`/`hy4-flash`/`hy4-preview` > WorkBuddy CN 主力 > Our-Free-Model 健康池 > 自定义 Provider；池内 429/401 自动换号冷却。
4. **Skills & Goldfish 隔离铁律**：技能先注入摘要、按需调 `tool-skill` 展开全文；`egm-review` / `thermos` 评审强制经 `ctx.subagents.spawn` 建零历史只读子代理。
5. **ContextForge + Compaction 顺序**：`M7 TokenCalibrator` → `M2 min/max 预算` → `M3 排序截断` → 超限触发工具结果裁剪 / 图片外置 / 摘要 → `M1 记账`。
6. **SuperAgent 决策表全量保留**：Ticket 8 行阶段分类、resume 裁决、Watchdog 升级阶梯、Admission 3×3 矩阵、Effects SHA-256 Full Jitter 退避、冲突裁决。

---

## 8. 流程和状态（Flows & State Machines）

```mermaid
flowchart LR
  User["用户 / GitHub / 飞书"] --> Switch{"AgentMode 切换"}
  Switch -->|"Direct Chat（独立）"| Direct["Session v4 (ownerKind=direct)"]
  Switch -->|"SuperAgent（独立）"| Intake["Trigger → Admission → Engine (SQLite v11)"]
  Intake --> Effects["Effects 队列 + WorkerSlots"]
  Effects --> Worker["Worker Session (worker-<ticketId>)"]

  Direct --> Loop["统一 ReactLoopAgent"]
  Worker --> Loop

  Loop --> Ctx["ContextForge + Compaction + AME + Skills"]
  Loop --> LLM["双源 LLM 路由 (WorkBuddy / Our-Free-Model)"]
  Loop --> Tools["统一工具管线 (FS/PTY/WinACL/MCP/LSP/Browser/Subagent/Plan/Todo)"]
  Tools --> Gate{"L1–L7 权限与审批"}
  Gate -->|allow| Sandbox["沙箱执行 & 结果回流"]
  Gate -->|ask| Human["审批弹窗 / ask_user / person:answer"]
  Gate -->|deny| Audit["拒绝并记审计"]
```

- **Direct Chat Turn**：`idle` → `preparing_context` → `streaming_llm` → `awaiting_approval | awaiting_user_question | executing_tools | running_subagents` → `compacting?` → `idle | cancelled | error`。
- **外部插件生命周期**：`discovered` → `preflight_checking` → `pending_approval` → `host_loading` → `client_mounting` → `active` → `unloading` → `disabled | failed`（任一端异常自动回滚另一端）。
- **资源状态机**：PTY（`spawning→running→exited|killed`）、Browser-Use（`idle→launching→attached→acting→closed`）、LSP（`stopped→starting→ready→degraded→stopped`）、SuperAgent 既有 9 台状态机（严格不变）。

---

## 9. 边界、10. 异常、11. 并发
- **边界**：大输出外置 `spill/`；附件单文件 ≤50 MiB / 单消息 ≤10 个；Windows 长路径/Junction `realpath` 校验；Windows ACL 受限令牌仅写工作区；Direct Chat 默认 `100` 步（可配置续跑）、SuperAgent 默认 `48` 步；分页 `limit ≤ 200`。
- **异常**：LLM 429/5xx 退避换号、0 产出不计失败、拒答交人工、超限自动压缩重试；LSP 不可用退回文本检索；Browser 崩溃清孤儿进程；非 NTFS 分区 WinACL 明确健康降级；Host 崩溃 Shell 重启 ≤3 次并清理残余（记 `Residual`）；SQLite 支持双向回滚。
- **并发**：单实例锁 + `proper-lockfile`；Direct Chat 最多 4 会话并发 Turn、单会话内 `steer`/`followup` 串行；SuperAgent Engine 同步单写者 + `maxWorkersGlobal=3`；Subagent 并发 ≤4 且最大嵌套深度 2；工作区 PTY ≤4；LSP 按 `(workspace, language)` 复用；Browser 全局单活；人工裁决优先于 Watchdog。

---

## 12. 验收标准（Acceptance Criteria）
- **黄金样例 A–L 全绿**：既有 SuperAgent A–H 零回归；新增 **I**（Direct Chat 多模块全栈实战 + `@file` + 附件 + Plan + MCP + Skill + 审批 + PTY）、**J**（双模式独立并发隔离）、**K**（K1 Browser-Use 真实操控、K2 LSP 跳转/引用、K3 Windows ACL 越权写拦截）、**L**（L1 全仓 `check:identity` 0 命中、L2 本机真实外部 DSH 插件 `dsh-our-free-model` 与 `billion-context-master` Host+Client 全栈激活与卸载）。
- **13 项强制门禁全部退出码 0**：`build --serial`、`typecheck --serial`、`lint`、`vitest run --pool=threads --maxWorkers=2`、`test:contract`、`test:conformance`、`test:e2e`、`verify:cordis-api`、`verify:persistence-format`、`verify:third-party-notices`、`generate-tzs-plugin-dts.mjs --check`、`check:identity`、`package:win` + 实机静默安装与离屏视觉 QA。

---

## 13. 任务拆分（S1–S12 垂直切片）

1. **S1**：全仓 Tzs 命名基建与 `@tzs/compat` 双端别名层
2. **S2**：Session v4 + Storage + Spill 持久化底座
3. **S3**：唯一 `ReactLoopAgent` + 工具管线 + ContextForge / AME / 双源 LLM 统一接线
4. **S4**：全量工程工具面（FS / Persistent Shell / PTY / Jobs / Web / Plan / Todo / Goal / Schedule / 附件）
5. **S5**：Windows ACL 沙箱 + `native/system` + L1–L7 权限与审批/提问流
6. **S6**：Subagent / Agent Team + Skills 真实注入 + MCP Client 真实执行环
7. **S7**：Browser-Use 浏览器操控 + LSP 语义引擎
8. **S8**：SuperAgent 异步编排模式重接统一引擎 + Windows Watchdog 补强
9. **S9**：外部 DSH 插件 Host + Client 全栈动态装载器
10. **S10**：全量 DSH 风格插件化前端（Direct Chat 完整交互）
11. **S11**：双模式独立切换壳、SuperAgent 面板融合与 800×800 完整设置中心
12. **S12**：全量 13 门禁回归、离线 Windows `.exe` 打包与实机静默安装/视觉 QA 验收
