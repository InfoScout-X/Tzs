# 21 · 上下文工程（Context Engineering）技术参考

> 研究规范同 01–19。本文档独立成篇，不改动原有报告；分级沿用 `03-capability-mapping.md` 的 **A 直接复用 / B 适配复用 / C 仅借鉴 / D 不移植**。
> 路径缩写：`CE/` = `D:\MyProject\Test.Project\personal-agent\Context-Engineering\`；`TZ/` = `D:\MyProject\Test.Project\personal-agent\Tzs\`。
> 与目标产品（Tzs）的关系：**上下文供给面**。Tzs 已有 `context-forge`（预算/排序/账本）与 `compaction` 四包，本报告的价值在两处——MCP 的**无状态协议演进**（决定 `mcp-client` 是否要重写握手层），以及 OpenViking 的**分层降级装配**（决定 `context-forge` 的溢出策略该截断还是降级）。

## 1. 项目背景与技术参考目标

Tzs 的上下文面有两个悬而未决的技术选择：

1. **MCP 协议版本要跟到哪一版**。Tzs 的 `packages/mcp/{mcp-client,mcp-manager,mcp-resources}` 是上游移植，其协议层对应 DSH 0.2.2-rc.5 的实现。而 MCP 规范在 `2026-07-28` 版做了一次结构性变更：**移除 `initialize` 握手与 `Mcp-Session-Id`**，改成每请求自带 `_meta` 的完全无状态协议。这直接影响 `mcp-client` 的连接管理、会话复用、以及 `mcp-resources` 的订阅实现（`resources/subscribe` 被 `subscriptions/listen` 取代）。
2. **上下文溢出时该截断还是降级**。Tzs `context-forge` 的 `pipeline.ts` 第 4 步写的是「Truncates to per-category and total hard budgets」；OpenViking 给的是另一条路——`budget.py` 的 docstring 逐字 `an oversized tier falls back to the previous one instead of being truncated.`（超尺寸层降级到上一层，而不是截断）。两种语义对模型可见内容的影响完全不同。

**目标**：给出 MCP 版本迁移的裁决与 OpenViking 分层装配的可移植边界；**非目标**：不引入 Python 运行时，不搬 OpenViking 的 `session/`/`storage/`/`parse/`（AGPL 且与 FastAPI/pathlock 强耦合）。

## 2. 开源项目选型清单

| repo | GitHub | 版本（实测） | 许可证 | 技术栈 | 选它的理由 |
|---|---|---|---|---|---|
| MCP specification | `github.com/modelcontextprotocol/modelcontextprotocol` | `package.json` → `"name": "@modelcontextprotocol/specification"`, `"version": "0.1.0"`, `"private": true`；`engines.node ">=24"`，`.nvmrc` `v24.21.0` | **过渡期**：`LICENSE` 首行逐字 `The MCP project is undergoing a licensing transition from the MIT License to the Apache License, Version 2.0 ("Apache-2.0"). All new code and specification contributions to the project are licensed under Apache-2.0. Documentation contributions (excluding specifications) are licensed under CC-BY-4.0.`（`README.md` 末尾仍写 MIT，与 LICENSE 不一致，事实并列记录） | TS 6.0.3 + `typescript-json-schema 0.68.0` + `typedoc 0.28.20` + tsx + ESLint 10 + Prettier 3 + Mint；无独立测试框架 | 协议层唯一权威源。`schema/{版本}/schema.ts` 是可整段搬的类型定义（纯类型、无运行时依赖），比读 mdx 正文可靠 |
| OpenViking | `github.com/volcengine/openviking`（`pyproject.toml` urls、`https://openviking.ai`） | `pyproject.toml` → `name = "openviking"`, `description = "An Agent-native context database"`, `requires-python = ">=3.10"`, `license = "AGPL-3.0"`；classifier `Development Status :: 3 - Alpha`；版本由 setuptools-scm 写入 `openviking/_version.py` | **AGPL-3.0**（`LICENSE` 首行 `GNU AFFERO GENERAL PUBLIC LICENSE`） | FastAPI/uvicorn + SQLAlchemy[asyncio] + aiosqlite + pydantic v2 + Jinja2 + litellm/openai；向量侧 VikingDB/pgvector/opengauss；解析侧 pdfplumber/trafilatura/scrapy/tree-sitter（9 语言）；Rust 扩展经 maturin | **唯一给出完整「分层预算 + 降级而非截断」实现的仓库**，且 `openviking/retrieve/`（20 文件 3065 行）**零第三方依赖**（仅 stdlib），可安全借鉴算法 |

**选型说明**：MCP 是规范仓而非实现仓，选它是为了**类型与常量**，不是为了代码；OpenViking 选它是因为其 `retrieve/` 与 `core/` 两个子树不依赖任何重框架，而同目录的 `session/`（39065 行）、`storage/`（52170 行）、`parse/`（19932 行）则是 AGPL 传染面。这两半必须分开对待。

## 3. 技术架构分析

### 3.1 MCP：六个协议版本，最后一个是结构性断裂

`schema/` 下六个版本目录，`schema.ts` 行数（实测）：`2024-11-05` 1024、`2025-03-26` 1141、`2025-06-18` 1476、`2025-11-25` 2359、`2026-07-28` 2982、`draft` 2987。每目录一份 `schema.ts`（真理源）+ 生成物 `schema.json`/`schema.mdx`；`2026-07-28` 与 `draft` 另带 `examples/`（各 88 个类型子目录，被 `{@includeCode ./examples/…}` 引入）。

版本演进（按 PR/SEP 号核实）：

- `2025-03-26`：加 OAuth 2.1（PR#133）、Streamable HTTP（PR#206，取代 HTTP+SSE）、JSON-RPC batching（PR#228）、`ToolAnnotations`、audio。
- `2025-06-18`：加 structured tool output（PR#371）、elicitation（PR#382）、resource links（PR#603）、`MCP-Protocol-Version` 头（PR#548）、`_meta` 扩面（PR#710）；移除 batching（PR#416）。
- `2025-11-25`：加 OIDC Discovery（PR#797）、icons（SEP-973）、URL mode elicitation（SEP-1036）、sampling 支持 tools（SEP-1577）、tasks 实验（SEP-1686）、payload 与 method 解耦（SEP-1319/PR#1284）。
- `2026-07-28`：**结构性断裂**——加 `server/discover`、MRTR（SEP-2322）、`resultType`、`subscriptions/listen`、`CacheableResult`（SEP-2549）、`_meta` 每请求带版本与能力（SEP-2575）；**移除 `initialize` 握手与 `Mcp-Session-Id`（SEP-2567）**、`ping`、`logging/setLevel`、`resources/subscribe`、SSE 可恢复性；Roots/Sampling/Logging 弃用（SEP-2577）。`docs/specification/draft/deprecated.mdx` 记最早移除时间 `First revision released on or after 2027-07-28`。

这条断裂线对 Tzs 的直接含义：**`mcp-client` 的 `initialize` 握手与会话 ID 管理在 2026-07-28 之后是冗余代码**。但弃用窗口到 2027-07-28，所以现在是「双版本共存」而非「立刻删除」。

### 3.2 OpenViking：L0/L1/L2 三层 + 单一集合

`openviking/` 28 子包，LOC（实测）：`core` 2351、`retrieve` 3065、`session` 39065、`ingest` 2268、`parse` 19932、`storage` 52170、`service` 29498、`metrics` 6706、`observability` 4772；全包 234823 行。

核心抽象是**三层上下文 + URI 命名空间**：

```
L0 ABSTRACT (0) → {目录}/.abstract.md     摘要级，几千字符内
L1 OVERVIEW (1) → {目录}/.overview.md     概览级，结构 + 关键段
L2 DETAIL   (2) → {文件路径}              全文
```

`core/context.py:34` 的 `ContextLevel(int, Enum)` 定义 `ABSTRACT = 0  # L0: abstract` / `OVERVIEW = 1  # L1: overview` / `DETAIL = 2  # L2: detail/content`。存储层单集合装 `resource`/`memory`/`skill` 三类（`storage/collection_schemas.py:75` 的 `context_collection`），靠 `{"FieldName": "level", "FieldType": "int64"}` 字段区分层级。

**装配的关键设计**：不是「按预算截断每一条」，而是「先全部给 L0，放得下就逐级升级」。`retrieve/context_assembler/budget.py` 的 docstring 逐字 `an oversized tier falls back to the previous one instead of being truncated.` —— 一个超尺寸的条目降级到它上一层，而非被切开。这条规则保证任何进入上下文的条目**在语义上总是完整的**，代价是可能浪费预算。

### 3.3 两个参照的共同缺口

MCP 只管**协议**不管**装配**；OpenViking 只管**装配**不管**协议**。Tzs 的 `context-forge` 两者都要管（因为它同时要满足 `mcp-resources` 的资源注入和 `file-reference` 的文件注入）。这意味着 `CandidateSource` 的枚举必须同时容纳「按协议获取的远端资源」与「按路径获取的本地文件」——这个统一层两边都没有现成的。

## 4. 核心源码分析与定位

### 4.1 MCP：无状态协议的关键符号

| 路径:行 | 符号 | 机制 |
|---|---|---|
| `CE/modelcontextprotocol-main/schema/draft/schema.ts:30` | `LATEST_PROTOCOL_VERSION` | `export const LATEST_PROTOCOL_VERSION = "2026-07-28";` |
| 同文件 `:63,76,98` | `RequestMetaObject` | `_meta` 每请求带三键：`"io.modelcontextprotocol/protocolVersion"`、`"io.modelcontextprotocol/clientCapabilities"`；注释逐字 `Capabilities are declared per-request rather than once at initialization` |
| 同文件 `:216` / `:234` | `ResultType` | `export type ResultType = "complete" \| "input_required" \| string;`；结果对象上 `resultType: ResultType;` |
| 同文件 `:666` / `:684` | `DiscoverRequest` / `DiscoverResult` | `method: "server/discover"`；返回 `supportedVersions: string[]` |
| 同文件 `:584,588` | `InputRequiredResult` | `inputRequests?`、`requestState?` —— MRTR 机制：服务端不再反向发请求，而是把「我还需要什么」塞进 result |
| 同文件 `:717,733,770` | `ClientCapabilities` | `roots?: {}`（`@deprecated SEP-2577`）、`elicitation?: { form?: JSONObject; url?: JSONObject }` |
| 同文件 `:1983,2012,2029` | `Tool` | `inputSchema: { $schema?: string; type: "object"; [key: string]: unknown }` —— 从固定 schema 放宽到任意 JSON Schema 2020-12 |
| 同文件 `:1813,1841` | `CallToolResult` | `structuredContent?: unknown`、`isError?: boolean`；注释：否则 LLM 无法自纠 |

**运行机制（2026-07-28 无握手）**——`docs/specification/draft/basic/index.mdx:184` 逐字：`The Model Context Protocol (MCP) is a **stateless protocol**: all the information needed to process a request is contained in the request itself.`

1. 可选 `server/discover`，示例 response 含 `"resultType": "complete"`、`"supportedVersions": ["2026-07-28"]`、`"capabilities": {"tools": {}, "resources": {}}`、`"ttlMs": 3600000`、`"cacheScope": "public"`。
2. `tools/call` 带 `_meta` 三键。
3. 需要补充信息时返回 `resultType: "input_required"` + `inputRequests`（示例逐字含 `"method": "elicitation/create"`、`"method": "sampling/createMessage"`、`"requestState": "eyJsb2NhdGlvbiI6Ik5ldyBZb3JrIn0"`），客户端带 `inputResponses` 重试。
4. 变更通知走 `subscriptions/listen`；`docs/specification/draft/basic/patterns/subscriptions.mdx` 逐字 `It replaces the former resources/subscribe RPC and the HTTP GET endpoint.`；首消息必须 `notifications/subscriptions/acknowledged` 带 `_meta.io.modelcontextprotocol/subscriptionId`。

### 4.2 OpenViking：装配六步与降级算法

| 路径:行 | 符号 | 机制 |
|---|---|---|
| `CE/OpenViking-main/openviking/core/context.py:34` | `ContextLevel(int, Enum)` | `ABSTRACT = 0` / `OVERVIEW = 1` / `DETAIL = 2` |
| 同文件 `:58` | `Context` | 含 md5 增量判据；`self.context_type = context_type or context_type_for_uri(uri)`；`self.vectorize = Vectorize(abstract)` |
| `CE/OpenViking-main/openviking/core/building_tree.py:11` | `BuildingTree` | `title` 取 `context.meta.get("semantic_title") or context.meta.get("source_title", "Untitled")` |
| `CE/OpenViking-main/openviking/retrieve/hierarchical_retriever.py:69` | `RERANK_CANDIDATE_MULTIPLIER = 2` / `LEVEL_URI_SUFFIX` | `LEVEL_URI_SUFFIX = {0: ".abstract.md", 1: ".overview.md"}` |
| `CE/OpenViking-main/openviking/retrieve/rerank_scoring.py:60` | `rerank_scores` | docstring 逐字 `Return rerank scores, keeping the fallback score for every document the model skipped.` —— 重排失败静默回落 |
| `CE/OpenViking-main/openviking/retrieve/context_assembler/budget.py:44` | `per_entry_cap` | `return max(1, max_tokens // max(1, candidate_count) * 2)` —— 每个条目最多分到平均值两倍 |
| `CE/OpenViking-main/openviking/retrieve/context_assembler/pipeline.py:88` | `assemble_context` | 六步：`validate_event_time_decay_request` → `normalize_quotas` → `RecallLedger.load` → `gather_candidates` → `plan_entries` → `render_context` |
| `CE/OpenViking-main/openviking/retrieve/context_assembler/render.py:35` | `render_entry` | `f'<memory uri="{_attr(entry.uri)}" type="{_attr(entry.category)}" score="{entry.score:.2f}" detail="{entry.detail}"'` — XML 风格标签，带 uri/type/score/detail 四属性 |
| `CE/OpenViking-main/openviking/storage/collection_schemas.py:75` | `context_collection` | 单集合装 resource/memory/skill；含 `{"FieldName": "vector", "FieldType": "vector", "Dim": vector_dim}` 与 `{"FieldName": "level", "FieldType": "int64"}` |
| 同文件 `:109-117` | 落盘命名注释 | 固定 `{目录}/.abstract.md`、`{目录}/.overview.md`、`{文件路径}` |
| `CE/OpenViking-main/openviking/parse/parsers/markdown.py:184` | `DEFAULT_MIN_SECTION_CHARS = 512` | 分节最小字符 |
| 同文件 docstring | 解析期不调 LLM | 逐字 `No LLM calls during parsing (semantic generation moved to SemanticQueue)` |
| `CE/OpenViking-main/openviking/session/session.py:1475` | `commit_async` | `Phase 1 (Archive prep, path-lock protected)… Phase 2 (Memory extraction): Runs through the persistent QueueFS queue.` |
| `CE/OpenViking-main/openviking/prompts/manager.py:168` | `PromptManager.render` | 默认值 → 校验 → 截断 → Jinja2；`variables[var_def.name] = variables[var_def.name][: var_def.max_length]` |
| `CE/OpenViking-main/openviking/metrics/core/registry.py:59` | `MetricRegistry(max_series_per_metric: int = 2048)` | 指标基数上限 |

**装配主链**：检索入口 `server/mcp_endpoint.py:802 async def search(...)` → `:929` `assemble_context(...)`；返回优先级 `digest → rendered → "No matching context found."`；装配按 `max_tokens`（默认 **1600**）先给 abstract 层，再 `upgrade_pass` 抬到 overview/full，**放不下就降级而非截断**。

### 4.3 可复现常量

- MCP：`LATEST_PROTOCOL_VERSION = "2026-07-28"`；`examples/` 每版本 88 个类型子目录；JSON-RPC 错误码 `-32700…-32603` 与 `-32020…-32022`。
- OpenViking：装配默认 `max_tokens` **1600**；`per_entry_cap = max(1, max_tokens // candidate_count * 2)`；`RERANK_CANDIDATE_MULTIPLIER = 2`；`DEFAULT_MIN_SECTION_CHARS = 512`；`MetricRegistry` 默认 `max_series_per_metric = 2048`；`LEVEL_URI_SUFFIX = {0: ".abstract.md", 1: ".overview.md"}`。

## 5. 自研功能映射

| Tzs 能力 | 源码位置 | 与外部参照的差异 |
|---|---|---|
| 上下文预算与排序 | `TZ/packages/context/context-forge/src/pipeline.ts:1-43` — 五步（M7 校准 → M2 分配 → M3 排序去重 → 截断 → M1 记账本）；`budget.ts`(`createDefaultCategoryRules`/`planBudget`)、`ranker.ts`(`DEFAULT_RANKER_WEIGHTS`/`DEFAULT_SOURCE_WEIGHTS`/`DEFAULT_RECENCY_HALF_LIFE_MS`/`computeDedupeKey`)、`calibration.ts`(`HEURISTIC_CHARS_PER_TOKEN`/`TokenCalibrator`/`estimateRawTokens`/`detectContentProfile`)、`ledger.ts`(`SELECTION_LEDGER_DDL`/`SelectionLedger`/`EMPTY_BUILD_NOTE`) | 比 OpenViking 多一步「记账本」（`SELECTION_LEDGER_DDL`），少一步「层级降级」；`BUDGET_CATEGORIES` 含 `system\|history\|memory\|document\|tool_result` 五类，比 OpenViking 的三层更细 |
| 溢出处理 | `TZ/packages/context/context-forge/src/model-compat.ts`(56546B) — `OVERFLOW_CHUNK_FRACTION`/`OVERFLOW_TARGET_FRACTION`/`OVERFLOW_MAX_ROUNDS`/`ModelContextBudgetPlan`/`buildContextForModel`/`OverflowSummarizer` | Tzs 走「摘要重写」（`OverflowSummarizer`），OpenViking 走「层级降级」。两者可叠加：先降级，仍溢出再摘要 |
| 压缩管线 | `TZ/packages/context/{compaction,compaction-basic,compaction-image-offload,compaction-tool-result-pruner}`（21924 / 72398 / 9121 / 11323 B） | 外部两项目都没有独立的压缩包族；Tzs 这四包是自建优势 |
| 快照校验 | `TZ/packages/context/context-forge/src/validator.ts` — `SNAPSHOT_SCHEMA_VERSION`/`CompactionSnapshotSchema`/`assertValidSnapshot` | 外部无对应物 |
| 策略评测 | `TZ/packages/context/context-forge/src/evaluation.ts` — `GoldenCase`/`StrategyCaseMetrics`/`evaluateStrategy`/`compareStrategies` | OpenViking 有 `benchmark/`（116 文件/40066 行/11 子目录），但 README 明确 `**Memory evaluation and RAG evaluation are different. Do not use RAG to evaluate memory.**` |
| MCP 客户端 | `TZ/packages/mcp/{mcp-client,mcp-manager,mcp-resources}` — `mcp-client` 19 文件 156915B、`mcp-manager` 2 文件 33918B、`mcp-resources` 3 文件 9186B | **协议版本落后一个断裂点**：Tzs 侧仍是握手式，规范已转无状态 |
| 文件/会话引用 | `TZ/packages/context/{file-reference,file-reference-local,session-reference}`（4430 / 20658 / 42812 B） | 对应 OpenViking 的 URI 命名空间，但 Tzs 用 `file://` 与 `session://` 前缀而非统一 `viking://` |
| 记忆注入 | `TZ/packages/context/ame-memory/src/inject.ts` — `selectForContext`/`formatContextSnippet`/`defaultTokenEstimator` | 对应 OpenViking 的 `render_entry`，但 Tzs 输出 `<memory>` 风格片段而非完整 XML |
| 时间上下文 | `TZ/packages/context/time-context`（3 文件 15616B） | OpenViking 的 `event_time_decay` 是检索期衰减，Tzs 是提示词注入期 |

## 6. 源码复用与二次开发方案

### 6.1 MCP specification（Apache-2.0 / 文档 CC-BY-4.0）

| 项 | 源码位置 | 复用量 | 分级 | 方案 |
|---|---|---|---|---|
| 协议类型层 | `schema/{版本}/schema.ts` | 高 | **A** | 整段搬成 `TZ/packages/mcp/mcp-client/src/protocol/{version}.ts`（纯类型，`noEmit` 友好）；保留原 `schema.ts` 的注释（它们解释了每条可选性的理由） |
| `_meta` 命名规则 | `schema/draft/schema.ts:63,76,98` | 高 | **A** | 常量表 + 生成器函数一起搬；这是无状态协议的核心 |
| 错误码 | `schema.ts` 的 JSON-RPC 段 | 高 | **A** | `-32700…-32603`、`-32020…-32022` 常量枚举 |
| `ResultType` 判别 | `schema.ts:216,234` | 高 | **A** | 与 Tzs 的 `ToolUpdate`/`SystemPromptUpdate` 判别联合风格一致，可直接融入 |
| examples 生成链 | `scripts/generate-schemas.ts` + typedoc | 低 | **C** | 依赖 `typescript-json-schema`，方向可取（schema.ts 为源、生成物派生）；工具链不搬 |
| 校验脚本 | `check:schema:ts` / `check:schema:json` / `check:schema:md` | 低 | **C** | 三步「tsc + eslint + prettier」「重新生成后 cmp」「重跑 typedoc 后 cmp」的思路可借鉴给 Tzs 的 `typert` 生成物 |

**不搬**：`docs/` 正文（Markdown 规范文本，引用时手抄关键条款即可）；`scripts/`（生成链）。

### 6.2 OpenViking（AGPL-3.0）

**许可风险必须先处理**：AGPL-3.0 对网络服务构成传染。可行路径有两条——（a）只借鉴算法，代码在 Tzs 侧从零实现（`retrieve/` 的算法都是公开的分层预算，无专利性）；（b）把 `retrieve/` 与 `core/` 两家（共 5416 行）作为独立进程隔离，走进程边界而非 import。**推荐 (a)**：`retrieve/` 的算法本身不复杂（见 4.2 的六步 + 三个公式），从零实现比集成 AGPL 子树风险低。

| 项 | 源码位置 | 复用量 | 分级 | 方案 |
|---|---|---|---|---|
| 分层预算公式 | `retrieve/context_assembler/budget.py:44` | 高 | **C→A 等价重写** | `per_entry_cap = max(1, max_tokens // candidate_count * 2)` 三行逻辑，Tzs 侧用 TS 重写进 `context-forge/budget.ts` 作为新 `planBudget` 模式 |
| 降级而非截断 | `budget.py` docstring 的规则 | 高 | **C→A 等价重写** | 新增 `OverflowStrategy = 'truncate' \| 'downgrade'` 到 `ContextBuildConfig`；默认保持 `'truncate'`（与现状一致），`'downgrade'` 作为可选 |
| 装配六步 | `retrieve/context_assembler/pipeline.py:88` | 中 | **C** | 与 Tzs `pipeline.ts` 五步对照：OpenViking 的 `normalize_quotas` ≈ Tzs 的 `planBudget`；`RecallLedger.load` ≈ Tzs 的 `SelectionLedger`。取「显式 validate 请求」这一步（Tzs 目前无） |
| XML 渲染 | `retrieve/context_assembler/render.py:35` | 中 | **C** | `<memory uri type score detail>` 四属性风格可作 Tzs `formatContextSnippet` 的备选模板；但 Tzs 已有 `<memory>` 片段（`ame-memory/src/inject.ts`），保持一致更重要 |
| 重排回落 | `retrieve/rerank_scoring.py:60` | 高 | **A 等价重写** | 「模型跳过的文档保留 fallback 分数」这条决策必须抄：部分重排失败不能让整批丢掉 |
| 分层枚举 | `core/context.py:34` | 高 | **A 等价重写** | `ContextLevel` 三值是纯常量，重写成 TS enum 无许可问题 |
| URI 命名空间 | `core/namespace.py` 的 `context_type_for_uri` | 中 | **C** | 思路可借（按 URI scheme 判类型）；Tzs 已有 `file:`/`session:` 前缀方案，不替换 |
| 解析期不调 LLM | `parse/parsers/markdown.py` docstring | 高 | **C** | 这是纪律而非代码：Tzs 的 `file-reference-local` 若引入摘要生成，必须在解析期之外 |
| `session/` | 39065 行 | — | **D** | FastAPI/jinja2/pathlock/QueueFS 强耦合 |
| `storage/` | 52170 行 | — | **D** | cupy/cuvs/psycopg2/volcengine 依赖 |
| `parse/` | 19932 行 | — | **D** | tree-sitter 9 语言 + scrapy + pdfplumber |

## 7. 系统集成与架构设计

### 7.1 接口契约

1. **MCP 协议 era**（`TZ/packages/mcp/mcp-client`）——照抄官方 Inspector 的三值模型，**不是**二值开关：
   ```ts
   type McpProtocolEra = 'legacy' | 'auto' | 'modern'
   interface McpClientConfig {
     readonly protocolEra?: McpProtocolEra   // 默认 'legacy'（纯 initialize，不做任何探测）
     readonly pinnedVersion?: string          // 仅 'modern' 生效，默认 LATEST_PROTOCOL_VERSION
   }
   ```
   **为什么是三值而非二值**：官方参考客户端 `docs/docs/draft/tools/inspector/protocol-eras.mdx` 逐字列出三种 era 的行为——`legacy`「Plain `initialize`, no probing at all.」、`auto`「Probe `server/discover` first, and fall back to `initialize` on any non-modern outcome.」、`modern`「Pin exactly `2026-07-28`. No fallback, so a non-modern server fails loudly.」

   **默认必须是 `legacy`，且必须拒绝自动探测**。同一文档的 Note 逐字给了理由：`A debugging tool must not auto-probe. A \`server/discover\` probe stalls against silent legacy stdio servers, and it pollutes the recorded transcript you came here to read.` 这条对 Tzs 同样成立且更强——Tzs 的 `mcp-client` 服务的是普通用户而非调试者，一次对 legacy stdio 服务器的探测会**卡住整个连接**。用户显式选 `auto`/`modern` 才允许探测。

   `modern` 模式下 `server/discover` 除 `supportedVersions` 外还返回 `capabilities`（含 `extensions`）、`instructions`；服务器名与版本在 result 的 `_meta.io.modelcontextprotocol/serverInfo` 里（同文档逐字）。

2. **上下文溢出策略**（`TZ/packages/context/context-forge`）：
   ```ts
   interface ContextBuildConfig {
     // …既有字段…
     readonly overflowStrategy?: 'truncate' | 'downgrade'   // 新增，默认 'truncate'
     readonly tiers?: readonly ContextTier[]                 // 新增，降级模式下必需
   }
   type ContextTier = 'abstract' | 'overview' | 'detail'
   ```

3. **候选来源统一**（`context-forge/src/pipeline.ts` 的 `CandidateSource`）需要新增 `'mcp-resource'`，与既有 `'file'`/`'session'`/`'memory'` 并列。

### 7.2 依赖方向

```
mcp-client ──▶ (protocol types)         // 独立，不依赖 context-forge
context-forge ──▶ mcp-resources (候选供给)
              ──▶ file-reference
              ──▶ ame-memory
              ──▶ session-reference
```

禁止：`mcp-client` import `context-forge`（协议层不该知道装配策略）。

### 7.3 数据结构

```ts
// 新增（context-forge）
interface ContextTier {
  readonly level: 0 | 1 | 2
  readonly suffix: string          // '.abstract.md' | '.overview.md' | ''
  readonly maxChars?: number
}

// 修订（mcp-client）
interface McpRequestMeta {
  readonly 'io.modelcontextprotocol/protocolVersion': string
  readonly 'io.modelcontextprotocol/clientInfo': { name: string; version: string }
  readonly 'io.modelcontextprotocol/clientCapabilities': Record<string, unknown>
}
```

### 7.4 调用流程（按 era 分派）

```
mcp-client.connect(url)
  era = config.protocolEra ?? 'legacy'

  legacy  → 直接走 initialize（既有路径，零改动）
  auto    → 先 server/discover
              ├─ 返回 supportedVersions 含 modern 版本 → 按 modern 处理
              └─ 任何非 modern 结果 → fallback 到 initialize
  modern  → server/discover 必须成功且版本匹配，否则 loudly fail

tools/call 时：
  modern → 请求体带 _meta 三键（protocolVersion/clientInfo/clientCapabilities）
  legacy → 请求体带 Mcp-Session-Id 头

收到 resultType === 'input_required'：
  → 读 inputRequests，逐条产生 elicitation/sampling 响应
  → 带 inputResponses 重试同一请求（复用 requestState）
```

**关键决策**：`input_required` 的重试必须**带原 `requestState`**。源码示例里的 `"requestState": "eyJsb2NhdGlvbiI6Ik5ldyBZb3JrIn0"` 是 base64 的 `{"location":"New York"}`——服务端状态全在这个 opaque 串里，客户端只需原样回传。这意味着 Tzs 不需要为 MRTR 实现任何服务端状态缓存。

## 8. 实施路线与依赖顺序

| 序 | 切片 | 依赖 | 可独立验收 |
|---|---|---|---|
| 1 | `schema/draft/schema.ts` 类型层搬入 | 无 | `tsc --noEmit` 通过 |
| 2 | `McpProtocolEra` 三值 + `_meta` 生成 | 1 | 单测：`legacy` 下**不发** `server/discover`（断言请求序列）；`modern` 下 `_meta` 三键齐全且无 sessionId |
| 3 | `input_required` 重试（带 requestState） | 2 | 单测：模拟 input_required → 校验重试体 |
| 4 | `overflowStrategy` + `ContextTier` | 无（与 1-3 并行） | 单测：截断 vs 降级在同一候选集上的产出差异 |
| 5 | `CandidateSource` 加 `'mcp-resource'` | 3 或 4 | 单测：权重表覆盖新来源 |

## 9. 测试验证与质量要求

**外部参照**：

- MCP：`package.json` scripts 四个校验入口——`check:schema:ts = tsc --noEmit && eslint schema/ && prettier --check "schema/**/*.ts"`、`check:schema:json = tsx scripts/generate-schemas.ts --check`、`check:schema:md`（重跑 typedoc 后 `cmp`）、`check:schema:examples = tsx scripts/validate-examples.ts`。CI `.github/workflows/main.yml` 三步 `npm ci` → `check:schema:ts` → `check:schema:json` → `check:schema:md`；`docs-validate.yml` 另跑 `npx --no-install tsx --test scripts/check-mdx-comments.test.ts`。**没有单元测试**——规范仓的"测试"就是生成物一致性。
- OpenViking：`tests/` 932 个 `test_*.py` / 244682 行；`[tool.pytest.ini_options]` `asyncio_mode = "auto"`、`norecursedirs = ["api_test","oc2ov_test"]`、`addopts = "-v --cov=openviking --cov-report=term-missing"`，marker `integration`/`cli_remote`。目录重心：unit 160、api_test 153、server 94、storage 71、gateway 61、session 58、parse 44、vectordb 27。

**Tzs 侧要求**：

1. 协议类型层用「生成物一致性」测试：把搬运后的 `schema.ts` 的导出名与类型名做快照，任何上游升级必须显式改快照。
2. `overflowStrategy: 'downgrade'` 必须有对照测试：同一候选集在 `'truncate'` 与 `'downgrade'` 下产出不同，且 `'downgrade'` 的每个条目**在语义上完整**（断言无截断标记）。
3. `input_required` 重试用表驱动：`{ resultType, inputRequests, requestState }` 三元组 → 期望的重试请求体。
4. era 分派要有请求序列断言，而不只是结果断言：`legacy` 下第一次请求必须是 `initialize`；`auto` 下必须是 `server/discover` 且失败后能回落到 `initialize`；`modern` 下 `server/discover` 失败必须抛出而非静默降级。这三种序列是「不要自动探测」这条决策的唯一可验证形式。
5. `@tzs/remote-mock`（Tzs 已有）要能按 era 区分请求形状——这是 `mcp-client` 测试的基础设施要求。

## 10. 源码版本与后续维护机制

| 项 | 事实 | 维护动作 |
|---|---|---|
| MCP 版本锚 | `LATEST_PROTOCOL_VERSION = "2026-07-28"`（`schema/draft/schema.ts:30`） | 在 `TZ/packages/mcp/mcp-client/src/protocol/` 的文件头写版本号与关键 SEP 号（2567/2575/2322/2549） |
| MCP 弃用窗口 | `docs/specification/draft/deprecated.mdx:26-29` 四行逐字 `First revision released on or after 2027-07-28`（Roots/Sampling/Logging/Dynamic Client Registration 四项） | 设 2027-07-28 为 `legacy` era 的移除检查点 |
| MCP era 模型 | `docs/docs/draft/tools/inspector/protocol-eras.mdx` 三值 + 默认 `legacy` + 「不自动探测」的 Note | 三值模型与默认值直接抄进 `McpClientConfig`；这条文档是 Tzs 唯一的 era 语义依据 |
| MCP commit | 解包副本，**无 `.git`** | 以 `package.json` version `0.1.0` + `LATEST_PROTOCOL_VERSION` 双锚定（后者更细粒度） |
| OpenViking 版本 | setuptools-scm 生成 `openviking/_version.py`，**解包副本中此文件内容未取证** | 以 `pyproject.toml` 的 classifier `Development Status :: 3 - Alpha` 为成熟度信号；不做版本号锚定，因为不搬代码 |
| OpenViking 许可 | AGPL-3.0 | **每次准备抄代码前重新确认许可**；当前方案是 C 级（仅借鉴算法），无需处理传染 |
| OpenViking commit | 无 `.git` | 同上；算法已记入本报告 4.2 节，脱离源码可复现 |

**升级触发条件**：① MCP 发布 `draft` 的正式版本（当前 `draft` 与 `2026-07-28` 只差 5 行，说明即将冻结）；② 弃用窗口 2027-07-28 到期；③ Tzs 的 `context-forge` 需要支持「按层级供给」的上游数据源（当前所有来源都是扁平的）。

---

**本次交付的边界**：未读 MCP `docs/docs/` 教程正文与 `docs/extensions/` 各子目录；OpenViking 的 `session/compressor_v3`、`service/task_store`、`bot/vikingbot` 仅取目录与 LOC，未读实现。任务书提到的 `vikingbot/bridge` 仓库内**不存在**（仅 `pyproject.toml:289` 有失效的 `"bridge/**/*"` package-data 声明）。MCP 与 OpenViking 均无 `.git`，无法与上游 tag 交叉核对。所有行号为解包副本实测。
