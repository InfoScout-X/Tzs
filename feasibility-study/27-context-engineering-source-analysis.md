# 27. Context Engineering 源码级通读报告

> 研究对象：`Context-Engineering` 下的 MCP 规范仓库、OpenViking 源码及 ContextForge V2.0 规格。
>
> 证据口径：阅读真实源码与核心调用链，不把 README 宣称等同于实现。本次是核心模块通读与关键路径抽查，不声称逐行读完整个仓库；未安装依赖、未运行构建或测试。

## 1. 结论先行

1. `modelcontextprotocol-main` 是**协议定义、类型与 schema 生成仓库**，不是可直接部署的 MCP Client/Server 运行时。Tzs 可复用其版本化契约、schema 生成与一致性校验方法，但不能据此声称已经获得 MCP 执行能力。
2. `OpenViking-main` 具有真实的上下文数据库、会话、检索、装配、存储与 MCP 服务实现。其 Context Assembler 已实现预算规划、分层召回、重排、降级、跨轮去重与统计，具备很高的技术参考价值。
3. OpenViking 根工程明确为 **AGPL-3.0**，不能按 MIT/Apache-2.0 资产直接并入 Tzs 的闭源或 MIT 主进程。源码级合并、衍生分发及网络服务义务必须单独评审。
4. `ContextForge_项目规格说明书_V2.0.md` 是实施规格，不是可运行产品源码。它仍适合作为 Tzs 原生 Context 插件的需求基线，但其“实现完成”状态不能从文档反推。
5. 对 Tzs 最稳妥的组合是：**MCP 契约版本化 + ContextForge 原生最小实现 + OpenViking 行为基准/隔离验证**。不替换既定 ReactLoopAgent，不让检索组件接管会话状态裁决。

## 2. 资产盘点与实现状态

| 资产 | 已核实的真实内容 | 实现状态 | 对 Tzs 的定位 |
|---|---|---|---|
| `modelcontextprotocol-main` | 多版本协议文档、TypeScript schema、JSON Schema 生成与检查脚本 | 规范与工具已实现；非运行时 | 契约来源、兼容测试素材 |
| `OpenViking-main` | Python 服务、Session、检索与装配、存储队列、MCP、隐私与可观测性；另有 C++/Rust 组件 | 核心功能有实际源码 | 算法参考、可选隔离服务、对照实现 |
| `ContextForge_项目规格说明书_V2.0.md` | M1–M7、数据契约、接口、规则、状态机、验收与任务拆分 | 规格已实现化编写；未发现配套产品实现 | 原生 Context 插件需求基线 |

## 3. MCP 规范仓库：它实际提供什么

### 3.1 不是 MCP SDK

根包为 `@modelcontextprotocol/specification`，核心目录是版本化 `schema`、协议文档和生成脚本。它定义 JSON-RPC 消息、Tool、Prompt、Resource、初始化与能力协商等协议类型，不负责连接进程、维护传输、重连或工具调用。

因此下列推理不成立：

- 有 `Tool` 类型 ≠ 已实现工具执行器；
- 有 `InitializeRequest` ≠ 已实现 Client 握手；
- 有 JSON Schema ≠ 已具备 stdio/HTTP 传输；
- 协议文档覆盖某版本 ≠ Tzs 已兼容该版本。

### 3.2 版本与 schema 生成链

`schema/2026-07-28/schema.ts:30` 将 `LATEST_PROTOCOL_VERSION` 定义为 `2026-07-28`；仓库同时保留 `2024-11-05`、`2025-03-26`、`2025-06-18`、`2025-11-25` 等版本目录。这个值只描述当前快照中的最新规范，不代表所有服务端都支持该版本。

`scripts/generate-schemas.ts` 的实际职责是从 TypeScript 定义生成 JSON Schema：旧版本保留 draft-07，新版本转换到 JSON Schema 2020-12，并提供一致性检查；文档侧还使用 TypeDoc 生成 schema 文档。

建议 Tzs 将协议能力拆成三层：

```text
版本化 schema / fixtures
        ↓
Tzs MCP transport + client adapter（自行实现或选用明确许可 SDK）
        ↓
Cordis 工具/资源/提示词适配器
        ↓
唯一 Agent Loop 调用与权限裁决
```

schema 只应负责验证消息形状，不得绕过 Tzs 的工具权限、审批、超时与审计链。

### 3.3 许可证不是单一 MIT

根 `LICENSE` 明确说明项目正从 MIT 过渡到 Apache-2.0：

- 新代码和规范贡献采用 Apache-2.0；
- 非规范文档贡献采用 CC-BY-4.0；
- 未获得重新许可同意的历史贡献仍保持 MIT。

因此不能把整个目录简单标成“MIT 任意搬运”。落地时应记录所用 commit、具体文件来源，保留相应许可与版权头；若生成 schema，应验证产物中的许可和来源标记。

## 4. OpenViking：核心装配链的真实实现

### 4.1 服务组合不是空壳

`openviking/service/core.py:94` 的 `OpenVikingService` 组合 SessionService、SearchService、ResourceService、FSService、MCPService、CompileService、任务跟踪和队列等组件。`service/session_service.py` 与 `session/session.py` 覆盖会话创建/打开/删除、同步与异步 commit、超时提交、自动提交、归档恢复、消息追加和长期记忆提取等路径。

这说明其能力不止向量检索，还包括会话制品、资源树和上下文产物管理。但这些服务身份属于 OpenViking 自身架构，不能直接当作 Tzs 的 Store/Engine 已完成证明。

### 4.2 Context Assembler 调用链

`openviking/retrieve/context_assembler/pipeline.py:88-277` 中可核实的主链如下：

```text
校验请求与关键词/图片参数
  → 规范化 quotas、penalties、detail 等参数
  → 按需加载 Session；失败时进入无 Session 降级
  → 可选 query expansion
  → 加载 RecallLedger，计算跨轮冷却/去重集合
  → 使用请求级 query embedding cache 并发收集 candidates
  → 可选 reranker
  → 只预取当前层级需要正文的候选
  → plan_entries 按 token 预算规划
  → 渲染与可选 rewrite
  → 只记录实际 served 条目的召回账本
  → 返回 entries / rendered / digest / stats
```

该链具有四个值得直接转化为 Tzs 测试契约的性质：

- **预算后置裁决**：候选先形成，再由预算规划决定服务集合，而不是无限拼接检索结果。
- **按需读取正文**：避免所有候选都触发昂贵正文加载。
- **按 served 记账**：去重账本应记录真正进入上下文的项目，而非所有候选。
- **失败可降级**：Session 或部分增强能力失败时仍可形成结果，但降级必须进入统计与审计。

### 4.3 不应照搬的边界

- OpenViking 的 Session commit、归档与记忆提取不能成为第二套 Tzs 会话写者；Tzs 仍由 Engine/Store 负责事务与持久 Effects。
- 检索器只输出 Context Candidate 与证据元数据，不直接修改 Task、Run、Approval 或 Effect 状态。
- 跨语言 Python/C++/Rust 依赖会扩大 Windows 桌面打包、崩溃诊断与升级范围；不能因源码完整就默认桌面端可零成本集成。
- 未在本轮运行其测试，不能宣称当前快照在本机 Windows 环境可用。

## 5. ContextForge V2.0：规格价值与落地边界

规格第 3 行将 ContextForge 定位为 DSH 的上下文旁路系统；第 52–66 行定义 M1–M7：Selection Ledger、Budget Planner、Ranker、Memory Store、Snapshot Validator、Evaluation、Token Calibration。第 68 行以后明确不做范围，第 7–13 章进一步给出数据、接口、状态机、异常、验收和任务拆分。

其真正增量是“**每次 Context 构建可解释、可回放、可评估**”，不是再做一个聊天记录数据库。Tzs 可优先实现：

1. Selection Ledger：记录候选、评分、淘汰理由和最终选择；
2. Budget Planner：固定预算分配与溢出处理；
3. Ranker：可解释、确定性的多源排序；
4. Snapshot Validator：压缩产物缺字段时拒绝落地；
5. Evaluation 与 Token Calibration：用黄金样本和真实 token 反馈校准策略。

规格中的 M4 Memory Store 必须服从 Tzs 的 Context/Memory 分域：Context 可以引用 Memory ID、版本和证据，不应同时成为长期记忆的唯一真源。

规格是 2026-11-20 的“Implementation-Ready”文本；该标签描述文档状态，不表示代码、迁移、接口和测试已经交付。

## 6. Tzs 复用决策表

| 能力/资产 | 决策 | 原因与约束 |
|---|---|---|
| MCP 版本目录与 schema | 选择性 vendor，先锁定版本 | 做消息验证与兼容 fixture，不代替运行时 |
| MCP schema 生成/检查方法 | 复用流程，建立 CI 门禁 | 防止类型与 JSON Schema 漂移 |
| OpenViking 装配算法 | 行为级借鉴并自研适配 |  AGPL-3.0 不允许按宽松许可直接并入主体 |
| OpenViking 整体服务 | 默认不内置；必要时独立可选服务 | 跨语言部署与 AGPL 义务需单独评审 |
| ContextForge M1/M2/M3/M5 | 优先原生实现 | 与 Cordis/TS/SQLite 主栈一致，增量清晰 |
| ContextForge M4 | 与 AME/Memory 域联合定界 | 避免双记忆真源 |
| 任意外部 Context 直接改写 Run 状态 | 禁止 | 必须经唯一 Engine/Store 契约 |

## 7. 建议接口与数据最小集

```ts
interface ContextBuildRequest {
  buildId: string;
  sessionId: string;
  policyVersion: string;
  tokenBudget: number;
  query?: string;
}

interface ContextCandidate {
  candidateId: string;
  source: 'message' | 'memory' | 'resource' | 'tool';
  sourceId: string;
  sourceVersion?: string;
  estimatedTokens: number;
  score: number;
}

interface ContextBuildResult {
  entries: ContextCandidate[];
  rendered: string;
  digest: string;
  stats: { requested: number; served: number; dropped: number };
  degraded: boolean;
}
```

`buildId + policyVersion + 输入快照 digest` 用于回放；`candidateId` 必须稳定指向来源。去重、预算、排序必须保留理由码，不能只存最终文本。

## 8. 验收与后续验证

本轮没有执行测试。源码落地后至少建立以下用例：

- 同一快照重复构建，digest 与选择顺序稳定；
- 超预算时按既定优先级淘汰，并记录逐项理由；
- Session 加载失败、reranker 失败、正文读取部分失败时进入可观测降级；
- 同一候选多轮出现时按 served 记录冷却，未被选中的候选不污染账本；
- MCP 新旧版本消息分别通过/拒绝对应 schema，未知字段策略明确；
- Context 构建失败不产生 Run 的部分状态迁移；
- OpenViking 若作为服务接入，验证进程退出、超时、数据删除与许可声明。

## 9. 最终判断

该目录能显著提升 Tzs 的 Context 工程质量，但三类资产的角色必须分开：**MCP 是契约，OpenViking 是完整但带 AGPL 约束的参照/服务，ContextForge 是原生实现规格。** 推荐先做可审计构建闭环，再评估复杂检索；不要先引入一个大型上下文数据库，再补 Tzs 的状态一致性与许可治理。
