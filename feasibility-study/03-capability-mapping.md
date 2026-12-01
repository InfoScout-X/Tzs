# 03 · 能力映射表与复用分级

> 路径缩写同 01。复用程度：高/中/低；分级：A 直接复用 / B 适配后复用 / C 仅借鉴设计 / D 不移植。每项附判断理由。

## 1. 能力映射总表

| 能力 | 项目来源 | 对应源码 | 实现方式 | 可复用程度 | 复用方案 |
|---|---|---|---|---|---|
| 插件运行时（Context/Service/Inject/Event/Effect/Fiber） | DSH vendor | `DSH/vendor/cordis/src/{context,service,registry,events,fiber,reflect}.ts` | Proxy 服务解析 + 可逆副作用 + 响应式依赖 | 高 | **A**：整包 vendor 进新仓库，保留上游 LICENSE 与修改日志 |
| 插件装载/配置树/热更新 | DSH vendor | `DSH/vendor/loader/src/`、`vendor/include|group|hmr|timer/` | EntryTree + commit + !!js YAML + patch + HMR | 高 | **A**：同上；Host 持久化子类自写（B 部分） |
| 配置 schema | DSH vendor | `DSH/vendor/schemastery/` | schema 校验 + volatile 快照 | 高 | **A** |
| 启动/profile/bundle 组装 | DSH | `DSH/packages/boot/app-boot/src/{index,profile,profile-context,compatibility-preflight}.ts` | profile 目录 + bundle patch 分层合并 + 兼容预检 | 高 | **B**：剥离 DSH 品牌/账号/市场逻辑，保留 patch 合并与预检算法 |
| Agent 抽象与注册 | DSH | `DSH/packages/core/agent/src/{types,runtime-types,dispatch,projection}.ts` | Agent 接口 + 注册表 + 投影 | 高 | **A** |
| Agent Loop | DSH | `DSH/packages/core/agent-loop/src/{index,agent,inbox,assistant-stream}.ts` | ReactLoopAgent implements Agent；steer/cancel/whenIdle | 高 | **A**：作为默认 loop 插件；可替换性由 Agent 抽象保证 |
| LLM Provider/Router | DSH | `DSH/packages/llm/{llm,llm-deepseek,llm-pi-ai,llm-retry,token-meter}/` | provider 插件 + 重试 + token 计量 | 高 | **A**：llm/llm-retry/token-meter；llm-deepseek 账号体系按需 B |
| Tool Registry/Executor | DSH | `DSH/packages/core/tools/src/{contracts,pipeline,executor,batch}.ts` + `tool-executor-native|ptc` | ToolDefinition + guard/restrict + 管线 + 双执行器 | 高 | **A** |
| Session 管理/持久化/投影/查询 | DSH | `DSH/packages/session/`（22 包） | format v4 + jsonl/sqlite + projection + FTS5 | 高 | **A**：格式与迁移链原样保留（兼容 DSH 插件的前提） |
| System Prompt 装配 | DSH | `DSH/packages/core/system-prompt/` | section()/context() 注入 | 高 | **A** |
| Skills | DSH | `DSH/packages/skill/` | 发现 + 目录注入 + tool-skill | 高 | **A** |
| MCP | DSH | `DSH/packages/mcp/{mcp-client,mcp-manager,mcp-resources}/` | 客户端 + 管理器 | 高 | **A** |
| SubAgent | DSH | `DSH/packages/subagent/`（spawn/fork/dsh-sdk/claude-code/codex/acp） | 6 种 provider + waitForTreeWork/drainDescendants | 高 | **A** |
| Jobs（后台 shell） | DSH | `DSH/packages/jobs/{jobs,jobs-local,tool-jobs}/` | list/wait/kill/events | 高 | **A** |
| Shell/Terminal | DSH | `DSH/packages/shell/`（bash/pwsh × local/sandbox × persistent） | 平台分派 + 沙箱包装 | 高 | **A** |
| Filesystem 工具 | DSH | `DSH/packages/fs/` | tool-fs/tool-fs-search | 高 | **A** |
| Sandbox/审批/权限预设 | DSH | `DSH/packages/sandbox/`、`packages/interaction/{user-approval,permission-presets,user-questions}/` | sandbox-local/policy/windows-acl + 审批流 | 高 | **A**（策略默认值 B） |
| Compaction | DSH | `DSH/packages/compaction/`（basic/tool-result-pruner/image-offload/command-compact） | 摘要 + 裁剪 + 图像外置 | 高 | **A** |
| Storage 原语 | DSH | `DSH/packages/storage/` | storageDomain（schema 化 KV/文档域） | 高 | **A** |
| 桌面壳 + Host 进程模型 | DSH | `DSH/apps/desktop/`、`DSH/apps/desktop-host/src/index.ts` | Electron 壳 + Node 子进程 IPC + 127.0.0.1 webserver | 高 | **B**：继承模型与认证/退出检查代码，换品牌/更新通道 |
| Web 客户端基座 | DSH | `DSH/packages/client/`、`packages/host/webserver/` | React 18 + slot/UI 服务 | 高 | **B**：保留 slot 契约（兼容 DSH 插件 UI），重做外壳布局 |
| 插件管理/市场 | DSH | `DSH/packages/boot/plugin-manager/src/`、`plugin-market/` | install-spec/operations/registry/git-transport | 中 | **B**：安装机制保留，市场源替换为自有索引 |
| 编排内核（Trigger/Eval/Ticket/Assignment） | SuperAgent | `SA/src/core/{engine,ports,intake,evals,tickets,assignments,replies,model,stage}.ts` | 单写者同步事务 + 角色 Pick 接口 | 高 | **B**：core 零 I/O 可整体搬运；Ports 适配器重写对接新 Host |
| 持久副作用队列 | SuperAgent | `SA/src/app/effects.ts` + `store.ts`（effect 表） | kind/key 合并 + 退避 + afterCommit | 高 | **B**：随 Store 搬运，SQLite 驱动统一 |
| Worker 执行适配 | SuperAgent | `SA/src/executor/{dsh,background}.ts` | WorkerSlots + resume + untilQuiet + stopBackground | 高 | **B**：服务名不变则近乎原样；Windows 后台语义需验证 |
| 评估器（主 Session 评审候选） | SuperAgent | `SA/src/app/assessment.ts` + `tools/main.ts` | orchestrator_eval 工具 + 有界上下文 | 高 | **B** |
| Source 协议（GitHub/Feishu/local） | SuperAgent | `SA/src/sources/{kind,registry,host,local,github*,feishu*}.ts` | SourceKind + SourceContext + 轮询/事件 | 高 | **B**：GitHub/Feishu 依赖 CLI（gh/lark），需环境探测适配 |
| 编排面板 | SuperAgent | `SA/src/client/` + `app/http.ts`、`app/api.ts` | React 面板 + 同源管理 API | 中 | **B**：UI 原语本地副本策略可继承 |
| 进程级 Stall Watchdog | SIG | `SIG/apps/connector/src/watchdog.ts` + `descendants.ts` | 树 CPU 双采样 + 两振出局 | 高 | **B**：包成 Cordis 插件；**Windows 采样路径需新写**（原实现仅 /proc+ps） |
| 远程 connector 协议 | SIG | `SIG/packages/protocol/src/` | zod WS 握手/ack/epoch/心跳/token 轮换 | 高 | **B**：作为可选"远程机器"插件族；单机 V1 不启用 |
| 配对/凭据/写策略 | SIG | `SIG/apps/connector/src/{pairing,locks,write-policy,redact}.ts` | 配对码 + 本地锁 + 写白名单 + 脱敏 | 中 | **B/C**：思想为主，代码按依赖剥离 |
| 多机调度/ledger/routines | SIG steward | `SIG/apps/steward/src/{steward,ledger,dispatch,routines,budget,handoff}.ts` | Durable Object 单写者 | 低 | **C**：云端运行时与桌面 Cordis 冲突，仅借鉴账本/唤醒/预算设计 |
| pi/Claude CLI worker 管理 | SIG | `SIG/apps/connector/src/{worker-manager,pi-adapter,claude-adapter}.ts` | 子进程 + 会话观测 + 裁决 | 低 | **C**：避免第二套运行时；外部 CLI 走 DSH subagent provider |
| hooks 中间件/权限分层/出站 DLP | CC | `CC/mods/{README.md,types/claude-code.d.ts,privacy/hooks/outbound/,sec-default/}` | register(on) + ($,e,next) + seating + Outbound DLP | 高 | **A**：插件层源码直接搬运，标识（包名/事件名词/tier/文案）按 15 改写为 Tzs 命名 |
| Context 工程 M1–M7 | ContextForge | `CF/ContextForge_项目规格说明书_V2.0.md` §1.2/§7+ | 规格（账本/预算/排序/校验/评测/校准） | — | **C**：按规格在新产品实现为插件（见 09） |
| 记忆引擎 S1–S9 | AME | `AME/AME-V1-规格说明书.md` §2/§7–10 | 规格（Episode/抽取/受控写/冲突/检索/注入/整理） | — | **C**：同上 |
| DSH 中文架构参考 | AME _scratch | `AME/_scratch/docs/`、`AME/_scratch/pkgs/` | 已安装 DSH 文档转储 | 中 | **A**（作为内部参考资料，非代码） |

## 2. 分级汇总与理由

### A · 直接复用（代码结构/依赖/机制与目标架构兼容）

- **vendor 九包**（cordis/loader/include/group/hmr/timer/logger-console/cosmokit/schemastery）：MIT、上游 commit 锁定、DSH 已做生命周期加固（V6）；新产品以同样 vendor 方式持有，即满足"不依赖 DSH 主程序更新"。
- **DSH 基础设施插件集**（core/agent、agent-loop、tools、session 全族、llm 基础族、shell、fs、sandbox、interaction、subagent、mcp、jobs、compaction、skill、storage、system-prompt、spill、workspace、guard、todo、goal、plan、schedule）：它们本就只依赖 Cordis 服务契约，不依赖"DSH 主程序"这一实体——DSH 主程序只是 profile 组装。保留包名与服务名即同时获得 DSH 插件兼容性。
- 理由要点：**"独立"的正确实现方式是持有 vendor + 插件集的固定基线并自主演进，而不是重写。** 重写 session-format/工具管线/沙箱的成本与风险远高于继承。

### B · 适配后复用（核心有价值，需适配层/接口/生命周期调整）

- **app-boot / desktop / desktop-host / webserver / client 基座 / plugin-manager**：剥离 DeepSeek 账号、品牌、官方市场源、遥测端点；保留 patch 合并、兼容预检、IPC 认证、退出检查、安装操作树。
- **SuperAgent 全套编排**：core 原样；`app/` 组合根改接新 Host 的服务装配；`executor/dsh.ts` 中 preset 名/工具名随新 profile 调整；Source 的 CLI 依赖（gh/lark）改为可选插件。
- **SIG StallWatchdog + protocol**：包成 Cordis Service/插件（effect 挂定时器与清理）；Windows 用 `GetProcessTimes`（N-API 或 PowerShell 采样）补采样路径；协议包几乎纯 zod 可直搬。
- 理由要点：这些模块的**领域逻辑与运行时解耦良好**（SA core 零 I/O；watchdog 采样器可注入 seam，`watchdog.ts:129`），适配成本集中在边界。

### C · 仅借鉴设计思想（实现与 Cordis 架构冲突或无实现）

- **SIG steward**（Durable Object 运行时、云端单写者）：与"本地 Host + Cordis"冲突；借鉴 ledger 唤醒合并（QUIET_MERGE_MS）、owner-notices、budget、handoff 设计。
- **SIG WorkerManager**：引入即第二套 Agent Runtime，违反统一运行时原则；借鉴进程树身份（pid+startTime）、送达裁决、stall 续跑 note。
- **CC 插件层**：hooks 中间件（`register(on)` + `($,e,next)`）、mod seating 分层、出站 DLP（`privacy/hooks/outbound/`）、插件契约测试套件（`tier('builtin')` + mock `$`）、类型声明产物（`types/claude-code.d.ts`，21695 行）——全部落在插件层，与 Cordis 的 prepend/global 监听 + intercept 元数据天然同构，按 15 改名后即为 Tzs 权限/隐私插件族。判 A 而非 B：接口边界恰好就是 hook 签名，无需适配层。**注意生成链不在仓库内**：README 提及的 `scripts/generate-plugin-dts.ts` 与模板目录 `src/plugins/functionHooks/types/` 均未随仓库分发，只能拿到产物，生成器需自建（15 §5）。
- **ContextForge / AME 规格**：无源码可复用；规格本身是高质量实施蓝图，按 09 落地。CF 的"不做/禁止"清单直接继承为新产品插件开发规范。

### D · 不移植

- **CC 引擎内核**（二进制，无源码供应）：职责由 DSH ReactLoopAgent + 工具管线 + subagent provider 承担；插件层源码不在此列，按 A 级处理（15）。
- **SIG steward 的 DO 依赖链**（agents/pi-durable 运行时）：平台绑定。
- **SA2 的 shadow/.bak/临时脚本**（`SA2/reports/shadow/`、`superagent/reports/_tmp_*.mjs`）：开发过程产物，非产品代码。
- **DSH 的 DeepSeek 专有账号/市场/遥测包**（llm-deepseek-account、plugin-package-inventory-deepseek、product-telemetry-otel 默认端点）：与独立产品定位冲突，剥离或替换。

## 3. 功能重叠的统一裁决

| 重叠 | 候选 | 裁决 | 理由 |
|---|---|---|---|
| Agent Loop | DSH ReactLoopAgent vs SIG worker-manager vs SA（复用 DSH） | **DSH ReactLoopAgent 唯一** | 实现质量/测试/扩展性最高；SA 已验证其上的编排；SIG 管理器面向外部 CLI，降级为 subagent provider 场景 |
| Watchdog | SA2 规格（未实现） vs SIG StallWatchdog（已实现） | **SIG 检测器 + SA2 契约**：检测层用 SIG 算法，Finding/干预层按 SA2 §7.12/8.8 实现 | 一个有代码一个有契约，互补不冲突 |
| 记忆存储 | CF M4（EAV 结构化记忆） vs AME S3/S4（Operation 受控写） | **AME 为主干**，CF M4 的实体-属性-值作为 AME 记忆 schema 的一种类型 | 避免双写；AME 的证据/冲突/回滚治理更完整 |
| 副作用队列 | SA Effects vs AME S7 自建队列 vs DSH jobs | **SA Effects 为编排层唯一持久队列**；AME 整理队列复用 Effects 增加 kind；DSH jobs 只管 shell 进程 | 单写者原则；jobs 语义不同（进程生命周期）不合并 |
| 会话持久化 | DSH session-persistence vs SA Store | **并存不合并**：DSH 管会话日志（模型历史），SA Store 管编排域（Ticket/Trigger） | 职责不同；SA 原型即如此分工，已验证 |
| 配置管理 | DSH settings/loader vs SA Settings/Versions | DSH loader 管插件配置；SA Versions 模式管编排策略/提示词版本 | 层次不同 |