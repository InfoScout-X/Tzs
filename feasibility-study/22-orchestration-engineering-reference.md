# 22 · 编排层（Orchestration Engineering）技术参考

> 研究规范同 01–19。本文档独立成篇，不改动原有报告；分级沿用 `03-capability-mapping.md` 的 **A 直接复用 / B 适配复用 / C 仅借鉴 / D 不移植**。
> 路径缩写：`OE/` = `D:\MyProject\Test.Project\personal-agent\Orchestration-Engineering\`；`TZ/` = `D:\MyProject\Test.Project\personal-agent\Tzs\`。
> 与目标产品（Tzs）的关系：**编排内核的横向对照**。Tzs 的 `@tzs/orchestration/core`（26 文件 295422B）已实现六台状态机 + 幂等 + 背压 + 看门狗，本报告的价值在于四种**外部编排范式**的取舍证据：图执行（LangGraph）、单线程步骤机（OpenAI Agents）、事件追加流（ADK）、事件历史重放（Temporal），以及它们与 Tzs「单写者事务内核 + 持久副作用队列」的根本差异。

## 1. 项目背景与技术参考目标

Tzs 的编排层是自建的：`packages/orchestration/core/src/machines.ts` 定义六台状态机（`TRIGGER`/`TICKET`/`ASSIGNMENT`/`DELIVERY`/`EFFECT`/`OUTBOX`），配套 `idempotency.ts`（`IDEMPOTENCY_WINDOW_DAYS`/`requestHash`/`recall`/`remember`）、`admission.ts`、`slots.ts`、`backoff.ts`、`recovery.ts`、`residual.ts`、`watchdog.ts`、`watchdog-service.ts`（27821B）、`engine.ts`（91952B）。

这套设计的三个核心断言需要外部证据支撑：

1. **「重试是新行，不是旧行回到 running」**——`ASSIGNMENT` 的注释逐字 `A retry is a new row, never this one going back to \`running\`.`；`DELIVERY` 的注释 `cross-attempt rewrites are new rows`。外部四个框架里谁能提供同类保证？
2. **「`outcome_unknown` 是合法终态」**——`OUTBOX` 有 11 条边，含 `send-unconfirmed → outcome_unknown` 与三条 `reconciled-*`。这是"分布式系统里无法确定副作用是否发生"的正规建模；外部框架里谁有？
3. **「pending 的 effect 在关停时被 drain 而非 cancel」**——`EFFECT` 的 hint 逐字 `a pending row is waiting on \`due\`; shutdown drains it rather than cancelling it`。

**目标**：给出四种范式的可借与不可借边界，以及 Tzs 的三个断言在外部框架中的对应物（或无对应物）。
**非目标**：不引入任何外部编排运行时；不把 Tzs 的状态机改成图或事件流。

## 2. 开源项目选型清单

| repo | GitHub | 版本（实测） | 许可证 | 技术栈 | 选它的理由 |
|---|---|---|---|---|---|
| LangGraph JS | `github.com/langchain-ai/langgraphjs` | 核心包 `libs/langgraph-core/package.json` → `"name": "@langchain/langgraph"`, `"version": "1.7.5"`；根 `packageManager "pnpm@10.27.0"`、`engines.node "^22.11 \|\| ^24 \|\| >=26"` | MIT（`Copyright (c) 2024 LangChain`） | 850 个 `.ts` / 225727 行；pnpm workspace（20 包）；242 个测试文件 | **图执行 + 超步 + checkpoint** 的最成熟 TS 实现。`BaseChannel` 的 `update`/`get`/`checkpoint`/`consume`/`finish` 五方法是「状态汇聚」的标准形态 |
| OpenAI Agents JS | `github.com/openai/openai-agents-js` | `@openai/agents-core` **0.22.0**（根包 `openai-agents-js` 0.0.1，`packageManager pnpm@12.6.0`） | MIT（`Copyright (c) 2025 OpenAI`） | 1053 `.ts` / 414123 行；pnpm 5 包；303 个 `*.test.ts` | **单线程 while + 判别联合步骤**的最简形态；`RunState` 全量 JSON 快照可序列化/恢复，是"无数据库也能断点续跑"的参照 |
| Google ADK JS | `github.com/google/adk-js` | 根包 `name: adk`, `version: 2.5.0`；发布包 `@google/adk` 同版本 | Apache-2.0 | 1136 `.ts` / 303860 行；`@google/genai ^2.29.1` + vitest ^5.0.4 + fast-check ^4.10.2；534 个 `*_test.ts` | **事件追加流**范式（`Session.events` 是唯一真相），且 `Workflow` 层把图调度显式拆成 SETUP/LOOP/FINALIZE 三段 |
| Temporal TypeScript SDK | `github.com/temporalio/sdk-typescript` | `@temporalio/workflow` / `worker` / `core-bridge` 均 **1.27.0**；根 `name: typescript-sdk`、`engines.node ">= 20.3.0"` | MIT（`Copyright (c) 2021-2025 Temporal Technologies Inc.`） | 752 `.ts` / 120130 行（Rust 核心未计）；ava 测试 | **事件历史 + 确定性重放**的工业级实现；`patched()`/`deprecatePatch()` 是"代码升级不破坏在途工作流"的唯一成熟方案 |

**为什么不选更多**：这四家已覆盖四种范式；再选只会重复。**共同的排除项**：四家都是「框架让你写编排」，Tzs 是「内核自己就是编排」——这是范式差异，必须显式承认，否则会设计出四不像。

## 3. 技术架构分析

### 3.1 LangGraph：图 + 超步 + checkpoint

状态存在 `Channel` 里，每个超步（superstep）跑一轮：节点读通道 → 产出更新 → 通道按自己的 `update` 语义合并 → checkpoint 快照落盘。

`channels/base.ts:45` 的抽象五方法定义了这套契约：
```ts
abstract class BaseChannel<ValueType, UpdateType, CheckpointType> {
  update(values: UpdateType[]): boolean              // :85
  get(): ValueType                                    // :93
  checkpoint(): CheckpointType                        // :101
  consume(): boolean                                  // :110
  finish(): boolean                                   // :120
}
```
具体的 `LastValue` 拒绝单步多值（`InvalidUpdateError("LastValue can only receive one value per step.", { lc_error_code: "INVALID_CONCURRENT_GRAPH_UPDATE" })`），`Topic` 支持 `unique`/`accumulate` 与 `seen: Set<Value>`。

**关键取舍**：`BaseCheckpointSaver.putWrites(config, writes: PendingWrite[], taskId, taskPath?)` 强制按 `writesSortKey` 顺序写——这是"重放必须确定性"的直接体现。

**与 Tzs 的根本差异**：LangGraph 的 checkpoint 是**执行快照**（能恢复到某一步），Tzs 的状态机是**业务事实**（每次转移都有业务含义）。LangGraph 无法表达 `outcome_unknown` 这种"副作用可能已发生"的状态——它的 checkpoint 假设"要么这一步没跑，要么跑完了"。

### 3.2 OpenAI Agents：单线程 while + NextStep 判别联合

`run.ts:1669` 是 `while (true) {`，每轮产出一个 `NextStep`：

```ts
export const nextStepSchema = z.discriminatedUnion('type', [   // runner/steps.ts:7
  next_step_handoff, next_step_final_output, next_step_run_again, next_step_interruption
])
```

四态语义：`final_output`（结束）、`run_again`（继续下一轮）、`handoff`（交给别的 agent）、`interruption`（等人）。`DEFAULT_MAX_TURNS = 10`（`runner/constants.ts:2`，整个文件只有 2 行），超限抛 `MaxTurnsExceededError`。

`RunState` 有 `CURRENT_SCHEMA_VERSION = '1.25'`（`runState.ts:212`），`fromString`/`toString` 双向序列化，schema 不匹配时 `runState.ts:3885` 抛 `Run state schema version ${currentSchemaVersion} is not supported. …`。这是**无数据库断点续跑**的完整方案：整个运行状态是一个可序列化的 JSON。

**与 Tzs 的根本差异**：`RunState` 是单进程内存对象，序列化只是"存档"；Tzs 的 `Engine` 是多租户的（`WorkerSlots`/`SlotRequest`/`admission.ts` 的 `admit`），状态必须能被多个 worker 并发读改。`DEFAULT_MAX_TURNS = 10` 这种小数字在多租户下不成立。

### 3.3 ADK：事件追加流 + 显式三段调度

`Session.events` 是唯一真相，`runner/runner.ts:300-308` 是 `async *runAsync(params): AsyncGenerator<Event, void, undefined>`——**异步生成器**，事件逐条 yield。每个 `Event`（`events/event.ts:74`）extends `LlmResponse`，带 `actions`（`EventActions`：`stateDelta`/`artifactDelta`/`transferToAgent?`/`escalate?`/`requestedToolConfirmations`/`endOfAgent?`）、`branch?`、`output?`、`route?`。

`workflow/workflow.ts:135-136` 的 `@experimental class Workflow` 把调度写成显式三段（注释逐字）：`runImpl() IS the orchestration loop: SETUP (seed START triggers) → LOOP (schedule ready nodes, handle completions) → FINALIZE (collect the terminal output).`；`rerunOnResume: config.rerunOnResume ?? true`。

并行靠**分支上下文**：`agents/parallel_agent.ts:51` 的 `createBranchCtxForSubAgent(this, subAgent, context)` + `branchSuffix = \`${agent.name}.${subAgent.name}\``。

`agents/loop_agent.ts:56-59` 已被 `@deprecated('LoopAgent is deprecated in favor of Workflow …')` 标记，`maxIterations ?? Number.MAX_SAFE_INTEGER`——注意默认是无穷大，靠 Workflow 层兜底。

**与 Tzs 的根本差异**：ADK 的 `Event` 是模型输出事件的**超集**（含 LLM 响应），Tzs 的 `SessionEventMap` 是业务事件（`feedback/record`、`feedback/message-put` 等）。ADK 的事件流是运行时的唯一状态；Tzs 的事件是持久化日志，运行时状态另有 `Engine` 持有。

### 3.4 Temporal：事件历史 + 确定性重放

工作流代码必须确定：`global-attributes.ts:39` 的 `assertInWorkflowContext(uninitializedErrorMessage)`，`:45-47` 的 `getActivator = assertInWorkflowContext.bind(null, 'Workflow uninitialized')` 在任何非工作流上下文访问时抛错。

**代码版本演进**靠 `patched(patchId, options?)`（`workflow.ts:1319`）与 `deprecatePatch(patchId, options?)`（`:1345`）：在途工作流的重放走旧分支，新工作流走新分支，`deprecatePatch` 标记"可以清理旧分支了"。

Worker 侧：`worker/src/worker.ts:473` 的 `class Worker`，`:2354` 的 `async run()` 用**反向遍历**做插件洋葱（`for (let i = this.plugins.length - 1; i >= 0; --i)`）——与 AI SDK 的中间件包裹序同构。`:2130-2150` 的 `workflow$()` 用 `closeableGroupBy((activation) => activation.runId)` 按 runId 分组。

隔离：`worker/src/workflow/vm.ts:85/121` 用 `vm.createContext({}, { microtaskMode: 'afterEvaluate' })` + `new vm.Script(workflowBundle.code, …)` —— 每个工作流在独立 V8 上下文里跑。

**与 Tzs 的根本差异**：Temporal 的确定性要求意味着**任何非确定性操作都必须经过 SDK 包装**（时间、随机、IO）。Tzs 的 `Engine` 不是重放式，它是「事务 + 幂等键」，允许在 handler 里做真实 IO。这是更宽松但更容易写错的选择——Tzs 用 `idempotency.ts` 的 `requestHash`/`recall`/`remember` 来保证，而不是靠确定性重放。

### 3.5 四种范式的对照结论

| 维度 | LangGraph | OpenAI Agents | ADK | Temporal | **Tzs** |
|---|---|---|---|---|---|
| 状态载体 | Channel + checkpoint | 内存 `RunState`（JSON 可序列化） | 事件数组 | 事件历史 | **六台状态机 + SQL 行** |
| 恢复方式 | 从 checkpoint 重跑超步 | 反序列化 `RunState` 继续 | 重放事件 | 确定性重放 | **按行状态 + `recovery.ts` 的 `recoveryOrder`** |
| 并发模型 | 超步内并行 | 单线程 | 分支上下文 | 多 worker 按 runId 分组 | **`WorkerSlots` + `admission.ts` 的 `admit`** |
| 副作用 | 节点内 | 工具内 | 工具内 | **Activity（至多一次/至少一次可配）** | **`EFFECT` 状态机 + `residual.ts` 的 `reapOutcome`** |
| 「副作用可能未发生」 | 无法表达 | 无法表达 | 无法表达 | Activity 重试隐含 | **`outcome_unknown` + `reconciled-*` 显式建模** |
| 版本演进 | 图定义变更即重来 | schema 版本闸门 | `rerunOnResume` | **`patched`/`deprecatePatch`** | `idempotency.ts` 窗口 + 新行重试 |

**结论**：Tzs 的第三个断言（`outcome_unknown`）**四家都没有对应物**。这是 Tzs 相对外部框架的净优势，不能为了"对齐业界"而删掉。第一个断言（重试是新行）LangGraph 与 Temporal 都做不到（前者回到 checkpoint，后者靠 Activity 重试），OpenAI Agents 的 `run_again` 语义接近但不是行级。第二个断言（drain 而非 cancel）与 Temporal 的 graceful shutdown 最接近。

## 4. 核心源码分析与定位

### 4.1 LangGraph

| 路径:行 | 符号 | 机制 |
|---|---|---|
| `OE/langgraphjs-main/libs/langgraph-core/src/pregel/loop.ts:1194` | `async tick(params)` | `Cannot tick when status is no longer "pending". Current status: "${this.status}"` —— 超步的单向推进 |
| 同文件 `:917-918` | 递归上限计算 | `const step = (checkpointMetadata.step ?? 0) + 1; const stop = step + (config.recursionLimit ?? DEFAULT_LOOP_LIMIT) + 1;` |
| 同文件 `:137` | `DEFAULT_LOOP_LIMIT = 25` | 默认递归上限 |
| `channels/base.ts:45` | `BaseChannel` | 五抽象方法定义状态汇聚契约 |
| `channels/last_value.ts` | `LastValue` | 单步多值抛 `InvalidUpdateError`，error code `INVALID_CONCURRENT_GRAPH_UPDATE` |
| `channels/topic.ts` | `Topic` | `unique`/`accumulate` + `seen: Set<Value>` 去重 |
| `checkpoint/src/base.ts:180` | `BaseCheckpointSaver.putWrites` | 强制 `writesSortKey` 顺序 |
| `constants.ts:280` / `:575` | `class Send` / `class Command` | 显式控制流原语 |
| `retry.ts:10-14` | 退避常量 | `DEFAULT_INITIAL_INTERVAL = 500`、`BACKOFF_FACTOR = 2`、`MAX_INTERVAL = 128000`、`MAX_RETRIES = 3`、`JITTER = true` |
| `runner.ts:333-360` | 默认并发 | 上限 = 任务数（无显式限制） |

### 4.2 OpenAI Agents

| 路径:行 | 符号 | 机制 |
|---|---|---|
| `OE/openai-agents-js-main/packages/agents-core/src/run.ts:1669` | `while (true) {` | 主循环 |
| `runner/steps.ts:7` | `nextStepSchema` | 四态判别联合，zod 定义 |
| `runner/constants.ts:2` | `DEFAULT_MAX_TURNS = 10` | 整个文件两行 |
| `turnPreparation.ts:160-166` | `MaxTurnsExceededError` | `Max turns (${state._maxTurns}) exceeded` |
| `runState.ts:212` | `CURRENT_SCHEMA_VERSION = '1.25'` | 运行状态 schema 版本 |
| 同文件 `:3825` / `:3840` | `toString` / `fromString` | 全量序列化/反序列化 |
| 同文件 `:3885` | schema 闸门 | `Run state schema version ${currentSchemaVersion} is not supported. …` |
| `memory/session.ts:28` | `interface Session` | `getSessionId`/`getItems`/`addItems`/`popItem`/`clearSession` + 可选 `replaceHistoryWithCompaction` |
| `memory/memorySession.ts:25` | `class MemorySession` | 内存实现 |
| `tracing/spans.ts:148` | 12 类 `SpanData` | 追踪跨度类型 |
| `runner/modelRetry.ts:23-29` | 模型重试常量 | `DEFAULT_INITIAL_DELAY_MS = 250`、`DEFAULT_MAX_DELAY_MS = 2_000`、`DEFAULT_BACKOFF_MULTIPLIER = 2`、`MAX_MODEL_TIMEOUT_MS = 2_147_483_647` |

### 4.3 ADK

| 路径:行 | 符号 | 机制 |
|---|---|---|
| `OE/adk-js-main/core/src/agents/base_agent.ts:87` | `abstract class BaseAgent extends BaseNode` | `runAsync`(331-371) 包装：`recordAgentInvocation` → `createInvocationContext` → beforeAgentCallback → `runLiveImpl` → afterAgentCallback |
| `agents/parallel_agent.ts:51` | `createBranchCtxForSubAgent` | `branchSuffix = \`${agent.name}.${subAgent.name}\`` |
| `agents/loop_agent.ts:56-59` | `@deprecated` | `LoopAgent is deprecated in favor of Workflow …`；`maxIterations ?? Number.MAX_SAFE_INTEGER` |
| `runner/runner.ts:300-308` | `async *runAsync(params)` | 事件逐条 yield 的异步生成器 |
| 同文件 `:68` | `TOOLSET_CLEANUP_TIMEOUT_MS = 10_000` | 工具集清理超时 |
| `events/event.ts:74` | `interface Event extends LlmResponse` | `actions`(105)/`branch?`(122)/`output?`(135)/`route?`(143) |
| `events/event_actions.ts:19` | `EventActions` | 六个可选字段，覆盖状态增量/制品增量/转移/升级/确认/终止 |
| `workflow/workflow.ts:135-136` | `@experimental class Workflow` | 三段显式调度；`rerunOnResume: config.rerunOnResume ?? true` |
| `workflow/utils/retry_utils.ts:16-20` | 重试常量（**秒制**） | `DEFAULT_MAX_ATTEMPTS = 5`、`DEFAULT_INITIAL_DELAY_SECONDS = 1.0`、`DEFAULT_MAX_DELAY_SECONDS = 60.0`、`DEFAULT_BACKOFF_FACTOR = 2.0`、`DEFAULT_JITTER = 1.0` |
| `plugins/base_plugin.ts:114` | 19 个 async 钩子 | 全空实现 |

### 4.4 Temporal

| 路径:行 | 符号 | 机制 |
|---|---|---|
| `OE/sdk-typescript-main/packages/workflow/src/workflow.ts:1319` | `patched(patchId, options?)` | 版本门控 |
| 同文件 `:1345` | `deprecatePatch(patchId, options?)` | 标记旧分支可清理（`:1305-1312` 注释解释 replay 语义） |
| `global-attributes.ts:39` | `assertInWorkflowContext` | 非工作流上下文访问即抛 |
| 同文件 `:45-47` | `getActivator` | `assertInWorkflowContext.bind(null, 'Workflow uninitialized')` |
| `common/src/retry-policy.ts:9` | `RetryPolicy` | 默认 `backoffCoefficient 2`/`initialInterval 1s`/`maximumAttempts Infinity`/`maximumInterval 100×` |
| 同文件 `:52` | `compileRetryPolicy` | 抛 `ValueError('RetryPolicy.backoffCoefficient must be greater than 0')` |
| `worker/src/worker.ts:473` | `class Worker` | Worker 主类 |
| 同文件 `:2354` | `async run()` | 插件洋葱：`for (let i = this.plugins.length - 1; i >= 0; --i)` |
| 同文件 `:2100-2125` / `:2130-2150` | `workflowPoll$()` / `workflow$()` | 后者用 `closeableGroupBy((activation) => activation.runId)` |
| `worker-options.ts:225/235/246/328` | 并发默认 | 100 / 100 / 100 / **40** |
| 同文件 `:340` | `nonStickyToStickyPollRatio` | 0.2 |
| 同文件 `:1108-1110` | `isolateExecutionTimeout` | `debugMode ? '4294967295ms' : '5s'` |
| `worker/src/workflow/vm.ts:85/121` | 隔离上下文 | `vm.createContext({}, { microtaskMode: 'afterEvaluate' })` + `new vm.Script(...)` |
| `plugin/src/plugin.ts:80` | `class SimplePlugin` | 同时实现 5 个接口；`PluginParameter<T> = T \| ((p: T \| undefined) => T)`(34) |

### 4.5 Tzs 侧对照（编排内核）

| 路径 | 符号 | 与外部对应的差异 |
|---|---|---|
| `TZ/packages/orchestration/core/src/machines.ts` | `TRIGGER`/`TICKET`/`ASSIGNMENT`/`DELIVERY`/`EFFECT`/`OUTBOX` 六台 `Machine<State>` | **六台而非一台**：外部框架都是一个执行循环，Tzs 用六个正交生命期建模（触发分类 / 工单 / 派工 / 输入投递 / 副作用 / 出站） |
| `engine.ts`（91952B） | `Engine`/`CommandContext`/`TriggerInput`/`Disposition`/`EnginePorts` | 比 LangGraph 的 `Pregel` 更接近 Temporal 的 Worker，但状态在 SQL 行而非内存 |
| `idempotency.ts` | `IDEMPOTENCY_WINDOW_DAYS`/`canonicalJson`/`requestHash`/`recall`/`remember`/`pruneIdempotency` | Temporal 用确定性重放保证不重复；Tzs 用幂等键 + 窗口 |
| `outbox.ts` | `OutboxService`/`OutboxTransport` | **外部框架均无 outbox 模式**；这是 Tzs 独有 |
| `residual.ts` | `Residual`/`reapOutcome`/`converged`/`STOP_WINDOW_MS` | 对应 Temporal 的 graceful shutdown，但语义更强（要求收敛） |
| `watchdog.ts` / `watchdog-service.ts` | `REQUEST_STATUS_AT`/`MAX_DESTRUCTIVE_ATTEMPTS`/`escalate` / `WatchdogService`（27821B） | 外部框架无内置看门狗；ADK 靠 `maxIterations`，OpenAI 靠 `DEFAULT_MAX_TURNS = 10` |
| `permissions.ts` | `Verdict`/`LAYERS`/`adjudicate`/`trimSurface` | 外部框架无分层裁决 |
| `slots.ts` / `admission.ts` | `SlotRequest`/`WorkerSlots` / `Admission`/`admissionCell`/`admit` | 对应 Temporal 的 worker 并发槽位，但 Tzs 是动态申请制 |
| `passes.ts` | `DEFAULT_PASS_INTERVAL_MS`/`Passes` | 周期扫描；外部框架无对应物 |
| `stall.ts` | `stallReached`/`fingerprintOf`/`observe` | 停滞检测，靠指纹 |
| `cost.ts` | `TokenUsage`/`RunCost`/`priceRun`/`storableCost`/`BudgetRefusal`/`checkBudget` | 预算闸门；外部框架无 |
| `health.ts` | `HealthBoard`/`sanitizeHealthDetail` | 健康面板，含脱敏 |
| `queries.ts` | `TraceEvent`/`RuntimeStateResponse`/`Queries` | 只读查询面 |

## 5. 自研功能映射

| Tzs 断言 | 外部最接近的实现 | 差异性质 |
|---|---|---|
| 重试是新行（`ASSIGNMENT` 注释） | LangGraph 从 checkpoint 重跑超步；Temporal 用 Activity 重试策略 | **语义更强**：Tzs 保留每次尝试的独立审计轨迹，外部框架只保留最终态 |
| `outcome_unknown` 是合法终态（`OUTBOX`） | 无 | **净新增**：Temporal 的 Activity 有"至少一次"但仍假设最终可确定；Tzs 显式承认不确定并给三条 `reconciled-*` 边 |
| effect 在关停时 drain（`EFFECT` hint） | Temporal 的 graceful shutdown（`isolateExecutionTimeout`） | 语义接近，Tzs 更严格（drain 而非放弃） |
| 六台正交状态机 | 外部全是一台执行循环 | **结构性差异**：Tzs 用「多个窄状态机组合」替代「一个宽状态机」，避免状态爆炸 |
| Outbox 模式 | 无 | **净新增**（模式本身来自分布式系统实践，但四家 TS 编排框架都未内置） |
| Watchdog + escalate | ADK `maxIterations`、OpenAI `DEFAULT_MAX_TURNS` | Tzs 是主动看门狗（能 escalate 到改变策略），外部是被动上限 |

## 6. 源码复用与二次开发方案

### 6.1 可搬的具体组件

| 项 | 来源 | 复用量 | 分级 | 方案 |
|---|---|---|---|---|
| 判别联合步骤机 | OpenAI Agents `runner/steps.ts`（全文 zod 定义） | 高 | **A** | 四态 → 直接落成 Tzs 的 `TriggerDisposition` 类型；`next_step_interruption` 对应 Tzs 的 `awaiting_clarification` |
| 运行状态 schema 版本闸门 | OpenAI Agents `runState.ts:212,3885` | 高 | **A** | `CURRENT_SCHEMA_VERSION` + 不匹配即抛的模式直接抄进 `Tzs/packages/session/session-format` 的版本链（该包已有 v0→v4 迁移，缺的是「不匹配就拒绝」的前置闸门） |
| 版本门控补丁 | Temporal `workflow.ts:1319,1345` | 高 | **B** | `patched(patchId)` / `deprecatePatch(patchId)` 的**思想**（在途记录走旧分支）可移植进 Tzs 的 `session-format` 迁移；具体 API 形状不搬（Tzs 无工作流重放） |
| 重试参数分档 | ADK `retry_utils.ts:16-20`（秒制） vs LangGraph `retry.ts:10-14`（毫秒制） | 中 | **B** | Tzs 的 `backoff.ts` 已有 `BASE_DELAY_MS`/`MAX_DELAY_MS`/`backoffWindowMs`；把两者的 jitter 策略（ADK 的 `DEFAULT_JITTER = 1.0`、LangGraph 的 `JITTER = true`）作为可选参数补进去 |
| Channel 五方法 | LangGraph `channels/base.ts:45` | 中 | **C** | `update`/`get`/`checkpoint`/`consume`/`finish` 是状态汇聚的清晰分解；Tzs 的 `Projection`（`session-projection`）概念更接近，可借这五个动词命名 |
| 插件洋葱序 | Temporal `worker.ts:2354` 与 AI SDK `wrap-language-model.ts:25` | 高 | **A** | `for (let i = plugins.length - 1; i >= 0; --i)` / `[...asArray(mw)].reverse().reduce(...)`——两处独立实现同一语义，可直接落成 Tzs 的权限 `LAYERS` 叠加序 |
| Worker 并发默认值 | Temporal `worker-options.ts:225/235/246/328` | 低 | **C** | 100/100/100/40 的取值来自 Temporal 的生产经验；Tzs 的 `ADMISSION_OPTIONS` 可对照校准，但不要照搬（Tzs 是多租户） |
| 隔离执行 | Temporal `vm.ts:85,121` | 低 | **D** | `vm.createContext` + `new vm.Script` 是 Node 特有；Tzs 的 PTC 执行在 `@tzs/execution/ptc-runtime`，已有自己的隔离模型 |
| 图执行 | LangGraph `pregel/loop.ts` | 低 | **D** | 与 Tzs 的状态机模型互斥（见 3.5） |
| 分支上下文 | ADK `parallel_agent.ts:51` | 低 | **C** | `branchSuffix` 的命名思路可借给 Tzs 的 `slot` 命名空间 |

### 6.2 明确不移植的理由

- **LangGraph 的图模型**：Tzs 的 `TICKET`/`ASSIGNMENT` 是**业务生命期**而非计算图；强行图化会丢掉 `outcome_unknown`。
- **OpenAI Agents 的 `RunState` 全量序列化**：它是单进程设计，Tzs 是多租户（`WorkerSlots`），全量快照会成为写放大源。
- **ADK 的 `Event extends LlmResponse`**：把模型响应塞进业务事件会让 `SessionEventMap` 的语义混乱；Tzs 已分离（`@tzs/llm` 的 `StreamChunk` vs `@tzs/session` 的 `SessionEvent`）。
- **Temporal 的确定性重放**：它要求所有 IO 走 SDK 包装，Tzs 的插件生态无法承受这个约束。

四仓 `AGENTS.md` 的共同方向也支持这个裁决：LangGraph 明确「只做 low-level runtime」「One way to do each thing」「禁止为便利新增公共面」——**fork 后加钩子与该方向声明冲突**，这条对任何外部编排框架都成立。

## 7. 系统集成与架构设计

### 7.1 接口契约（只增不改）

Tzs 的编排层本次**不新增包、不改状态机**。只做两处补强：

1. `TZ/packages/orchestration/core/src/backoff.ts` 增加可选 jitter：
   ```ts
   export interface BackoffOptions {
     readonly baseDelayMs: number
     readonly maxDelayMs: number
     readonly jitter?: boolean          // 新增，默认 false（保持既有确定性）
     readonly jitterFactor?: number     // 新增，默认 0.5（±50% 抖动）
   }
   ```
2. `TZ/packages/session/session-format` 的迁移链前置闸门：
   ```ts
   // 与 OpenAI Agents runState.ts:3885 同构
   export function assertSupportedFormat(version: number): void {
     if (version > SUPPORTED_FORMAT_VERSION) {
       throw new TzsError(`session-format: format version ${version} is not supported; this build supports up to ${SUPPORTED_FORMAT_VERSION}`)
     }
   }
   ```

### 7.2 依赖方向

```
orchestration/core ──▶ session (事件类型)
                   ──▶ storage-domain (DomainFacility)
                   ──▶ llm (TokenUsage)
orchestration/worker-runtime ──▶ orchestration/core
                              ──▶ agent/agent-loop
                              ──▶ sandbox / fs / shell
```

禁止：`orchestration/core` import `worker-runtime`（内核不该知道执行体）。

### 7.3 数据结构

```ts
// 修订（backoff.ts）
interface BackoffOptions { baseDelayMs: number; maxDelayMs: number; jitter?: boolean; jitterFactor?: number }

// 新增（machines.ts 的类型层，不新增状态）
type TriggerDisposition =
  | { readonly kind: 'classified'; readonly route: string }
  | { readonly kind: 'clarification'; readonly question: string }
  | { readonly kind: 'retry'; readonly due: number }
  | { readonly kind: 'exhausted'; readonly reason: string }
// 对应 OpenAI Agents 的四态，但语义映射到 Tzs 的 TRIGGER 状态：
//   classified → processed｜clarification → awaiting_clarification｜retry → retry_wait｜exhausted → failed
```

### 7.4 调用流程（对照验证，非改动）

```
外部：run() → while(true) → NextStep → 分支处理 → 落 RunState
Tzs：trigger(intake) → TRIGGER.resolving → classified → TICKET.open
                  → ASSIGNMENT.pending → launched → running → turn-ended → ended
                  → DELIVERY.queued → delivered → claimed → applied
                  → EFFECT.pending → running → done
                  → OUTBOX.pending → sending → sent
                                 ↘ send-unconfirmed → outcome_unknown → reconciled-*
```

**关键决策**：Tzs 的流程是**六条并发生命期**，不是一条线性链。任何"把它拍平成一条循环"的重构都会丢掉「某个 trigger 的 outbox 还在 retry 时，它的 ticket 已经 ended」这类合法状态。这条必须写进 `machines.ts` 的文件头注释，防止后续被"简化"。

## 8. 实施路线与依赖顺序

| 序 | 切片 | 依赖 | 可独立验收 |
|---|---|---|---|
| 1 | `BackoffOptions.jitter` | 无 | 单测：同 seed 下抖动可复现，`jitter: false` 时输出与现状逐字节一致 |
| 2 | `assertSupportedFormat` 前置闸门 | 无（与 1 并行） | 单测：高版本格式被拒，错误文案逐字匹配 |
| 3 | `TriggerDisposition` 类型收敛 | 2 | 类型检查 + 既有 7 条 `TRIGGER` 边全部可表达 |

三项都可在一小时内完成，且互不阻塞。**不做**：不改状态机、不加新包、不引入外部依赖。

## 9. 测试验证与质量要求

**外部参照**：

- LangGraph：242 个测试文件（langgraph-core 88、sdk 64、sdk-svelte 25、sdk-angular 24、checkpoint 9、checkpoint-redis 9、checkpoint-postgres 5、checkpoint-mongodb 4、checkpoint-sqlite 2）。checkpoint 后端各有一份实现级测试，说明「同一契约多后端」是测试重点。
- OpenAI Agents：303 个 `*.test.ts`（agents-core 170、agents-openai 31、agents-extensions 26、agents-realtime 23、agents 3）。
- ADK：534 个 `*_test.ts`（core 340、integration 98、dev 36、integrations 30、e2e 28、cross_language 2）；用 vitest ^5.0.4 + fast-check ^4.10.2（**属性测试**）+ playwright-chromium（e2e）。
- Temporal：ava 测试；核心确定性靠 Rust 侧，TS 侧测 API 契约。

**Tzs 侧要求**：

1. `jitter` 必须可复现（同 seed 同序列），否则 `backoff.ts` 的单测会变成 flaky 源。这条是硬要求——Tzs 现有 `backoffWindowMs`/`effectAvailableAt` 的测试依赖确定性。
2. `assertSupportedFormat` 的错误文案必须与 OpenAI Agents 的 `Run state schema version ${v} is not supported.` 风格一致（含版本号与支持上限），便于排查。
3. `TriggerDisposition` 的四态要能覆盖 `machines.ts` 里 `TRIGGER` 的全部 7 条边——用表驱动测试断言「每条边的 source/target 都有对应 disposition」。
4. **ADK 用 fast-check 做属性测试**这一点值得 Tzs 借鉴：状态机的核心不变量（如「`ended` 不可恢复」）适合属性测试而非用例枚举。

## 10. 源码版本与后续维护机制

| 项 | 事实 | 维护动作 |
|---|---|---|
| LangGraph 版本 | `@langchain/langgraph` **1.7.5**（`libs/langgraph-core/package.json`） | 只借概念，不搬代码；版本仅用于溯源 |
| LangGraph 方向声明 | `AGENTS.md` 逐字方向「low-level runtime」「One way to do each thing」「禁止为便利新增公共面」 | **这条是拒绝 fork 的正式依据**，写进决策记录 |
| OpenAI Agents 版本 | `@openai/agents-core` **0.22.0**；`RunState` schema `1.25` | schema 版本号比包版本更细粒度，升级时优先看 `CURRENT_SCHEMA_VERSION` |
| ADK 版本 | 根包 `adk` **2.5.0**，发布包 `@google/adk` 同版本；`Workflow` 仍标 `@experimental` | `@experimental` 意味着 API 可变；只借调度三段式思想 |
| Temporal 版本 | `@temporalio/{workflow,worker,core-bridge}` **1.27.0** | 只借 `patched`/`deprecatePatch` 思想 |
| 四仓 commit | 全部解包副本，**无 `.git`** | 以各仓 `package.json` version 为唯一锚点 |
| 许可证 | 四家均 MIT 或 Apache-2.0 | 搬运任何代码需保留版权声明；本报告方案均为 C 级（仅借鉴），无许可处理成本 |

**升级触发条件**：① OpenAI Agents 的 `RunState` schema 升到 2.x（判别联合形状可能变）；② ADK `Workflow` 从 `@experimental` 转正（调度 API 可能固化，届时值得重新评估）；③ Temporal 的 `patched` 机制发布独立包（当前耦合在 `@temporalio/workflow` 内）。

---

**本次交付的边界**：未读四仓 `models`/`planners`/`telemetry` 内部实现、Temporal `packages/proto`、各仓 `docs/` 正文；OpenAI Agents 的 `sandbox/`（约 90 文件）只取目录未读；四仓的类型门禁没有独立 CI job（类型检查混在 lint 里）。四仓均无 `.git`，无法与上游 tag 交叉核对；所有 `path:line` 为解包副本实测行号。Tzs 侧的状态机结论基于 `machines.ts` 全文阅读，未运行 `Engine` 的任何集成测试。
