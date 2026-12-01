# 31. Orchestration Engineering 源码级通读报告

> 研究对象：`Orchestration-Engineering` 下的 Google ADK JS、LangGraph JS、OpenAI Agents JS 与 Temporal TypeScript SDK。
>
> 证据口径：实际读取 Runner、Pregel/PregelLoop、OpenAI Runner/RunState、Temporal Workflow/Activator 等核心源码。四者不是同类替代品；本次不声称全仓逐行读完，未运行构建或测试。

## 1. 结论先行

1. ADK JS 是事件驱动的 Agent/Workflow Runner；OpenAI Agents JS 是带 handoff、guardrail、session 和审批恢复的 Agent Loop；LangGraph 是基于 channel/checkpoint 的图执行器；Temporal 是确定性、可重放的持久工作流 SDK。
2. 四者都有真实核心实现，但“都有 run”不意味着可以互换。将它们并列嵌入 Tzs 会制造多个状态写者、多个重试策略和多套父子取消语义。
3. Tzs 已确定由 Cordis + 单写者 Engine/Store + ReactLoopAgent 裁决。建议保留该基线：ADK/OpenAI/LangGraph 只提供适配器或测试语义，Temporal 仅在确需长事务工作流时作为独立后端。
4. 优先级上，Tzs 最值得吸收的是：ADK 的插件事件生命周期、OpenAI 的审批/恢复 checkpoint、LangGraph 的持久化顺序与 superstep 测试、Temporal 的副作用确定性和重放约束。
5. 根许可已核实：ADK Apache-2.0，LangGraph/OpenAI Agents/Temporal 为 MIT。宽松许可不代表其全部外部依赖、云端服务或样例具有同样部署成本。

## 2. 四种执行模型对照

| 项目 | 核心单位 | 主执行机制 | 状态与恢复 | 对 Tzs 的角色 |
|---|---|---|---|---|
| ADK JS `2.5.0` | Agent、Workflow、Event、InvocationContext | async generator 事件流 + PluginManager | SessionService appendEvent、resumability 配置 | 插件生命周期与事件协议参考 |
| OpenAI Agents JS | Agent、RunState、RunItem、Handoff | turn loop、tool call、final output/handoff | RunState、session persistence、approval interruption | 状态恢复与 guardrail 测试参考 |
| LangGraph JS | Node、Channel、Task、Checkpoint | Pregel superstep + PregelRunner | Checkpointer、pending writes、interrupt/resume | 图恢复与写入顺序参考 |
| Temporal TS SDK | Workflow、Activity、Signal/Update、Activation | 确定性 Workflow + 外部 Activity | 历史重放、timer、child workflow、continue-as-new | 可选长工作流后端，不作交互主循环 |

## 3. ADK JS：插件和事件生命周期

### 3.1 Runner 真实路径

`core/src/runner/runner.ts:186` 定义 `Runner`，`:300` 的 `runAsync` 建立调用上下文、处理用户消息和 Session，然后进入 `runAsyncWithPlugins`。

`runAsyncWithPlugins` 在 `:475` 的顺序为：

```text
beforeRun callback（可产生 early-exit event）
  → 检查 abortSignal
  → runRoot：BaseAgent.runAsync 或 Workflow invocation
  → 对每个事件先 processAndAppendEvent，再 yield
  → abort 时合成并封存 abort events
  → afterRun / onRunError 生命周期收尾
```

`processAndAppendEvent` 在持久化前运行 onEvent 插件，使流给调用方的事件与 Session 中保存的事件一致。`runWithPluginLifecycle` 还处理 consumer 提前关闭 iterator、异常和取消，避免 afterRun 被静默跳过。

### 3.2 可借鉴与不可照搬

可借鉴：

- beforeRun 可早退，但早退也生成标准事件并持久化；
- onEvent 的修改在 appendEvent 前完成；
- onRunError 的二次异常不能覆盖原始错误；
- iterator 提前关闭和 abort 都需要终态封存；
- Agent 和裸 Workflow 尽量共享事件、取消和持久化外壳。

不可照搬：Tzs 的 Cordis 插件不能直接获得无约束改写状态的能力。插件输出必须经过 Command/Event 校验，由 Engine 决定是否提交；`appendEvent` 不等于 Effect 已完成。

## 4. OpenAI Agents JS：turn、handoff 与可恢复审批

### 4.1 Runner 的正式循环定义

`packages/agents-core/src/run.ts:629` 定义 `Runner`，`:693-706` 明确其循环：调用 Agent；产生符合 outputType 的最终输出则终止；有 handoff 则切换 Agent 再运行；否则执行工具并进入下一轮。`maxTurns` 与 guardrail tripwire 有专门异常。

构造参数覆盖 modelProvider、input/output guardrails、tracing、tool execution、tool-not-found behavior、session input callback、callModelInputFilter 等。其能力远超一个简单 while 循环。

### 4.2 RunState 与提交边界

`runState.ts` 是独立的大型实现，`run.ts` 主循环围绕 currentTurn、currentTurnInProgress、persisted item count、deferred session item indexes、pending session history transaction、approval interruption 和 model responses 维护状态。

`:1448-1488` 的非流式结果持久化会检查 deferred interrupted items、未持久化条目和 model response 是否推进，并构造 compaction 选项；这说明“把最终答案存进 session”并不是一次无条件覆盖，而要考虑中断恢复和已提交前缀。

适合 Tzs 的契约：

- Approval 是 RunState 的可序列化中断，不是 UI 弹窗局部状态；
- 恢复后需要区分已持久化输入、已批准工具和待写最终结果；
- 当前 turn 的写入计数必须单调，重复恢复不能重复追加；
- handoff 应映射为 Assignment/Agent 切换事件，并保留父 Run 与预算；
- guardrail 只产生拒绝/拦截事件，不能绕过 Store 直接改最终输出。

不建议把 256KB 级 RunState 整体 vendor 进 Tzs；应先定义更小的 Tzs RunSnapshot 与迁移版本。

## 5. LangGraph JS：PregelLoop 的持久化顺序

### 5.1 图执行入口

`libs/langgraph-core/src/pregel/index.ts:461` 定义 `Pregel`；流式路径在 `:2664` 后创建 `PregelLoop` 和 `PregelRunner`，由后台 loop 产生事件，再按 stream mode 向调用方输出。`invoke` 是 stream 之上的结果收集入口。

### 5.2 `tick` 的 superstep 语义

`pregel/loop.ts:1194` 的 `tick` 要求状态为 pending。已完成一个 superstep 时：

1. 汇总任务 writes，通过 `_applyWrites` 更新 channels；
2. 处理 resume 时未重放的 writes 与 delta channel 快照；
3. 生成 values output；
4. 清理 pending writes；
5. **先 `_putCheckpoint`，sync durability 下再等待 checkpointer promises**；
6. 然后发出携带 checkpoint 元数据的 values；
7. 检查 interruptAfter，准备下一批 tasks；
8. 无任务则 done，超步数则 out_of_steps。

该顺序很值得 Tzs 采用：**先持久化可恢复点，再向 UI 宣告一个状态已生效。** 但 Tzs 还应把 Effect 的“已执行/已提交”与 UI event 分开，避免 checkpoint 存在就误判外部副作用已完成。

### 5.3 为什么不能直接替换 Engine

LangGraph 的 node/task/channel 是图状态模型；Tzs 的 Task/Run/Assignment/Approval/Effect 是业务与安全模型。直接嵌套会形成两套重试、interrupt 和恢复规则。建议只将 LangGraph 作为某些声明式工作流的适配器，输出仍转为 Tzs Command，且一个 Run 只能有一个提交者。

## 6. Temporal TypeScript SDK：确定性工作流，不是 Agent SDK

`packages/workflow/package.json` 对应 `@temporalio/workflow` `1.27.0`。`src/workflow.ts` 实现 sleep、scheduleActivity、proxyActivities、startChild/executeChild、continueAsNew、condition、signal/update 等；这些 API 要求在 Workflow Execution context 中运行。

`src/internals.ts:188` 的 `Activator` 管理 timer、activity、child workflow、signal 等 completion，以及 buffered updates/signals、确定性随机数、replay 标记和 workflow task error。`workflow.ts` 的 sleep、condition、continueAsNew、uuid4 都通过 Activator 进入受控运行时。

对 Tzs 的启示：

- 非确定性 I/O 应放在 Activity/Effect，不放进可重放裁决函数；
- ID、时间、随机数必须由受控上下文提供；
- Signal/Update 需要注册、缓存和顺序语义；
- 长任务可用 continue-as-new 控制历史规模；
- 重放不是重新执行外部副作用。

但 Temporal 需要 Worker/Server 等基础设施，且 Workflow 隔离与确定性要求会限制任意 LLM SDK、文件和网络调用。它不适合 Tzs 的本地交互 Agent 主循环，也不应仅为了“持久化”引入。

## 7. 统一编排契约

```ts
interface OrchestrationAdapter {
  start(command: StartAssignment, signal: AbortSignal): Promise<AdapterHandle>;
  events(handle: AdapterHandle): AsyncIterable<TzsAgentEvent>;
  pause?(handle: AdapterHandle): Promise<void>;
  resume?(handle: AdapterHandle, snapshot: TzsRunSnapshot): Promise<void>;
  cancel(handle: AdapterHandle, reason: string): Promise<void>;
}
```

约束：

- Adapter 只发事件，不写 Tzs Store；
- 每个外部事件带 provider、externalRunId、cursor、schemaVersion；
- Tzs 以 `(provider, externalRunId, cursor)` 去重；
- 外部完成事件先持久化，再驱动本地 Run 迁移；
- 外部状态与本地冲突时进入 reconciliation，不自动选择“最新时间”覆盖；
- 父子取消、预算和最大 turn 均由 Tzs 再次执行，不能信任外部默认值。

## 8. 复用决策表

| 需求 | 首选来源 | 决策 |
|---|---|---|
| Cordis 插件调用生命周期 | ADK Runner | 借鉴 before/on/after/error 与 iterator 关闭语义 |
| 审批后恢复、session 写入去重 | OpenAI RunState | 抽取最小契约与 golden cases |
| 可恢复图、checkpoint 顺序 | LangGraph PregelLoop | 借鉴持久化顺序；默认不引入图引擎 |
| 长周期可靠工作流 | Temporal | 仅在有明确业务需求时独立部署 |
| 多 Agent handoff | OpenAI/ADK | 统一映射 Assignment，不允许多个内核互调 |
| 替换 ReactLoopAgent | 四者均不采用 | 避免破坏 Tzs 单写者和 Effect 模型 |

## 9. 验收用例

本轮未执行测试。Tzs 适配层至少验证：

- beforeRun 早退、onEvent 修改、afterRun 异常和 iterator 提前关闭均有确定终态；
- handoff 不丢失 trace、预算、权限与父 Assignment；
- approval 中断后进程重启，工具不重复执行；
- checkpoint 写入失败时 UI 不收到“已提交”状态；
- 重复/乱序外部事件按游标拒绝或缓存，不造成重复迁移；
- pause/cancel 与工具完成竞争时，Effect 只提交一次；
- Temporal 若接入，重放不产生第二次网络、文件或付费 API 副作用；
- 任一外部 SDK 不可用时，本地 ReactLoopAgent 仍能独立运行。

## 10. 最终判断

本目录最大的价值是帮助 Tzs 把“编排”拆成**事件生命周期、可恢复状态、图任务调度、确定性副作用**四个问题。不要用四个框架同时回答这四个问题。保留一个小而可验证的 Tzs 内核，再通过 Adapter 选择外部能力，比 vendor 任一整套 Runner 更符合当前架构。
