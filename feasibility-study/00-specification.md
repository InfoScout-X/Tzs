# 00 · Tzs 桌面 AI Agent 规格说明书

> 版本：v2.0 · 日期：2026-11-26 · 性质：实施规格（汇总 01–17 号研究文档，供实现者直接执行）
> 结构基准：`dsh-superagent-event-driven-spec-v2.0.5-restored.md`（问题陈述→范围→读者→术语→假设→交付物→数据契约→接口契约→业务规则→状态机→边界→验收→任务拆分）
> 来源文档：本目录 `01-project-overview.md` … `17-skills-main-analysis.md`（含 `15-cc-reuse-and-naming.md`）。本文与来源文档冲突时，以本文标注的裁决为准；本文未覆盖处回查来源文档。
> 路径缩写沿用 01：`DSH/`、`SIG/`、`CC/`、`SA/`、`SA2/`、`CF/`、`AME/`；`EGM/`、`CP/`、`MS/` 见 15/16/17。
> 实现约束口径：本文所有"必须/不得"均为可判定断言；每条断言在 §12 有用例或命令对应，无法对应的断言不得写进本文。
> ***prompt要求***：提示词、reasonText、错误 / 健康模板一律英文；面板按界面语言本地化 code；出站用户消息随线程语言

---

## 1. 问题陈述（一句话）

**让个人用户在一个独立的桌面应用里，把来自本地 / GitHub / 飞书的工作请求交给一个可审计、可中断、可恢复的插件化 AI Agent 编排执行，只在真正需要人决策时打扰人。**

---

## 2. 范围

### 2.1 本次做（V1）

| # | 能力 | 来源决策 |
|---|---|---|
| 1 | vendor Cordis 运行时地基（九包，含 V6 生命周期加固） | 03 A 级 |
| 2 | 继承 DSH MIT 基础设施插件集（agent-loop/llm/tools/session/shell/fs/sandbox/approval/subagent/mcp/jobs/compaction/skill/storage） | 03 A 级 |
| 3 | 独立性剥离：DeepSeek 账号→本地 credentials、官方市场→自有索引、遥测默认关闭 | 12 R8 |
| 4 | Electron 壳 + 独立 Host 子进程 + loopback webserver + React 客户端 | 08 |
| 5 | 编排内核移植：Engine/Store/Effects（单写者、事务、持久副作用） | 06 |
| 6 | Worker Runtime：角色 preset Session、WorkerSlots、steer 注入、resume 裁决、后台收尸 | 06 |
| 7 | Watchdog 新实现：SIG stall 检测算法（补 Windows 采样）+ SA2 Finding/Heartbeat/Intervention 契约 | 06 §5 |
| 8 | DSH 兼容层：契约基线快照 + 缺失服务 shim + 预检 + conformance 套件 | 07 |
| 9 | Context 工程（CF M1/M2/M3/M5/M7）与记忆引擎（AME S1–S9，M4 并入） | 09 |
| 10 | Sources：local（HTTP 入口）+ GitHub + 飞书（CLI 依赖可选化） | 06/13 |
| 11 | 技能库种子：MS 23 个通用技能 + EGM 评审人格/协议 + CP thermos 人格 + 142 个 MCP 预设 | 15/16/17 |
| 12 | 安全七层模型 + 插件权限声明/安装审批 + 数据保留策略插件 | 10 |
| 13 | Tzs 命名体系与标识门禁工具（codemod/gate 机制本身，MIT 资产署名保留） | 15 §4 |

### 2.2 本次不做

- SIG steward 云端 Durable Object 运行时、SIG WorkerManager 第二套 worker 运行时（12 R1/R5）。
- orchestrate 的文件状态+git 分支编排状态机（与 SA 单写者冲突，仅借鉴 handoff 契约，16 §3）。
- 向量检索/embedding、跨机同步、记忆物理删除（AME 明确不做）。
- 进程级插件沙箱（V1 只做声明+审批+guard，12 R12）。
- connector-remote 多机、SA2 Lease/多目标编排（TicketDependency）、预算硬执行（V2 候选，13）。
- Tauri/Rust 技术栈（08 已裁决）。

### 2.3 实现硬边界（对齐 SA2 §2.3，本次必须遵守）

- **单一执行链**：新任务只进 Engine→Executor 一条链；旧 `superagent` 历史只读可查，不双派。
- **单一写者**：领域状态只有 Engine 一个写者；HTTP handler、事件 observer、Watchdog、Effects、Worker 均不得各自拼接状态迁移。
- **Ticket 与 Assignment 分离**：Ticket 是"一件被授权的工作"，Assignment 是"一次执行尝试"；重试产生新 Assignment，Ticket 不变。
- **四维状态分离**：业务阶段（stage）、人工裁决（decision）、执行尝试（assignment）、出站通知（outbox）分别持久化，不得用一个 `status` 字段承载全部现实。
- **不猜身份**：归属一律用持久 ID 与 exact live 对象核对，不用名称、路径、"最后一个会话"推断。
- **不伪造停止**：`stopped` 只表示停止意图已受理；真实收敛由收尸证据与 Residual 登记证明。

---

## 3. 读者与领域概念

实现者需要预先理解：

1. **Cordis 编程范式**：Context 是服务代理（Proxy 解析）；插件经 `inject` 声明响应式依赖（coeffect），服务齐备才激活；`ctx.effect` 注册可逆副作用，卸载自动回收（revertible effect）。理论：arXiv:2608.25512。源码：`DSH/vendor/cordis/src/`。
2. **单写者事务内核**：领域状态只有一个写者（Engine），每命令一个 SQLite 事务；外部动作一律经持久副作用队列在事务提交后执行（afterCommit）。源码：`SA/src/core/engine.ts`、`SA/src/app/store.ts`。
3. **Ticket/Assignment 分离**：Ticket 是"一件被授权的工作"（Mandate 授权基线），Assignment 是"一次执行尝试"；失败重试产生新 Assignment，Ticket 不变。
4. **Goldfish 隔离**：评审子代理零对话历史、严格只读；同上下文评审不算隔离评审（`EGM/skills/egm-review/SKILL.md:21`）。
5. **Context ≠ Memory**：Context 管单次构建选什么（CF），Memory 管跨会话沉淀什么（AME）；分域存储、事件+服务调用通信（09）。
6. **DSH 插件契约**：`name/inject/Config/apply` + `package.json.dsh` manifest v1 + cordis.patch.yml 方言（07 §1）。
7. **单一写入路径**（所有状态变化的唯一合法通路）：

   ```text
   Command（带 commandId/idempotencyKey/actor/traceId/causationId）
   → Engine Decider 校验 identity / revision / 状态 / 权限 / 预算
   → DomainEvent + Projection + Outbox / Effect（同一 SQLite 事务）
   → afterCommit：Effects 执行外部动作
   → Host / Worker / GitHub / Watchdog 证据回灌
   → Engine 对账并产生下一 Command
   ```

8. **活性 ≠ 进度**：宿主 Agent `idle/running`、Session live、job 在跑都只是活性事实；业务进度必须有新证据（artifact、test、commit、PR、可核对状态变化）。心跳与流式活动不重置 no_progress 计时。

---

## 4. 术语表

| 专业词 | 代码命名 | 含义 | 示例 |
|---|---|---|---|
| 上下文 | `Context`（cordis） | 服务解析代理 + 插件环境 | `ctx.tools.register(...)` |
| 插件 | `Plugin`（registry.ts:92） | 函数/对象/类，带 name/inject/Config/apply | `SA/src/index.ts` |
| 纤程 | `Fiber`（fiber.ts） | 插件实例生命周期载体 | `ctx.fiber.restart()` |
| 可逆副作用 | `ctx.effect(fn)` | 注册 setup，返回 disposer | 挂定时器/卸载清理 |
| 服务 | `Service` 子类 | 注册到 reflect 的可注入能力 | `ctx.agents`、`ctx.llm` |
| 瀑布中间件 | `waterfall` dispatch | 链式可改写事件 | `internal/config` |
| 触发 | `Trigger`（model.ts:23） | 来源进入的原始请求 | GitHub PR 评论 |
| 处置 | `TriggerDisposition` | 触发去重/归并记录 | 同线程合并 |
| 线程 | `Thread`（model.ts:157） | 来源侧对话线程映射 | PR #123 评论串 |
| 裁决 | `Decision`（model.ts:192） | ignore/accept/reopen/stop/unavailable | accept→建 Ticket |
| 工单 | `Ticket`（model.ts:277） | 被授权的工作单元 | "修复 webhook 重试" |
| 授权 | `Mandate`（model.ts:126） | 谁授权了这件工作（可 revalidate） | 书面规则+发送者 |
| 执行尝试 | `Assignment`（model.ts:218） | Ticket 的一次执行 | pending→running→ended |
| 业务阶段 | `stage`（stage.ts:5-21，派生不落库） | person/working/idle/ended 分类 | person/review |
| 人工问题 | `waitsForPerson` / `attention` | 有问题待人答 | person/answer |
| 工作报告 | `ReportState` | progress/waiting/ready/blocked/failed/dropped | ready→待人评审 |
| 结束结果 | `TicketOutcome` | completed/merged/closed/dropped/stopped | stopped |
| 副作用 | `Effect`（effects.ts） | 持久队列行，kind/key 幂等 | launch/delivery/relay |
| 输入投递 | `InputDelivery` | 一条 Input 在某 attempt 的投递证据 | queued→delivered→consumed |
| 发件箱 | `Outbox` | 出站消息+回执 | 飞书回复 |
| 工作槽 | `WorkerSlots`（dsh.ts:179） | 并发容量，人类可超占 1 | maxWorkers=3 |
| 轮次 | `Passes`（passes.ts） | 2s 周期+命令触发的评估循环 | evaluateDue |
| 健康板 | `HealthBoard`（infra/health.ts） | 单写者健康条目 | source 断连标记 |
| 监督发现 | `WatchdogFinding` | 业务监督证据单元 | repeated_tool×5 |
| 干预请求 | `InterventionRequest` | 破坏性动作申请（Router 复核） | pause/interrupt |
| 租约纪元 | `leaseEpoch` | Assignment 领导权代际 | 新 lease 必须新 Finding |
| 残留 | `Residual` | 停止后仍存在或状态不明的资源 | 拒 kill 的 job |
| 后继工单 | `successor` | 终态后新工作挂的历史关系 | 旧票 superseded 关联 |
| 会话 | `Session`（DSH session） | 模型历史载体，format v4 | jsonl/sqlite 持久化 |
| 执行循环 | `ReactLoopAgent`（agent-loop/agent.ts:112） | 唯一 Agent Loop 实现 | steer/cancel/whenIdle |
| 工具契约 | `ToolDefinition`（tools/contracts.ts:27） | JSON Schema+guard/restrict | tool-fs |
| 选择账本 | `SelectionLedger`（CF M1） | 每次构建候选/评分/淘汰记录 | context-ledger 域 |
| 记忆片段 | `Episode`（AME S1） | sessionId+seq 区间引用 | 不复制正文 |
| 受控写入 | `Operation`（AME S3） | 版本化记忆变更 | 可回滚 |
| 清单 | `DshManifest`（package-manifest/types.ts:32） | package.json.dsh 字段 | bundle.patch/client |
| 兼容基线 | `compat-baseline` | DSH 0.2.2-rc.5 契约快照 | CI diff 告警 |
| 溯源标识 | `traceId` / `causationId` / `commandId` | 全链路审计三件套 | 一条命令一棵树 |
| 幂等键 | `idempotencyKey` | 重复请求返回首次结果 | 24h 窗口 |
| 出站守卫 | `tzs-outbound-guard`（15 设计名） | 出站 DLP 拒绝插件 | ⛔ 净室重写 |
| 策略落座 | `tzs-policy-seat`（15 设计名） | 托管策略分层插件 | ⛔ 净室重写 |
| 金鱼评审 | `egm-review` 协议 | 五阶段隔离评审 | Stage 5→9 |
| 技能 | `SKILL.md` | frontmatter+触发描述+流程 | MS tdd |
| 校验键 | `ValidationKey`（V2 候选） | delivery+goalRevision+base/head sha+套件版本 | 旧验收失效判据 |
| 交付要求 | `deliveryRequirement`（V2 候选） | artifact_ready / pr_open / merged | 完成门禁 |

---

## 5. 假设与依赖

### 5.1 系统依赖

| 依赖 | 版本/基线 | 用途 | 失败降级 |
|---|---|---|---|
| Node.js | 24 LTS（≥24.9） | Host 运行时、node:sqlite | 无（硬依赖） |
| pnpm | 11.28.5（corepack） | 包管理 | 无 |
| TypeScript | 6.0.x | 全仓库 | 无 |
| Electron | 44.x + electron-builder 26.x | 桌面壳 | 内嵌 Node <24.9 时用 primary-runtime 独立 Node |
| vendor Cordis | 4.1.0（上游 01b39624 + V6） | 运行时 | 无 |
| DSH 插件集 | 0.2.2-rc.5 契约基线 | 基础设施 | 兼容预检拒绝激活 |
| SQLite | node:sqlite 内置 | 编排 Store + 会话 | 无 |
| LLM API | DeepSeek/其他 provider | 模型调用 | llm-retry 退避；provider 可替换 |
| gh CLI / lark CLI | 用户自装 | GitHub/飞书 Source | 未装→对应 Source 健康降级，不阻塞本地 |
| MCP servers | 142 预设（CP third_party） | 外部集成 | 单个失败→健康条目，不阻塞 |
| 外部 CLI Agent | Claude Code/Codex（用户自装自授权） | subagent provider | 未装→该 provider 不可用 |

### 5.2 接口与服务依赖

- 进程内服务契约（§8.12）：`EngineForSources` / `EngineForExecutor` / `EngineForPeople` / `Executor` / `Effects` / `Watchdog`。
- 宿主服务（经 cordis inject）：`agents`、`llm`、`tools`、`sessions`、`shell`、`fs`、`sandbox`、`approval`、`subagents`、`mcp`、`jobs`、`compaction`、`skills`、`storage`。
- 进程间接口：Host↔Shell IPC（`process.send`，§8.13）；管理 HTTP API（loopback，§8.0）。
- 外部接口：GitHub REST/GraphQL（经 gh CLI）、飞书开放平台（经 lark CLI）、MCP stdio/SSE。

### 5.3 数据依赖

会话日志（format v4 迁移链）、编排 SQLite（schema 11 起步）、storageDomain（ame/context-ledger/插件域）、spill 外置。目录锁（proper-lockfile）保证单 Host。

### 5.4 权限依赖

- L1 授权（Policy gate）→ L2 工具面（preset 裁剪）→ L3 审批（user-approval）→ L4 沙箱（平台分派）→ L5 进程边界 → L6 loopback/token → L7 凭据/DLP（10 §1）。
- Worker 不得持有 GitHub 写凭据；写操作只经 Coordinator 身份（V1 起生效的最小集：Worker 只读本地 worktree）。
- 管理 API 主体分四类：根会话用户 / 管理主体 / Watchdog / Worker（§8.0）。

### 5.5 定时任务依赖

| 任务 | 周期 | 职责 |
|---|---|---|
| Passes 评估循环 | 2s + 命令触发 | due Ticket/Effect/Outbox 评估 |
| Watchdog tick | 静默阈值 8min 起测；CPU 双采样间隔 2.5s | stall 检测、Finding 产生 |
| Effects 退避重试 | 15/30/60s 续跑（§9.3） | 持久副作用执行 |
| Worker 心跳 | 15s | lease 续租证据 |
| 记忆整理 | Effects kind: memory-consolidate | AME 归档/冲突复核 |
| 数据保留归档 | 每日（V1.1 插件） | ended Ticket 90 天压缩 |
| 目录锁巡检 | 启动 + 30s stale 窗口 | 单 Host 保证 |

### 5.6 本机环境只读依赖

本机 DSH 安装目录 `D:\DeepSeek_Harness` 与本机 DSH 工作根 `D:\DeepSeek_Harness_tools`（含 `plugins/`、`backup/`、`backups/`、`baselines/`、`state/`、`logs/`、`ledger.jsonl`）是操作者环境，不是本项目的输入、缓存或工作区。开发、测试、打包与一次性脚本一律不得移动、重命名、删除、覆盖或原地改写其中任何文件；需要借用其中的插件工件、备份或配置时，复制到隔离目录再在副本上操作，并在证据行记来源路径与副本路径。产品源码不得把这两个路径写成默认兜底探测。施工口径以 19 号规格 §7 R15 为准。

---

## 6. 交付物

| 类别 | 内容 | 位置 |
|---|---|---|
| 代码 | vendor 九包 + packages 六族 + apps（desktop/desktop-host/cli）+ mods（净室） | 05 §4 目录结构 |
| 配置 | profiles/cordis.yml + bundle patch + 默认权限预设 + MCP 预设目录 | profiles/、presets/ |
| 迁移脚本 | 编排 Store schema 11 迁移链（SCHEMA_VERSION 只增）；会话 format v4 迁移夹具继承 | packages/orchestration/store/migration.ts |
| 接口文档 | 本文 §8 + 服务契约类型快照（gen-cordis-api 模式自动生成） | docs/api/ |
| 测试用例 | unit/contract/snapshot/e2e 四 lane + conformance 套件 + 技能行为回归 | tests/、各包 *.spec.ts |
| 监控项 | HealthBoard 条目、Effects 队列深度/失败率、Watchdog Heartbeat、token 用量、会话恢复计数、webserver 请求延迟 | telemetry 插件（默认本地） |
| 命名治理 | codemod/gate 工具（用于自有代码）+ check:identity CI lane | tools/identity/ |
| 许可证资产 | THIRD_PARTY_NOTICES 生成脚本 + vendor 修改日志 + 各资产 LICENSE | 仓库根 |

---

## 7. 数据契约

### 7.1 枚举与状态含义（源码对齐）

| 枚举 | 值 | 含义 | 依据 |
|---|---|---|---|
| `FiberState` | PENDING/LOADING/ACTIVE/UNLOADING/DISPOSED/FAILED | 插件生命周期 | cordis fiber.ts:177 |
| `AssignmentState` | pending/running/ended | 执行尝试三态 | SA model.ts:211 |
| `ReportState` | progress/waiting/ready/blocked/failed/dropped | 工作报告：进行中/等人/可评审/受阻/失败/丢弃 | SA model.ts:216 |
| `TicketStage`（派生，不落库） | person(delivery\|answer\|review\|blocked\|failed) / working(queued?) / idle / ended | 工单阶段分类 | SA stage.ts:5-6 |
| `DecisionKind` | ignore/accept/reopen/stop/unavailable | 裁决五种 | SA model.ts:190 |
| `AcceptMode` | off/observe/auto | 准入模式 | SA model.ts:103 |
| `Strength` | explicit/inferred | 授权强度 | SA model.ts:96 |
| `AdmissionCell` | listedUnaddressed/unlistedAddressed/unlistedUnaddressed | 准入矩阵格 | SA model.ts:98 |
| `TicketOutcome` | completed/merged/closed/dropped/stopped | 结束结果 | SA model.ts:273 |
| `TicketEndBy` | executor/human | 结束方 | SA model.ts:271 |
| `TriggerStatus` | received/resolving/awaiting_clarification/retry_wait/processed/failed | 触发处理状态（§10.2） | 对齐 SA2 §11.1 |
| `InputDeliveryStatus` | queued/delivered/consumed/failed/cancelled/superseded | 输入投递证据（§10.5） | SA2 §7.6 裁剪 |
| `EffectKind` | assessment/launch/delivery/relay/notice/reply（+memory-consolidate 新增） | 副作用类型 | SA effects.ts:25 + 09 裁决 |
| `EffectStatus` | pending/running/done/failed/cancelled（retry_wait 为派生） | 副作用行状态 | SA effects.ts |
| `OutboxStatus` | pending/sending/sent/retry_wait/outcome_unknown/dead/unroutable | 出站投递状态（§10.7） | SA2 §7.11 裁剪 |
| `FindingStatus` | open/acknowledged/mitigating/resolved/stale/suppressed/reopened | 监督发现七态 | SA2 规格 §7.12 |
| `FindingKind` | no_heartbeat/no_progress/repeated_error/repeated_tool/budget_exceeded/scope_deviation/orphaned_tree/restart_inconsistent | 发现类型 | 同上 |
| `Severity` | info/warning/critical | 严重度 | 同上 |
| `InterventionAction` | request_status/pause/interrupt/requeue/quarantine | 干预动作（破坏性递增） | 同上 |
| `HeartbeatStatus` | starting/healthy/degraded/stopping | 监督器活性 | 同上 |
| `CompatLevel` | native/adapted/incompatible | 兼容等级 | 07 §3 |
| `PreToolDecision` | allow/deny/ask | 工具裁决 | DSH contracts.ts:375 |
| `MemoryStatus` | active/conflicted/archived | 记忆状态（永不物理删除） | AME S4 |
| `SourceKind` | local/github/feishu | 来源类型 | 06 |

### 7.2 时间格式与时区

- 存储：领域记录 `at/firstObservedAt/...` 一律 **ISO 8601 UTC**（`2026-11-26T08:30:00.000Z`）；内部定时器/超时用 epoch ms 单调时钟。
- 展示：客户端按用户本地时区渲染；跨天判断（如"今日 token 用量"）以**用户本地时区**为准，服务端聚合以 UTC 存储、展示层换算。
- 闰年/跨天：所有日期运算用标准库（Temporal/Intl），禁止手写 86400000 加法。
- 退避 `availableAt` 用持久时钟计算并落库；重启后不提前执行。

### 7.3 金额精度与舍入（本产品映射为 token/成本）

- 本产品**无用户结算金额**。对应槽位定义：token 计数为**非负整数**，永不出现小数；成本估算（若启用）以 USD 计，**6 位小数**存储，聚合时 half-up 舍入到 6 位，展示舍入到 4 位。
- 舍入时机：仅在**聚合/展示**时舍入；单条计量保留原值；预算比较用未舍入值（避免边界抖动）。
- 除零：token 单价缺失时成本估算返回 null（不是 0），见 §7.5。
- 溢出：计数超过 `Number.MAX_SAFE_INTEGER` 时拒绝写入并记 Finding，不得落 NaN/Infinity。

### 7.4 编码、排序、分页

- 编码：UTF-8，无 BOM；文本比较前 NFC 归一；中文检索 ≥3 字 FTS5 trigram、≤2 字 LIKE（AME S5）。
- 排序：列表默认 `createdAt DESC, id ASC`（稳定）；会话事件按 `seq ASC`；待人队列按"person 阶段优先、最旧优先"（SA 面板语义）。
- 分页：游标式（`cursor = lastSeq|lastId`），`limit` 默认 50、上限 200；禁止 OFFSET 深翻页。

### 7.5 空值语义

| 值 | 含义 | 例 |
|---|---|---|
| `null` | 未知/不适用（字段存在但无值） | 成本估算缺单价→null |
| 字段缺省 | 未提供（可选字段） | `note?` 省略 |
| `""` | 显式空文本（合法输入，触发校验拒绝的业务字段除外） | 空标题→400 |
| `0` | 真实零值 | occurrenceCount=0 不产生 Finding |
| `[]` | 显式空集合（区别于 null） | evidenceRefs=[] 合法但降级 info |

规则：**不得用 0/"" 冒充 null**；API 响应不省略已定义字段（可选字段除外）。

### 7.6 ID 生成规则

| 对象 | 规则 | 例 |
|---|---|---|
| Trigger/Ticket/Assignment/Decision/Finding/Request | UUID v4（randomUUID） | `t_3f2a…`（前缀可选，存储纯 UUID） |
| Worker Session | `worker-<ticketId>`（确定性，可恢复映射） | SA dsh.ts:24 |
| Effect 幂等键 | `(kind, key)` 唯一行，key 由领域对象 id 派生 | `launch/<assignmentId>` |
| Outbox 回执 | `(channel, externalId)` | 飞书消息 id |
| 会话 seq | 单调递增整数（会话内） | format v4 |
| leaseEpoch | 单调递增整数（Assignment 内） | 新 lease 必须新 Finding |
| traceId / causationId / commandId | UUID v4，随 Command 生成并全链路透传 | 审计三件套 |
| idempotencyKey | 调用方提供，或缺省派生 `sha256(source:thread:externalId)` | HTTP 头 24h 窗口 |

### 7.7 数据保留与幂等键

保留期表：

| 对象 | 保留期 | 到期动作 |
|---|---|---|
| 会话日志 | 永久（用户可归档） | 无自动删除 |
| ended Ticket 编排记录 | 90 天 | 归档插件压缩（V1.1，补 SA 无限增长缺口 12 R13） |
| Finding | resolved 后 30 天 | 归档 |
| Outbox dead/unroutable | 30 天 | 保留索引，人工重投后转 sent |
| 记忆 | 永久 | 只 Archive 不物理删除 |
| telemetry/日志 | 30 天滚动 | 本地默认 |
| 迁移前备份 | 1 份 + 每日 7 份 | 按保留策略轮换 |

幂等键表：

| 场景 | 键 | 窗口/语义 |
|---|---|---|
| Trigger 去重 | `(source, thread, externalId)` | 永久 |
| HTTP 写接口 | `Idempotency-Key` 头 | 24h，同键返回首次结果 |
| Effect | `(kind, key)` | 永久，重入队合并 payload，不产生第二行 |
| Intervention | `requestId` | 一次性，重复 decide→409 |
| Outbox | `(channel, externalId)` | 永久，宿主已接受同 messageId 不重发 |
| 记忆 Operation | `(memoryId, version)` | 版本化，冲突不覆盖 |

### 7.8 领域事件与审计字段

每条 DomainEvent 必填：`eventId`、`aggregateId`、`aggregateSeq`、`actor`、`commandId`、`causationId`、`traceId`、`from`、`to`、`reason`、`revision`、`at`。凭据与完整认证头不得进入日志与事件；配置入库前脱敏。

---

## 8. 接口契约

### 8.0 总则

- 基址：`http://127.0.0.1:<port>/api/v1`（loopback only + Bearer token + `X-Tzs-Request: 1` 同源标记 + 请求体 ≤1 MiB）。
- 主体（认证后，拒绝请求体自报身份）：`root_user` / `admin` / `watchdog` / `worker`；`actor`、权限范围、资源归属均取认证结果。
- 错误信封：`{"error":{"code":"<code>","message":"<用户提示>","traceId":"<uuid>","details":{}}}`
- 超时：HTTP 读 5s、写 10s；服务端处理上限 30s（超时返回 504 并保留 afterCommit 语义）。
- 重试：仅幂等写接口可重试；退避 1s/2s/4s，最多 3 次；429 遵守 `Retry-After`。
- 幂等：所有写接口支持 `Idempotency-Key` 头（24h 窗口，§7.7）。
- 分页：`cursor` + `limit`（默认 50、上限 200）。

错误码总表：

| 错误码 | 触发条件 | HTTP | 用户提示 | 可重试 |
|---|---|---|---|---|
| `unauthorized` | token 缺失/错误/跨源/主体越界 | 401 | 请重新连接应用 | 否（重新握手） |
| `invalid-params` | 参数校验失败（含 limit>200、stage 非法） | 400 | 具体字段提示 | 否 |
| `empty-query` | 检索 q 为空 | 400 | 请输入检索词 | 否 |
| `not-found` | id 不存在 | 404 | 对象不存在或已归档 | 否 |
| `ticket-ended` | 对已结束 Ticket 操作 | 409 | 该任务已结束 | 否 |
| `not-terminal` | 对非终态对象执行终态操作 | 409 | 当前阶段不允许该操作 | 否 |
| `stale-revision` | expectedRevision 不匹配 | 409 | 状态已变化，请刷新 | 否（重新读取） |
| `lease-epoch-mismatch` | 干预时 lease 已换代 | 409 | 任务状态已变化，请刷新 | 否（重新观察） |
| `conflict` | 并发写冲突/幂等键同键不同体 | 409 | 操作冲突，请重试 | 是 |
| `intervention-expired` | expiresAt 已过 | 410 | 干预请求已过期 | 否 |
| `compat-preflight-failed` | engines/服务缺口 | 422 | 插件不兼容（附明细） | 否 |
| `content-refused` | 模型拒答 | 422 | 模型拒绝了该请求，请调整表述 | 否 |
| `queue-full` | 调度队列满 | 503 | 排队已满，请稍后重试 | 是（30s 退避） |
| `budget-exceeded` | 预算硬上限触达 | 429 | 预算已用尽，请续期或新建任务 | 否（人工续期） |
| `rate-limited` | 限流 | 429 | 请求过频 | 是（退避） |
| `provider-rate-limited` | 供应方 429 | 502 | 模型服务限流，稍后自动重试 | 是（llm-retry 退避） |
| `provider-unavailable` | LLM provider 失败 | 502 | 模型服务暂不可用 | 是（llm-retry 3 次退避） |
| `empty-response` | 模型零产出（completed 但无文本） | 502 | 模型未产出内容，正在重试 | 是（退避重试） |
| `watchdog-action-failed` | 干预执行失败 | 500 | 干预失败，已记录 | 是（≤2 次后 quarantine） |
| `internal` | 未分类 | 500 | 内部错误（附 traceId） | 视幂等性 |

#### 8.1 POST /triggers（本地 Source 入口）

- 权限：L6 token；L1 Policy gate 在 Engine 内裁决。
- 请求：`{source:'local', thread:string, externalId:string, text:string, sender?:{id,name}, idempotencyKey?:string}`
- 响应 202：`{triggerId, disposition:'accepted'|'merged'|'ignored', ticketId?:string}`
- 成功示例：

```json
{"triggerId":"9b2e1c4a-7f21-4c3e-9a77-2b5c8d1e0f34","disposition":"accepted","ticketId":"c41d5e6f-8a90-4b2c-8d3e-1f2a3b4c5d6e"}
```

- 失败示例（重复 externalId 合并）：

```json
{"triggerId":"9b2e1c4a-7f21-4c3e-9a77-2b5c8d1e0f34","disposition":"merged","ticketId":"c41d5e6f-8a90-4b2c-8d3e-1f2a3b4c5d6e"}
```

- 失败示例（参数非法）：

```json
{"error":{"code":"invalid-params","message":"text 不得为空","traceId":"0f1e2d3c-4b5a-6978-8776-959493828110","details":{"field":"text"}}}
```

- 错误码：`unauthorized` / `invalid-params` / `conflict` / `rate-limited`。
- 超时 5s；客户端可重试（幂等）；Engine 事务内同步落库，评估异步（dispatch 与评估分离，调用方不等待任务终态）。

#### 8.2 GET /tickets?stage=&cursor=&limit=

- 权限：L6。响应：`{items:[{ticketId,title,stage:{stage,action?},outcome?,latestReport?:{state,at},waitsForPerson:boolean}],nextCursor:string|null}`
- stage 过滤值见 §7.1；空结果 `{items:[],nextCursor:null}`（200，不是 404）。
- 失败示例：`{"error":{"code":"invalid-params","message":"limit 上限 200","traceId":"…","details":{"field":"limit"}}}`
- 错误码：`unauthorized` / `invalid-params`。
- 超时 5s；GET 无副作用，重试安全；游标分页，limit 越界直接 400。

#### 8.3 GET /tickets/{id}

- 权限：L6 + Origin 范围（本人会话的票）。响应：`{ticketId,title,stage,outcome,mandate:{strength,revalidatedAt},assignments:[{assignmentId,state,attempt,startedAt,endedAt}],inputs:[{inputId,deliveryStatus,at}],artifacts:[{kind,uri}],latestReport,waitsForPerson,traceId}`
- 失败：404 `not-found`；终态票仍可查（200），只是不接受新 Input。
- 超时 5s；只读。

#### 8.4 POST /tickets/{id}/input

- 权限：L6 + Origin 范围。请求：`{text:string, idempotencyKey?:string}`；响应 202：`{inputId, delivered:boolean}`
- 成功示例：`{"inputId":"7c9e1a2b-3c4d-5e6f-7a8b-9c0d1e2f3a4b","delivered":true}`
- 语义：运行中 turn 走 steer 注入；`delivered=false` 表示已排队未送达（Effects delivery）。
- 失败：Ticket ended→409 `ticket-ended`；text 为空→400 `invalid-params`；并发 revision 变化→409 `stale-revision`。
- 错误码：`unauthorized` / `invalid-params` / `not-found` / `ticket-ended` / `stale-revision` / `conflict`。
- 超时 10s；幂等（Idempotency-Key 24h）；重试安全。

#### 8.5 POST /tickets/{id}/stop

- 权限：L6 + Origin 范围。请求：`{reason?:string}`；响应 202：`{stopped:true, stopRequestedAt:string}`
- 副作用：撤回 Mandate→取消 turn→stopBackground（killJobs + drainDescendants，10s 时限）→Residual 登记。
- 语义边界：`stopped:true` 只表示停止意图已受理并 fence，**不表示**已核实停止；真实收敛由收尸证据、Residual 与后续事件证明（§10.3、§11）。
- 失败：404 `not-found`；幂等（重复 stop 返回同一 `stopRequestedAt`）。
- 错误码：`unauthorized` / `not-found` / `ticket-ended`。
- 超时 10s；幂等；重试安全（同 stopEpoch 补停）。

#### 8.6 POST /tickets/{id}/decide

- 权限：L6 + Origin 范围（人工裁决只属于本人会话）。请求：`{action:'accept'|'rework'|'drop'|'answer', text?:string, idempotencyKey?:string}`；响应 200：`{decision:DecisionKind, ticketStage:{stage,action?}}`
- 成功示例：`{"decision":"accept","ticketStage":{"stage":"working"}}`
- 失败示例（并发双裁决）：`{"error":{"code":"conflict","message":"该工单已有新裁决","traceId":"…"}}`
- 错误码：`unauthorized` / `invalid-params` / `not-found` / `ticket-ended` / `conflict`。
- 超时 10s；幂等；人工裁决优先于 Watchdog 自动干预（§9.5）。

#### 8.7 GET /watchdog/findings?status=&ticketId=

- 权限：L6。响应：`{items:[WatchdogFinding],nextCursor}`（结构见 SA2 §7.12、§4 术语表）。
- 失败：`invalid-params`（status 枚举非法）。
- 超时 5s；只读。

#### 8.8 POST /watchdog/interventions/{requestId}/decide

- 权限：L6 + **Router 控制事务复核**（身份/leaseEpoch/expiresAt/冷却/用户活动）。
- 请求：`{approve:boolean}`；响应 200：`{executed:boolean, findingStatus:FindingStatus}`
- 失败：lease 过期→409 `lease-epoch-mismatch`；请求过期→410 `intervention-expired`；重复 decide→409 `conflict`（requestId 一次性）。
- 错误码：`unauthorized` / `not-found` / `lease-epoch-mismatch` / `intervention-expired` / `conflict` / `watchdog-action-failed`。
- 超时 10s；不自动重试（一次性语义）。

#### 8.9 GET /memory/search?q=&scope=&limit=

- 权限：L6 + scope SQL 硬过滤。响应：`{items:[{memoryId,type,status,excerpt,evidenceRefs:[{sessionId,seqRange}],version}],nextCursor}`
- q 为空→400 `empty-query`；≥3 字 FTS5、≤2 字 LIKE。
- 失败示例：`{"error":{"code":"empty-query","message":"请输入检索词","traceId":"…"}}`
- 错误码：`unauthorized` / `empty-query` / `invalid-params`。
- 超时 5s；只读。

#### 8.10 POST /plugins/install

- 权限：L6 + 安装审批（permissions 声明展示，L3）。请求：`{spec:string}`（npm 包名/git URL）
- 响应 202：`{installId, status:'pending-approval'|'installing'}`
- 失败：预检失败→422 `compat-preflight-failed`（附 engines/服务缺口明细）；已存在→409 `conflict`。
- 错误码：`unauthorized` / `invalid-params` / `conflict` / `compat-preflight-failed` / `rate-limited`。
- 超时 10s（安装本身异步，202 只表示受理）；幂等（同 spec + 同版本返回同一 installId）。

#### 8.11 GET /health 与 GET /state

- `GET /health`：`{status:'ok'|'degraded', checks:[{name,status,detail?,at}]}`（HealthBoard 投影；不返回凭据）。
- `GET /state`：`{version, build, startedAt, sessions:{active}, tickets:{byStage:{…}}, queueDepth, effects:{pending,running,failed}, watchdog:{status,activeFindings}, memory:{episodes,operations}, residuals:[…]}`
- 失败：401 `unauthorized`。
- 超时 5s；只读；`/state` 不得返回其他 Origin 正文或凭据。

#### 8.12 核心服务契约（TypeScript，进程内）

```ts
// Engine（单写者，全部同步、每命令一个事务）——角色窄接口 Pick 暴露
interface EngineForSources { intake(trigger: TriggerInput): Disposition }
interface EngineForExecutor {
  assignmentStarted(a: AssignmentId): void
  turnEnded(a: AssignmentId, report: ReportState, payload?: ReportPayload): void
  deliveryFailed(a: AssignmentId, error: string): void
}
interface EngineForPeople { decide(d: DecisionInput): Decision; stopTicket(t: TicketId, reason?: string): void; input(t: TicketId, text: string): InputId }
// Executor 端口（只排队，不直接改状态）
interface Executor { start(a: Assignment): void; deliver(t: TicketId, input: InputId): void; stop(t: TicketId): void }
// Effects
interface Effects { enqueue<K extends EffectKind>(kind: K, key: string, payload: EffectPayloads[K]): void; cancel(kind: EffectKind, key: string): void; idle(kind?: EffectKind): Promise<void> }
// Watchdog（只读观察 + 产 Finding/Intervention，不执行破坏性动作）
interface Watchdog { observe(snapshot: AssignmentSnapshot): WatchdogFinding[]; requestIntervention(f: FindingId, action: InterventionAction): InterventionRequest }
```

调用约束：Engine 方法全部同步且必须在事务内；Executor/Effects 只入队；Watchdog 不得调用 Engine 写方法。任一角色接口越界调用由契约测试断言失败。

#### 8.13 Host↔Shell IPC（Node process.send）

| 消息 | 方向 | 结构 | 语义 |
|---|---|---|---|
| `{type:'starting'}` | Host→Shell | — | 运行时启动中 |
| `{type:'url', url, token}` | Host→Shell | string | webserver 就绪 |
| `{type:'shutdown-complete'}` | Host→Shell | — | 优雅停机完成 |
| secret 握手 | Shell→Host | 启动参数注入 | 认证（desktop-host/authentication.ts 模式） |

超时：Host 启动 30s 未报 url→Shell 杀进程重启（最多 3 次，指数退避）；停机等待 10s 超时强杀。

---

## 9. 业务规则（决策表）

### 9.1 匹配顺序和优先级

**9.1.1 Ticket 阶段分类**（首行匹配生效，顺序即优先级；SA stage.ts:9-21 原样）

| # | 条件 | 结果 |
|---|---|---|
| 1 | ticket.ended | ended |
| 2 | ticket.delivery（投递失败待处理） | person/delivery |
| 3 | ticket.attention（有问题待人答） | person/answer |
| 4 | 最新 report=ready | person/review |
| 5 | report∈{blocked,failed} 且 waitsForPerson | person/blocked 或 person/failed |
| 6 | 无 assignment 或 state=pending | working/queued |
| 7 | report=waiting 或 assignment.state=ended | idle |
| 8 | 其余 | working |

**9.1.2 工具权限裁决**（互斥，deny 优先；层级高者覆盖低者）

| 优先级 | 来源 | 规则 |
|---|---|---|
| 1 | 托管/组织策略（tzs-policy-seat，净室） | deny 不可被下层覆盖 |
| 2 | 用户全局预设 | allow/deny/ask |
| 3 | 工作区策略 | 同上，不得放宽 1 |
| 4 | Session preset 裁剪 | 工具面物理移除（不在面内=不可调用，无裁决） |
| 冲突 | 任一层 deny | **deny 生效**；无 deny 有 ask→ask；全 allow→allow |

**9.1.3 模型路由优先级**（分角色，冲突时显式 override 优先，禁用隐式 standard 回落）

| 角色 | 优先级链（高→低） |
|---|---|
| Worker | Ticket override（显式）→ Origin 根最新有效持久选择 → ConfigSnapshot.executor.model → exact live Origin Lead 当前路由（仅无持久选择时） |
| Router | Pin（settings.eval.model）→ Session Current（agent.model.current()）→ Installation Default（只作参照，禁写回） |
| 分类/评审辅助 | Ticket/Origin 根有效持久选择 → 显式辅助配置（受审计降级） |
| Watchdog | 无模型依赖（确定性规则）；可选推理按上一行 |

**9.1.4 崩溃恢复裁决**（resume，顺序匹配；SA engine.ts:240-247）

| # | 条件 | 行为 |
|---|---|---|
| 1 | 最新 report∈{waiting,ready,blocked,failed} 且其后无新 Input | 保留 Session，续投 Input |
| 2 | 其余 | 带 recovery note 重启 Assignment |
| 顺序 | 最旧 Ticket 优先 | 防饥饿 |

**9.1.5 Watchdog 升级阶梯**（每 Finding 独立计数；用户活跃期只观察不干预）

| occurrenceCount | 动作 | 约束 |
|---|---|---|
| 1–4 | 记录 Finding（open） | 无干预 |
| 5 | Finding + request_status | 非破坏性 |
| 宽限期满仍无进展 | pause 请求 | Router 复核 lease/冷却 |
| 再一个窗口仍无进展 | interrupt 请求 | 同上 |
| 破坏性请求累计 2 次仍失败 | quarantine | 上限硬约束 |
| 新 leaseEpoch | 必须新 Finding | 旧 Finding 置 stale |

**9.1.6 Admission 决策**（AcceptMode × AdmissionCell × Strength；实现以 SA admission 源码逐格对照，测试钉住）

| AcceptMode \ 场景 | listed+addressed | unlisted+addressed | unlisted+unaddressed |
|---|---|---|---|
| off | ignore | ignore | ignore |
| observe | 记录，不建票 | 记录，不建票 | 记录，不建票 |
| auto | accept（explicit 或 inferred） | accept（仅 explicit） | ignore（不猜） |

### 9.2 互斥/叠加规则

| 规则 | 裁决 |
|---|---|
| 权限层叠加 | 任一层 deny→deny；无 deny 有 ask→ask；全 allow→allow（§9.1.2） |
| stage 与 decision | 两个正交维度，不同字段；decision 不改 stage |
| paused 与 ended | 互斥：ended 后不接受 pause/resume |
| budgetMode | independent 与 inherited 互斥，建 Ticket 时一次裁定 |
| AcceptMode | 全局唯一值，配置层收窄 |
| Effect 幂等 | 同 `(kind,key)` 重入队合并 payload，不叠加两行 |
| Finding 与 Intervention | 一个 Finding 同时至多一个 open Intervention；破坏性累计 ≤2 |
| Input 投递 | 同一 Input 同一 attempt 至多一条 active Delivery；跨 attempt 重送生成新 Delivery |
| closeIntent 与普通完成 | 互斥：停止意图优先，旧结果只进审计 |

### 9.3 计算顺序

1. **上下文预算分配**：M7 校准系数修正 token 估算 → M2 按类别 min/max 分配（记忆是候选类别之一）→ M3 归一排序 → 截断到预算 → M1 落账本。
2. **Effect 退避**：`retryIndex = attempts - 1` → `baseDelayMs = min(15000 * 2^retryIndex, 60000)` → `u = SHA-256(kind + ':' + key)` 前 53 位映射 `[0,1)` → `delayMs = floor(u * baseDelayMs)`（full jitter）→ `availableAt = now + delayMs` 落库。抖动只改等待，不改 FIFO 与 RR 游标。
3. **成本估算**：`tokens × unitPrice`，缺失单价返回 null；仅在聚合/展示舍入。
4. **阶段分类**：按 §9.1.1 行序短路匹配，不得并行求值后择优。

### 9.4 舍入时机与上下限

| 项 | 规则 |
|---|---|
| 舍入时机 | 仅聚合/展示；预算比较用未舍入值 |
| token | 非负整数，禁小数 |
| 成本 | 6 位小数存储（half-up），展示 4 位 |
| 分页 limit | 默认 50，上限 200 |
| 类别 min | 硬保障，min 之和超总预算时砍 max 不砍 min |
| 总输入预算 | 硬顶 |
| maxWorkersGlobal | 3 |
| maxWorkersPerOrigin | 2 |
| maxWorkersPerRepo | 2 |
| maxQueuedAssignments | 1000 |
| leaseDuration | 60s |
| heartbeatInterval | 15s |
| noHeartbeatWarning | 5min |
| noProgressWarning | 20min |
| repeatedToolThreshold / Window | 5 次 / 10min |
| stopTimeout | 30s |
| outboxMaxAttempts | 8 |
| classifierMaxAttempts | 3 |
| clarifyBelowConfidence | 0.8（仅用于澄清，不授予权限） |
| queueFullRetryAfter | 30s |

### 9.5 冲突时以哪条为准

| 冲突 | 裁决 |
|---|---|
| Store ↔ 会话日志 | Store 权威；日志缺失→recovery note 重启，不静默拼接 |
| 旧 revision ↔ 新 revision | 新 revision 赢；旧结果仅审计 |
| deny ↔ allow/ask | deny 赢 |
| closeIntent ↔ 普通完成 | closeIntent 赢（停止优先） |
| 人工 decide ↔ Watchdog 干预 | 人工赢（用户活跃期 Watchdog 只观察） |
| exact root/持久 ID ↔ 名称/path 猜测 | 持久 ID 与 exact live 对象赢 |
| 同 Idempotency-Key 不同体 | 报 `conflict`，不改首次结果 |
| 软预算 ↔ 有效进度 | 有效进度赢（长任务不按总年龄过期） |

### 9.6 通知策略（最小注意力）

| 事件 | 打扰人？ |
|---|---|
| person/review、person/answer、person/delivery | 是（一次一个具体问题） |
| report ready 且 auto 模式 | 否（面板可见） |
| progress/notice/域事件 | 否 |
| Finding critical | 是（附证据） |

---

## 10. 流程与状态（状态机）

每台机器给出：状态列表、允许迁移、触发事件、迁移条件、迁移副作用、非法迁移处理。所有迁移只经 Engine Decider（§3.7），observer/Effects/Watchdog 不得私写。

### 10.1 Fiber（插件生命周期）

```mermaid
stateDiagram-v2
  [*] --> PENDING
  PENDING --> LOADING: inject 服务齐备
  LOADING --> ACTIVE: apply 成功
  LOADING --> FAILED: apply 抛错
  ACTIVE --> UNLOADING: 卸载/依赖消失/重启
  UNLOADING --> DISPOSED: effect 逆序回收完成
  UNLOADING --> FAILED: 清理异常（containment）
  FAILED --> PENDING: restart/update
  DISPOSED --> [*]
```

非法迁移：UNLOADING 期注册新 effect→拒绝（V6 加固）；DISPOSED 后调用服务→明确错误，不静默。

### 10.2 Trigger

状态：`received / resolving / awaiting_clarification / retry_wait / processed / failed`

| 迁移 | 触发事件 | 条件 | 副作用 |
|---|---|---|---|
| received→resolving | intake 提交 | Trigger 落库（source+eventId 唯一） | 无 |
| resolving→processed | 分类完成 | 产出 Decision 且无待澄清 | 可能建 Ticket + Outbox accepted |
| resolving→awaiting_clarification | 分类完成 | 缺 GoalSpec 必填项或多候选 Ticket | Outbox notice（一个问题） |
| awaiting_clarification→resolving | 用户答复 | 答复关联原 Trigger | 重入分类 |
| resolving→retry_wait | LLM schema 错/超时 | attempts < classifierMaxAttempts(3) | 持久 availableAt（§9.3） |
| retry_wait→resolving | availableAt 到达 | Passes 评估 | 无 |
| resolving→failed | 分类失败 | attempts 耗尽 | Outbox failed + 人工重新分类入口 |

非法迁移：`processed→resolving`（重放返回原结果，不重新分类）；`failed→*`（必须新建 Trigger）。

### 10.3 Ticket

状态（持久）：`outcome ∈ {null, completed, merged, closed, dropped, stopped}` + `ended:boolean`；`stage` 为派生只读投影（§9.1.1）。

| 迁移 | 触发事件 | 条件 | 副作用 |
|---|---|---|---|
| (new)→working/queued | Admission accept | GoalSpec 完整 + 容量通过 | 建 Ticket + 初始 Input + 首个 pending Assignment（同事务） |
| working→person/review | turnEnded(ready) | report=ready | Outbox notice（打扰人） |
| working→person/answer | attention 置位 | 有问题待人答 | Outbox notice |
| working→person/delivery | deliveryFailed | 投递失败待处理 | HealthBoard 条目 |
| working→person/blocked\|failed | turnEnded(blocked\|failed) | waitsForPerson | Outbox notice |
| working→idle | turnEnded(waiting) 或 assignment ended | 无待办 | 无 |
| person/*→working | 新 Input / decide / 新 Assignment | 非终态 | steer 或新 Assignment |
| 任意非终态→ended | stopTicket 或 outcome 判定 | Mandate 撤回 | 取消 turn + stopBackground + Residual + Outbox |
| ended→(successor) | 新工作命令 | 旧 Ticket 不变 | 建 successor 并挂历史关系 |

非法迁移：`ended→working` 直接复活→拒绝（必须 successor）；适配器直改 outcome→拒绝（只许事实方法）。

### 10.4 Assignment

状态：`pending→running→ended`（SA model.ts:211）。

| 迁移 | 触发事件 | 条件 | 副作用 |
|---|---|---|---|
| pending→running | launch effect 执行 | WorkerSlots 放行 | 建 worker Session（`worker-<ticketId>`）、assignmentStarted 事实 |
| running→ended | turnEnded(report) | turn 结束 | report 落库；ready→person/review；stopBackground |
| running→ended | stopTicket | Mandate 撤回 | afterCommit 取消 turn + 收尸 |
| ended→(新 Assignment) | retry/resume | canRetry 或恢复裁决（§9.1.4） | 新 assignmentId，Ticket 不变 |

非法：`ended→running` 直接改→拒绝（必须新 Assignment）；Executor 直改状态→拒绝（只许事实方法）。

### 10.5 InputDelivery

状态：`queued→delivered→consumed`；分支 `failed / cancelled / superseded`。

| 迁移 | 触发事件 | 条件 | 副作用 |
|---|---|---|---|
| queued→delivered | delivery effect 执行 | 宿主 accepted（steer/followup 回执） | 记 hostMessageId |
| delivered→consumed | agent/inbox/claimed | 宿主领取证据 | 记 consumedAt |
| consumed→(applied) | Worker checkpoint 回执 | 对应 step 已提交且引用 inputId | 解除消费屏障 |
| *→failed | 投递失败 | attempt 内可重试 | lastErrorCode + 退避 |
| queued→cancelled | Ticket 停止 | 未应用 | 无副作用 |
| queued→superseded | 后续明确修订 | 仅 pending 可替代 | 新 Input 说明替代计划 |

非法：`applied→queued` 回退→拒绝（历史证据不可改）；跨 attempt 改写旧 Delivery→拒绝（重送生成新 Delivery）。

### 10.6 Effect 队列行

`pending→running→done | failed(退避重试) | cancelled`；`failed→retry_wait→pending`；Later 延迟不计失败；shutdown drain 保留 pending 行。幂等：`(kind,key)` 重入队合并 payload，不产生第二行。技术重试沿用同一 effectId，不改业务状态、不消耗 Assignment attempt。

### 10.7 Outbox

```text
pending → sending → sent
                  → retry_wait → pending（availableAt 到期）
                  → outcome_unknown → 对账 → sent / retry_wait / dead
超过 outboxMaxAttempts(8) → dead
Origin 不存在 → unroutable
```

`accepted` 不等于用户已读；`dead/unroutable` 可人工重投且不重复业务效果；结果未知时先对账或人工裁决，不宣称 exactly-once。

### 10.8 WatchdogFinding（七态）

```mermaid
stateDiagram-v2
  [*] --> open
  open --> acknowledged: Router 确认
  acknowledged --> mitigating: 干预执行中
  mitigating --> resolved: 进展恢复
  open --> stale: leaseEpoch 换代
  open --> suppressed: 用户活跃期/冷却
  suppressed --> reopened: 条件消失且再观测
  resolved --> reopened: 同 fingerprint 再现
  mitigating --> open: 干预失败(≤2次)
```

非法迁移：`resolved→mitigating` 直接跳→拒绝（须先 reopened）；`statusRevision` 单调递增防乱序写。

### 10.9 InterventionRequest

`requested→(Router 复核)→executed | rejected(lease/冷却/用户活动) | expired(expiresAt)`；`requestId` 一次性，重复 decide→409。用户主动操作期间只允许 `request_status`。

### 10.10 端到端主流程

```text
来源事件（local/github/feishu）→ Trigger（去重）→ Admission 裁决
→ 0 个：ignore / clarify（一个问题）
→ 1 个：accept → GoalSpec 校验 → Ticket + 初始 Input + pending Assignment（同事务）
→ Outbox accepted → 前台继续对话
Executor：WorkerSlots 放行 → launch effect → worker Session → turn
→ ProgressEvent / InputDelivery / ReportState 回流 Engine
→ ready → person/review（打扰人一次）→ 人工 decide
→ stopTicket / 到期 / 异常 → 收尸 + Residual + Outbox
```

---

## 11. 边界、异常、并发（条件 → 行为 → 结果）

### 11.1 输入与数据边界

| 条件 | 行为 | 结果 |
|---|---|---|
| 空数据（无 Trigger/无候选） | 返回空集合 200；账本记"无候选" | 不产生 Finding/不报错 |
| 重复请求（同 Idempotency-Key） | 命中幂等表返回首次结果 | 不重复副作用 |
| 同 externalId 重放 | disposition=merged | 不产生第二 Ticket |
| text 为空字符串 | 400 invalid-params | 明确字段提示 |
| 超大正文（>1 MiB） | 413/400 拒绝 + spill 外置 | 不落库不截断 |
| Unicode/NUL/长路径/UNC/符号链接 | 规范化契约处理（§7.4） | 不抛未分类异常 |
| 第 201 条 limit | 400 invalid-params | 引导用 cursor |
| 部分成功（stopBackground 一臂失败） | 聚合失败不互相阻断（SA background.ts:170-176） | 健康条目记录，Watchdog orphaned_tree 兜底 |

### 11.2 执行、超时与重试

| 条件 | 行为 | 结果 |
|---|---|---|
| 超时（LLM/工具） | llm-retry 退避；工具 timeout-policy | 失败 turn 15/30/60s 续跑 |
| 模型零产出（completed 但无文本） | 记 `empty-response`，退避重试 | 不写 succeeded，不计 attempt |
| 供应方 429/5xx | 退避回队 | 不判 Ticket failed |
| 模型拒答 | 记 `content-refused` 证据 | 不自动重试同一 prompt，交人工 |
| 上下文截断（max-tokens） | 缩小范围或切 successor | 可重试路径 |
| 重试三层互不记账 | 宿主内重试/技术重试/业务重试分开计数 | 只有业务重试消耗 attempt |
| uncertain 副作用未对账 | 禁止启动新的同类写操作 | 防重复外部效果 |

### 11.3 并发与一致性

| 条件 | 行为 | 结果 |
|---|---|---|
| 并发修改 Ticket | Engine 单写者 + 事务串行 | 无脏写；HTTP 层 409 conflict |
| 双 Host 启动 | 目录锁 proper-lockfile | 第二实例启动即失败退出 |
| 强杀后 30s 内重启 | 等锁 stale 过期或显式清锁；激活失败必须宿主侧可观察 | 不出现"宿主正常、编排全静默" |
| 事务边界 | 外部动作只在 afterCommit | 回滚不误杀 turn |
| 顺序依赖（relay 保序） | Effects ordered + 并发 1 | report/question 不乱序 |
| 消费屏障 | 前一条 Input 未 applied/failed/superseded 前不开始下一条执行 | 不把部分应用当成功 |
| 旧 epoch 回调迟到 | 按 assignmentId/leaseEpoch 拒绝 | 旧写者不改新状态 |
| 人工 decide 与 Watchdog 竞争 | 人工宽限内 Watchdog 只观察 | 人工赢 |

### 11.4 第三方与对账

| 条件 | 行为 | 结果 |
|---|---|---|
| gh/lark CLI 未装 | 健康条目降级，Source 轮询退避 | 本地能力不阻塞 |
| 单个 MCP 失败 | 健康条目 | 不阻塞其他集成 |
| PR 创建响应丢失 | 按 branch/head/base 对账，认领唯一 PR | 不重复建 PR |
| 外部 Agent provider 未装 | 该 provider 标记不可用 | 不影响本地 Worker |
| 模型目录解析成功 ≠ 可执行 | 逐路由记录"可解析/有权限/实际非空回包" | 不把 resolve 成功当可用证据 |

### 11.5 数据不一致与补偿

| 条件 | 行为 | 结果 |
|---|---|---|
| Store ↔ 会话日志不一致 | resume 以 Store 为权威；日志缺失→recovery note 重启 | 不静默拼接历史 |
| 残留拒 kill / 超窗未结束 | 登记 Residual（kind/resourceRef/observedState/evidence） | 停止流程不谎报收敛 |
| Outbox 结果未知 | 对账或人工裁决，保留 outcome_unknown | 不重发、不回滚业务 |
| 数据回滚（无新写入） | 停写核对后恢复迁移前副本 | 可回到旧版本 |
| 数据回滚（已有新写入） | 停写、快照新库、按 dedupeKey 对账导出 | 不用旧备份覆盖新库 |
| 迁移中断 | 保留最后一致恢复点，重试迁移 | 不半迁移状态运行 |
| 旧二进制开新库 | schemaVersion 拒绝启动 | 明确错误，不静默降级 |

### 11.6 运行环境边界

| 条件 | 行为 | 结果 |
|---|---|---|
| CPU 样本不可读（watchdog） | 视为"热"，不判 stall（SIG 原则） | 不误杀 |
| 进程树成员变化 | 同上视为热 | 不误杀 |
| UI 关闭时有活跃 Assignment | Host 驻留托盘 | 任务继续；无任务则优雅停机 |
| Host 崩溃 | Shell 重启 ≤3 次 + resume | 中断任务可裁决恢复 |
| 插件卸载残留 | conformance 断言服务注销/定时器清理 | CI 拦截 |
| 金额/计数溢出 | 拒绝写入 + Finding | 不落 NaN/Infinity |
| 时区跨天/闰年 | UTC 存储 + 本地日界展示；标准库日期运算 | 日用量不串天 |
| 权限不足 | L1 gate 拒绝/工具 deny/审批超时默认拒绝 | 明确错误码 + 审计 |

---

## 12. 验收标准

### 12.1 黄金样例数据

```json
// 样例 A：本地请求全生命周期
{"input":{"source":"local","thread":"demo","externalId":"m1","text":"修复 webhook 重试"},
 "expect":["disposition=accepted","ticketStage: working/queued→working→person/review",
           "workerSessionId=worker-<ticketId>","report=ready 后 stopBackground 完成",
           "Effects 无 pending 残留"]}
// 样例 B：幂等
{"input":"同 externalId 重发","expect":"disposition=merged，不产生第二 Ticket"}
// 样例 C：崩溃恢复
{"input":"running 中杀 Host 重启","expect":"assignmentInterrupted 上报；按 §9.1.4 裁决；无孤儿进程树"}
// 样例 D：Watchdog 阶梯
{"input":"同指纹工具调用×5（参数/cwd/输入哈希/错误码一致）","expect":"Finding open→request_status；宽限后 pause 请求；用户活跃期只观察"}
// 样例 E：中文检索
{"input":"q=重试（2字）","expect":"LIKE 路径；q=重试机制（4字）→FTS5 trigram"}
// 样例 F：状态机与非法迁移
{"input":"对 ended Ticket 调 POST /input；对 succeeded Assignment 直改 running",
 "expect":"409 ticket-ended；Decider 拒绝并留审计事件，无状态变化"}
// 样例 G：边界值
{"input":"limit=201；text=''；body=1MiB+1B；limit=200",
 "expect":"400 invalid-params；400；413/400 且 spill；200 且 nextCursor 非空"}
// 样例 H：第三方降级与对账
{"input":"卸载 gh CLI 后触发 GitHub source；PR 创建响应丢失后重启",
 "expect":"source 健康降级、本地票继续；重启后按 branch/head 认领唯一 PR，不重复建"}
```

### 12.2 用例矩阵

- 正常：A/B/H。
- 边界：空集合、limit=200、seq 游标翻页、lease 换代、预算 min 之和超顶、跨天/闰年日期、Unicode/NUL/长路径。
- 异常：C/D/F/G、401/409/410/422/429/502/503 各错误码、CPU 样本不可读、双 Host 锁、30s 内重启、模型空响应/拒答/截断。
- 继承 SA 测试集（core-engine/stage/effects/runtime-concurrency/background/bundle-patch）+ DSH 迁移夹具（v0→v4）+ 沙箱 Linux/Windows 回归。

### 12.3 验收命令

```
pnpm install --frozen-lockfile
pnpm typecheck && pnpm lint
pnpm vitest run                      # unit lane
pnpm vitest run --config vitest.contract.config.ts
pnpm verify:cordis-api               # 契约快照 diff=0
pnpm verify:persistence-format       # 格式指纹
pnpm test:conformance                # 兼容插件装载/卸载/热配置/重启
node tools/identity/gate.mjs .       # 命名门禁（自有代码）
pnpm test:e2e                        # 桌面壳+Host+UI 冒烟
```

### 12.4 完成定义（DoD）

1. 单测通过：unit/contract/snapshot 三 lane 全绿，§9 决策表与 §10 状态机各有对应用例。
2. 接口联调通过：黄金样例 A–H 全过；错误码矩阵逐码可复现。
3. 日志可查：任取一个 traceId 可查全链路（Trigger→Decision→Ticket→Assignment→Effect→Outbox）。
4. 监控有指标：HealthBoard/Effects 队列深度/失败率/Watchdog Heartbeat/token 用量/会话恢复计数在 `/health` 与 `/state` 可见。
5. 迁移与回滚：schema 11 迁移幂等、拒新启旧、无新写入与已有新写入两种回滚均有演练记录。
6. 命名与许可：`tools/identity/gate.mjs` 绿；THIRD_PARTY_NOTICES 生成且 CI 断言。
7. 本机环境未被污染：本机 DSH 安装目录与工作根（§5.6）在全部施工、测试与打包前后清单与 mtime 一致，未发生移动、重命名、删除或原地写入；借用工件走隔离副本，证据行同时记来源路径与副本路径。

---

## 13. 任务拆分（输入 / 输出 / 依赖 / 完成标准）

> 对应 13 号路线 M0–M7；溯源列给出与原 T-xx 编号的映射。每任务可独立交付验收；垂直切片优先于技术层拆分。

| # | 任务 | 输入 | 输出 | 依赖 | 完成标准 | 溯源 |
|---|---|---|---|---|---|---|
| T1 | 建数据表和迁移脚本 | SA store.ts/migration.ts + §7 契约 | 编排 schema 11 + 迁移链 + 目录锁 + 备份/回滚脚本 | 无（建仓后） | 迁移幂等测试绿；拒新启旧测试；外键/唯一索引/STRICT 生效断言；备份可恢复 | T-03/M1 |
| T2 | 实现数据校验 | §7 契约 | zod/schemastery schema + 错误码映射 + 空值/精度/分页校验 | T1 | 空值/枚举/分页/超大正文/精度边界用例绿；错误码与 §8.0 表一致 | T-04/M1 |
| T3 | 实现规则引擎/计算函数 | SA core（零改动）+ §9 决策表 | orchestrator-core（Engine/Decider/Effects 退避/context 预算/成本估算）+ worker-runtime 规则（preset/Slots/resume 裁决/收尸）+ watchdog 判定（stall/Finding 阶梯） | T1,T2 | SA core-engine/stage/effects 测试集全绿；§9 每张决策表单测；§9.3 退避公式重放同值 | T-05/T-06/T-09/T-10/M1–M2 |
| T4 | 实现接口 | §8 契约 | 管理 HTTP API（路由/错误码/幂等/分页）+ Host↔Shell IPC + React 面板基座 | T3 | 样例 A/B + 错误码矩阵绿；loopback/token/同源/body 上限测试；UI 关闭驻留策略 | T-11/T-12/M3 |
| T5 | 接入第三方 | sources 设计 + gh/lark/MCP 预设 + MS/EGM/CP 内容 | local/github/feishu source + outbox + MCP 客户端（142 预设）+ 外部 CLI Agent provider + 默认技能库 | T4 | PR 全生命周期；CLI 缺失降级；单个 MCP 失败不阻塞；frontmatter lint；技能发现实测 | T-16/T-17/M4 |
| T6 | 写单测和集成测试 | §12 全部 | unit/contract/snapshot/e2e 四 lane + conformance 套件 + 故障注入（含 30s 重启、PR 响应丢失、Residual 迟到） | T4,T5 | §12.3 命令全绿；竞态表（§11.3）逐条有用例；替身测试不冒充宿主证据 | T-08/T-14/T-15/M5 |
| T7 | 加日志监控 | §6 监控项 | telemetry（本地默认）+ traceId 全链路 + HealthBoard + 指标出口 | T4 | 按 traceId 查全链路；指标在 `/health`、`/state` 可见；凭据不入日志 | T-19/M6 |
| T8 | 联调验收 | §12 全部 + 全部前序任务 | 安装包 + DoD 报告 + THIRD_PARTY_NOTICES + 回滚手册 + 运行手册 | T1–T7 | §12.3 命令全绿；样例 A–H 通过；DoD 六项全勾；签名产物可安装 | T-20/M7 |

---

## 附：与来源文档的差异声明

1. 产品名统一为 **Tzs**（04 的工作名 Orbit 作废）。
2. **CC 复用口径**：来源 01/03/12/15 已改为"直接复用+标识改写"。
3. **v2.0 结构调整**：本文按 SA2 v2.0.5 的规格深度重写——补入 Trigger/InputDelivery/Outbox 状态机、单一写入路径、四维状态分离、消费屏障、Residual 与回滚矩阵、决策表化的匹配顺序/互斥/计算顺序/舍入/上下限/冲突裁决、错误码总表与逐接口超时重试幂等。这些是实现约束，不改变 V1 范围裁决。
4. **未引入的 SA2 能力**（保持 V2 候选，本文只留术语与占位）：TicketDependency 多目标编排、lease 多 Worker 调度、预算硬执行、GitHub Coordinator 合并门禁（ValidationKey/Review）。
5. 其余内容（架构/契约/枚举/规则/验收/路线）忠实汇总来源文档，枚举值以 SA/SA2/cordis 源码为准。
