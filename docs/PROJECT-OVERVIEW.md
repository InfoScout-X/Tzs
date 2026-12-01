# Tzs 项目全景技术介绍

> **Tzs**（`@tzs/root`）是一个基于 **TypeScript ESM + Node.js 24 LTS + Cordis 插件内核** 构建的本地优先（Local-First）自治工程智能体平台。它采用 **单写者 SQLite 编排内核、能力驱动的多 LLM 提供方与多账号池体系、ContextForge V2 通用上下文工程、AME 持久记忆引擎、MCP 工具生态** 以及 **Loopback 强鉴权桌面 Host + React 控制台**，面向高可靠性、可审计、可扩展的长期自主研发任务。

---

## 1. 核心定位与设计原则

1. **本地优先与单进程强一致**：所有编排状态、工单事件、幂等账本、效应队列、发件箱与记忆库均以本地 SQLite（WAL + `synchronous = FULL` + `STRICT` 表）持久化；由单一进程持有目录锁（`DirectoryLockedError`），杜绝双 Host 并发写损坏。
2. **微内核可逆组合（Cordis v4）**：平台将 Cordis 生态 9 个核心库源内建（`vendor/`）并统一发布在 `@tzs/*` 作用域下，所有服务与插件均通过 `ctx.effect` 声明式注册，支持热更新、零泄漏卸载与确定性逆序清理。
3. **安全与隐私默认收紧**：管理 HTTP API 仅绑定 `127.0.0.1`，强制校验 Same-Origin 请求头、每进程随机 128-bit Bearer Token、RBAC 主体权限、滑动窗口限流与超时；Shell 与 Host 之间通过 Node IPC 执行启动密钥握手与有序停机；凭据仓库默认 `0o600` 原子写入，所有外发与诊断输出均经过密钥脱敏（`@tzs/outbound-guard`）。
4. **LLM 来源与上下文工程解耦**：ContextForge V2 不针对具体 LLM 插件硬编码，而是围绕 `@tzs/llm` 的 `ModelDescriptor` 能力契约自动完成 32K–2M 全跨度窗口预算规划、线缆协议归一化、缓存前缀保序、M7 用量校准与 M5 溢出分块救援。
5. **可审计、可回放、可回滚**：每次外部触发到工单、任务派发与消息外发均由统一 `traceId` 串联；每次上下文装配落盘 M1 选择账本；SQLite Schema v11 内置向上版本拒载与 `clean` / `reconcile` 双模式回滚脚本。

---

## 2. 总体架构

```mermaid
flowchart TB
  subgraph Client["客户端与运维入口"]
    Panel["@tzs/panel (React 控制面板)"]
    Desktop["@tzs/desktop (桌面壳层)"]
    CLI["@tzs/cli (Cordis 启动器)"]
  end

  subgraph Host["桌面 Host 与管理面 (@tzs/desktop-host / @tzs/api)"]
    IPC["@tzs/desktop-ipc (启动握手与有序停机)"]
    API["@tzs/api (127.0.0.1 Loopback HTTP API)"]
    Compat["@tzs/compat (插件兼容性预检与安装)"]
  end

  subgraph Orchestration["单写者编排内核"]
    Engine["@tzs/core (Engine / Watchdog / Effects / Outbox / Passes / Queries)"]
    Store["@tzs/orchestration-store (SQLite Schema v11 + 目录锁)"]
    Worker["@tzs/worker-runtime (子进程隔离与看门狗)"]
    Sources["@tzs/sources (Local / GitHub 触发源与外发通道)"]
  end

  subgraph Context["上下文工程与知识执行层"]
    CF["@tzs/context-forge (ContextForge V2: M1-M7 + 全模型兼容层)"]
    AME["@tzs/ame-memory (SQLite FTS5 Trigram + LIKE 混合记忆)"]
    Skills["@tzs/skills (36 技能 / 12 审查角色 / 5 文档标准)"]
    MCP["@tzs/mcp-presets (142 MCP 预设与客户端管理)"]
  end

  subgraph LLM["多 LLM 提供方与账号池层"]
    Reg["@tzs/llm (LlmService / 归一化器 / DSML / 0o600 CredentialVault)"]
    WB["@tzs/llm-workbuddy (CN + Global + WorkBuddyAccountPool)"]
    OFM["@tzs/llm-our-free-model (7 通道 6 路由 + ChannelPackAccountPool)"]
  end

  subgraph Foundation["微内核与平台基础"]
    Vendor["vendor/* (9 个内建 Cordis 核心库)"]
    Platform["packages/platform/* (原子写入 / 错误 / 遥测 / 外发守卫 / 启动环境)"]
    Mods["mods/* (7 个治理与合规扩展模块)"]
  end

  Panel --> API
  Desktop --> IPC --> Host
  CLI --> Vendor
  API --> Engine
  API --> AME
  API --> Compat
  API --> Reg
  API --> CF
  Engine --> Store
  Engine --> Worker
  Engine --> Sources
  Worker --> CF
  CF --> AME
  CF --> Skills
  CF --> Reg
  Worker --> MCP
  Reg --> WB
  Reg --> OFM
  Host --> Foundation
```

---

## 3. 仓库结构与 38 个工作区成员

仓库采用 pnpm Workspace Monorepo 管理（Node.js `>=24.9.0`，TypeScript `6.0.3`，Vitest `4.1.11`，Oxlint `1.81.0`），共包含 **38 个工作区项目**（1 个根包 + 9 个内建包 + 25 个核心包 + 3 个应用）：

### 3.1 应用层（`apps/`，3 个）

| 应用 | 路径 | 职责 |
| --- | --- | --- |
| `@tzs/desktop-host` | `apps/desktop-host/` | 独立桌面 Host 进程：挂载 AME 记忆库、插件安装器、Cordis `LlmService`（WorkBuddy + Our-Free-Model 双插件及双账号池）、Loopback 管理 API 与 IPC 握手/有序停机。 |
| `@tzs/desktop` | `apps/desktop/` | 桌面端壳层与渲染集成，负责拉起并监管 Host 进程、注入启动密钥与会话 Token。 |
| `@tzs/cli` | `apps/cli/` | 基于 `@tzs/app-boot` 的命令行启动器，用于加载 YAML Cordis Profile（如 `profiles/cordis.yml`、`profiles/llm.yml`）并验证生命周期收敛。 |

### 3.2 多 LLM 提供方与账号池层（`packages/agent/`，3 个）

| 包名 | 路径 | 核心能力 |
| --- | --- | --- |
| `@tzs/llm` | `packages/agent/llm/` | 统一 `LlmRegistry` 与 Cordis `LlmService`（`ctx.llm`）、`ModelDescriptor` 能力模型、`computeModelContextProfile`、7 种推理档位方言与消息/工具/用量归一化器、4-gate `DsmlStreamBuffer`、统一错误分类器与 `0o600` 原子 `CredentialVault`。 |
| `@tzs/llm-workbuddy` | `packages/agent/llm-workbuddy/` | 移植 `dsh-connect-workbuddy`（v5.18.2, MIT）：注册 `workbuddy`（CN 11 模型）与 `workbuddy-global`（Global 19 模型）+ 6 个已知在线模型 + 媒体模型 + `/v3/config` 动态目录 + 9 个 `REFUSES_OFF_MODEL_IDS` 硬墙；内置 `WorkBuddyAccountPool`（8 步确定性排序、原子探针库、中英文 `6004` 重置时间自愈、会话亲和固定、流前故障切换、QR OAuth、单飞 `TokenRefresher`、CN 每日自动签到）以及 3 阶 `11128` 救援与 `11115` 分块救援。 |
| `@tzs/llm-our-free-model` | `packages/agent/llm-our-free-model/` | 移植 `dsh-our-free-model`（v2.8.0, MIT）与 `channel-pack`（MIT）：覆盖全部 7 条模型通道与 6 个路由（`our-free-model`、`our-free-model-region`、`qoder`、`qodercn`、`trae`、`zcode`），含 OpenCode Free（16 模型、`clint_<sha256[:12]>` 工具改名）、EAC（9 模型）、Kilo（`kilo-auto/free` 用量清洗）、12 个 Aggregate BYOK/Local（含 2M `bazaarlink/grok-4.20`）、Subscription（Magpie 策略过滤）、5 策略 `ComboRouter` 与 Channel-Pack（`qoder` 17 / `qodercn` 14 含 850K–995K 真实上限 / `trae` 31 + Max 1M / `zcode` 2 含 `maxSystemBlocks: 3`）；内置 `ChannelPackAccountPool`（三文件隔离原子落盘、Vault 自举恢复、UTC+8 零点限流、`QueueRotation`、`ModelSerialGate`、`RefreshScheduler` 与备份导入导出）。 |

### 3.3 上下文工程、记忆与知识层（`packages/context/`，3 个）

| 包名 | 路径 | 核心能力 |
| --- | --- | --- |
| `@tzs/context-forge` | `packages/context/context-forge/` | ContextForge V2（M1–M7）：M1 SQLite 选择账本与回放、M2 五类预算分配（`system`/`history`/`memory`/`document`/`tool_result`）、M3 多源排序与去重、M5 严格 Zod 压缩快照校验、M7 按内容特征（ASCII/CJK/JSON）校准的 `TokenCalibrator`，以及面向全部 LLM 模型的通用兼容层（`planModelContextBudget`、`buildContextForModel`、`recordModelUsage`、`compactForOverflow`）。 |
| `@tzs/ame-memory` | `packages/context/ame-memory/` | 单文件 SQLite 持久记忆引擎（AME）：支持受控版本化操作（无物理删除，仅归档/回滚）、事件片段巩固与混合检索（`>=3` 字符走 FTS5 Trigram 索引，`1–2` 字符自动退化为 `LIKE ... ESCAPE '\'` 精确支持短中文查询）。 |
| `@tzs/skills` | `packages/context/skills/` | 内置工程技能与规范体系，包含 **36 项工程技能**、**12 种评审角色（Personas）** 与 **5 套文档编写标准**。 |

### 3.4 编排内核、持久化与运行时层（`packages/orchestration/`，6 个）

| 包名 | 路径 | 核心能力 |
| --- | --- | --- |
| `@tzs/orchestration-store` | `packages/orchestration/store/` | SQLite Schema v11 持久化引擎、单进程目录锁、幂等迁移、向上版本拒载（`db-newer`）、快照备份与 `clean`/`reconcile` 回滚核心。 |
| `@tzs/contracts` | `packages/orchestration/contracts/` | 前后端与领域共享契约：Zod 请求/响应校验、统一 `ApiError` 错误信封、UTC 时间戳、游标分页、`estimateCost` 费用精度控制与查询解析。 |
| `@tzs/core` | `packages/orchestration/core/` | 单写者 `Engine`、工单与派发有限状态机、幂等性控制、`WatchdogService` 巡检与干预审批、`EffectQueue`、`OutboxService`、`Passes` 调度循环、`HealthBoard` 与 `Queries` 读模型（含 `traceChain` 全链路追踪）。 |
| `@tzs/api` | `packages/orchestration/api/` | Loopback 管理 HTTP 服务：实现 Same-Origin、Bearer Token、RBAC、限流、超时、大请求体磁盘溢出（`spillDirectory`）与全部管理路由。 |
| `@tzs/worker-runtime` | `packages/orchestration/worker-runtime/` | 受控工作子进程运行时、租约纪元（`leaseEpoch`）隔离、后台任务监管与进程级看门狗。 |
| `@tzs/sources` | `packages/orchestration/sources/` | 外部事件源与外发通道适配（Local、GitHub 等），将外部消息规范化为标准触发器并驱动可靠外发。 |

### 3.5 执行工具与前端控制台（`packages/execution/` & `packages/client/`，2 个）

| 包名 | 路径 | 核心能力 |
| --- | --- | --- |
| `@tzs/mcp-presets` | `packages/execution/mcp-presets/` | 内置 **142 个 MCP Server 预设** 与统一客户端生命周期管理器。 |
| `@tzs/panel` | `packages/client/panel/` | 基于 React 19 的控制面板 UI、强类型 API 客户端与前端状态库（唯一允许包含中文界面文案的 `src/copy.ts` 所在处）。 |

### 3.6 平台基础库（`packages/platform/`，11 个）与内建 Cordis 栈（`vendor/`，9 个）

- **`packages/platform/*`**：`app-boot`（YAML 组合加载与启动审计）、`atomic-write`（文件锁 + 临时文件原子替换）、`compat`（第三方插件兼容性预检与安装器）、`desktop-ipc`（Shell ↔ Host 密钥握手协议与进程监管）、`echo`（M0 基线探测插件）、`error`（统一 `TzsError` 基类）、`home-paths`（跨平台数据目录解析）、`launch-environment`（运行环境探测）、`outbound-guard`（密钥/敏感凭据外发脱敏守卫）、`package-manifest`（包清单解析）、`telemetry`（本地优先脱敏遥测与数据保留策略）。
- **`vendor/*`**：内建 9 个 MIT 许可的 Cordis 基础库（`cordis`、`cosmokit`、`schemastery`、`loader`、`include`、`group`、`timer`、`hmr`、`logger-console`），并由 `docs/cordis-api/catalog.txt` 锁定公开 `.d.ts` 契约面。
- **`mods/*`（7 个治理扩展模块）**：`tzs-agents-md`、`tzs-compliance`、`tzs-diff-view`、`tzs-easel`、`tzs-outbound-guard`、`tzs-policy-seat`、`tzs-telemetry`，配合 `scripts/generate-tzs-plugin-dts.mjs` 生成统一插件类型定义 `types/tzs-plugin-api.d.ts`。

---

## 4. 核心工作流与关键机制

### 4.1 一次完整任务与上下文装配链路

```mermaid
sequenceDiagram
  participant User as 操作者 / 外部源
  participant API as @tzs/api (127.0.0.1)
  participant Engine as @tzs/core Engine
  participant CF as @tzs/context-forge
  participant AME as @tzs/ame-memory
  participant LLM as @tzs/llm + Provider Pool

  User->>API: POST /api/v1/triggers (Bearer + X-Tzs-Request)
  API->>Engine: intake(trigger, traceId, idempotencyKey)
  Engine-->>API: 202 Accepted (triggerId, ticketId)
  Engine->>AME: 检索相关历史事实 (FTS5 Trigram / LIKE)
  Engine->>CF: buildContextForModel(model, candidates, history, tools)
  CF->>CF: 按 ModelDescriptor 规划预算 + 归一化消息/推理/工具 + 记录 M1 账本
  CF->>LLM: 发送合规请求 (按账号池路由/会话固定/流前故障切换)
  LLM-->>CF: 返回流式内容 + 归一化 Usage (4-gate DSML 恢复)
  CF->>CF: recordModelUsage 更新 M7 校准器 (或触发 M5 校验溢出分块救援)
  Engine-->>User: 通过 Outbox / Panel 输出结果与全链路 traceId 审计
```

### 4.2 能力驱动的零特判 LLM 兼容体系

ContextForge V2 与所有 LLM 来源插件彻底解耦——后续接入任何新的 LLM 来源插件时，只需实现 `LlmProviderAdapter` 并填写 `ModelDescriptor`，无需改动 `@tzs/context-forge` 或 `@tzs/api`：

- **极端窗口跨度自适应（32K → 2M）**：根据 `min(contextWindow, realServingCeiling) - wireOverheadTokens - reservedOutputTokens` 计算安全输入预算，动态按比例缩放五类预算下限，杜绝 32K 小窗口模型溢底，同时合理约束 850K–2M 超大窗口的静态系统与记忆上限。
- **网关与模型怪癖统一抹平**：
  - 自动将 `role: 'developer'` 重写为 `role: 'system'`；
  - 剥离来自其他模型的未签名推理块，避免跨模型切换导致 Token 膨胀；
  - 按 `maxSystemBlocks`（如 ZCode `<= 3`）合并系统块；
  - 对 `canDisable: false` 的强制思考模型（如 WorkBuddy 9 个硬墙模型、ZCode GLM-5.3、Qoder 部分模型等）预留 `alwaysThinkingFactor = 2` 输出空间，且在聊天与 `/compact` 压缩时**绝不发送 `'off'`**；
  - 对 `disallowToolChoiceNone` 模型避免发出 `tool_choice: 'none'`；
  - 对 `rtkDefaultOn` 通道自动标记跳过重复工具输出预压缩；
  - 正确区分 `inclusive` 与 `disjoint` 缓存 Token 统计口径，并过滤 `kilo-auto/free` 异常虚高用量；
  - 对 `11115` / `4026` / `CONTEXT_WINDOW` 等上下文溢出错误执行 M5 校验的分块压缩救援，且**绝不误触发账号池切号**。

### 4.3 双多账号池架构与容错策略

| 特性 | WorkBuddy 账号池 (`WorkBuddyAccountPool`) | Channel-Pack 账号池 (`ChannelPackAccountPool`) |
| --- | --- | --- |
| **覆盖路由** | `workbuddy` (CN)、`workbuddy-global` (Global) | `qoder`、`qodercn`、`trae`、`zcode` |
| **持久化与隔离** | `0o600` 凭据库 + `.workbuddy-pool.<region>.json` 原子探针文件 | `state.json`、`permanent-locks.json`、`dead-models.json`（30 天 TTL）三文件隔离 + `CredentialVault` 自举恢复 |
| **调度与亲和** | 8 步确定性排序（可用性 → 即将过期积分 → 手动顺序 → 过期时间 → 总额度 → Token 新鲜度）+ 会话亲和固定保护前缀缓存 | 严格手动优先级顺序 + 按 `(accountId, modelId)` 单调最大冷却时间 + UTC+8 零点重置 |
| **故障切换边界** | 仅在流开始前切换（默认间隔 2000ms）；`11128` 走同账号 3 阶救援；`11115` / 内容拒答绝不切号 | Qoder `10605` 走 `QueueRotation`；TRAE 最多切 3 号且 `4026` 绝不切号；ZCode 走 `ModelSerialGate`、`3009` 同号重试、`3012` 立即停止、`1005` 切号 |
| **密钥安全** | 全量诊断与 `/api/v1/llm/pools` 强制脱敏，支持凭据备份导入导出 | 凭据仅存 Vault，`state.json` 与诊断接口零明文密钥，支持自包含加密/结构化备份导入导出 |

---

## 5. 管理 HTTP API 一览（`/api/v1`）

所有接口均受 Loopback 绑定、`X-Tzs-Request: 1` 同源标记、Bearer Token 鉴权、滑动窗口限流与请求超时保护：

| 方法与路径 | 说明 |
| --- | --- |
| `POST /api/v1/triggers` | 接收并落盘外部/本地触发事件（支持幂等键） |
| `GET /api/v1/tickets` / `GET /api/v1/tickets/{id}` | 分页查询工单列表与单工单详情 |
| `POST /api/v1/tickets/{id}/input` | 向运行中或等待中的工单追加人工输入（支持 `If-Match` 乐观锁） |
| `POST /api/v1/tickets/{id}/stop` | 请求终止工单并记录幂等终止栅栏 |
| `POST /api/v1/tickets/{id}/decide` | 人工裁决工单结果（接受/返工等，支持 `If-Match` 并发冲突检测） |
| `GET /api/v1/watchdog/findings` | 查询 Watchdog 巡检发现项 |
| `POST /api/v1/watchdog/interventions/{requestId}/decide` | 审批或拒绝 Watchdog 干预请求 |
| `GET /api/v1/memory/search` | AME 混合记忆检索（自动按长度切换 FTS5 Trigram / LIKE） |
| `POST /api/v1/plugins/install` | 执行插件兼容性预检与安装 |
| `GET /api/v1/llm/providers` | 列出已挂载的全部 LLM 提供方路由 |
| `GET /api/v1/llm/models` | 列出全部模型目录（支持 `?provider=`、`?includeHidden=true`） |
| `GET /api/v1/llm/models/{provider}/{modelId}/context-profile` | 计算并返回指定模型的 ContextForge 上下文预算配置 |
| `GET /api/v1/llm/pools` | 获取所有账号池的实时脱敏健康与可用数快照 |
| `GET /api/v1/health` / `GET /api/v1/state` | 系统健康检查、子系统状态板、队列深度与统计快照 |

---

## 6. 快速开始与全量验收门禁

### 6.1 环境要求

- **Node.js**：`>= 24.9.0`（使用内置 `node:sqlite`）
- **pnpm**：`11.x`（仓库锁定 `pnpm@11.28.5`）

### 6.2 安装、构建与运行

```bash
# 1. 安装依赖（离线可用 --offline）
pnpm install --frozen-lockfile

# 2. 完整构建与类型检查（在 16 GiB 内存 Windows 机器上推荐使用 --serial 串行模式）
pnpm exec tsx scripts/build.ts --serial
pnpm exec tsx scripts/build.ts --scope typecheck --serial

# 3. 通过 CLI 启动默认 M0 Profile 或完整 LLM Profile
node apps/cli/lib/bin.js --config profiles/cordis.yml
node apps/cli/lib/bin.js --config profiles/llm.yml

# 4. 启动桌面 Host（独立调试模式，随机本地端口）
node apps/desktop-host/lib/index.js --state-dir ./.tzs-dev-state --port 0
```

### 6.3 质量、合规与验收门禁

```bash
pnpm run lint                                  # Oxlint 静态检查（0 warnings / 0 errors）
pnpm vitest run                                # 单元测试与跨包全模型集成测试
pnpm run test:contract                         # 端口契约与 vendor 产物契约测试
pnpm run test:conformance                      # 插件与组合生命周期一致性测试
pnpm run test:e2e                              # CLI 与桌面 Host 真实子进程 E2E 测试
pnpm run verify:cordis-api                     # 内建 Cordis 公开 .d.ts 契约快照校验
pnpm run verify:persistence-format             # SQLite Schema v11 持久化指纹校验
pnpm run verify:third-party-notices            # 第三方开源许可声明校验
node scripts/generate-tzs-plugin-dts.mjs --check  # 插件公共 API 类型定义同步校验
pnpm run check:identity                        # 命名与身份合规门禁（必须 0 命中）
```

### 6.4 本机 DSH 目录只读约束

`D:\DeepSeek_Harness`（Electron 分发安装目录）与 `D:\DeepSeek_Harness_tools`（DSH 工作根：`plugins/`、`backup/`、`backups/`、`baselines/`、`state/`、`logs/`、`ledger.jsonl`）是操作者环境，不属于本仓库。开发、测试、打包和一次性探针不得移动、重命名、删除、覆盖或原地改写其中任何文件；需要借用插件工件、备份或快照时，先复制到隔离目录（如 `.tmp-qa/`）在副本上操作，并在证据里同时记来源路径与副本路径。产品源码不得把这两个路径写成默认兜底探测（19 号规格 §7 R15、`00-specification.md` §5.6）。

### 6.5 运维与数据恢复文档

- **日常运维与监控**：[`docs/runbooks/OPERATIONS.md`](runbooks/OPERATIONS.md)
- **数据库备份与回滚**：[`docs/runbooks/ROLLBACK.md`](runbooks/ROLLBACK.md)（配套 `scripts/db-backup.ts`、`scripts/db-rollback.ts`）
- **交付验收清单（DoD）**：[`docs/runbooks/DOD-REPORT.md`](runbooks/DOD-REPORT.md)
- **第三方许可清单**：[`THIRD_PARTY_NOTICES.md`](../THIRD_PARTY_NOTICES.md)
