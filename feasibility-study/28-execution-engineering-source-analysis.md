# 28. Execution Engineering 源码级通读报告

> 研究对象：`Execution-Engineering\cline-main` 与 `Execution-Engineering\software-agent-sdk-main`。
>
> 证据口径：实际读取 AgentRuntime、OpenHands Agent、LocalConversation、ConversationService 等核心源码及任务模块；本次为核心调用链通读，不是全仓逐文件审计。未运行构建或测试。

## 1. 结论先行

1. Cline 与 OpenHands 都有真实的 Agent 执行实现，不是演示仓库。两者均覆盖模型调用、工具执行、事件、取消/暂停、审批及上下文压力处理，但架构目标不同。
2. Cline 的 `AgentRuntime` 是一个体量很大的 TypeScript 状态机，错误归因、Provider 重试、上下文溢出恢复、max-token 恢复与工具审批尤其值得作为 Tzs 的测试参照。
3. OpenHands 将 `Agent.step` 与 `LocalConversation.run` 分层，外加 Agent Server 的会话服务，形成了从单步执行到持久会话、插件/MCP 和服务端生命周期的完整链路。
4. **不建议用任一项目替换 Tzs 已统一的 ReactLoopAgent。** 推荐把 Cline 作为外部 CLI Subagent Provider 候选，把 OpenHands 作为独立 Python 执行后端候选；主循环仍由 Tzs 裁决。
5. 两者源码许可分别为 Apache-2.0 与 MIT，但许可允许复制不等于架构可以直接拼接；持久事务、Effect 幂等与单写者约束仍需 Tzs 自己保证。

## 2. 工程形态

| 项目 | 已核实工程信息 | 核心源码 | 适合角色 |
|---|---|---|---|
| Cline | Bun workspace；根配置指定 Bun `1.4.2`、Node `>=22`；含 agents/core/llms/sdk 及 CLI、VSCode 等应用 | `sdk/packages/agents/src/agent-runtime.ts`、core tasks、VSCode Controller/gRPC | TS 执行语义参考、外部 Cline Provider |
| OpenHands software-agent-sdk | uv Python workspace；含 `openhands-sdk`、`openhands-tools`、`openhands-workspace`、`openhands-agent-server` | `Agent`、`LocalConversation`、`ConversationService` | Python 执行服务、状态机与确认机制参考 |

两套工程都很大。本报告不把“文件数量多”视为可复用性，而以真实调用路径和边界成本判断。

## 3. Cline AgentRuntime 调用链

### 3.1 入口与运行态

`sdk/packages/agents/src/agent-runtime.ts:543` 定义 `AgentRuntime`。其内部状态包含 agentId、runId、status、iteration、messages、pendingToolCalls、usage、lastError、错误类别和重试标记等。

公开入口包括：

- `run(input)` 与 `continue(input)` 都进入 `execute`；
- `abort(reason)` 通过 AbortController 中断当前运行；
- `notifyPendingUserMessage()` 只中断当前模型请求，让正在运行的工具正常结束；
- `restore(messages)`、`snapshot()` 提供消息恢复和运行快照；
- `subscribe(listener)` 提供事件订阅；
- `createAgentRuntime`/`createAgent` 是工厂入口。

`execute` 在 `:801` 开始：拒绝同一 Runtime 的并发 running，创建 runId，重置错误和恢复计数，执行 beforeRun，追加输入，注入完成工具提醒与 hook 上下文，然后进入有 `maxIterations` 上限的循环。

### 3.2 一轮执行的真实路径

```text
ensureInitialized
  → callBeforeRunHooks / run-started
  → 写入输入与 hook context
  → while iteration < maxIterations
      → throwIfAborted / turn-started
      → generateAssistantMessageWithProviderRetry
          → overflow recovery
          → max-tokens truncated turn recovery
          → model request preparation / streaming
      → 记录 Assistant Message 与 usage
      → executeToolCalls
          → prepareToolExecution
          → requestToolApproval
          → executePreparedTool
      → 根据完成工具、最终回答、停止条件结束或进入下一轮
  → finishRun / afterRun / 事件与错误归因
```

`getRequiredCompletionToolNames` 会筛选 `lifecycle.completesRun === true` 的工具，并生成提醒；这意味着“完成”可以是显式工具事件，而不仅是模型输出一段貌似结束的文本。

### 3.3 值得移植为 Tzs 契约的细节

- **每轮清空错误分类现场**：`execute` 注释和 `resetLastError` 防止上一轮错误污染本轮重试决策。
- **区分中断层级**：模型 steer 中断与整个 run abort 不是同一操作，运行中工具不能被误当成已回滚。
- **限制恢复次数**：overflow 与 max-tokens 恢复均有计数/尝试标记，避免模型失败导致无限恢复。
- **Provider 重试可取消**：`abortableDelay` 表明退避等待也应受取消控制。
- **工具执行可串行配置**：构造时 `toolExecution` 默认 `sequential`，但并行策略必须由 Tzs 依赖图与 Effect 安全规则决定，不能仅因 SDK 支持就打开。
- **事件携带快照**：适合形成 UI 和审计的一致视图，但快照不自动等价于跨进程事务日志。

### 3.4 任务持久化与审批

`core/src/tasks/agenda-task-manager.ts:262` 的 `AgendaTaskManager` 与 `tasks/store/sqlite-task-store.ts` 构成任务管理/持久化路径；代码出现 `pending_approval`、`approved`、`failed` 等状态以及 stale approval 拒绝。它证明 Cline 不只是内存 ReAct 循环。

但 Tzs 不能直接继承其表和状态：需要逐项映射 Task/Run/Approval/Effect，验证提交点、恢复点与重复执行语义，避免形成第二套事务真源。

## 4. OpenHands：Agent、Conversation 与 Server 三层

### 4.1 Agent.step 是单步，不是整个循环

`openhands-sdk/openhands/sdk/agent/agent.py:525` 定义 `Agent`；`step` 在 `:846` 建立 LLM 调用上下文和 StreamContext 后进入 `_step`。

`_step` 的实际顺序包括：

1. 先取当前 active branch 的 unmatched actions；若存在待确认动作，先执行并返回；
2. 检查被 UserPromptSubmit hook 阻止的用户消息，必要时转为 FINISHED；
3. 解析模型运行时元数据，通过 `prepare_llm_messages` 准备消息或产生 Condensation；
4. 处理非视觉模型的图片输入，必要时降级或结束；
5. 调用 `llm.generate`，处理函数调用校验、内容策略等异常；
6. 后续路径执行动作、确认策略、安全风险与工具错误处理。

`_requires_user_confirmation`、`_set_confirmation_status`、`_execute_action_event`、`_emit_tool_error` 都是实际方法，不是规格占位。

### 4.2 LocalConversation.run 驱动生命周期

`conversation/impl/local_conversation.py:251` 定义 `LocalConversation`。`_run` 在 `:2670`：

```text
ensure agent ready（含插件与初始化）
  → 等待 late MCP tools
  → 创建 CancellationToken
  → 状态锁内从 IDLE/PAUSED/ERROR/STUCK 转 RUNNING
  → while True
      → 状态锁内检查 PAUSED/STUCK/FINISHED
      → FINISHED 时运行 stop hook；hook 可拒绝停止并回到 RUNNING
      → stuck 检测与 nudge
      → WAITING_FOR_CONFIRMATION 经确认后回 RUNNING
      → 标记 step 持锁，调用 agent.step
      → 处理暂停、异常、迭代上限和终止
```

这里有两个可借鉴的并发细节：

- 状态检查在锁内完成，避免 pause 与 step 的竞争；
- `_step_holds_state_lock` 让工具线程中的状态修改避免重复获取同一把锁而死锁。

但这不意味着可以把整段 I/O 都放进全局锁。Tzs 应明确锁只保护状态裁决，模型/工具 I/O 使用取消令牌和提交点，提交时重新验证 runVersion。

### 4.3 Agent Server 不是必要依赖，但服务边界完整

`openhands-agent-server/openhands/agent_server/conversation_service.py:596` 定义 `ConversationService`，有 start、pause、resume、delete、child conversation 等实现；事件订阅、自动标题和 webhook subscriber 也有对应类。

若 Tzs 接入它，推荐只通过版本化服务契约连接：

```text
Tzs Engine / Run
  → OpenHandsProvider.start / send / pause / resume / cancel
  → 外部 conversationId + event cursor
  → 标准化 AgentEvent
  → Tzs Store 持久化外部队游标和裁决结果
```

不得把远端 FINISHED 直接当本地事务已提交；只有收到完整事件并提交本地 Effect 后，Run 才能进入对应状态。

## 5. 与 Tzs 唯一执行模型的冲突检查

| 外部能力 | 可复用内容 | 必须保留的 Tzs 裁决 |
|---|---|---|
| 模型流式调用 | 错误分类、finish reason、usage 标准化 | 重试预算、取消、审计与 purpose |
| 工具调用 | 参数验证、审批交互、错误格式化 | 权限、Effect 分类、幂等键、事务提交 |
| 上下文溢出 | 压缩触发与有限恢复 | ContextForge 策略、快照校验与可回放 |
| 会话生命周期 | pause/resume/stuck/stop hook | Run 状态机、非法迁移与恢复裁决 |
| 子 Agent | 独立 CLI/Python Provider | Assignment、预算、父子取消、事件游标 |
| 任务存储 | SQLite 方案与测试夹具 | 单写者 Store、迁移与并发控制 |

## 6. 许可证与供应链

- `cline-main/LICENSE` 为 Apache-2.0；复制或修改源码须保留许可、版权与适用的 NOTICE/变更记录，并重新核查实际 vendor 文件的依赖许可。
- `software-agent-sdk-main/LICENSE` 为 MIT，版权为 OpenHands contributors；保留许可和版权声明。
- 两者都包含大量第三方集成，根许可证不自动覆盖所有外部模型、工具、样例或 vendor 内容；实际引入包时再做依赖级 SBOM。
- 本轮未验证其全部测试、平台安装包或外部服务可用性。

## 7. 建议的最小接入顺序

1. 先抽取统一 `SubagentProvider` 与 `AgentEvent` 契约，不引入外部状态表；
2. 用 Cline AgentRuntime 的公开行为编写本地 golden cases：取消、审批、重试、溢出、重复工具结果；
3. 选择一个 Cline CLI 版本做外部进程 PoC，只验证 stdout 事件、退出码和进程回收；
4. 若确需 OpenHands，再以独立服务接入，使用 conversationId 和事件游标做断点续传；
5. 完成故障注入后才讨论 vendor 任何执行模块。

## 8. 验收用例

本轮没有运行测试。Tzs 侧至少应验证：

- 同一 Run 重入时拒绝并发执行，或按明确的 resume 语义恢复；
- 模型重试退避期间 abort 能立即结束，不留下延迟写入；
- 工具正在执行时收到 pause/cancel，不伪报回滚，结果按提交点裁决；
- 审批过期、重复审批、审批后崩溃均不会重复执行有副作用工具；
- stop hook 拒绝停止时产生新事件并继续，而不是遗留 FINISHED/RUNNING 双状态；
- 外部 Provider 超时、进程崩溃、事件重复和乱序时，本地游标可恢复；
- 上下文溢出最多按预算恢复，恢复失败进入可诊断终态；
- 父 Assignment 取消后子进程/子会话均被回收。

## 9. 最终判断

两个项目都“能用源码研究执行工程”，但不应因此产生两个 Tzs 主循环。**Cline 更适合提供 TS 侧错误恢复和工具审批的精细测试语义；OpenHands 更适合提供会话状态机、锁边界和独立服务接入参照。** Tzs 真正需要复用的是可验证契约，而不是把它们的大型运行时整体嵌入。
