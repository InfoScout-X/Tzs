# 卷三 · 总体技术架构落地、技术选型依据、工程目录与模块详设

> 所属手册：[总目录](./00-INDEX.md) · 前置卷：[卷一](./01-PROJECT-AND-SPEC-BASELINE.md) · [卷二](./02-UPSTREAM-SOURCE-RESEARCH.md)

---

## 1. 总体技术架构落地

### 1.1 运行时全景架构与边界

```mermaid
flowchart TB
  subgraph Shell["桌面壳与浏览器端"]
    Electron["apps/desktop (Electron 44.7 主进程 + Preload)"]
    WebSPA["apps/web (bootClient → mountClient → kernel-plugins)"]
  end

  subgraph Host["apps/desktop-host (单进程 127.0.0.1 Loopback)"]
    direction TB
    API["@tzs/api (/api/v1/* REST: Auth/RBAC/RateLimit/Timeout)"]
    D1["D1 bundle-installer (@tzs/compat, Profile写锁+WAL)"]
    PluginHost["DesktopPluginHost (Cordis Root A: Gateway/Typert/SettingsForms)"]
    Workbench["DesktopWorkbench (agent-runs.sqlite 偏好/本地插件/MCP/Skills)"]
    LLM["DesktopLlmRuntime (Cordis Root B: LlmService + WB/OFM 双账号池)"]
    DirectChat["DirectChatService (ReactLoopAgent maxSteps=100, direct域)"]
    Orch["Engine (@tzs/core) + Passes + Watchdog + WorkerRuntime (maxSteps=48)"]
  end

  subgraph Shared["跨模式共享基础设施 (单一权威实例)"]
    CF["@tzs/context-forge (TokenCalibrator + SelectionLedger + model-compat)"]
    AME["@tzs/ame-memory (ame.sqlite FTS5 Trigram / LIKE)"]
    Compaction["@tzs/compaction-basic + ToolResultPruner + SpillPolicy/Local"]
    ModBridge["ModHookBridge (加载 mods/tzs-* 含 tzs-ponytail)"]
  end

  subgraph Storage["四域持久化存储 (~/.tzs/state/)"]
    DomA["域A: sessions/*.jsonl + sessions.sqlite (按 ownerKind 隔离)"]
    DomB["域B: orchestrator.sqlite (Schema v11 严格不变)"]
    DomC["域C: agent-runs.sqlite + memory/ame.sqlite + profiles/<p>/.plugin-manager/"]
    DomD["域D: spill/ + llm/ (0o600 CredentialVault)"]
  end

  Electron -- "IPC §8.13 secret握手 & shutdown" --> Host
  WebSPA -- "HTTP + WS StreamMux + PTY WS" --> Host
  API --> D1
  API --> Orch
  API --> DirectChat
  PluginHost -- "unwrapTraceable共享" --> LLM
  PluginHost -- "RPC代理 session/*" --> DirectChat
  DirectChat --> CF
  DirectChat --> AME
  DirectChat --> Compaction
  DirectChat --> ModBridge
  Orch --> CF
  Orch --> AME
  Orch --> Compaction
  DirectChat --> DomA
  Orch --> DomB
  D1 --> DomC
  AME --> DomC
  Compaction --> DomD
```

### 1.2 核心模块职责、通信与控制权转移

1. **控制权分离**：
   - **管理 HTTP 面（`@tzs/api`）**：仅做同源校验（`X-Tzs-Request: 1`）、Bearer Token 校验、RBAC（`root_user` / `admin` / `watchdog`）、限流、超时（读 30 s、Bundle 写 180 s）及错误信封封装，**绝不直接写 SQLite 或 profile 清单**。
   - **编排域单写者（`Engine` + `Decider`）**：`Ticket`/`Assignment`/`Trigger` 状态全部由 `Engine` 同步事务（Savepoint）经 `Decider.objection()` 校验后写入 `orchestrator.sqlite`。
   - **Profile 安装事务（`D1 bundle-installer.ts`）**：所有 Bundle 增删选操作必须在 `proper-lockfile`（profile 目录锁）下，经“锁外预检/审批 → 锁内快照+阶段持久化 → 受控 pnpm → 清单与 Fiber 提交/补偿”推进，**绝不在等待人工审批时持锁**。
   - **Direct Chat vs SuperAgent 隔离**：`DirectChatService` 只写 `ownerKind='direct'` 会话；`ReactLoopWorkerAdapter` 只写 `ownerKind='superagent-worker'`。两者**共享同一套 `LlmService`（经 `unwrapTraceable` 去代理）、同一套 `TokenCalibrator` + `SelectionLedger`、同一套 `AmeMemoryStore`（按可信 `scope` 隔离）及同一套 `CompactionEngine` 策略**，但绝不互写状态域。
2. **异常传播与脱敏边界**：
   - HTTP 层统一通过 `@tzs/contracts` `ApiError` 映射为 `{"error":{"code","message","traceId","details?"}}`。
   - Typert RPC 层对已过传输鉴权的调用可在 HTTP 200 内返回 `{result:{ok:false,error}}`。
   - 任何捕获的第三方异常、`cause` 链及 `pnpm` stdout/stderr 在进入 `operations.json`、`pnpm.log` 或 `/health` 前，必须经过 `@tzs/outbound-guard` 同源脱敏投影函数（剥离 `Bearer`、凭据、提示词正文与工具全文）。
3. **生命周期与停机逆序（`§8.13`）**：
   - 启动：`lockHeldBySomeone` → 开三库 → 启 `DesktopLlmRuntime` → 建 `DesktopPluginHost` / `Workbench` / `DirectChatService` → `startHost()`（`reclaimStale` → 启 API → IPC 握手后 `announce`）→ 挂双 WS。
   - 停机：`detachRemoteStreams` → `watchdog.stop` → `passes.stop` → `httpServer.close` → `orchestratorStore.close` → `DirectChat.dispose` → `WorkerAdapter.dispose` → `PluginHost.dispose` → `LlmRuntime.dispose` → `AgentRunStore.close` → `AmeMemoryStore.close` → `speaker.shutdownComplete()`。
4. **不可逆流依赖红线（`check:reuse` Q2 守卫）**：
   - `packages/util/**` ↛ `packages/{agent,orchestration,client,host,session}/**`
   - `packages/{agent,orchestration,client,host,session}/**` ↛ `apps/**`
   - `packages/**` ↛ `apps/**`
   - `packages/platform/**` ↛ `packages/agent/**`

### 1.3 关键运行时序与状态机图

#### S17 Bundle 安装、审批与崩溃补偿时序
```mermaid
sequenceDiagram
  participant Client as 客户端 / 人工
  participant API as routes.ts (/api/v1/plugins/bundles)
  participant D1 as BundleInstaller (D1)
  participant Lock as Profile目录锁 + operations.json
  participant PM as PluginManager (pnpm + selectBundle)
  participant Host as DesktopPluginHost (Cordis Fiber)

  Client->>API: POST /plugins/bundles (Idempotency-Key, If-Match)
  API->>D1: 鉴权 + 参数/路径预检 + 查重
  alt 需人工审批
    D1->>Lock: 加锁写 pending-approval + 释放锁
    D1-->>API: 202 {status:"pending-approval", installId, permissions}
    Client->>API: POST /plugins/bundles (新幂等键 + approval:"approve")
  end
  D1->>Lock: 加锁重检 revision(If-Match) + 写快照 + phase="installing"
  D1->>PM: runPnpm(add, timeout=120s) [锁外等待进程退出]
  alt pnpm 失败/超时/进程被杀
    D1->>PM: 确认进程退出后 restoreFiles(快照) + phase="rolled-back"
    D1-->>API: 422 bundle-install-failed
  else pnpm 成功
    D1->>D1: before/after 依赖差 + manifest/权限复核 + phase="applying"
    D1->>PM: selectBundle(tzs/dsh统一写入口)
    D1->>Host: 加载 Fiber & 等客户端确认(<=30s)
    D1->>Lock: 原子写 revision+1 + terminalResponse + 清理快照 + 释放锁
    D1-->>API: 200 {status:"applied"|"restart-required"|"overridden", ETag}
  end
```

#### S18 上下文装配与真压缩数据流
```mermaid
flowchart LR
  Input["用户消息 / 工具结果"] --> Prune["ToolResultPruner + SpillPolicy (S18.5)"]
  Prune -->|"<= 内联阈值"| Keep["保留原字节"]
  Prune -->|"> 阈值 & 外置成功"| Spill["落盘 spill-local + 生成预览与 SpillRef"]
  Prune -->|"外置失败"| Fallback["内联回退 (无伪造SpillRef)"]

  Query["当前会话与授权工作区"] -->|"构建可信 scope"| AME["AmeMemoryStore.selectForContext (S18.3)"]
  AME -->|"min(1024, 剩余预算)"| CF["planModelContextBudget + buildContextForModel (S18.2)"]
  Keep --> CF
  Spill --> CF
  Fallback --> CF

  CF -->|"超限或 /compact"| Lock["会话写锁 (S18.4)"]
  Lock --> Engine["BasicCompactionEngine.compact()"]
  Engine -->|"校验通过"| CP["写入 compact-checkpoint"]
  CP --> Ledger["按 checkpointId 幂等写入 SelectionLedger"]
  Ledger --> LLM["出站 LlmService.stream(request)"]
  LLM -->|"有效 usage"| Cal["recordModelUsage → M7 TokenCalibrator"]
```

---

## 2. 关键技术选型与 8 维度决策依据

| # | 选型方案 | 1. 为什么选 / 2. 解决什么问题 | 3. 具体机制 / 4. 职责 | 5. 优势 / 6. 缺点限制 | 7. 更简单替代方案对比 / 8. 维护成本 |
|---|---|---|---|---|---|
| 1 | **Vendored Cordis v4 (`vendor/*`)** | 避免外部包单例分裂；解决插件热卸载清理与 volatile 热改配置问题 | `ctx.effect` 逆序卸载 + V6 重入保护 + V22 `.volatile()` 就地提交 | **优势**：插件可逆且支持 DSH 生态；**限制**：全仓强依赖对象身份，`pnpm overrides` 不可撤 | **替代**：自写事件总线（需重写全部 74+ 插件隔离逻辑，成本不可控）；**维护**：同步上游需维护 V1–V30 补丁日志 |
| 2 | **`node:sqlite` + `STRICT` + 目录锁** | Node 24 原生内置零编译；解决多进程并发写腐败 | WAL + `synchronous=FULL` + 部分唯一索引 + `proper-lockfile` | **优势**：Windows 无需原生编译 `better-sqlite3`；**限制**：同步阻塞 API，大查询不可放事件循环热路径 | **替代**：JSON 文件全量覆写（高并发丢写）；**维护**：改 DDL 必须重生成 `verify:persistence-format` |
| 3 | **Profile 局部 JSON WAL (`operations.json`)** | 原规格禁止修改 Orchestrator Schema v11；解决 `pnpm` 多文件改写中途崩溃不一致 | 阶段机 + 原文件 SHA 快照 + 幂等键 + 启动先恢复后接单 | **优势**：不触碰域 B 数据库，与 profile 目录同生命周期；**限制**：无跨盘 OS 事务，靠退出后补偿 | **替代**：扩 Orchestrator SQLite 表（违反 §5.8 禁止改 v11 规定）；**维护**：锁内状态变更与快照清理必须成对测试 |
| 4 | **Typert 编译期反射 + `unwrapTraceable`** | 保持前端与外部 DSH 插件强类型 RPC；避免手写双端 DTO 漂移 | `typert-generator` 分析 TS 类型生成描述；`Gateway` 按 `symbols.original` 校验接收者 | **优势**：接口修改编译期即报错；**限制**：Windows 下大型 TS AST 分析内存开销高（曾现 3221226505 退出） | **替代**：手写 REST/WS 路由（无法兼容外部 DSH 插件）；**维护**：须保持 `--serial` 并严格用 `unwrapTraceable` |
| 5 | **能力驱动 LLM (`ModelDescriptor`) + 双池** | 抹平 32K–2M 窗口、强制思考、ZCode 块数限制、缓存口径差异 | `computeModelContextProfile` + `WorkBuddyAccountPool` / `ChannelPackAccountPool` | **优势**：新增模型零硬编码；**限制**：流前切号，流中超时需按 `11128`/`11115` 错误码走分块救援 | **替代**：if/else 特判模型名（随模型更新迅速腐烂）；**维护**：以 `(provider, modelId)` 合并 canonical 与 adapter |
| 6 | **ContextForge V2 + FTS5 Trigram AME** | 无外部向量库实现可控上下文预算与短中文精确召回 | M7 校准 + M2 五类预算 + M3 排序 + M1 Ledger；AME `>=3` 字 FTS5 / `1-2` 字 `LIKE` | **优势**：零向量服务/嵌入模型开销、100% 本地确定性回放；**限制**：无语义近义词泛化（关键词回退缓解） | **替代**：`sqlite-vec` + 本地 Embedding（§2.2 明确排除，包体积与内存翻倍）；**维护**：严格把关可信 `scope` |
| 7 | **Windows `koffi` ACL + `native/system` 分治** | Windows 无 `native/system` 预编译二进制；实现工作区写 containment | Win32 FFI 受限令牌与 Capability SID + `GetProcessTimes` 采样 | **优势**：纯 JS 调 `koffi` 零 C++ 编译链；**限制**：非 NTFS 分区受限（需明确 `degraded` 健康报告） | **替代**：仅靠路径字符串检查（防不住子进程逃逸）；**维护**：加载失败必须诚实标 `degraded` |
| 8 | **轻量 Cordis Mod Hook Bridge** | 全仓无 `.tzs-plugin` 加载器；最小代价把 `mods/` 接入 `ReactLoopAgent` | 映射 `session.start`/`prompt.context`/`agent.spawn`/`tools.post-execute` 到 Cordis 生命周期 | **优势**：复用现有 7 个 `mods/` 与 `types/tzs-plugin-api.d.ts` 契约，不造第二插件运行时；**限制**：仅桥接所需事件面 | **替代**：在 `ReactLoopAgent` 硬编码 ponytail（破坏插件化与 R6 隔离）；**维护**：遵守 `<=4 KB` 与释放清监听 |

---

## 3. 工程目录与代码组织方案

以下只列出 **S17–S22 施工新增或重点变更** 的目录与文件落点（既有 288 包骨架见 [卷一 §1.1](./01-PROJECT-AND-SPEC-BASELINE.md#11-工作区拓扑与-tzs-目录结构)）：

| 路径 | 角色分类 | 核心导出/职责 | 关联切片 |
|---|---|---|---|
| `packages/platform/compat/src/bundle-installer.ts` | **新增实现 (D1)** | `BundleInstaller`、`.plugin-manager/operations.json` WAL 读写与恢复、快照保存/补偿、幂等与审批绑定、`pnpm.log` 脱敏 | `S17.1–S17.5` |
| `packages/platform/compat/src/installer.ts` | **修改 (D15)** | 将既有 `PluginInstaller` 审批桩改为委托 `D1`，保持 `POST /plugins/install` 响应兼容 | `S17.2–S17.4` |
| `packages/boot/plugin-manager/src/index.ts` | **修改** | 消除硬编码 `'dsh'`：`readProfileManifest` / `selectBundle` / `bundleRows` 统一按 §5.3（`tzs` 优先，缺省回退 `dsh`） | `S17.3` |
| `packages/platform/app-boot/src/profile.ts` | **修改 (D2)** | 导出供 `D1`/`PluginManager` 复用的 Tzs 清单选择与层叠校验辅助函数 | `S17.3` |
| `packages/orchestration/api/src/routes.ts` | **修改 (D3)** | 扩展 `PluginManagementPort`，新增 `GET/POST/DELETE /api/v1/plugins/bundles` 路由、180s 超时、ETag 与 `/health` 指标聚合 | `S17.4`, `S18.6` |
| `packages/platform/settings/src/index.ts` | **修改** | 在 `SettingsForms` 类增加类型化只读方法 `get(ns: SettingsNamespace): SettingsDescriptor \| undefined` | `S18.1` |
| `apps/desktop-host/src/plugin-host.ts` | **修改 (D4)** | `availableServices` 暴露 `'settings'`，挂载 `tzs.plugins` 投影条目，确保外部插件可读 `ctx.settings.get` | `S18.1` |
| `apps/desktop-host/src/index.ts` | **修改 (D5/D6)** | 创建共享 `SelectionLedger` + `TokenCalibrator` 注入 `DirectChatService` 与 `ReactLoopWorkerAdapter`；装配 `D1` | `S17.4`, `S18.2` |
| `apps/desktop-host/src/direct-chat.ts` | **修改 (D6)** | 删除 `:2253-2261` 假 `/compact`；挂载 `BasicCompactionEngine`、`ToolResultPruner`、`CommandCompact`、`spill-policy`/`spill-local`、`ModHookBridge` | `S18.2–S18.5`, `S19.2` |
| `packages/orchestration/worker-runtime/src/react-loop-adapter.ts` | **修改 (D6)** | 接入 `buildContextForModel`、`compactForOverflow`、共享 `SelectionLedger`、AME 可信 `scope` 与外置/裁剪链 | `S18.2–S18.5` |
| `packages/agent/agent-loop/src/context-ame-bridge.ts` | **修改** | 强化 `installAmeMemoryContext` 可信 `scope` 前置过滤与 `SelectionLedger` 记录绑定 | `S18.2–S18.3` |
| `mods/tzs-ponytail/` | **新增模块 (D12)** | `.tzs-plugin/plugin.json`、`hooks/hooks.json`、`hooks/{register,rules,debt}.ts`、`tests/mode.spec.ts` (T8) | `S19.1–S19.3` |
| `presets/skills/ponytail/` | **新增资产 (D13)** | `SKILL.md`（规则正本）、`review.md`、`audit.md`、`debt.md`、`LICENSE`（MIT） | `S19.1` |
| `packages/platform/compat/src/mod-hook-bridge.ts` | **新增桥接** | 扫描并激活 `mods/*/hooks/register.ts`，向 `ReactLoopAgent`/`SystemPrompt`/`ToolsService` 派发 4 类事件（`SPEC-GAP-01`） | `S19.2` |
| `scripts/check-reuse-evidence.ts` | **新增门禁 (D14)** | 解析新增 `.ts`/`.tsx` 证据行、校验 F1–F6 与 Q2 逆流四条规则（含 `scripts/check-reuse-evidence.spec.ts` T9） | `S20.1–S20.2` |
| `packages/util/tzs-base/`（暂定名） | **新增内置 Bundle** | `package.json`（`tzs.bundle.patch`）+ `cordis.patch.yml`，收拢桌面默认内置插件与 7 mods | `S21.1–S21.2` |
| `scripts/package-win-exe.ts` | **修改** | `APP_VERSION = '0.2.0'`；按 R12 优先读 `TZS_ELECTRON_PATH` / `TZS_MAKENSIS_PATH` 并去除 `D:\PATH\` 硬编码 | `S20.3`, `S22.2` |

---

## 4. S17–S22 关键模块详细实现方案与代码骨架

### 4.1 D1 `BundleInstaller` WAL 操作日志与状态机骨架（S17）

```ts
// 目标文件: packages/platform/compat/src/bundle-installer.ts
// 复用形态: F2 | 来源: packages/boot/plugin-manager/src/index.ts:977 + packages/orchestration/store/src/store.ts:97

export type OperationPhase =
  | 'preflight'
  | 'awaiting_approval'
  | 'installing'
  | 'applying'
  | 'committed'
  | 'cancelled'
  | 'rejected'
  | 'compensating'
  | 'rolled_back'
  | 'recovery_required'

export interface ProfileOperationsLog {
  readonly schemaVersion: 1 // 仅允许 1；读取到 >1 立即抛 BundleFormatError → HTTP 503
  readonly revision: number // 起始 1，每次有效提交 +1
  readonly operations: ProfileOperationRecord[]
}

export interface ProfileOperationRecord {
  readonly installId: string
  readonly principal: string
  readonly method: 'POST' | 'DELETE'
  readonly path: string
  readonly target: string
  readonly requestDigest: string // SHA-256(method + normalizedPath + canonicalBody)
  readonly idempotencyKey?: string
  readonly phase: OperationPhase
  readonly createdAt: string // ISO 8601 UTC
  readonly updatedAt: string
  readonly approval?: {
    readonly permissions: readonly string[]
    readonly preflightVersion: string
    readonly expiresAt: string
    readonly consumed: boolean
  }
  readonly snapshotRef?: string // 相对路径: operations/<installId>/
  readonly terminalResponse?: {
    readonly httpStatus: number
    readonly body: unknown // 已经过安全脱敏
  }
  readonly error?: { readonly code: string; readonly failedAt?: string; readonly safeDetail: string }
}
```

**关键事务不变量**：
1. 打开 `<profileDir>/.plugin-manager/operations.json` 时**先检查 `schemaVersion` 与每条 `phase` 枚举**；遇 `schemaVersion > 1` 或未知 `phase` 立即锁死写入口返回 `503 bundle-management-unavailable`（只读 `GET /plugins/bundles` 仍正常）。
2. 启动恢复期在 `proper-lockfile` 写锁内逐条检查未终结操作：
   - `installing` / `applying` 且无已提交终态证据 → 确认无残留 pnpm 进程 → 按 `snapshotRef` 逐文件比对 `existed` 标记与 `sha256` 还原字节（缺失则删除新建文件），清理运行态 Fiber 后转 `rolled_back`；若快照损坏/缺失，转 `recovery_required` 写入 `Residual` 并阻止该目标后续写入。
3. 终态与未过期 `awaiting_approval` 记录按 `createdAt` 保留 24 小时后惰性清理；**快照仅在进入终态（`committed` / `rolled_back` / `cancelled` / `rejected`）后立即删除**。

### 4.2 `SettingsForms.get(ns)` 与外部 Host 可见性骨架（S18.1）

```ts
// packages/platform/settings/src/index.ts 新增方法
get(ns: SettingsNamespace, options?: SettingsDescribeOptions): SettingsDescriptor | undefined {
  return this.describe(options).find(item => item.ns === ns)
}
```
- 在 `apps/desktop-host/src/plugin-host.ts#ensureLoader`：
  1. 将 `'settings'` 补入 `ExternalPluginHostLoader` 构造参数的 `availableServices` 列表；
  2. 注册内置配置投影插件（声明 schema 包含 `tzs.plugins`：`bundles` 只读数组投影自 `profileContext` + `enabled`/`local`/`permissions`），确保外部插件通过 `ctx.settings.get('tzs.plugins')` 读取、通过 `settings.configure({ auto: true })` 影响 `describe()` 并在 Fiber `dispose` 时自动撤回。

### 4.3 `ReactLoopAgent` 统一 CF + AME + Compaction + Ledger 装配骨架（S18.2–S18.5）

```ts
// 共享运行时持有体 (apps/desktop-host/src/index.ts 实例化并注入 DirectChatService 与 ReactLoopWorkerAdapter)
export interface SharedContextForgeRuntime {
  readonly calibrator: TokenCalibrator
  readonly ledger: SelectionLedger // 落盘到 <stateDir>/context-ledger.sqlite 或 agent-runs 共享 DB
}

// ReactLoopAgent 每次请求出站前统一逻辑（S18.2 + S18.3）:
// 1. 解析真实 ModelDescriptor;
// 2. 构造 trustedScope = resolveTrustedAmeScope(sessionHeader, authorizedWorkspace);
// 3. 若 trustedScope 存在: selectForContext(ameStore, { q, scope: trustedScope, maxTokens: Math.min(1024, remainingBudget) });
// 4. 调用 buildContextForModel(descriptor, candidates, { calibrator, ledger, buildId });
// 5. 工具结果超出 spill-policy.maxInlineTokens → 先 spillLocal.saveText(...) 确认落盘再生成预览与 SpillRef; 失败则内联回退且不构造 SpillRef;
// 6. 触发 /compact 或溢出时: 持会话写锁 → BasicCompactionEngine.compact() → 写 compact-checkpoint → 按 checkpointId 幂等写入 ledger → 广播事件。
```

### 4.4 轻量 Cordis Mod Hook Bridge 与 `mods/tzs-ponytail` 骨架（S19）

为解决 `SPEC-GAP-01`（全仓尚无运行期 `mods/` 加载器），在 `packages/platform/compat/src/mod-hook-bridge.ts` 实现最小注册表：
- 仅暴露 `Tzs-ponytail` 与现有 `mods/` 所需的 4 条生产生命周期映射：
  1. `session.start`：在 `openAgentHandle` / `WorkerSession` 创建后触发，读取 `tzs.session.<id>` 档位（默认 `'full'`）；
  2. `prompt.context`：挂载到 `ctx.systemPrompt.context` 具名段，由 `getContextOrder()` 控制位置，限制单次输出 UTF-8 `<= 4096` 字节，仅在当前会话档位为 `'full'` 时注入 `rules.ts` 正本（SuperAgent Worker 与只读子代理默认跳过）；
  3. `agent.spawn`：接入 `ctx.subagents` 派生钩子，仅当显式可写子代理策略允许时传递档位；
  4. `tools.post-execute`：监听工具批次结算事件，仅对工作区内校验成功的编辑文件增量扫描 `shortcut:` 注释行，去重排序后存入 `tzs.project.<root>`（上限 500 条）。

### 4.5 `scripts/check-reuse-evidence.ts` 门禁核心逻辑骨架（S20）

```ts
// 1. 收集新增 .ts/.tsx 文件: 优先 `git diff --cached/--name-only --diff-filter=A`; 无 .git 时回退 `--since <ISO>` 或 mtime 窗口过滤。
// 2. 排除附录 E.2: feasibility-study/**, tools/**, docs/**, **/tests/**, **/*.spec.ts(x), lib/**, *.d.ts, 非空文件行数 < 20。
// 3. 解析首个非空注释块:
//    - 匹配 `复用形态:\s*F([1-6])\s*\|\s*来源:\s*([^\s:]+):([^:\s]+):(\d+)` (F1/F2/F4/F5) → 校验目标文件与行号真实存在；
//    - 若 F3 → 路径必须位于 packages/platform/compat/** 或 packages/client/web/src/compat-aliases.ts；
//    - 若 F2 → 校验 Q2 四条逆流规则 (util↛core, core↛apps, packages↛apps, platform↛agent)；
//    - 若 F6 → 必须同时存在 Q1/Q2/Q3/Q4 四行非空理由；
//    - 若 `// reuse-exempt:\s*(.+)` → 理由 trim().length >= 10。
```
