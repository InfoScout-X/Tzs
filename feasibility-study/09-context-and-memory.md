# 09 · 上下文工程与记忆系统设计

> 原则：**Context ≠ Memory**。Context 回答"这一次模型调用带什么"；Memory 回答"跨会话沉淀什么、何时取回"。两者都是插件，经事件与存储域通信，不共享写路径。

## 1. 职责边界

| | Context 工程（context-forge 插件族） | 记忆系统（ame-memory 插件） |
|---|---|---|
| 时间尺度 | 单次构建（pre-step） | 跨会话（任务后/后台） |
| 输入 | 会话历史、记忆检索结果、文档片段、工具结果 | Episode 引用（sessionId+seq 区间）、任务结论 |
| 输出 | 本次 prompt 的候选选择账本 + 预算分配 + 排序结果 | 版本化记忆条目（证据/冲突/失效标记） |
| 写存储 | 账本（storageDomain: context-ledger） | 记忆库（storageDomain: ame） |
| 对模型面 | 经 systemPrompt.section()/context() 与压缩栈 | 仅经 S6 注入通道（runtime context），不改 AGENTS.md |
| 蓝图 | CF V2 M1/M2/M3/M5/M7 | AME V1 S1–S9 |

**裁决：CF M4（结构化记忆存储）并入 AME**，作为 AME 记忆 schema 的实体-属性-值类型，避免双写（03 §3）。

## 2. Context 工程（按 CF V2 规格实现为插件）

挂载点（全部为 DSH 既有契约，源码核实存在）：

- `agent/pre-step`（构建前拦截）、`session/event`（事件流）、`ctx.tokenMeter.measure()`、`ctx.sessionProjections`、`compaction/summary` 事件、`ctx.compaction`、`ctx.storageDomain`、`ctx.sessionQuery`。
- **M1 Selection Ledger**：每次构建记录候选全集、逐项评分、淘汰理由、最终选择 → 可回放账本。
- **M2 Budget Planner**：总输入预算内按类别 min/max 分配，类别间不互相无限抢占。
- **M3 Ranker**：异质候选（消息/记忆/文档/工具结果）归一到可比空间，可解释线性模型排序（纯函数，易测试）。
- **M5 Snapshot Validator**：压缩快照 schema 校验，缺关键字段拒绝落地。
- **M7 Token Calibration**：chars/4 启发式在 CJK/JSON Schema 的偏差台账与校正系数（对中文用户价值高）。
- M6 Evaluation：黄金数据集 + 策略改动前后对比报告（与 AME S8 共用评测基建，不重复建）。

**禁止事项继承**（CF §1.3，与 DSH 源码一致）：不新增 SessionEventMap 事件、不调 appendPluginRecord、不监听 system-prompt/assemble 增删内容（用 section()/inject()）、不复制存储对象原地改（Domain 返回存储对象本身）。

## 3. 记忆系统（按 AME V1 规格实现为插件）

- **S1 Episode 引用**：`sessionId + seq 区间 + 摘录`，不复制正文（正文留在会话日志，单一事实源）。
- **S2 候选抽取**：LLM 从 Episode 抽取符合 schema 的候选，附证据 ID；LLM 只产候选与计划，**不直接改库**。
- **S3 受控写入**：一切变更经 Operation（版本/来源/关系/审计），可回滚。
- **S4 冲突治理**：CONFLICTED 显式标记，不静默覆盖。
- **S5 检索**：中文 ≥3 字 FTS5 trigram、≤2 字 LIKE；Scope 硬过滤在 SQL 层（复用 session-query 的 FTS5 基建模式，`DSH/packages/session/session-query-sqlite/`）。
- **S6 注入**：`ctx.systemPrompt.context()`，带预算与去重，可关闭；预算由 CF M2 统一规划（记忆是候选类别之一）。
- **S7 后台整理**：**复用编排层 Effects 队列**（新增 kind: memory-consolidate），租约+重试+恢复语义由 Effects 承担，不另建队列（03 §3 裁决；AME 规格的"自建队列"在新架构中无必要）。
- **S8 评测**：Baseline/Memory 对照，指标证明重复错误率下降。
- **S9 管理面**：只读 REST + 4 个模型工具（排查/人工纠错），面板走 client slot。
- 不做：向量/embedding、物理删除（永远 Archive）、跨机同步、自动改 AGENTS.md。

## 4. 通信机制（明确契约）

```mermaid
flowchart LR
  sess[session 事件流] --> cf[context-forge]
  ame[ame-memory] -- "memory/candidates-updated 事件" --> cf
  cf -- "检索请求（服务调用，带 scope+budget）" --> ame
  ame -- "候选记忆条目（含证据/版本）" --> cf
  cf -- "选择账本落库" --> ledger[(context-ledger 域)]
  ame -- "Operation 落库" --> amedb[(ame 域)]
  cf -- "section()/context() 注入" --> sp[system-prompt]
  worker[任务结束事实 turnEnded/report] --> ame
```

- Context→Memory：**同步服务调用**（检索，带预算上限），不反向写。
- Memory→Context：**事件通知**（候选更新）+ 检索结果；记忆条目作为 M3 排序候选参与竞争。
- 编排→Memory：任务结束事实（report ready/failed）触发 Episode 捕获；**失败也是记忆来源**（AME 目标句）。
- 双方都不直接写会话日志；都不新增会话事件类型。

## 5. 与 DSH 既有能力的分工（不重复造）

压缩算法（compaction-basic）、token 计量本体（token-meter）、投影框架、FTS 基建、spill、skills、权限——全部用 DSH 本体；context-forge/ame-memory 只做本体缺口（CF G1–G7 / AME S1–S9）。此分工在 CF/AME 规格中已逐条对照本体源码验证（02 §5/§6）。