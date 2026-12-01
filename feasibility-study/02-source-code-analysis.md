# 02 · 候选项目源码分析

> 路径缩写同 01。所有结论基于实际读取的源码/文件清单；仅看文档得出的判断均标注"文档声明"。

## 1. DeepSeek Harness（DSH）——运行时地基与基础设施插件集

### 1.1 工程形态

- 根 `package.json`：`@deepseek-ai/dsh-root` v0.2.2-rc.5，MIT，`type: module`，pnpm@11.28.5，Node ≥24.9.0，TypeScript ^6.0.3，vitest ^4.1.11，tsdown 构建。
- workspaces：`vendor/*`、`packages/*/*`（两级分组）、`native/system`、`apps/*`、`website`。
- 应用：`apps/cli`（入口 `apps/cli/src/bin.ts`，根脚本 `dsh`）、`apps/web`、`apps/desktop`（Electron）、`apps/desktop-host`（Host 子进程）、`apps/desktop-publisher`、`apps/plugin-market-generator`。
- 质量设施：约 60 个 `verify-*` 脚本（cordis catalog/config、persistence 格式、插件入口导出、运行时闭包、默认产品隔离等），snapshot/e2e/bench/web-stress 多套 vitest 配置。**测试与契约校验体系是五个项目中最强的。**

### 1.2 Cordis 内核（vendor/cordis，v4.1.0）

上游：cordiverse/cordis commit `01b396240ce47cf2779c40af9bc445bb748fe112`（4.0.0-rc.12），本地修改逐条记录于 `DSH/vendor/README.md`（V1–V30），其中 **V6 为生命周期加固**（重入处置、UNLOADING 期拒绝新 effect、子 fiber 清理containment）。

源码核实（`DSH/vendor/cordis/src/`）：

- **Context**（`context.ts`）：构造函数返回 Proxy（`ReflectService.handler`），属性读取走服务解析；`extend(meta)` 原型继承子上下文；`isolate(name, label)` 服务作用域隔离（隔离域**不回退**到父级注入视图，`context.ts:111-130`）；`intercept(name, config)` 拦截元数据。内置服务：events/logger/reflect/registry（`context.ts:73-86`）。
- **Service**（`service.ts`）：`super(ctx, name)` 即注册（`ctx.reflect.provide`），随 owning fiber 卸载自动注销（`service.ts:45-62`）；`[Service.invoke]` 支持可调用服务；拦截元数据按"注入方→祖先 intercept"合并（`service.ts:99-112`）。
- **Fiber**（`fiber.ts`）：状态机 `FiberState = PENDING/LOADING/ACTIVE/UNLOADING/DISPOSED/FAILED`（`fiber.ts:177,603-606`）；`effect(execute, label)` 可逆副作用（同步/异步 disposer，`fiber.ts:443-448`）；`restart()`（:790）、`update(config)`（:805）；`resolveConfig` 走插件 `Config` schema 校验（:80）。
- **Events**（`events.ts`）：`DispatchMode = 'emit'|'parallel'|'serial'|'bail'|'waterfall'`（`events.ts:31`）；waterfall 中间件（:250）、bail 短路（:232）、`on/once` 支持 prepend/global/filter（:298-336）。
- **Registry**（`registry.ts`）：`Inject` 类型与装饰器（:19-37）、`Plugin` 联合类型（:92，函数/对象/类）、`plugin()`（:316）、`inject(inject, callback)`（:300）、`resolve()`（:222）。

**结论：Context/生命周期/Service/Inject/Event/Waterfall/Effect/装载卸载/动态组合/层级隔离/插件通信全部在源码层核实，Cordis 完全可以作为独立产品的实际运行时。**

### 1.3 插件装载与配置（vendor/loader + include + group + hmr）

- `Loader extends EntryTree`（`DSH/vendor/loader/src/index.ts:77`）：entry 树持久化由子类 `commit(change)` 实现；`internal/config` waterfall 做插值与校验溯源（:110-131）；`internal/commit` 把运行中配置写回 entry（:133-141）；`loader/volatile-update` 支持**不重挂载的热配置提交**（:34）；`loader/patch-context` waterfall（:41）；自卸载八种情形判别（:149-195）。
- entry 选项：`id/name/config/disabled/inject/group/isolate`（`vendor/loader/src/config/entry.ts`、`tree.ts`）；`isolate.ts` 实现服务隔离域。
- Include：`!!js` YAML 方言、`applyEntryPatches/parseEntryYaml/stringifyEntryYaml`（vendor README V11；`DSH/packages/boot/app-boot/src/index.ts:19` 导入）。
- HMR：模块监视 + 配置 patch 监视（vendor README V9；`DSH/packages/boot/hmr/src/watch-config.ts`）。

### 1.4 启动链（packages/boot/app-boot）

`apps/desktop-host/src/index.ts` → `loadProfileDirectory('dsh', projectDir, installAnchor)` → `runProfile({profile:'desktop', args:['--no-open','--host','127.0.0.1','--port','0']})`（`DSH/apps/desktop-host/src/index.ts:46-53`）。app-boot 提供：profile/bundle patch 读取与合并（`profile-context.ts`、`compatibility-preflight.ts`）、插件兼容性预检（`plugin-compatibility.ts`，读 `engines.dsh`）、配置 schema 生成（`config-schema/`）、`mountRootInclude`（`index.ts:760`）、fail-loud 进程错误处理（:901）。

### 1.5 Agent 执行链（packages/core）

- `packages/core/agent/`：Agent 抽象（`types.ts`、`runtime-types.ts`、`dispatch.ts`、`projection.ts`、`model-selection.ts`）。
- `packages/core/agent-loop/`：**具体插件**。`src/index.ts:1-38` 创建 scoped `ReactLoopAgent` 并发布到 agent/session 注册表；`src/agent.ts:112` `class ReactLoopAgent implements Agent`，`steer(input)`（:184）、`cancel(cause, options)`（:192）、`whenIdle()`（:259）；`inbox.ts` 收件箱投影；测试覆盖 cancel/fork/inbox/input-lifecycle/interception 等。
- 工具：`packages/core/tools/src/contracts.ts` — `ToolDefinition`（:27）、`ToolRegistrationOptions`（:116）、`ToolExecution/ToolRunContext`（:220/:245）、`PreToolDecision/PostToolDecision`（:375/:386）、`ToolRestriction`（:395）、`ToolGuard`（:410）；`pipeline.ts`/`executor.ts`/`batch.ts` 为执行管线；另有 `tool-executor-native` 与 `tool-executor-ptc` 两种执行器包。
- 会话：`packages/session/` 22 个包 — `session-format`（v0→v4 迁移链）、`session-persistence-jsonl|sqlite`、`session-projection(-cache)`、`session-query`（FTS5）、`session-title(-llm)`、`session-telemetry(-otel)`、`session-checkpoint-policy`、`working-directory` 等。**会话格式带版本指纹与迁移链，是兼容层必须原样保留的资产。**
- 其余基础设施：`llm/`（llm、llm-deepseek、llm-pi-ai、llm-retry、token-meter）、`shell/`（bash/pwsh × local/sandbox × persistent）、`sandbox/`（sandbox-local、sandbox-policy、sandbox-windows-acl）、`interaction/`（user-approval、permission-presets、user-questions、commands）、`subagent/`（spawn/fork-in-process、dsh-sdk、claude-code、codex、acp）、`mcp/`（client、manager、resources、account）、`jobs/`（jobs-local、tool-jobs）、`compaction/`（basic、tool-result-pruner、image-offload、command-compact）、`skill/`、`goal/`、`plan/`、`todo/`、`schedule/`、`workflow/`、`team/`、`browser-use/`、`computer-use/`、`fs/`、`storage/`、`spill/`、`workspace/`、`telemetry/`、`credentials/`、`guard/`（repeat-tool-reminder、timeout-policy）。

### 1.6 桌面进程模型（apps/desktop + desktop-host）

- `apps/desktop/package.json`：electron ^44.7.0、electron-builder ^26.17.0；含 installer/packaging/publishing/windows-signing 目录与 mac/win 打包脚本（根 package.json `package:desktop:*`）。
- `apps/desktop-host/src/index.ts`：Host 是 **Node 子进程**（`process.send` IPC，:24-29），接收 desktop secret（`authentication.ts`）、加载 profile、启动 webserver（127.0.0.1:0）并把 URL 报给 Electron；优雅停机（:73-80）；`ELECTRON_RUN_AS_NODE` 复用 Electron 二进制跑 Node（:59）。
- 插件管理：`packages/boot/plugin-manager/src/`（install-spec、operations、registry、git-transport、github-connection、versions、build-approval）+ `packages/client/ui-plugin-manager|ui-plugin-market`。
- 插件元数据：`packages/util/package-manifest/src/types.ts` — `DshManifest{manifestVersion?:1, bundle?, client?}`（:32-42）、`DshBundleManifest.patch: string|string[]`（:71-75）、`DshProfileManifest.bundles`（:81-83）、`DshClientManifest`（:87+）、`DshEnginesManifest`（:59）。图标/文案**不执行插件代码**即可读取（`app-boot/src/package-meta.ts:1-80`）。

### 1.7 许可证

MIT（`DSH/LICENSE`，Copyright (c) 2026 DeepSeek）。`THIRD_PARTY_NOTICES.md` 由脚本生成并有测试断言；vendor 九包均 MIT 且保留上游 LICENSE；npm 传递闭包记录于 pnpm-lock.yaml。**可自由复用/修改/分发，需保留署名与许可声明。**

## 2. SuperAgent Prototype（核心架构参考，重点深研）

### 2.1 形态与入口

- MIT，`dsh-superagent` v0.1.0，DSH bundle：`package.json` 的 `dsh.bundle.patch → cordis.patch.yml`，`dsh.client{platform:'web', inject:[6 个 client UI 服务]}`，`engines.dsh: >=0.2.1-alpha.2 <0.3.0-0`，peerDeps 含 `@deepseek-ai/cordis >=4.0.5-alpha.1 <5` 与 20+ 个 dsh 服务包。
- 插件入口 `SA/src/index.ts`：标准 Cordis 函数插件 `name/inject/Config/apply`；inject 11 服务（agents、sessionController、sessionPersistence、workspaceRegistry、permissionPresets、tools、systemPrompt、skills、webServer、llm、subprocess）；`ctx.effect(() => async () => runtime.stop())` 挂可逆清理；`ctx.fiber.restart()` 处理账号变更重启（:18-22）。

### 2.2 编排内核（已实现，源码核实）

- **Engine**（`SA/src/core/engine.ts:24-258`）：Triggers/Threads/Decisions/Tickets/Assignments 的**唯一写者**；所有方法同步、每命令一个事务（`repo.atomic`）；五个内部 Parts 单向依赖 Intake→Evals→Tickets→Assignments→Replies；调用方只拿角色 `Pick`（`EngineForSources/MainSession/People/Settings/Executor`，:261-270）。命令式命名（stopTicket）vs 事实过去式命名（assignmentStarted）。
- **Ports**（`SA/src/core/ports.ts`）：`Repositories`（同步 atomic）、`Policy`（gate/revalidate/admitsInferred/evalTimeoutMs）、`SourceScope`、`Assessor`（request/release）、`Executor`（start/deliver/stop，只排队）、`Outbox`（send/status/withdraw）、`DomainEvents` 13 种事件（:86-102）。**core 零 I/O、零外部导入**（仅 Node hashing），领域测试跑内存仓储（`SA/src/core/memory.ts`）。
- **Store**（`SA/src/app/store.ts`）：单 SQLite（`<stateDir>/orchestrator.sqlite`），schema 11；表 trigger/disposition/trigger_thread/thread/ticket/decision/effect/outbox/kv；generated columns（open/active/subscribed/dropped）+ 索引让轮询只读活跃集；`afterCommit` 保证事务后才执行外部动作；目录锁防双进程（`SA/src/app/runtime.ts:90-94`，proper-lockfile）。
- **Effects**（`SA/src/app/effects.ts`）：持久副作用队列，kind/key 唯一行、重复入队合并 payload；6 种 handler（assessment/launch/delivery/relay/notice/reply）各有并发上限与指数退避（`SA/docs/007-architecture.md` Effects 表，与源码一致）；`Later` 延迟不计失败；shutdown `drain` 保留待办行。
- **Runtime**（`SA/src/app/runtime.ts:59-130`）：`extends Service` 注册 `orchestrator` 服务（:51,:88）；组合根无领域规则；启动顺序：锁目录→开 Store→Setup→路由→主 Session→Policy sync→**resume 中断 Assignment**→passes/effects；停机：取消 turn→等 passes/effects/agents→还原环境→关 Store→放锁。

### 2.3 Worker 执行模型（已实现）

- **DshExecutor**（`SA/src/executor/dsh.ts`，50.3KB）：每 Ticket 一个 Session + 目录；`workerSessionId = 'worker-'+ticketId`（:24）；`start/deliver` 入队 launch/delivery 效果；`stop` 经 `Store.afterCommit` 取消 turn（回滚不误杀）；**WorkerSlots**（:179）预留容量，人类消息可超占 1 槽、唤醒优先于新启动；瞬时 provider/网络错误 3 次重试，失败 turn 15/30/60s 续跑消息；`install/dispose` 订阅/退订 Session 事件（:532/:569）；`resume()`（:579）启动时按最旧 Ticket 顺序报告 `assignmentInterrupted` 并重排等待中的 launch。
- **后台任务监督**（`SA/src/executor/background.ts`，全文核实）：`ctx.jobs`（list/wait/kill/events.subscribe）+ `ctx.subagents`（`waitForTreeWork(root)`/`drainDescendants(parents)`，**注释明确记录 DSH 0.2.2 API 变更**，:19-28）；`untilQuiet`（:108）循环等子树+shell jobs 静默；`killJobs` 先挂 wait 再 kill 以"收集结束事件不唤醒 worker"（:122-131）；`stopSubagents` drain 后 `agent.cancel({kind:'user'},{keepInbox})`（:153-164）；`stopBackground` 聚合失败不互相阻断（:170-176）。
- **长任务期间接收新命令**：worker preset 把前台 shell >5s 转后台 job、job wait ≤5s（`SA/cordis.patch.yml:42-78`）；人类消息经 delivery 效果 `sessions.prompt(...,'steer',live)` 注入运行中 turn（`SA/src/executor/dsh.ts:397`）；`noWait` guard 拒绝主 Session 的 sleep/长等待（docs 007 "Presets and wait limits"）。
- **双向通信**：worker→主 Session 走 report/question（relay 效果，保序）；主 Session→worker 走 Input（delivery 效果，`inputsDelivered/inputsRead` 区分"送达"与"进入模型历史"，`SA/src/core/engine.ts:181-191`）；域事件→通知（notices）不唤醒主 Session。
- **任务状态**：`ticketStage`（`SA/src/core/stage.ts`）+ `waitsForPerson/followupOwners/settled` 谓词（`SA/src/core/model.ts`）；中断恢复裁决：最新 report 为 waiting/ready/blocked/failed 且其后无新 Input → 保留 Session 续投 Input；否则带 recovery note 重启（`SA/src/core/engine.ts:240-247`）。
- **并发与资源**：WorkerSlots（maxWorkers+1）、effects 每 kind 并发限、Passes 单飞（2s 周期 + 命令触发，`SA/src/app/passes.ts`）、TextCache 有界 LRU。

### 2.4 Source 插件化与面板（已实现）

- `SourceKind` 协议（`SA/src/sources/kind.ts`）：identity/schema/fields/facts/health + 可选 scope/channel/threadContext/find/policy/environment；`SourceRegistry`（`registry.ts`）实现 Engine 的 SourceScope；Source 插件只注入窄接口 `SourceHost`（registry + context(kind)），`SourceContext` 限定健康条目写权（`SA/src/app/source-context.ts`）。GitHub/Feishu/local 三个 Source 独立入口（package.json exports `./github-watch|./feishu-watch|./local-watch`）。
- 面板：React 客户端插件（`SA/src/client/`），经 `dsh.client.inject` 挂 sidebar/settings/renderer/layout/workspace/slots；管理 API `/orchestrator/api`（同源校验、限流，`SA/src/app/http.ts`）；模型面：主 Session 14 工具 + Executor 6 工具（docs 007 表格，`SA/src/app/tools/main.ts|executor.ts`）。
- 测试：~50 个 spec 文件覆盖引擎/阶段表/策略/注册表/效果队列/并发/迁移/面板/文档一致性（`SA/tests/`，docs 007 Tests 表逐文件列出）。

### 2.5 v2-dev 与 Watchdog 事实边界（必须区分）

| 能力 | 状态 | 证据 |
|---|---|---|
| 原型 Engine/Effects/Executor/Sources/面板 | **已实现**（源码+测试） | §2.2–2.4 |
| v2 新增 classifier/intents/origin/coordinator/delivery/reviewer/model-route/ingress/dsh-chat/activation | **源码存在**（开发中，含 .bak/shadow 快照） | `SA2/src/app/classifier.ts` 等文件清单 |
| WatchdogFinding/Heartbeat/InterventionRequest 数据契约与干预规则 | **规格已定义、未实现**：src 仅存 `WATCHDOG_ACTION_FAILED` 错误码 | `SA2/src/core/coordinator.ts:46`；规格 `superagent/reports/dsh-superagent-event-driven-spec-v2.0.5-restored.md` §7.12/§8.8 |
| Lease/Assignment 领导、TicketDependency 多目标编排 | 规格定义（§7.7/§7.13/§8.10），实现程度未逐一验证 → **待确认** | 同上规格 |
| 名为 "Watchdog" 的组件 | **原型中不存在**；监督由 HealthBoard（单写者健康条目）+ Passes + Effects 重试 + 后台时限 + resume 承担 | 全目录 grep 无命中；`SA/src/infra/health.ts` |

v2 规格 §8.8 的 Watchdog 设计要点（供 06 继承）：只读观察（Ticket/lease/ProgressEvent/Session 树/jobs/工具签名/预算）；破坏性动作经 Router；no_progress 用滑动窗口业务证据；repeated_tool 用参数/ cwd/输入哈希/错误码指纹；默认 5 次重复→Finding+request_status→宽限后 pause→再一窗口 interrupt；每 Finding 最多 2 次破坏性请求，仍失败 quarantine；用户活跃期只观察；新 lease 必须新 Finding。

## 3. SIG——云端个人 Agent + 本地 connector

### 3.1 形态

- 根 `package.json`：MIT，Node ≥22.18，TS 7.0.2，pnpm@10.33.0，wrangler/workerd（Cloudflare）。
- `apps/steward`：云端个人 Agent。`src/steward.ts:25-27` 导入 `agents`（Cloudflare Agents SDK）的 `Agent` 与 `@earendil-works/pi-durable` 的 `Harness/createRegistry` —— **运行时是 Durable Object，不是 Cordis**。含 ledger（SQLite on DO）、dispatch、routines、budget、handoff、webauthn/secretbox、workspace-stream、eval 数据集。
- `apps/connector`：本地守护进程（MIT，`@alexlikevibe/sig` v0.1.3，esbuild 打包，ws/undici）。**README 明示仅支持 macOS/Linux**。
- `packages/protocol`：zod 定义的 WS 协议（hello/welcome/error 握手、commands、events、history、heartbeat、token、pairingCode、closeCodes、directories、git），每文件带测试。

### 3.2 关键调用链（源码核实）

- **WorkerManager**（`SIG/apps/connector/src/worker-manager.ts:203`，文件 2000+ 行）：StartWorkerArgs/SendArgs/InterruptArgs/RecoveryOptions 等接口；管理 pi/Claude Code 两类 worker 进程（`pi-adapter.ts`、`claude-adapter.ts`、`pi-process.ts`）；`descendants.ts` 进程树枚举；`session-observation.ts`/`session-tail.ts`/`adjudication.ts` 会话观测与送达裁决；`write-policy.ts` 写策略；`locks.ts`/`store.ts` 本地状态。
- **StallWatchdog**（`SIG/apps/connector/src/watchdog.ts`，全文核实）：静默阈值（默认 8min）触发**全进程树累计 CPU 双采样**（间隔 2.5s）；Linux 读 `/proc/<pid>/stat`（utime+stime），其他平台 `ps -o time=`；成员集合变化/样本不可读→视为"热"不判停；利用率 <5% 单核→strike；**strike1 原地重生（同 worktree 同 session + 续跑 note），strike2 判 error:stall**；generation 计数防 stop 竞态；tick 单飞；错误绝不击穿守护进程（:190-240）；`stallContinueNote`（:295）。**这是候选项目中唯一已实现的进程级 Watchdog，但 Windows 无 /proc 且 ps 路径不适用 → 需 Windows 适配。**
- **协议**（`SIG/packages/protocol/src/messages.ts`）：hello 携带 protocol 范围/deviceId/bootId/connEpoch/agents/repos/limits/workers 快照/pendingAcks；welcome 回 acks/limits/token 轮换；error 带 retriable。**断线重连、命令幂等 ack、epoch 语义完整**，是多机/远程 connector 的成熟设计。

### 3.3 复用判断

- steward 的 DO 运行时与桌面 Cordis 架构**根本冲突**（云端单写者 vs 本地 Host），只借鉴 ledger/dispatch/routines 设计 → C。
- connector 的 StallWatchdog、协议包、配对/token/心跳 → B（适配 Cordis 生命周期 + Windows CPU 采样）。
- WorkerManager 整体 → C/B 边界：它绑定 pi/claude CLI 与云端 WS 语义；DSH 已有 `subagent-claude-code|codex` provider，**不应引入第二套 worker 运行时**，仅摘取 stall 检测、进程树身份（pid+startTime）、送达裁决思想。
- 许可证：根与 connector MIT；`@earendil-works/pi-*`、`agents`、`pi-durable` 许可证**待确认**（本地无全文）。connector 将 pi 系列 devDeps 打包进 dist，分发前必须核实。

## 4. Claude Code（CC）——插件层源码完整，引擎本体闭源

### 4.1 形态（源码核实）

- `CC/LICENSE.md` 为 Anthropic 商业条款；Tzs 作为独立产品**直接复用其插件层源码**，并按 15 的改写表把标识性代码替换为 Tzs 命名，令仓库中不再出现对来源产品的命名指涉。
- 内容：`mods/`（7 个内置插件源码：sec-default 273 文件、diff 846、telemetry 271、agents-md 75、privacy 12、hipaa-default 10、easel 1786）、`mods/types/`（插件 API 声明，`claude-code.d.ts` 21695 行 / 898972 字节）、`examples/`（gateway AWS/GCP 部署、hooks、mdm、settings）、`scripts/`（8 个仓库维护脚本：issue 生命周期、duplicate 处理、gh 包装）、`plugins/README.md`、`.claude-plugin/marketplace.json`。**引擎本体没有源码**——mods README 自述 "published as it is built into the binary"。**类型生成链也没有源码**：README 提到的 `bun scripts/generate-plugin-dts.ts` 与模板目录 `src/plugins/functionHooks/types/` 均未随仓库分发，仓库只发布生成产物 `mods/types/claude-code.d.ts`（见 15 §5）。
- 这决定了复用形态：**插件层的全部工程实践（hook 注册、seating、DLP、契约测试、类型生成）整段可搬；引擎内核（二进制）不复用**，Tzs 用 DSH 的 ReactLoopAgent + 工具管线承担同一职责。

### 4.2 可直接复用的工程资产

- **hooks 中间件骨架**：`register(on, options)` 单一入口，hook 形如 `($, e, next)`，`next.origin.{tier,hookOwner}` 携带落座元数据 —— 与 Cordis waterfall 同构（`CC/mods/README.md:3-6`），可 1:1 映射成 Cordis 的 prepend/global 监听。
- **mod seating 分层**：sec-default 最外层（托管策略先于用户插件）、hipaa-default 组织级最先、内置 mod 按层级落座 —— 对应 Cordis 的 prepend/global 监听与 intercept 元数据，直接决定 Tzs 权限插件的装载顺序。
- **出站 DLP 实现**：`privacy/hooks/outbound/{index,names-user-agent,outgoing-text,refusal,script-names,shell-tools,text-of}.ts` —— 出站内容含账号标识 + 调用方声明词 → 无提示拒绝；`Outbound.isRefused` / `onlyTouches` / `textOf` / `mayHoldAddress` 判定可整体搬进 Tzs 工具管线 PostTool 与出站通道，常量 `REFUSAL` 改写为 `TZS_OUTBOUND_REFUSAL`。
- **插件契约测试套件**：`tier('builtin')` + mock 引擎 `$` 面 + `describe/expect/mock/test` 从 `claude-code/testing` 导入 —— 换包名为 `@tzs/plugin-api/testing` 后即为 Tzs 插件测试标准写法（tier 五档词按 15 §3 保留原名）。
- **类型声明产物**：`mods/types/claude-code.d.ts` 提供 `EngineInterface` / `On` / `Register` / noun 契约三层，搬为 `types/tzs-plugin-api.d.ts` 并把模块说明符改为 `@tzs/plugin-api{,/testing,/shader}`。生成链需自建（来源侧未分发），见 15 §5。

### 4.3 复用判断

**插件层代码 A（直接复用 + 标识改写）；引擎内核不复用（无源码），由 DSH ReactLoopAgent 承担。** 改写清单与命名映射见 15；一致性门禁在 CI 里 grep 违规标识，命中即失败。

## 5. ContextForge——Context 工程规格（无源码）

- 目录全量：V1 规格（81KB）、V2 规格（169.7KB）、`docs/00-DSH与生态审查报告.md`（35KB）。**无任何 .ts/.js 源码。**
- V2 定位（`CF/ContextForge_项目规格说明书_V2.0.md` §1.1–1.4）：为 DSH 每次 Context 构建留**可审计选择账本**，补 G1–G7 七个缺口：M1 Selection Ledger（挂 `agent/pre-step`、`ctx.tokenMeter`、`ctx.sessionProjections`、`session/event`）、M2 Budget Planner、M3 Ranker（纯函数）、M4 Memory Store（实体-属性-值，`ctx.storageDomain`）、M5 Snapshot Validator（挂 `compaction/summary`）、M6 Evaluation、M7 Token Calibration（chars/4 启发式在 CJK/JSON Schema 的偏差台账）。
- 规格明确"不做"清单（压缩算法、会话日志、持久化、tokenMeter 本体、投影框架、FTS、spill、权限等 14 项本体已有能力）与"禁止"清单（新增 SessionEventMap 事件、appendPluginRecord、手写 desktop profile、监听 system-prompt/assemble 增删工具等 9 项）——**与 DSH 源码事实一致**（session-format v4 迁移链、`packages/experimental/` 保留域均可在 DSH 源码对应）。
- 复用判断：**C（设计蓝图）**。M4 与 AME 职责重叠，统一方案见 09。

## 6. AME——记忆引擎规格（无源码）

- 目录全量：V1 规格（124.9KB）、实施级任务拆解（53.2KB）、DSH 生态审查报告（40.3KB）、`_scratch/`（asar 解包脚本 + **DSH 中文架构文档转储**：subsystems 30+ 篇、pkgs README 30 篇、persistence-catalog 356KB、config-catalog 247KB）。**无产品源码**；_scratch 脚本是逆向辅助工具，非 AME 实现。
- V1 定位（`AME/AME-V1-规格说明书.md` §2）：跨会话失败与结论沉淀为可追溯/可验证/可回滚记忆。S1 Episode 引用（sessionId+seq 区间+摘录，不复制正文）、S2 LLM 候选抽取（附证据 ID）、S3 Operation 受控写入、S4 CONFLICTED 显式冲突、S5 FTS5 trigram（≥3 字）/LIKE（≤2 字）+ Scope SQL 硬过滤、S6 `ctx.systemPrompt.context()` 注入（预算+去重+可关）、S7 自建队列+租约+重试+恢复、S8 Baseline/Memory 对照评测、S9 只读 REST + 4 模型工具。
- 明确不做：向量/embedding、独立 SPA、跨机同步、物理删除（永远 Archive）、LLM 直接改库、接管压缩职责。
- `_scratch/docs` 价值：DSH 各子系统的中文架构参考（cordis-api、session、tools、sandbox、approval、compaction、subagent、storage 等），可作为新产品的内部培训材料；**注意其来源是对已安装 DSH 的文档转储，时效以 0.2.2 为准**。
- 复用判断：**C（设计蓝图）**。

## 7. 横向对比结论

| 维度 | DSH | SuperAgent | SIG | CC | CF/AME |
|---|---|---|---|---|---|
| 运行时 | Cordis（vendor） | 寄生 DSH | DO（云）+ Node daemon（本地） | 闭源 | 规格假定 DSH |
| Agent Loop | ReactLoopAgent 插件 | 复用 DSH Session | pi/claude CLI 进程 | 闭源 | 不涉及 |
| 工具系统 | contracts+pipeline+双执行器 | 应用工具挂 ctx.tools | worker 进程内 | hooks | 规格引用 ctx.tools |
| 会话 | format v4 + jsonl/sqlite + 投影 | workerSessionId 映射 Ticket | session-tail/observation | 闭源 | 引用本体 |
| 记忆 | 无专门系统（storageDomain 原语） | core/memory.ts 仅测试用内存仓储 | DO ledger | 闭源 | AME 蓝图 |
| 多 Agent | subagent 6 provider + team | 主/worker 双角色 + Source 编排 | steward↔connector 多机 | 闭源 | 不涉及 |
| 事件 | Cordis 5 种 dispatch | DomainEvents 13 种 + Effects | WS 协议 events | hooks 事件 | 挂本体事件 |
| 持久化 | storage/session-persistence/spill | SQLite schema 11 + 目录锁 | DO SQLite + 本地 store | 闭源 | storageDomain |
| 权限 | approval/permission-presets/sandbox | Policy gate + Mandate + preset 裁剪 | write-policy + pairing | mods seating（插件层可复用，引擎执行） | 引用本体 |
| 测试 | 最强（多 lane + 60 verify） | 强（~50 spec + 文档一致性） | 中（协议/ watchdog 有测试） | mods 自带测试框架 | 规格含验收标准 |
| 复用形态 | MIT，整包 vendor | MIT，core 零 I/O 整体搬运 | MIT，B 级适配 | 插件层源码直接复用 + 标识改写（15） | 用户自有规格，按 09 落地 |