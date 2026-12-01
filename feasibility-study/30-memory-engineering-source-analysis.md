# 30. Memory Engineering 源码级通读报告

> 研究对象：`Memory-Engineering\letta-code-main`、`mem0-main` 与 `AME-V1-规格说明书.md`。
>
> 证据口径：实际阅读 mem0 Python/TypeScript 记忆主链、Letta Code 的 MemFS/Git 同步源码以及 AME 规格；本次是核心模块通读和关键异常路径抽查，不是全仓逐行审计。未运行构建或测试。

## 1. 结论先行

1. mem0 同时包含 Python 本地实现、TypeScript 本地实现、云端 Client、Server、集成与评估代码。其核心不是单纯向量 CRUD，而是“会话上下文 → 检索已有记忆 → LLM 提取 → 去重 → 持久化 → 历史/实体链接”。
2. Letta Code 是面向有状态 Letta Agent 的完整 CLI 工程；与 Tzs 最相关的不是再引入一个 CLI，而是其**按 Agent 隔离的记忆文件系统、Git 版本化、冲突检测、重试与 turn 后同步**。
3. AME 规格仍只有规格证据，不应描述为已实现。它的增量是受控 Operation、不可变版本、证据 ID、冲突保留、Archive 优先、Scope 硬过滤和行为评测。
4. Tzs 应保留 **Memory 为长期事实真源、Context 为一次性装配结果**的分域。mem0 可作为语义召回实现候选，但不能覆盖 AME 的版本、证据、权限与冲突规则。
5. 三个根工程/项目的许可证均已核实：Letta Code 与 mem0 为 Apache-2.0；AME 随目录提供的是规格文档，不能仅因同目录源码宽松许可就推定文档或全部衍生资料的授权。

## 2. 资产与职责

| 资产 | 源码证实的能力 | 不应误判为 |
|---|---|---|
| Letta Code `0.34.72` | 状态化 Agent CLI、权限、providers、sandbox、skills、MemFS、memory-git 与恢复 | 可直接嵌入 Tzs 的轻量 Memory 类 |
| mem0 `2.2.1` | Python/TS Memory、向量库、LLM/embedding adapters、history、graph/entity、client 与评估 | 单进程事务型事实数据库 |
| AME V1 规格 | Cordis 插件、SQLite、Operation、Memory/Episode/Evidence、检索与后台任务设计 | 已完成并验收的产品 |

## 3. mem0 Python：实际写入链

### 3.1 公共入口

`mem0/memory/main.py:487` 定义同步 `Memory`，`:2195` 定义 `AsyncMemory`。两者均有 add、get、get_all、search、update、delete、delete_all、history、reset 等路径。

`pyproject.toml` 要求 Python `>=3.10,<4.0`，基础依赖包括 qdrant-client、Pydantic、OpenAI、httpx、SQLAlchemy 等；大量 LLM、embedding 和向量库通过可选依赖扩展。Tzs 若只采用 TypeScript 版本，可以避免把整套 Python provider 矩阵带入桌面主进程。

### 3.2 `infer=false` 与智能提取是两条路径

`_add_to_vector_store` 在 `:881` 开始：

- `infer=false` 时跳过 system 消息，对每条有效消息直接 embedding 并 `_create_memory`，返回 ADD；
- `infer=true` 时进入 V3 phased batch pipeline，不是简单地逐条写向量。

智能路径可核实为：

```text
构造 session scope，读取最近消息
  → 按 user_id / agent_id / run_id 检索已有记忆
  → 将真实 UUID 映射为短序号供 LLM 使用，降低 ID 幻觉
  → LLM additive extraction（JSON）
  → 批量 embedding；失败后逐条降级
  → 文本 MD5 与已有/批内 hash 去重
  → 生成 UUID、UTC created_at/updated_at、metadata
  → 批量 insert；失败后逐条 insert，记录实际成功项
  → 仅对实际 persisted 的记录写 history 和返回成功
  → 实体提取与链接
```

这段实现有几个重要语义：

- LLM 提取失败会抛 `LLMError`，不再把“服务失败”伪装成“没有事实”；
- JSON 解析失败会降级为空提取结果，因此监控必须区分 provider 失败与 parse 空结果；
- 批量持久化允许部分成功，返回与 history 只覆盖真正写入的记录；
- MD5 hash 是内容去重手段，不是跨系统安全哈希，也不是完整请求幂等键；
- 向量写入、消息保存、history 与实体链接不是一个已证明的全局事务，Tzs 接入时必须增加 reconciliation。

### 3.3 检索与状态

`search` 与 `_search_vector_store` 独立于 add，支持 filters、limit、threshold、expired 与 explain 等参数。Tzs 不应只调用 search 就把所有结果注入 prompt：仍需经过 Context 的权限、证据、预算、冲突和排序规则。

## 4. mem0 TypeScript：更接近主栈，但不是完全同构

`mem0-ts/src/oss/src/memory/index.ts:205` 定义本地 `Memory`；`add` 在 `:720`，`search` 在 `:1332`，另有 update/delete/history/reset/getAll。`mem0-ts/src/client/mem0.ts` 是云端 API Client，应与本地 OSS Memory 分开评估。

TS `add` 的实际约束包括：

- null/undefined、空数组、全空白消息直接报错；
- 校验并 trim `userId`、`agentId`、`runId`，转换为存储侧 snake_case；
- 三者至少存在一个 scope；
- 去除 metadata 中的身份键，避免调用方污染 scope；
- 可选 expirationDate 归一化；
- 最终进入 `addToVectorStore`，其智能路径同样包含最近消息、已有记忆和分阶段处理。

Tzs 可直接复用这些**输入校验和 scope 规则**，但必须增加 workspace/project/actor 等 Tzs 权限域，不能只用 user_id 代表全部授权。

## 5. Letta Code：MemFS 与 Git 同步链

### 5.1 记忆目录按 Agent 隔离

`src/agent/memory-filesystem.ts:25-31` 定义 `.letta/agents/{agentId}/memory` 等结构，并设置 tree 的 line/char/children 限制。`resolveScopedMemoryDir` 按显式 agentId、当前 Agent context、环境目录、环境 Agent ID 依次解析；本地 backend 可使用独立存储目录。

这类路径解析必须转化为 Tzs 的 workspace 根约束：环境变量不能让工具越权指向任意目录，所有写入仍需经过 Permission/Effect 层。

### 5.2 Git 不是简单“保存即提交”

`src/agent/memory-git.ts` 实际实现：

- remote URL 校验与凭据脱敏；
- 非交互 Git 环境、认证参数、网络命令识别；
- `runGitWithRetry`、transient error 分类；
- commit、push、pull --rebase、ahead/behind 与冲突摘要；
- memory worktree、hook、config lock 等配套模块。

`syncPendingMemoryCommitsAfterTurn` 在 `:1650`：未初始化仓库返回 skipped；先检查未解决冲突和 dirty tree；无 remote 能力时跳过；有待 push commit 时先 push，遇到 non-fast-forward 则 rebase 后再 push；失败时返回 conflict/push_failed 等状态，而不是宣称成功。

该流程非常适合 Tzs 的“记忆审计副本”，但不建议把 Git push 放在主对话事务内。本地 Memory 提交成功后，Git 同步应是可重试的后台 Effect。

## 6. AME 规格：Tzs 应保留的约束

规格第 5 行标为“待评审”，第 8 行明确旧 Java 版未实施。V2 将形态改为 Cordis 插件、`node:sqlite`、FTS5 trigram、≤2 字 LIKE 回退，V1 不做向量检索；Episode 只引用 DSH sessionId + seq 区间与摘录，不复制唯一真源正文。

值得进入 Tzs Memory 契约的规则：

- Memory 有类型、状态、不可变版本和证据；
- 冲突不强行融合，保留两个版本及各自证据；
- Archive 优先于物理删除；
- Scope 在查询计划生成前硬过滤，不在召回后补权限；
- Operation 需要审批、幂等键和终态；
- 后台 job 需要 lease、heartbeat、retry，重启后可恢复；
- 检索必须可解释，并能回到原始 episode/session 证据。

规格中“实测可用”的结论属于该文档所声明的环境，本轮未重跑这些实验，不能直接当作 Tzs 当前机器的验收结果。

## 7. 统一 Memory 架构建议

```text
Session/Event Log（原始真源，Engine 写入）
        ↓ 引用与证据游标
Memory Command Service（校验、审批、版本、冲突、事务）
        ↓
SQLite 元数据 + FTS + history（主存储）
        ↓ 可选异步投影
mem0 向量/实体索引（可重建，不是唯一真源）
        ↓
Memory Query → Context Candidate → ContextForge 预算/排序
```

MemFS/Git 可作为文件型记忆或同步插件，但必须遵守同一 Memory Command Service；不能由 Agent 工具直接改写数据库和 Git 后各自提交。

## 8. 关键异常与并发规则

| 条件 | 行为 | 结果 |
|---|---|---|
| LLM 提取失败 | 保留原始 episode，记录 job 失败并可重试 | 不伪造“无记忆”成功 |
| 向量索引部分成功 | 主存储记录实际版本，异步对账和重建索引 | 查询标注索引新鲜度 |
| 重复消息/重复任务 | 以 operation idempotency key + 内容 hash 分层处理 | 不重复产生有效版本 |
| 两实例更新同一记忆 | compare-and-swap 版本号，冲突进入冲突表 | 不覆盖新版本 |
| 权限域不同但文本相同 | scope 先隔离，再做去重 | 禁止跨域合并 |
| Git non-fast-forward | 后台 rebase；冲突则保留本地并等待处理 | 不阻塞主 Run |
| 用户删除记忆 | 按保留策略 Archive/擦除索引和导出副本 | 不仅删主表留下向量泄露 |

## 9. 复用决策与验收

- **优先原生实现 AME 的受控写入与证据模型**，先用 SQLite + FTS 打通小数据闭环。
- **mem0 TS 作为可选语义索引/参考实现**，先做 shadow index，对照 FTS 的召回提升和失败成本，再决定是否启用。
- **Letta Git 同步作为可选审计/同步插件**，不引入其 CLI 主循环。
- 不直接 vendor mem0 Python 到 Electron 主进程；若确需 Python 特性，以独立、可回收进程接入。

本轮未执行测试。落地验收至少覆盖：空/空白消息、缺失 scope、跨 scope 检索、重复提交、LLM 失败、向量部分成功、并发版本冲突、进程重启后 job 恢复、Git 冲突、删除后的索引清理，以及中文二字词和 trigram 的 golden cases。

## 10. 最终判断

本目录提供了两种互补思路：mem0 强于语义提取与召回，Letta Code 强于文件记忆版本同步，AME 强于受控事实与证据治理。Tzs 不需要三选一，而应以 **AME 规则为主干、mem0 为可重建索引、Git 为异步审计副本**，始终保持单一 Memory 写者和原始会话证据链。
