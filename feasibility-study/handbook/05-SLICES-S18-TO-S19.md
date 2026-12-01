# 卷五 · 大切片与小切片可执行手册（S18 运行设置与真实上下文 + S19 ponytail）

> 所属手册：[总目录](./00-INDEX.md) · 前置切片：[卷四 S13–S17](./04-SLICES-S13-TO-S17.md) · 主规格：[TZS-SPEC-19 v1.4](../19-dsh-ecosystem-integration-and-ponytail-spec.md)

---

## Part A · S18 运行设置与真实上下文（`S18.1`–`S18.6`）

---

### 小切片 S18.1：业务设置投影与宿主可见性

#### 1. 基本信息
- **所属阶段 / 大切片**：施工阶段二 / `S18 运行设置与真实上下文`
- **编号与名称**：`S18.1` 业务设置投影与宿主可见性
- **开发目标**：补齐 `SettingsForms.get(ns)`、在 `DesktopPluginHost` 的 `availableServices` 暴露 `'settings'`，挂载 `tzs.plugins` 业务命名空间（只读投影 `bundles` 源自 `profileContext`，写入 bundle 变更强制路由到 S17 事务入口），完成 `T6` 与 `M5` 验收。
- **解决的问题**：目前 `SettingsForms` 仅有 `describe()`/`update()`/`replace()`/`mutate()` 而无类型化只读 `get(ns)`；`plugin-host.ts` 未对外部插件声明 `'settings'` 为可用服务；S16 实测 `configForms.describe` 的 `namespaces` 为空（缺少业务命名空间挂载）。
- **前置依赖**：`S17.5` 全部交付标准通过。
- **涉及模块**：`packages/platform/settings/src/index.ts`、`apps/desktop-host/src/plugin-host.ts`、`apps/desktop-host/src/workbench.ts`、`packages/orchestration/api/`（`routes.ts`/RPC 镜像）。

#### 2. 开发前调查
1. 阅读 `packages/platform/settings/src/index.ts:223-432`（`SettingsForms`、`configure`、`describe`、`update`、`mutate`）：确认 `describe()` 如何收集激活 Fiber 的 `schema`，以及 `redactSecrets` 脱敏机制。
2. 阅读 `apps/desktop-host/src/plugin-host.ts:339-368`（`ensureLoader`）：确认 `ConfigEditor`、`SettingsForms`、`SettingsController` 已挂载，但 `availableServices` 列表仅含 `['commands', 'agents', 'tools', 'llm', 'webServer', 'typert', 'remoteAccess', 'typertGateway']`。
3. 阅读 `apps/desktop-host/src/workbench.ts:30-110`：确认 `plugin_enabled_map` / `registered_local_plugins` 既有持久键值。

#### 3. 具体实施步骤
- **Step 1：在 `SettingsForms` 增加 `get(ns)`**
  1. 编辑 `packages/platform/settings/src/index.ts`，在 `SettingsForms` 类中新增 `get(ns: SettingsNamespace, options?: SettingsDescribeOptions): SettingsDescriptor | undefined`，内部通过 `this.describe(options).find(item => item.ns === ns)` 返回精确快照或 `undefined`（默认支持 `redactSecrets`）。
- **Step 2：暴露 `'settings'` 并注册 `tzs.plugins` 命名空间**
  1. 在 `apps/desktop-host/src/plugin-host.ts:366` 的 `availableServices` 中加入 `'settings'`。
  2. 注册一个内置宿主配置插件（entry id 固定为 `'tzs.plugins'`）：使用 `@tzs/schemastery` 定义 `Schema.object({ bundles: ..., enabled: ..., local: ..., permissions: ... })`；其中 `bundles` 标记为只读投影（来源于 `S17` 权威 profile manifest），外部对其直写 `update/mutate` 时拒绝或转入 `S17` 入口，禁止绕过 `BundleInstaller` 直接写 `package.json`。
  3. 确保旧版 `agent-runs.sqlite` 中的 `plugin_enabled_map` / `registered_local_plugins` 通过既有导入/映射平滑投影到 `tzs.plugins`。
- **Step 3：验证外部插件 `configure({ auto: true })` 与 Fiber 释放**
  1. 确认外部插件通过 `ctx.settings.get('tzs.plugins')` 读到对象；当外部插件调用 `ctx.effect(() => ctx.settings.configure({ auto: true }))` 时，`describe()` 与客户端 `configForms` 镜像实时包含该插件命名空间与最新 `revision`；插件卸载 dispose 后命名空间与监听自动撤回。

#### 4. 技术难点与解决方案
- **难点 1（`bundles` 双向写入死循环或假状态）**：若允许通过 `settings/update('tzs.plugins', { bundles: [...] })` 直接改内存配置，会制造出与 `S17` 锁外冲突的“假选中”。
  - *解决方案*：`bundles` 字段在 schema/写校验拦截直写（提示改走 `POST/DELETE /api/v1/plugins/bundles`），`tzs.plugins.bundles` 永远只作为 `readUnifiedProfileBundles()` 的实时只读投影。
- **难点 2（密钥字段经 `get()` / `describe()` 泄露）**：`SettingsForms.get(ns)` 若被远端调用未传 `redactSecrets: true` 可能露出 `role('secret')`。
  - *解决方案*：RPC 层（`SettingsController`）强制传 `{ redactSecrets: true }`；本地宿主内部调用按需传参，并由 `T6` 断言脱敏输出。

#### 5. 测试与验证
- **测试文件**：`apps/desktop-host/tests/s13-settings-service.spec.ts`（`T6`）
- **必测断言**：
  1. 装入真实外部测试插件，在插件 `apply(ctx)` 内调用 `ctx.settings.get('tzs.plugins')` 返回非 `undefined` 对象，包含 `bundles`/`enabled`/`local`/`permissions`；
  2. 插件调用 `ctx.settings.configure({ auto: true })` 后，`describe()` 与客户端 `configForms.describe()` 均可见该插件命名空间；
  3. 越权主体写 `update`/`mutate` 报 `unauthorized`；旧 `revision` 写报 `settings/conflict`；
  4. 卸载插件后再次 `describe()`，该插件自动页面配置撤销、不残留监听（`M5`）。
- **执行命令**：`pnpm exec vitest run apps/desktop-host/tests/s13-settings-service.spec.ts --maxWorkers 1`

#### 6. 小切片交付标准
- `SettingsForms.get(ns)` 与 `tzs.plugins` 落地、`availableServices` 含 `'settings'`；
- `T6` 与 `M5` 全绿（含真实 RPC 与客户端镜像断言）；
- `pnpm run verify:cordis-api` 退出 0（如新增公开服务声明则重生成 `docs/cordis-api/catalog.txt`）。

---

### 小切片 S18.2：共享运行时并打通真实出站预算和校准

#### 1. 基本信息
- **所属阶段 / 大切片**：施工阶段二 / `S18 运行设置与真实上下文`
- **编号与名称**：`S18.2` 共享运行时并打通真实出站预算和校准
- **开发目标**：在 `apps/desktop-host/src/index.ts` 建立单一共享的 `TokenCalibrator` + `SelectionLedger` 实例并透传给 `DirectChatService` 与 `ReactLoopWorkerAdapter`；将两者的真实模型出站链路接入 `planModelContextBudget → buildContextForModel → SelectionLedger.record → recordModelUsage`，确保双模式预算算法完全一致且不破坏 `ownerKind` 隔离（`T5`, `R2`, `R4`, `G4`）。
- **解决的问题**：目前 `direct-chat.ts:2792` 每次自建局部 `TokenCalibrator`、从未实例化 `SelectionLedger`；`ReactLoopWorkerAdapter` 仅在结算后调用 `observeAssistantUsage` 而未在出站前执行完整的 `buildContextForModel` 预算裁剪与 M1 记账。
- **前置依赖**：`S18.1` 全部交付标准通过。
- **涉及模块**：`apps/desktop-host/src/index.ts`、`apps/desktop-host/src/direct-chat.ts`、`packages/orchestration/worker-runtime/src/react-loop-adapter.ts`、`packages/agent/agent-loop/src/{agent,context-ame-bridge}.ts`、`packages/context/context-forge/src/{model-compat,ledger}.ts`。

#### 2. 开发前调查
1. 阅读 `packages/context/context-forge/src/model-compat.ts`（`planModelContextBudget` `:569`、`buildContextForModel` `:870`、`recordModelUsage` `:1145`）：确认入参（`ModelDescriptor`、`candidates`、`calibrator`、`ledger`）与返回值（`selected`、`dropped`、`totalBudget`、`buildId`）。
2. 阅读 `packages/orchestration/worker-runtime/src/coding-agent.ts`（仅作旧参照）：查看旧适配器曾如何调用 `buildContextForModel`，辨析现生产入口 `ReactLoopWorkerAdapter`（`react-loop-adapter.ts`）与 `DirectChatService`（`direct-chat.ts`）的出站前钩子点。
3. 阅读 `packages/agent/agent-loop/src/agent.ts:444-595` 与 `context-ame-bridge.ts:151-211`：确认 `ReactLoopAgent.step` 在 `prepareRequest` / `buildRequest` 之间的出站裁剪插槽。

#### 3. 具体实施步骤
- **Step 1：构造宿主级共享 ContextForge 运行时（`SPEC-GAP-07`）**
  1. 在 `apps/desktop-host/src/index.ts` 启动期初始化唯一持久 `SelectionLedger`（落盘至 `<stateDir>/context-ledger.sqlite`，复用 `SELECTION_LEDGER_DDL`）与唯一共享 `TokenCalibrator`；
  2. 将 `{ calibrator, ledger }` 通过构造参数注入 `DirectChatService`（`direct-chat.ts`）和 `ReactLoopWorkerAdapter`（`react-loop-adapter.ts`），移除 `direct-chat.ts:2792` 私有的 `new TokenCalibrator()`。
  3. 同步确保两者的 Cordis `Context` 均挂载同一 `LlmService` 实例（使用 `unwrapTraceable(activeLlm.llm)`）与同一 `contextForge: { calibrator, ledger }`。
- **Step 2：打通 `ReactLoopAgent` 出站前 `buildContextForModel` 管线**
  1. 在 `packages/agent/agent-loop/src/context-ame-bridge.ts` 为 `ContextForgeCalibratorBridge` 新增 `assembleOutboundContext(request, descriptor, options)`：
     - 从 `request.messages`（以及动态注入的 AME/文档/工具候选）映射为带 `BudgetCategory`（`system` / `history` / `memory` / `document` / `tool_result`）的 `ContextCandidate[]`；
     - 调用 `planModelContextBudget(descriptor, ...)` 计算安全输入上限 `availableInputTokens`；
     - 调用 `buildContextForModel(descriptor, candidates, { sessionId, calibrator: this.calibrator, ledger: this.ledger, ... })` 完成 M7 校准 → M2 预算 → M3 排序去重 → 硬截断 → **M1 `SelectionLedger` 落盘**；
     - 依据选中结果重投影真实发给 `llm.stream(request)` 的 `messages`（保留系统提示与不可分割 tool-call/tool-result 配对）。
  2. 在 `packages/agent/agent-loop/src/agent.ts#buildRequest` 末段调用该出站装配器，保证 Direct Chat 与 Worker **100% 走同一函数、同一规则**。
- **Step 3：严守有效 `usage` 才校准（§9.1 & R4）**
  1. 校验 `observeAssistantUsage`：当响应无 `usage` 或 `promptTokens <= 0` 或非有限整数时，直接跳过，**绝对不伪造校准样本**。

#### 4. 技术难点与解决方案
- **难点 1（出站裁剪破坏 `tool-call` 与 `tool-result` 配对或丢失最新用户消息）**：M3 排序若把某条旧 `tool-result` 选入而把配对的 `assistant tool-call` 裁掉，主流模型 API 会直接返回 400。
  - *解决方案*：将“成对的 assistant tool-call + tool-result 组”以及“当前轮最新 `user/message` + 系统前缀”标记为关联保留组/高优先级必选锚点（`required` / `pinned`），并复用 `@tzs/compaction/src/tool-pairing.ts` 校验成对性后再落盘 ledger 与发包。
- **难点 2（Direct Chat 与 SuperAgent 并发写 `SelectionLedger`）**：两模式同时发请求可能并发写 `context-ledger.sqlite`。
  - *解决方案*：SQLite 开启 WAL + `busy_timeout = 5000`，以全局唯一 `buildId` 为主键，彻底消除主键冲突。

#### 5. 测试与验证
- **测试文件**：`apps/desktop-host/tests/s13-cf-direct-chat.spec.ts`（`T5` 基础 + `F-1` 前半段）
- **必测数据与动作**：
  1. 使用真实 `DirectChatService` 与 `ReactLoopWorkerAdapter`（在最终 LLM Adapter 处截获真实出站 `GenerateOptions`）；
  2. 固定模型窗口（例如 `contextWindow = 4096`，扣除输出预留与协议开销后确定精确可用输入预算 `B`）；
  3. 构造两组样本：**样本 1（恰好等于 `B`）**；**样本 2（刚好超出 `B + 1` token）**；
  4. 分别走 Direct Chat 和 Worker 发包，并传回有效 `usage` 与空 `usage`。
- **预期结果**：
  - 样本 1 两组模式均完整发包不裁剪；样本 2 两组模式出站 token **严格 ≤ `B`** 且均执行同一选入/丢弃算法；
  - `SelectionLedger` 新增记录与真实出站包一一对应；有效 `usage` 触发 `calibrator` 样本数 `+1`，无效/缺失 `usage` 样本数不变；
  - `direct` 会话与 `superagent-worker` 会话持久化各自隔离。
- **执行命令**：`pnpm exec vitest run apps/desktop-host/tests/s13-cf-direct-chat.spec.ts --maxWorkers 1`

#### 6. 小切片交付标准
- 双模式共享唯一 `TokenCalibrator` + `SelectionLedger` + `LlmService`；
- `T5` 预算临界对比与校准测试通过；
- 真实出站截获日志证实非零且未超限。

---

### 小切片 S18.3：AME 作用域与证据链对齐

#### 1. 基本信息
- **所属阶段 / 大切片**：施工阶段二 / `S18 运行设置与真实上下文`
- **编号与名称**：`S18.3` AME 作用域与证据链对齐
- **开发目标**：修补 `packages/agent/agent-loop/src/context-ame-bridge.ts`，强制在检索前由可信宿主从当前会话和已授权工作区派生 `scope`，整句匹配与关键词回退严格使用同一可信 `scope`，执行 `min(1024, remainingBudget)` 上限约束、归档排除、`CONFLICTED` 保留标记及 `EvidenceRefSchema` 校验（`R4`, `F-2`）。
- **解决的问题**：当前 `context-ame-bridge.ts:97-118` 调用 `selectForContext(store, { q, maxTokens })` **完全没有传递 `scope` 参数**，导致多工作区/多会话共用同一个 `ame.sqlite` 时存在严重的跨项目记忆越权泄露隐患（`U9` 缺口）。
- **前置依赖**：`S18.2` 全部交付标准通过。
- **涉及模块**：`packages/agent/agent-loop/src/context-ame-bridge.ts`、`packages/context/ame-memory/src/{inject,search,operations}.ts`、`apps/desktop-host/src/{direct-chat,index}.ts`、`packages/orchestration/worker-runtime/src/react-loop-adapter.ts`。

#### 2. 开发前调查
1. 阅读 `packages/context/ame-memory/src/inject.ts:15-130`（`SelectForContextOptions`、`selectForContext`）：确认 `selectForContext` 如何接收 `scope?: string | readonly string[]`（或单 scope 字符串），以及是否支持多授权范围合并与 `CONFLICTED` 标注。
2. 阅读 `packages/context/ame-memory/src/operations.ts`：确认 `EvidenceRefSchema` 与 `MemoryStatus`（`active` / `archived` / `conflicted`）。
3. 阅读 `packages/agent/agent-loop/src/context-ame-bridge.ts:89-128, 218-239`：定位缺失 `scope` 传入的准确位置。

#### 3. 具体实施步骤
- **Step 1：建立可信宿主 `ScopeResolver` 接口**
  1. 在 `context-ame-bridge.ts` 扩展 `Context` 挂载接口：支持挂载 `ameScopeResolver?: (session: Session) => readonly string[] | undefined`（只允许由宿主在可信上下文注入，**模型输出、用户输入正文或不可信插件不得篡改**）。
  2. 在 `DirectChatService`（由已验证 `WorkspaceGuard` 确认的 `rec.workspaceDir` + 当前 `sessionId` 派生）和 `ReactLoopWorkerAdapter`（由 `ticketConfig.workspaceDir` + 授权共享范围派生）注册可信解析器。
- **Step 2：强制前置 `scope` 过滤与无作用域跳过**
  1. 修改 `installAmeMemoryContext` 与 `selectAmeSnippets`：
     - 先调用 `resolveTrustedAmeScopes(session)`；**若返回 `undefined` 或空数组 `[]`，直接跳过本轮 AME 召回**（返回 `''`，继续其余上下文装配，不报错也不退化为全局查询）；
     - 将可信 `scope` 传入 `selectForContext` 的整句直查分支**和** `extractSearchTerms` 关键词回退分支（两分支必须共用同一个已授权 `scope` 过滤条件，先在 SQL 层过滤再排名）；
     - 若 `selectForContext` 当前仅支持单字符串 `scope`，在 `packages/context/ame-memory/src/{search,inject}.ts` 安全扩展支持 `scopes?: readonly string[]`（SQL 使用 `m.scope IN (?, ...)` 参数绑定），严禁后置 JS 过滤（借鉴 `mem0` 先过滤后排名原则）。
- **Step 3：预算联动、冲突标记与账本对齐**
  1. 将 AME 注入预算动态限制为 `Math.min(1024, remainingInputBudgetTokens)`；
  2. 确保返回片段保留 `status === 'conflicted'` 对应的 `CONFLICTED` 显式标记、`version` 与经 `EvidenceRefSchema` 校验的可解引用证据 ID；
  3. 确认跨会同项目的授权共享记忆可被召回，异项目/未授权私有会话记忆与引用绝对不出站、不进 `SelectionLedger`。

#### 4. 技术难点与解决方案
- **难点 1（查询期间工作区权限被撤销或变更，导致“窥视结果获得新权限”）**：长工具调用过程中若工作区授权刚被移除，缓存或延迟回调仍可能把旧范围记忆送进下轮模型。
  - *解决方案*：每一步 `prompt.context` 渲染前实时从宿主权威表（`runStore` / `WorkspaceGuard`）重新读取授权状态并传入 `AbortSignal`，一旦权限失效立即返回空集跳过 AME。

#### 5. 测试与验证
- **测试文件**：`apps/desktop-host/tests/s13-cf-direct-chat.spec.ts`（扩展 `F-2`）
- **必测场景（`F-2`）**：
  1. 写入 5 条同关键词记录：① 同工作区另一历史会话（授权共享）、② 异工作区记忆、③ 另一未授权私有会话记忆、④ 已归档（`archived`）记忆、⑤ 同一事实的两条冲突（`conflicted`）记忆；
  2. 分别跑“整句直接命中”与“长句触发关键词回退”与“无可信 scope”三条路径；
  3. 构造刚好 1024 token 授权候选 + 额外 1 token 候选；再把总剩余预算压低到 `400` token。
- **预期断言**：
  - 真实出站请求与 `SelectionLedger` 中**仅出现①与⑤（带 `CONFLICTED` 标记）**，②③④及其 `evidence_refs` **零出现**；
  - 无可信 scope 时整句与回退均跳过 AME，其余消息正常发包；
  - 1024 满额时准确截断额外 1 token；总预算剩 400 时选入 token ≤ 400。
- **执行命令**：`pnpm exec vitest run apps/desktop-host/tests/s13-cf-direct-chat.spec.ts -t "F-2" --maxWorkers 1`

#### 6. 小切片交付标准
- `context-ame-bridge.ts` 彻底闭合 `U9` 无 scope 漏洞；
- `F-2` 全分支实测通过并留存脱敏出站与账本证据。

---

### 小切片 S18.4：挂压缩引擎、落 checkpoint 并恢复补账

#### 1. 基本信息
- **所属阶段 / 大切片**：施工阶段二 / `S18 运行设置与真实上下文`
- **编号与名称**：`S18.4` 挂载压缩引擎、落 `compact-checkpoint` 并实现幂等补账恢复
- **开发目标**：彻底删除 `apps/desktop-host/src/direct-chat.ts:2253-2261` 的伪造 `/compact` 占位分支；在 Direct Chat 与 Worker 运行时挂载 `@tzs/compaction-basic`（`BasicCompactionEngine`）+ `@tzs/command-compact`；实现会话写锁内真实压缩、`compact-checkpoint` 持久化及按 `checkpointId` 幂等补记 `SelectionLedger`，达成 `M4`、`T4`、`F-1` 与 `G-1`（`§12.4` ≥30% 降幅）。
- **解决的问题**：目前 `/compact` 返回写死的 `events.length * 42` 假数字（严重违反 R5 与附录 F.3）；`BasicCompactionEngine` 虽已存在但从未挂载到生产宿主；写入 checkpoint 后若进程崩溃再重启可能导致账本缺失或重复写入 checkpoint。
- **前置依赖**：`S18.3` 全部交付标准通过。
- **涉及模块**：`apps/desktop-host/src/direct-chat.ts`、`packages/orchestration/worker-runtime/src/react-loop-adapter.ts`、`packages/context/{compaction,compaction-basic,command-compact}/src/`、`packages/context/context-forge/src/{model-compat,ledger}.ts`。

#### 2. 开发前调查
1. 阅读 `apps/desktop-host/src/direct-chat.ts:2253-2261, 2795-2825`：定位假 `/compact` 分支与 `ensureCordisContext()` 插件挂载点。
2. 阅读 `packages/context/compaction-basic/src/index.ts:310-492`（`compactIfNeeded`、`compactPressure`、`compactNow`）与 `packages/context/command-compact/src/index.ts:60-108`（`executeCompact`、`apply`）：确认其依赖 `['commands', 'compaction']` 及 `ctx.compaction.compactNow(agent, signal, commandId)` 调用链。
3. 阅读 `packages/context/compaction/src/checkpoint.ts`：确认 `compact-checkpoint` 事件结构与 Session v4 影子替换范围（`shadowedSeqs`、`summarySeq`）。

#### 3. 具体实施步骤
- **Step 1：在生产 `Context` 挂载真实压缩引擎与命令**
  1. 在 `DirectChatService#ensureCordisContext()` 与 `ReactLoopWorkerAdapter` 宿主上下文中注册 `@tzs/compaction-basic`（`BasicCompactionEngine`）和 `@tzs/command-compact`。
  2. **彻底删除** `direct-chat.ts:2253-2261` 伪造 `events.length * 42` 代码块；当 `/compact` 到达 `sendMessage` 时：
     - 若引擎未挂载（`ctx.get('compaction') === undefined`）：抛出 `ApiError('compaction-unavailable', 'Context compaction is unavailable')`（HTTP **503**，**绝不返回成功文案**）；
     - 否则获取该会话的写锁/调度队列（与运行中 prompt 互斥排队，满足并发规则 `C6`），通过 `ctx.commands` 或 `executeCompact` 调 `ctx.compaction.compactNow(agent, signal, commandId)`；
     - 若返回 `null`（空会话或无可压缩历史）：按原有结果返回 `'No compactable history yet.'`（**不计算除法比例、不写假 checkpoint**）。
- **Step 2：锁内验证、写 Checkpoint 与按 `checkpointId` 幂等补账**
  1. 在 `BasicCompactionEngine` 产出候选摘要后，先过 ContextForge M5 严格 Zod 校验（`validator.ts`）与关键字段检查（非空、token 真实减少）；校验失败或超时/坏摘要时立即中止，**保留上一个有效 checkpoint 不覆盖**。
  2. 提交阶段（持锁不可取消）：
     - 先持久化写入唯一 `compact-checkpoint`（带确定性 `checkpointId`）；
     - 再调用 `ledger.recordIdempotentForCheckpoint(checkpointId, ...)`（在 `context_selection_ledger` 检查是否已存在关联该 `checkpointId` 的记录，存在则跳过不重复插行）；
     - 全部完成后才更新 `DirectChatService` 真实前后 token 事件并广播成功。
  3. **重启恢复补账（`onOwnerResume`）**：在 `openAgentHandle` / 会话重放加载历史时读取最新已提交的 `compact-checkpoint`，调用 `recordMissingLedgerRow(checkpoint.id)`，若上次崩溃发生在“写完 checkpoint 后、补账前”，恢复期立即幂等补齐那 1 行账本；确保下一轮请求直接使用该 checkpoint 替换早期历史。
- **Step 3：自动溢出救援接入 `compactForOverflow`**
  1. 当 LLM 返回上下文超限或步前预算校验超限，由统一循环调用 `compactForOverflow` → `ctx.compaction.compactIfNeeded(agent, 'context-overflow', signal)`，严禁触发账号池切号。

#### 4. 技术难点与解决方案
- **难点 1（`DirectChatService` 在 `/compact` 时尚未打开 `agentHandle`）**：冷启动刚打开一个历史长会话，用户还没发新 prompt 就直接输入 `/compact`，此时 `live.handle` 可能还是 `undefined`。
  - *解决方案*：在 `/compact` 分支若会话已有历史事件且 `live.handle === undefined`，先仅打开可写 `AgentHandle`（不启动 LLM 问答 Turn），在空闲维护态 `agent.runMaintenance` 下执行 `compactNow`；若会话完全为空（0 轮历史），直接返回空结果而不打开模型。
- **难点 2（压缩持锁期间并发到达新 prompt）**：用户边等 `/compact` 边快速发了一条新对话消息。
  - *解决方案*：`runMaintenance` 会自动把 `phase.kind` 置为 `'maintenance'`（`agent.ts:207-228`），此时发来的 `followup`/`prompt` 会进入 `inbox` 并设置 `wakeRequested = true`（或进入 `DirectChatService` 队列），等压缩锁与账本彻底提交释放后自动唤醒执行下一轮。

#### 5. 测试与验证
- **测试文件**：`apps/desktop-host/tests/s13-compaction-wired.spec.ts`（`T4`、`M4`）与 `s13-cf-direct-chat.spec.ts`（`F-1` 完整、`G-1`）
- **必测样本与断言**：
  1. **`F-1` & `M4`（长会话真压缩 + 重放补账）**：构造包含“任务约束 + 关键决定 + 未完成任务”三个唯一标记的长对话（约 12,000 token）；执行 `/compact` 后发下一轮真实提问。
     - *断言*：`finalTokens < initialTokens` 且 `(initialTokens - finalTokens) / initialTokens >= 0.30`（≥30%）；下一轮出站请求携带新摘要且 **3 个唯一标记全部留存**；`SelectionLedger` 增 1 行；
     - *中断模拟*：在写入 checkpoint 后、写 ledger 前注入崩溃退出并重启恢复 → 断言重启只补齐缺少的 1 行账本，**未写第二个 checkpoint**。
  2. **`G-1`（异常压缩全分支）**：
     - 卸掉引擎后调 `/compact` → 返回 **503 `compaction-unavailable`**（非成功文案）；
     - 空会话调 `/compact` → 不做除零、不增 ledger；
     - 已有有效 checkpoint 的会话触发模型超时与坏摘要 → 原 checkpoint 完整保留、无成功账本；
     - 压缩持锁期间提交新 prompt → 排队并在压缩完成后顺序执行；
     - 失败诊断含 trace 且敏感标记完全脱敏。
- **执行命令**：
  ```powershell
  pnpm exec vitest run apps/desktop-host/tests/s13-compaction-wired.spec.ts apps/desktop-host/tests/s13-cf-direct-chat.spec.ts --maxWorkers 1
  ```

#### 6. 小切片交付标准
- 全仓彻底删除任何 `events.length * N` 假压缩代码；
- `T4`、`M4`、`F-1`、`G-1` 全数通过，实测降幅 ≥30% 写入证据。

---

### 小切片 S18.5：实际工具结果的内联、裁剪与外置失败

#### 1. 基本信息
- **所属阶段 / 大切片**：施工阶段二 / `S18 运行设置与真实上下文`
- **编号与名称**：`S18.5` 实际工具结果的内联、裁剪与外置失败回退
- **开发目标**：将 `@tzs/spill-policy`、`@tzs/spill-local` 与 `@tzs/compaction-tool-result-pruner` 接到 Direct Chat 与 Worker 的真实工具结果流与压缩历史裁剪流，保证短输出字节不失真、超限外置先写成功再发引用、Unicode 代码点不拆断代理对、外置失败安全回退且不泄露敏感信息（`R5`, `F-3`, `F-4`, `G-2`）。
- **解决的问题**：目前工具大输出尚未在双模式生产入口全面走统一的 `spill-policy` 与 `ToolResultPruner` 联调验证，存在超限未外置撑爆窗口、外置失败返回不存在路径或拆分 emoji/非 BMP 字符产生乱码的风险。
- **前置依赖**：`S18.4` 全部交付标准通过。
- **涉及模块**：`packages/spill/{spill-policy,spill-local}/src/`、`packages/context/compaction-tool-result-pruner/src/index.ts`、`apps/desktop-host/src/direct-chat.ts`、`packages/orchestration/worker-runtime/src/react-loop-adapter.ts`。

#### 2. 开发前调查
1. 阅读 `packages/spill/spill-policy/src/index.ts`（`maxInlineTokens` 配置与外置策略）与 `packages/spill/spill-local/src/index.ts`（`LocalSpillStore#saveText`）。
2. 阅读 `packages/context/compaction-tool-result-pruner/src/index.ts:68-183`（`measureContent`、`pruneContent`、`pruneSession`）：确认其如何按 Unicode 代码点计数并保留头尾。
3. 阅读 `packages/agent/agent-loop/tests/s4-engineering-tools.spec.ts`：对齐其现有工具（如 `grep`）的外置夹具与组装方式。

#### 3. 具体实施步骤
- **Step 1：在双模式宿主 `Context` 挂载并配置 `spill-local`、`spill-policy`、`compaction-tool-result-pruner`**
  1. 在 `DirectChatService#ensureCordisContext()` 与 `ReactLoopWorkerAdapter` 注册 `LocalSpillStore`（根指向 `<stateDir>/spill`）、`spill-policy` 与 `ToolResultPruner`；
  2. 为 `spill-local` 读取工具绑定当前执行会话的所有权校验（仅允许创建该 `SpillRef` 的授权会话或授权工作区读取，跨会话/越权工作区一律拒绝）。
- **Step 2：强制执行“三层边界”**
  1. **内联上限内（`<= L`）**：原样保留工具输出的 UTF-8 字节、首尾空白、换行及内容块顺序，**不额外裁剪也不写外置文件**；
  2. **超上限（`> L`）且工具路径支持外置**：先调用 `LocalSpillStore.saveText(...)`；**仅当写入磁盘成功返回后**，向模型回传“短预览 + 已省略量提示 + 真实 `SpillRef`”；若存储抛出异常或未挂载后端（`G-2`），捕获错误经 `§4.4.1` 脱敏记录后走已有内联裁剪回退/不可用提示，**绝不构造伪造路径引用**；
  3. **历史裁剪（`ToolResultPruner`）**：对触发阈值（按 Unicode 代码点计）的历史工具结果保留头尾与省略标记，**使用码点安全切片（禁止在 UTF-16 高低代理对中间切分）**，同时保持 Session v4 原事件审计链可追溯。

#### 4. 技术难点与解决方案
- **难点 1（JavaScript `.length`/`.slice()` 按 UTF-16 码元计数导致非 BMP 字符如 `𠮷`、`🚀` 撕裂）**：如果只截取 `str.slice(0, k)`，一旦第 `k` 位是高代理项 `\uD83D`，生成的字符串会包含孤立代理导致 JSON/SQLite 或模型 API 异常。
  - *解决方案*：核查 `ToolResultPruner` 及外置预览生成器统一使用 `Array.from(str)` 或 `Intl.Segmenter`/码点回退步进函数（若切点落在高代理 `[0xD800..0xDBFF]` 与低代理 `[0xDC00..0xDFFF]` 之间则前移 1 码元），测试中必含非 BMP 字符临界验证。

#### 5. 测试与验证
- **测试文件**：`apps/desktop-host/tests/s13-cf-direct-chat.spec.ts`（扩展 `F-3`, `F-4`, `G-2`）
- **必测输入与断言**：
  1. **`F-3`（外置边界 `L-1`, `L`, `L+1`）**：用含首尾空白、换行与非 BMP 字符的合成数据跑真实工具（如 `grep`）；
     - *断言*：`L-1`/`L` 无新增 `spill` 文件且下轮模型收到的文本 UTF-8 字节与块顺序 **100% 字节一致**；`L+1` 生成真实 `SpillRef`，授权会话可还原完整字节，无该路径权限的工作区读取被拒绝；
  2. **`F-4`（历史结果代码点裁剪）**：禁用外置构造刚好达阈值和超 1 个 Unicode 代码点（含非 BMP 代理对）的历史工具结果，触发压缩；
     - *断言*：阈值内原样保留；超 1 码点保留头尾与单标记，无孤立 UTF-16 代理对，原会话事件可追溯；
  3. **`G-2`（外置失败）**：向受控存储注入带敏感标记的错误，及无外置后端场景；
     - *断言*：下轮模型不出现指向不存在文件的引用、整体请求仍遵守 R4 预算、日志无敏感正文、不覆盖已有有效 checkpoint。
- **执行命令**：`pnpm exec vitest run apps/desktop-host/tests/s13-cf-direct-chat.spec.ts -t "F-3|F-4|G-2" --maxWorkers 1`

#### 6. 小切片交付标准
- 双模式均真实接入 `spill-policy`/`spill-local`/`ToolResultPruner`；
- `F-3`、`F-4`、`G-2` 全数通过且零伪造引用。

---

### 小切片 S18.6：合并出站证据和健康记录

#### 1. 基本信息
- **所属阶段 / 大切片**：施工阶段二 / `S18 运行设置与真实上下文`
- **编号与名称**：`S18.6` 合并出站证据、`/health` 指标聚合与 S18 全套联调
- **开发目标**：在 `/api/v1/health` 聚合按 `direct` 与 `worker` 划分的上下文构建、M7 校准采样、压缩成功/失败与 `SelectionLedger` 行数指标；在同一隔离 profile 上完成双模式多轮、重启与失败脱敏全量联调，闭合 `S18` 出口。
- **解决的问题**：避免“测试只测单一模块”，确保 `/api/v1/health` 真实反映两套模式运行的上下文健康状态，且绝不泄露高基数用户路径、会话 ID 或凭据。
- **前置依赖**：`S18.5` 全部交付标准通过。
- **涉及模块**：`packages/orchestration/core/src/health.ts`、`packages/orchestration/api/src/routes.ts`、`apps/desktop-host/src/index.ts`。

#### 2. 开发前调查
1. 阅读 `packages/orchestration/core/src/health.ts` 与 `TZS-SPEC-19 §4.4 & §4.4.1`：确认指标字段命名与允许的枚举标签集。

#### 3. 具体实施步骤
- **Step 1：接入 `/api/v1/health` 上下文指标投影**
  1. 在共享 `ContextForgeRuntime` 暴露只读统计快照：`byMode: { direct: { requests, calibratorSamples, compactionSucceeded, compactionFailed, ledgerRows }, worker: { ... } }`；
  2. 在 `startHost` 的 `queries.health()` 合并该统计及子系统健康态（若未挂载 `CompactionEngine` 或 `SelectionLedger`，显式报告 `degraded`）；
  3. 严格过滤所有字段确保零 `sessionId`、零盘符/用户路径、零凭据。
- **Step 2：同 profile 双模式并发与重启全联调**
  1. 在同一个隔离宿主启动 Direct Chat 会话与 SuperAgent Ticket Worker，交替运行多轮请求、`/compact`、AME 召回与重启恢复，核对两模式指标独立递增、状态域零交叉。

#### 4. 技术难点与解决方案
- **难点 1（`SelectionLedger` 重启后行数统计回零）**：若仅靠内存计数器，宿主重启后 `/health` 的 `ledgerRows` 会变 `0`。
  - *解决方案*：启动期直接从 `context-ledger.sqlite` 按 `mode`（或关联前缀）`SELECT COUNT(*)` 初始化基数，运行时增量更新。

#### 5. 测试与验证
- **执行命令（S18 全量出口命令）**：
  ```powershell
  pnpm exec vitest run apps/desktop-host/tests/s13-compaction-wired.spec.ts apps/desktop-host/tests/s13-cf-direct-chat.spec.ts apps/desktop-host/tests/s13-settings-service.spec.ts --maxWorkers 1
  ```
- **必过断言**：`T4`、`T5`、`T6`、`M4`、`M5`、`F-1..F-4`、`G-1..G-2` 全部通过（0 skip）；`/api/v1/health` 两模式指标与实际请求一致且无高基数敏感字段；实测 `/compact` 降幅 ≥ 30% 归档。

#### 6. 小切片交付标准
- `S18` 所有测试、指标与诊断证据归档进 `docs/acceptance/`；
- 具备进入 `S19.1` 的条件。

---

## Part B · S19 会话档位、提示装配与台账（`S19.1`–`S19.3`）

---

### 小切片 S19.1：规则正本与档位生命周期

#### 1. 基本信息
- **所属阶段 / 大切片**：施工阶段二 / `S19 会话档位、提示装配与台账`
- **编号与名称**：`S19.1` `mods/tzs-ponytail` 规则正本、命令与会话级档位生命周期
- **开发目标**：按 `TZS-SPEC-19 附录 D` 移植 `ponytail-main/ponytail-main/` 核心规则（约 16 KB，仅 `off`/`full` 两档）至 `D12 mods/tzs-ponytail/` 与 `D13 presets/skills/ponytail/`；接入 `/ponytail off|full` 与 `/ponytail-review`/`/ponytail-audit`/`/ponytail-debt` 命令；实现会话级 `tzs.session.<id>` 持久化；在根 `vitest.config.ts` 显式登记 `T8` 路径。
- **解决的问题**：将 ponytail 工程自律规则内建到会话生命周期，剔除原版进程级 `.ponytail-active` 文件、`lite/ultra` 冗余档位与 15 个无关宿主胶水。
- **前置依赖**：`S18.6` 全部交付标准通过。
- **涉及模块**：`mods/tzs-ponytail/`、`presets/skills/ponytail/`、`vitest.config.ts`、`packages/agent/commands/` / `apps/desktop-host/src/direct-chat.ts`。

#### 2. 开发前调查
1. 阅读 `ponytail-main/ponytail-main/skills/ponytail/SKILL.md`（52 行）与 `ponytail-main/ponytail-main/skills/ponytail-{review,audit,debt}/SKILL.md` 及 `LICENSE`（MIT）。
2. 阅读 `TZS-SPEC-19 附录 D.1–D.4`：核对必删的 frontmatter/Levels 表及 D.4 第 2 条规则改写文案。
3. 阅读 `mods/tzs-policy-seat/.tzs-plugin/plugin.json`、`mods/tzs-policy-seat/hooks/hooks.json` 与根目录 `vitest.config.ts:18-25`（确认 unit lane 的 `include` 列表）。

#### 3. 具体实施步骤
- **Step 1：落盘 `D13 presets/skills/ponytail/`（含来源与 MIT 许可）**
  1. 复制并精简 `SKILL.md`：去除 frontmatter、去除 `lite`/`ultra` 档位表，应用附录 D.4 第 2 条改写（按 `package.json` 描述与导出签名判定复用）；
  2. 复制 `ponytail-{review,audit,debt}` 技能文件及上游 `LICENSE`（MIT），文件头标注：`复用形态: F4 | 来源: ponytail-main/ponytail-main/skills/ponytail/SKILL.md:1-52` 与 `// sync-upstream: no`。
- **Step 2：落盘 `D12 mods/tzs-ponytail/` 结构与档位状态管理**
  1. 创建 `mods/tzs-ponytail/.tzs-plugin/plugin.json`（声明 `tzs.ponytail.level` 配置项，枚举 `['off', 'full']`，默认 `'full'`）、`hooks/hooks.json`（`{"modules":["./register.ts"]}`）；
  2. 创建 `hooks/rules.ts`：导出常量 `PONYTAIL_FULL_RULES`（严格校验 UTF-8 字节数 ≤ 4096）及回退常量（满足 `E14`：即使规则文件丢失也不阻断启动）；
  3. 创建 `hooks/register.ts`：实现档位读写逻辑，存储键严格绑定 `tzs.session.<sessionId>`（**绝不写进程级 flag 文件**），缺省返回 `'full'`，仅接受 `'off' | 'full'`，任何其他值（含 `'lite'` / `'ultra'` / 空串）抛 `invalid-params` 拒绝。
- **Step 3：注册 `/ponytail` 与子命令并在 `vitest.config.ts` 登记 `T8`**
  1. 通过 `@tzs/commands` 注册 `/ponytail`（支持 `off`/`full`；非法参数返回明确错误）、`/ponytail-review`、`/ponytail-audit`、`/ponytail-debt`；
  2. 在 `apps/desktop-host/src/direct-chat.ts` 确保斜杠命令直通或路由到上述命令；
  3. 创建 `mods/tzs-ponytail/tests/mode.spec.ts`（`T8`），并在根 `vitest.config.ts` 的 `test.include` 数组**显式添加 `'mods/tzs-ponytail/tests/mode.spec.ts'`**（满足 §12.0.2 硬要求）。

#### 4. 技术难点与解决方案
- **难点 1（`mods/` 目录未纳入 `pnpm-workspace.yaml` 导致导入或测试收集失败）**：`mods/` 无 `package.json`，若 `register.ts` 直接相对引用 `../../packages/...` 会在编译/门禁报错。
  - *解决方案*：参照 `mods/tzs-policy-seat/hooks/register.ts:1` 仅使用 `@tzs/plugin-api` 类型和钩子注入的 `$` 能力对象，不直接跨越包边界硬引业务源码。

#### 5. 测试与验证
- **测试文件**：`mods/tzs-ponytail/tests/mode.spec.ts`（`T8` 基础）
- **必测用例**：新会话默认 `'full'`；`/ponytail off` 写入 `tzs.session.<A>` 并持久化；重复设置幂等；`/ponytail lite` / `/ponytail ultra` / `/ponytail ""` 拒绝；会话 `B` 保持 `'full'` 不受 `A` 影响；重启实例后 `A` 仍为 `'off'`；删除或置空外部规则文件时回退内置字符串常量不崩（`E14`）。
- **执行命令**：
  ```powershell
  pnpm exec vitest run mods/tzs-ponytail/tests/mode.spec.ts --maxWorkers 1
  pnpm exec vitest run --pool=threads --maxWorkers=2 mods/tzs-ponytail/tests/mode.spec.ts
  ```
  *核验*：确认 `pnpm vitest run`（不带路径过滤时）实际收集并执行了 `mods/tzs-ponytail/tests/mode.spec.ts`（非 0 用例空跑）。

#### 6. 小切片交付标准
- `D12`、`D13` 落盘且规则 UTF-8 ≤ 4096 B；
- `vitest.config.ts` 显式收集 `T8` 且实跑全绿；
- 遵循 `R6`：无进程级 flag 文件产生。

---

### 小切片 S19.2：四类 hook 与真实提示顺序

#### 1. 基本信息
- **所属阶段 / 大切片**：施工阶段二 / `S19 会话档位、提示装配与台账`
- **编号与名称**：`S19.2` Cordis Mod Hook Bridge 与四类生产 hook 集成
- **开发目标**：落盘 `packages/platform/compat/src/mod-hook-bridge.ts`（解决 `SPEC-GAP-01`），将 `mods/tzs-ponytail` 的四类 hook（`session.start`、`prompt.context`、`agent.spawn`、`tools.post-execute`）接入真实生产会话与 `SystemPrompt`；通过具名顺序快照验证缓存前缀不被动态项破坏及子代理/Worker 严格隔离（`T8`, `H-1`, `H-2`）。
- **解决的问题**：全仓目前没有加载 `mods/` `hooks/register.ts` 的运行时桥接器；必须在不破坏 `SystemPrompt` 静态前缀缓存与只读子代理隔离性的前提下，让 ponytail 真实参与生产请求装配。
- **前置依赖**：`S19.1` 全部交付标准通过。
- **涉及模块**：`packages/platform/compat/src/mod-hook-bridge.ts`、`packages/agent/system-prompt/src/index.ts`、`packages/agent/agent-loop/src/agent.ts`、`packages/subagent/`、`apps/desktop-host/src/direct-chat.ts`。

#### 2. 开发前调查
1. 阅读 `packages/agent/system-prompt/src/index.ts:136-205, 455-520`：核对 `SECTION_ORDERS`、`CONTEXT_ORDERS`、`getSectionOrder(name)`、`getContextOrder(name)` 及 `ctx.systemPrompt.section()` vs `ctx.systemPrompt.context()` 的渲染差异（静态系统段影响前缀缓存，动态运行时段放在上下文末尾）。
2. 阅读 `packages/subagent/` 派生逻辑及 `ReactLoopWorkerAdapter` 初始化逻辑：确认如何在 `agent.spawn` 处区分“只读评审子代理 / SuperAgent Worker”与“显式可写子代理”。

#### 3. 具体实施步骤
- **Step 1：实现 `ModHookBridge`（`packages/platform/compat/src/mod-hook-bridge.ts`）**
  1. 标注 `// 复用形态: F5 | 来源: mods/tzs-policy-seat/hooks/register.ts:45`；
  2. 提供 `mountModHooks(ctx, modEntries, { settings, workspaceGuard })`：加载导出 `register(on)` 的 mod，把 4 个事件安全绑定到 `ctx` 并注册 `ctx.effect` 释放器（卸载/会话结束时立刻取消所有监听）；
  3. 仅暴露受控 `$` 宿主能力（脱敏 settings 读写、logger、安全路径校验），**不把未经授权的宿主内部对象暴露给 mod**。
- **Step 2：接入 4 类生产 hook 语义**
  1. **`session.start`**：在 `DirectChatService#openAgentHandle` 打开会话时触发，读取当前 `tzs.session.<id>`（若无则继承全局默认 `'full'`）；
  2. **`prompt.context`**：在 `SystemPrompt` 注册一个具名段（例如 `tzs-ponytail:rules`，加入 `SECTION_ORDERS` 或 `CONTEXT_ORDERS` 固定槽位并受 `getSectionOrder`/`getContextOrder` 管理）：
     - 档位 `'full'` → 输出 **1 份** `PONYTAIL_FULL_RULES`（严格校验 UTF-8 ≤ 4096 B），按来源/ID 去重防止重复注入；
     - 档位 `'off'` → 输出 `''`（**0 段**）；
     - **缓存前缀保护**：运行时动态项（工作目录 `cwd`、进程端点等）继续保留在 `CONTEXT_ORDERS`（`WORKING_DIRECTORY`、`HARNESS_SOURCE` 等），**绝不插入静态系统提示前缀之前**；
  3. **`agent.spawn`（R6 隔离铁律）**：
     - SuperAgent Worker（`ownerKind = 'superagent-worker'`）与只读子代理（如 `egm-review` Goldfish）：**强制不继承控制会话档位**（按自身预设规则装配）；
     - 可写子代理：仅当调用方通过 `agent.spawn` hook 显式约定传递档位时才接收；
  4. **`tools.post-execute`**：在工具执行批次结束后触发，仅把校验成功的工作区写入/编辑工具事件（`write_file`/`edit_file`/`apply_patch` 等）转发给 mod 监听器；Fiber/会话释放后立即停止处理迟到事件。

#### 4. 技术难点与解决方案
- **难点 1（`full → off → full` 切换时如果直接拼接文本会残留下一次的规则或改变其他段落顺序）**：
  - *解决方案*：利用 `SystemPrompt` 的“具名段落替换语义”与固定 `SECTION_ORDERS` 常量——每次装配由 `prompt.context` 动态求值该具名段内容（`full` 返回规则，`off` 返回空串被装配器跳过），其余段落内容与相对顺序 **100% 不变**。
- **难点 2（动态工作目录/进程端口变化导致整段系统提示缓存失效）**：
  - *解决方案*：严格分离 `section()`（可缓存前缀）与 `context()`（不进入静态前缀的动态上下文消息），测试中专门变更 `cwd` 和进程端口验证系统提示前缀字节完全一致。

#### 5. 测试与验证
- **测试文件**：`mods/tzs-ponytail/tests/mode.spec.ts`（`T8`, `H-1`, `H-2`）
- **必测场景**：
  1. **`H-1`（顺序、段落与缓存前缀）**：固定 persona、工具、cwd、进程端点，从真实模型请求提取渲染内容。同一会话依次采集 `full` → `off` → `full`；再另起一次只改 `cwd` 与进程端点的对照。
     - *断言*：记录 `SECTION_ORDERS` 与 `CONTEXT_ORDERS` 具名快照；三次装配 ponytail 段数严格为 `1 → 0 → 1`、`full` UTF-8 ≤ 4096 B；剥离该段后其余段落内容与相对顺序完全一致；改动 `cwd`/端点仅影响动态上下文项，静态系统前缀字节不变；
  2. **`H-2`（重启、隔离与作用域）**：会话 `A` 设为 `off` 重启；同时装配会话 `B`（默认 `full`）、SuperAgent Worker `C`、只读子代理 `D`、显式传档位的可写子代理 `E`。
     - *断言*：`A` 保持 `off`、`B` 含 1 份、`C`/`D` 均不继承 `A`、`E` 仅因显式 hook 收到约定档位；释放后不再触发 `tools.post-execute`。
- **执行命令**：`pnpm exec vitest run mods/tzs-ponytail/tests/mode.spec.ts -t "H-1|H-2" --maxWorkers 1`

#### 6. 小切片交付标准
- `ModHookBridge` 上线，4 类生产 hook 全部打通并在真实 `DirectChatService` 路径生效；
- `H-1`、`H-2` 全绿并留存具名顺序快照与真实模型请求对照证据。

---

### 小切片 S19.3：shortcut 台账与固定呈现

#### 1. 基本信息
- **所属阶段 / 大切片**：施工阶段二 / `S19 会话档位、提示装配与台账`
- **编号与名称**：`S19.3` `shortcut:` 增量台账与固定三项呈现层
- **开发目标**：在 `mods/tzs-ponytail/hooks/debt.ts` 实现基于 `tools.post-execute` 的增量 `shortcut:` 注释扫描并持久化到项目级 `tzs.project.<root>`（上限 500 条、游标分页 50/200、工作区路径守卫）；在 `agent-tool-presentation` 与 `packages/client/panel`（及 UI 呈现视图）固化展示“跳过、未验证、确认风险”三项及台账列表（即使模型回复未写也正常呈现空态/实值），完成 `M6`、`T8` 与 `H` 出口。
- **解决的问题**：原版 ponytail 依赖模型每次回复末尾手写三行且靠 `/ponytail-debt` 全仓 grep，在大型仓既不可靠又高耗；改造成事件驱动增量台账与 UI 结构化呈现。
- **前置依赖**：`S19.2` 全部交付标准通过。
- **涉及模块**：`mods/tzs-ponytail/hooks/debt.ts`、`packages/agent/agent-tool-presentation/src/`、`packages/client/panel/src/`、`packages/orchestration/api/`（如提供读接口）。

#### 2. 开发前调查
1. 阅读 `packages/agent/agent-tool-presentation/src/index.ts` 与 `packages/client/panel/src/{components,copy,store}.ts`：确认工具呈现事件、已有游标分页工具函数与 UI 中文文案规范（`panel/src/copy.ts` 是允许中文 UI 的位置）。
2. 核对 `TZS-SPEC-19 §5.6, §5.8, §9 & 附录 D.3`：核实上限 `500` 条、默认页 `50` / 最大 `200`、排序键（规范化相对路径 → 行号 → 正文）、不透明游标错误码（`400 invalid-params`）。

#### 3. 具体实施步骤
- **Step 1：实现增量 `shortcut:` 扫描器（`mods/tzs-ponytail/hooks/debt.ts`）**
  1. 监听 `tools.post-execute` 传来的成功编辑文件列表：先经 `WorkspaceGuard` 校验文件位于当前已授权 `projectRoot` 内（拒绝跨项目与路径逃逸）；
  2. 仅读取受改动的文件按行匹配 `//\s*shortcut:\s*(.+)` 或 `/*\s*shortcut:\s*(.+)`，生成规范条目 `{ relPath, line, text }`（`relPath` 统一正斜杠相对路径，**禁止存盘符绝对路径或代码上下文原文**）；
  3. 与 `tzs.project.<root>` 已有条目合并：先删去本次被修改文件中已不存在的旧条目，再插入新条目，按 `(relPath, line, text)` 代码点升序去重排序，**若总数超出 500 条截断保留前 500 并标 `truncated: true`**；
  4. 提供游标分页查询函数 `queryShortcuts(projectRoot, { limit = 50, cursor })`（`1 <= limit <= 200`，非法或过期游标抛 `400 invalid-params`）。
- **Step 2：未跑测试编辑后追加验证提醒 & 固化三项呈现**
  1. 当一轮内发生了代码文件编辑但工具历史未出现成功的测试/校验命令时，在呈现层元数据自动标出“未验证项”与“缺失验证提示”（依据真实工具调用证据，绝不凭空编造）；
  2. 在 `agent-tool-presentation` 与 `packages/client/panel` 渲染固定结构块：**① 跳过项（skipped） ② 未验证项（unverified） ③ 确认风险（risks）** + 可分页读取的 `shortcut:` 台账列表；当没有任何项时展示明确空态文案（不隐藏结构也不伪造内容）。

#### 4. 技术难点与解决方案
- **难点 1（同一行或同一文件多次编辑造成重复台账，或删掉代码后幽灵台账不消失）**：
  - *解决方案*：增量更新算法以 `relPath` 为替换粒度——每次某文件被编辑后，先从台账过滤掉 `entry.relPath === editedRelPath` 的所有旧行，再写入本次重扫到的所有行（文件被删或注释被删则自然清空）。
- **难点 2（跨项目工作区切换时台账串台）**：
  - *解决方案*：存储命名空间 key 由 `realpath` 归一化后的 `projectRoot` 计算哈希或规范键 `tzs.project.<canonicalRoot>`，查询前必校验调用方对该工作区的访问权。

#### 5. 测试与验证
- **测试文件**：`mods/tzs-ponytail/tests/mode.spec.ts`（扩充 `T8` 完整版）
- **必测场景**：
  1. 同一文件连续编辑两次含 `shortcut:` → 自动去重更新行号，删掉注释后条目立即消失；
  2. 项目 A 与项目 B 各自存在台账 → 互不串读，越权路径被拒绝；
  3. 注入 505 条记录 → 存储严格截断至 500 条，排序稳定为 `relPath → line → text`；
  4. 分页测试：`limit=50` 正常翻页、`limit=201` 报 `invalid-params`、篡改/非法游标报 `400`；
  5. 模型输出纯文本未写三行提示时，呈现层仍稳定输出“跳过 / 未验证 / 风险”三项（含明确空态与未跑测试编辑时的自动提醒）；
  6. 联动 `T6`/`T11` 核对真实设置存储与面板读取（`M6`）。
- **执行命令**：
  ```powershell
  pnpm exec vitest run mods/tzs-ponytail/tests/mode.spec.ts --maxWorkers 1
  ```

#### 6. 小切片交付标准
- `T8`、`M6` 与黄金样例 `H`（`H-1`, `H-2`, 台账与呈现）全部通过；
- `S19` 全片出口闭合，具备进入 `S20.1` 的条件。
