# 06 · Agent Runtime 设计

> 继承 SuperAgent Prototype 的执行模型（源码依据见 02 §2），在其上补齐 v2 规格已定义但未实现的 Watchdog/Lease 契约，并融合 SIG 已实现的 stall 检测算法。

## 1. 概念模型（保持少概念）

- **Agent**：一个可执行实体 = DSH `Agent` 抽象实例（`DSH/packages/core/agent/src/types.ts`），由 agent-loop 插件创建。两种角色：**主 Session（Router/Assessor）** 与 **Worker Session**（`worker-<ticketId>`）。
- **Ticket**：一件被授权的工作（Mandate 授权基线）；**Assignment**：Ticket 的一次执行尝试；**Trigger/Thread/Eval/Decision**：请求进入与裁决链。全部继承 SA 模型（`SA/src/core/model.ts`）。
- **Source**：请求来源插件（local/GitHub/Feishu/远程 connector），只经 SourceContext 窄接口写域。

## 2. Agent 创建 / 注册 / 调度

1. **创建**：`Sessions.ensure(role)` 按角色 model 创建 Session（`SA/src/app/sessions.ts`）；worker preset 限定工具面（5s shell→后台、无提问/无计划模式/无插件管理，`SA/cordis.patch.yml:24-124`）。
2. **注册**：agent-loop 发布到 agent/session 注册表（`DSH/packages/core/agent-loop/src/index.ts:1-6`）；编排层经 `ctx.agents.get(sessionId)` 取活体（`SA/src/executor/background.ts:173`）。
3. **调度**：Engine.decide(accept) 原子创建 Ticket+Mandate+Assignment+订阅+确认；launch 效果按 **WorkerSlots** 放行（maxWorkers，人类消息可超占 1 槽，唤醒优先于新启动，`SA/src/executor/dsh.ts:179-238`）。Passes 每 2s + 命令触发驱动 evaluateDue（`SA/src/app/passes.ts`）。
4. **公平性（v2 契约，待实现）**：规格 §8.4 Dispatcher 公平调度与 §7.7 Lease/领导——V1 用 WorkerSlots+Effects 顺序已够；多目标编排（§8.10 TicketDependency）列 V2。

## 3. 执行 / 中断 / 恢复 / 状态

- **执行**：worker 收 assignment 消息（标题+≤1500 字任务文本+源 Trigger 卡）；工具调用走 DSH 管线（guard→approval→executor）；长命令 >5s 转 jobs 后台，结束事件唤醒 worker（preset 注释，`SA/cordis.patch.yml:18-23`）。
- **长任务期间接收新命令**：人类消息 → delivery 效果 → `sessions.prompt(id, inputId, text, 'steer', live)` 注入运行中 turn（`SA/src/executor/dsh.ts:397`）；`inputsDelivered`（送达）与 `inputsRead`（进入模型历史）分离，取消/失败的 step 不算已读（`SA/src/core/engine.ts:181-191`）。
- **中断**：stopTicket 撤回 Mandate → 域内结束 → afterCommit 取消 turn + stopBackground（killJobs 先挂 wait 收尸、drainDescendants 定子树、cancel 保 inbox，`SA/src/executor/background.ts:122-176`）。
- **恢复（Host 重启/崩溃）**：`DshExecutor.resume()` 最旧 Ticket 优先报告 `assignmentInterrupted`；Engine 裁决：最新 report ∈ {waiting,ready,blocked,failed} 且其后无新 Input → 保留 Session 续投；否则带 recovery note 重启 Assignment（`SA/src/core/engine.ts:240-247`、`SA/src/executor/dsh.ts:579-588`）。
- **状态管理**：ticketStage 阶段表（`SA/src/core/stage.ts`）+ waitsForPerson/followupOwners/settled 谓词；Assignment 状态由事实方法推进（started/turnEnded/report/deliveryFailed），**禁止适配器直接改状态**。
- **失败重试**：瞬时 provider/网络错误 launch 退避 3 次；失败 turn 15/30/60s 续跑消息；blocked/failed 后自动 Input 扣留直到人类消息（waitsForPerson）。

## 4. Agent 间通信

| 通道 | 方向 | 机制 | 源码依据 |
|---|---|---|---|
| Input/steer | 主→worker | delivery 效果 + inbox | `SA/src/executor/dsh.ts:397` |
| report/question | worker→主 | relay 效果（保序、并发 1） | Effects 表；`SA/src/app/notices.ts` |
| notice | 域事件→主 | notice 效果（不唤醒） | 同上 |
| handback/note/followForContext | 双向 | Engine 命令 | `SA/src/core/engine.ts:206-228` |
| 子代理 | worker→子树 | DSH subagent（spawn/fork），waitForTreeWork/drainDescendants | `SA/src/executor/background.ts:30-33` |
| 域事件 | Engine→观察者 | DomainEvents 13 种 | `SA/src/core/ports.ts:86-102` |

**原则**：跨 Agent 通信一律经编排层（可审计），禁止 worker 直接给其他 Session 发消息（worker preset 已裁剪该工具面）。

## 5. Watchdog 设计（新实现：SIG 算法 + SA2 契约）

**事实基线**：SA 原型无 Watchdog；SA2 仅存错误码（`SA2/src/core/coordinator.ts:46`）；SIG StallWatchdog 已实现但仅 macOS/Linux。

### 5.1 检测层（借鉴 SIG，适配 Windows）

- 进程树累计 CPU 双采样（间隔 2.5s），静默阈值 8min 起测；成员身份 pid+startTime，集合变化/不可读→视为热（`SIG/apps/connector/src/watchdog.ts:247-291`）。
- Windows 采样路径新写：`GetProcessTimes`（native addon，DSH 已有 native/system 基建）或 PowerShell `(Get-Process).TotalProcessorTime` 降级；**不可读样本永不作为 stall 证据**（继承 SIG 原则）。
- 两振语义保留：strike1 原地重启（续跑 note），strike2 判 error:stall——但在新架构中**破坏性动作必须经编排层**（见 5.2），检测器只产 Finding。

### 5.2 契约层（按 SA2 规格 §7.12/§8.8 实现）

- `WatchdogFinding`（kind: no_heartbeat/no_progress/repeated_error/repeated_tool/budget_exceeded/scope_deviation/orphaned_tree/restart_inconsistent；status 七态；fingerprint+occurrenceCount）。
- `WatchdogHeartbeat`：只证明监督器活性；离线仅 degraded。
- `InterventionRequest`（action: request_status/pause/interrupt/requeue/quarantine；expectedLeaseEpoch+expiresAt）：**Router 在控制事务中复核**身份/lease/冷却/用户活动后执行；每 Finding 最多 2 次破坏性请求，仍失败 quarantine。
- no_progress 用业务证据滑窗（计划步骤/artifact/测试/commit/PR）；repeated_tool 用工具名+规范参数+cwd+输入哈希+错误码指纹；默认 5 次重复→Finding+request_status→宽限后 pause→再一窗口 interrupt；用户活跃期只观察。
- 观察源：Ticket/Assignment/ProgressEvent/Session 树/jobs/工具签名/预算快照（只读）；`activity:'running'` 仅表示 live 不是 busy（规格 §8.8 明示）。

### 5.3 与既有监督的关系

HealthBoard（健康条目单写者）、Passes、Effects 退避、BACKGROUND_LIMIT_MS 保留为**第一层自愈**；Watchdog 是**第二层业务监督**，两者不重叠：前者管"组件坏没坏"，后者管"工作有没有进展"。

## 6. 并发与资源管理

- WorkerSlots（编排级）+ effects 每 kind 并发限 + Passes 单飞 + jobs 进程级并发（DSH jobs-local）+ 子代理树 drain 时限 10s（`SA/src/executor/background.ts:35-39`）。
- 预算：token-meter 计量 + CF M2 预算规划（上下文侧）+ SA2 Budget 契约（任务侧，V2）；硬预算由 Router 独立执行，不依赖 Watchdog 越权（规格 §8.8）。
- 后台任务策略：UI 关闭时 Host 按"活跃 Assignment 存在→驻留"裁决；Assignment 结束即 stopBackground，杜绝孤儿进程树（orphaned_tree 由 Watchdog 兜底）。