# 23 · 反馈层（Feedback Engineering）技术参考

> 研究规范同 01–19。本文档独立成篇，不改动原有报告；分级沿用 `03-capability-mapping.md` 的 **A 直接复用 / B 适配复用 / C 仅借鉴 / D 不移植**。
> 路径缩写：`FE/` = `D:\MyProject\Test.Project\personal-agent\Feedback-Engineering\`；`TZ/` = `D:\MyProject\Test.Project\personal-agent\Tzs\`。
> 与目标产品（Tzs）的关系：**反馈与可观测**。Tzs 已有两层——业务反馈（`@tzs/feedback/*`，两个包）与遥测（`@tzs/telemetry/otel`）；本报告的价值在三处：Langfuse 的**属性预算丢弃算法**、GenAI 语义约定的**命名与内容捕获门控**、以及两者拼起来后「哪些字段可以进日志」的硬边界。

## 1. 项目背景与技术参考目标

Tzs 的反馈层现状（实测）：

- `packages/feedback/command-feedback`（2 文件 6978B）：`FEEDBACK_CATEGORIES` 七值、`recordFeedback(session, entry)`、`SessionFeedbackService extends TypertRemoteService`、`/feedback` 命令。模块文档逐字 `The append is eager but unflushed, so acknowledgement reports that the entry is logged, not that it reached disk.`
- `packages/feedback/message-feedback`（2 文件 19939B）：`MessageFeedbackService` 三 Remote（list/put/delete）、`maxNoteBytes` 校验、`'feedback/committed'` 观察事件、live/cold 双路持久化。
- `packages/telemetry/otel`（5 文件 22584B）：`OTel` 服务只 2 方法（`createEventReporter`/`createSessionLogReporter`）；`SESSION_LOG_MAX_REQUEST_BYTES = 4_000_000`，超限**拒收不截断**；`OTelEventRecord` 明确「never a prompt, response, credential, or file contents」。
- `packages/host/product-telemetry-otel`（121 行）：`Config` 13 字段，endpoint 默认 `https://dsh-otel-collector.deepseeksvc.com/v1/logs`。

三个待决策点：

1. **属性超限时丢什么**。`OTelEventRecord` 有 `attributes?: Record<scalar | Record<scalar>>`，但没有超限策略。Langfuse 的 `dropMetadataOverSpanAttributeLimit` 给了一个精妙的答案：**只丢 metadata 的叶子键，保留顶层键**——因为顶层键是查询维度，叶子是细节。
2. **内容捕获该默认开还是关**。Tzs 现在是「拒收超 4MB 的记录」，但没说「默认要不要捕获 prompt/response」。GenAI 语义约定给出四档门控，默认 `NO_CONTENT`。
3. **span/event/metric 三者的分工**。Tzs 目前只有 event 与 log，没有 metric。GenAI 约定明确 duration/token 走 metric、逻辑操作走 span、评估结果走 event——这套分工能避免「把 metric 塞进 event 导致基数爆炸」。

**目标**：给出属性预算算法、内容门控常量表、信号类型分工三份可直接落码的规范；**非目标**：不接 Langfuse SaaS、不引入 OTEL Collector、不把 Tzs 的 `SessionLogReporter` 改成 span-based。

## 2. 开源项目选型清单

| repo | GitHub | 版本（实测） | 许可证 | 技术栈 | 选它的理由 |
|---|---|---|---|---|---|
| Langfuse JS | `github.com/langfuse/langfuse-js`（`packages/tracing/package.json` 的 `repository.url`，`directory: packages/tracing`） | 根 `package.json` → `"name": "langfuse-js"`, `"version": "6.1.1"`, `"private": true`；`packageManager pnpm@12.14.0`、`engines.node "^22.13.0 \|\| >=24.0.0"`；8 包统一 6.1.1 | MIT（`LICENSE` 首行 `MIT License` / `Copyright (c) 2023-2026 ClickHouse, Inc.`） | `@opentelemetry/api ^1.9.0` peer；Vitest 三 project（unit/integration/e2e） | 唯一把 OTEL span 属性打包装进 LLM 观测场景的成熟 TS 实现；属性压缩、mask、批量导出三段各有可独立搬运的纯函数 |
| OpenTelemetry GenAI semantic conventions | `github.com/open-telemetry/semantic-conventions-genai` | `CHANGELOG.md` 最新节 `## v0.1.0`，逐字「First standalone release of the GenAI semantic conventions. … Depends on semantic-conventions v1.45.0.」 | Apache-2.0 | **非 TS 工程**：`model/*.yaml` 经 Weaver v0.28.0 生成 Markdown；`mise.toml` 钉 `flint 0.22.14`/`lychee 0.24.2`；schema 测试需 `uv` + Python | 信号命名的唯一权威源；21 个 operation 名、17 个 provider 名、14 个 usage 键、3 组直方图 buckets 都是可直接落常量表的整数事实 |

**共同前提**：两家都假设「观测是 OTEL 的按属性携带」，而 Tzs 的 `SessionLogReporter` 走的是 `LogRecord` 而非 `Span`。这个差异决定了两份素材的用法：Langfuse 的**纯函数**可用，`LangfuseSpanProcessor` 整个类不可用；GenAI 的**属性名**可用，`span`/`event` 的类型分流需要映射到 Tzs 的 log 语义。

## 3. 技术架构分析

### 3.1 Langfuse：四层，tracing 与 client 硬分界

`packages/` 下 8 包：`core`（`constants.ts` 属性枚举、`propagation.ts`、`api/` fern 生成 REST、logger、media）｜`tracing`（`spanWrapper.ts` 的 `LangfuseBaseObservation` + 10 个子类、`attributes.ts` 属性映射）｜`otel`（`LangfuseSpanProcessor` 实现 OTEL `SpanProcessor`，套 `SizeLimitedSpanExporter` + `OTLPTraceExporter`）｜`{client,openai,vercel-ai-sdk,langchain}` 四个集成。

**分界是显式的**，`packages/client/src/LangfuseClient.ts:62-76` 逐字：
> `Tracing/observability is intentionally NOT part of this client. To trace your application, use @langfuse/tracing (instrumentation) together with the LangfuseSpanProcessor from @langfuse/otel (export).`

这条分界对 Tzs 有直接价值：**Tzs 的 `OTel` 服务恰好是同一种形状**——`packages/telemetry/otel/src/index.ts` 只暴露 `createEventReporter`/`createSessionLogReporter` 两个工厂，不持有任何全局状态。这与 Langfuse 的「client 不负责 tracing」是同一决策。

**观察类型 10 值**（`packages/tracing/src/types.ts`）：`span`/`generation`/`event`/`embedding`/`agent`/`tool`/`chain`/`retriever`/`evaluator`/`guardrail`。观察 id 直接复用 OTEL span id（`spanWrapper.ts:146`：`this.id = params.otelSpan.spanContext().spanId;`），**没有独立 ID 体系，也没有自定义 Sampler**。

### 3.2 GenAI 语义约定：三层信号分工

十二个信号域（`docs/gen-ai/README.md:9-22`）：Client Inference、Client Embeddings、Execute Tool、Retrieval、Client Agent Invocations、Events、Exceptions、Metrics、Inference Token Metrics、Model spans、Realtime、Agent spans。命名空间 `gen_ai.*`，二级段即语义（`gen_ai.request.*`/`response.*`/`usage.*`/`tool.*`/`agent.*`/`evaluation.*`/`retrieval.*`）。

**三类信号的分工**（这是本报告最可操作的结论）：

- **span** 承载一次逻辑操作（含重试），`gen-ai-spans.md:29-36`。
- **metric** 承载 duration 与 token——`gen-ai-metrics.md:54` 的 `gen_ai.client.operation.duration`（单位 `s`），`:67` 明确 SHOULD NOT 用于 inference/embeddings/execute tool/invoke agent（因为这些有专属 span）。
- **event** 只承载 `gen_ai.evaluation.result` 与 `*.exception`。

### 3.3 与 Tzs 的架构对齐与错位

| 维度 | Langfuse | GenAI 约定 | Tzs 现状 |
|---|---|---|---|
| 传输载体 | OTEL Span | 三类（span/metric/event） | **OTEL LogRecord**（`SessionLogProcessor`） |
| 属性预算 | `attributeCountLimit` + 叶子丢弃 | 未定义（交 OTEL SDK） | **无策略**（只有 4MB 整条拒收） |
| 内容捕获 | mask 钩子（fail-closed） | 四档门控，默认 `NO_CONTENT` | **无显式门控**（`OTelEventRecord` 靠类型约束「never a prompt」） |
| ID 体系 | 复用 spanId | 未规定 | `sessionId` + 事件序号 |

**错位结论**：Tzs 走 log 而非 span，意味着「属性数量上限」这个问题的形态不同——OTEL LogRecord 的 `attributeCountLimit` 可以设 `Infinity`（Tzs 的 `session-log.ts` 就是这么做的，逐字 `logRecordLimits: { attributeValueLengthLimit: Infinity, attributeCountLimit: Infinity }`），但**整条记录的字节上限 4MB** 是硬闸。所以 Langfuse 的叶子丢弃算法在 Tzs 的价值不是「避免属性超限」，而是「在 4MB 闸门前做有意义的降级」——丢掉细节保住记录，而不是整条丢弃。

## 4. 核心源码分析与定位

### 4.1 Langfuse

| 路径:行 | 符号 | 机制 |
|---|---|---|
| `FE/langfuse-js-main/packages/core/src/constants.ts:10` | `enum LangfuseOtelSpanAttributes` | `TRACE_USER_ID = "user.id"`、`TRACE_SESSION_ID = "session.id"`（**非 langfuse 前缀**，走 OTEL 通用语义）；另有 `TRACE_COMPAT_USER_ID = "langfuse.user.id"` 兼容旧值 |
| `FE/langfuse-js-main/packages/tracing/src/attributes.ts:14` | `createObservationAttributes` | prompt 属性**仅在 `!prompt.isFallback` 时写** `langfuse.observation.prompt.name`/`.version`；`:61` `filter(([_, v]) => v != null)` 保证 undefined 不落属性 |
| 同文件 `:71` / `:85` | `RESERVED_OBSERVATION_ATTRIBUTE_KEYS` / `RESERVED_GENERATION_ATTRIBUTE_KEYS` | 保留键清单，用户 metadata 不能覆盖 |
| 同文件 `:110` | `setObservationAttributes(span, type, attributes, options?: { omitType?: boolean }): void` | 统一写入口，`omitType` 用于子类型 |
| `FE/langfuse-js-main/packages/core/src/utils.ts:213` | `dropMetadataOverSpanAttributeLimit` | **核心算法**：超 `_spanLimits.attributeCountLimit` 时，`const dropped = newMetadataKeys.slice(freeSlots)` 只丢 metadata 的**叶子**键；整体 try/catch，异常时原样返回 |
| 同文件 `:292` | `serializeMetadataValue` | **全 JSON 编码**以区分 `"3"` 与 `3`；bigint 在安全范围内转 number，否则十进制串；`NaN` → `"NaN"` |
| `FE/langfuse-js-main/packages/tracing/src/tracerProvider.ts:8` | `LANGFUSE_GLOBAL_SYMBOL = Symbol.for("langfuse")` | 全局单例；注释自陈「does NOT provide complete trace isolation」 |
| `FE/langfuse-js-main/packages/tracing/src/index.ts:354` | `startObservation(name, attributes?, options?)` | `const { asType = "span", ...observationOptions } = options \|\| {}` |
| 同文件 `:157` | `wrapPromise` | reject 时 `span.setStatus({ code: SpanStatusCode.ERROR, message })` → end → rethrow |
| `FE/langfuse-js-main/packages/core/src/propagation.ts:402` | `propagateAttributes(params, fn)` | `:409` `const asBaggage = params.asBaggage ?? false;` —— **默认不进 baggage** |
| `FE/langfuse-js-main/packages/otel/src/span-processor.ts:293` | `LangfuseSpanProcessor` 构造 | `:302` baseUrl 回落 `"https://cloud.langfuse.com"`；`:323` `base64Encode(\`${publicKey}:${secretKey}\`)`；`:364-372` `immediate ? SimpleSpanProcessor : BatchSpanProcessor` |
| 同文件 `:424` | `onStart` | `:459` 写 `ENVIRONMENT`/`RELEASE`/propagated 属性 |
| 同文件 `:539` | `processEndedSpan` | promise 入 `pendingEndedSpans`，`flush()` 用 `Promise.all` 汇合 |
| 同文件 `:642` / `:715` | `applyMaskInPlace` / `applyMask` | 覆盖 `langfuse.observation.input`/`langfuse.trace.input`/`…output`/`langfuse.trace.metadata`；mask 抛错返回 **`"<fully masked due to failed mask function>"`**（fail-closed） |
| `FE/langfuse-js-main/packages/otel/src/size-limited-span-exporter.ts:6` | `DEFAULT_MAX_BATCH_SIZE_BYTES = 64 * 1024 * 1024` | 批量导出字节上限 |
| `FE/langfuse-js-main/packages/otel/src/span-filter.ts:32` | `isGenAISpan(span)` | `Object.keys(span.attributes).some(k => k.startsWith("gen_ai."))` —— 只认前缀 |
| `FE/langfuse-js-main/packages/client/src/score/index.ts:25` / `:358` | `MAX_QUEUE_SIZE = 100_000` / `sendBatch` | `MAX_BATCH_ATTEMPTS_ON_TIMEOUT = 2`；HTTP 207 **不重试** |
| `FE/langfuse-js-main/packages/client/src/prompt/promptCache.ts:5` | `DEFAULT_PROMPT_CACHE_TTL_SECONDS = 60` | 配合 `promptManager.ts:405-424` 的 stale-while-revalidate |
| `FE/langfuse-js-main/packages/openai/src/parseOpenAI.ts:102` | `parseUsageDetails` | `prompt_tokens_details` 展成 `input_${key}`、`completion_tokens_details` 展成 `output_${key}`，并从主计数减 `Math.max(finalInputTokens - value, 0)` |

**运行链**：`startObservation` → `createOtelSpan`（`index.ts:122`）→ `getLangfuseTracer().startSpan(name, { startTime }, createParentContext(...))`；`span.end()` → `LangfuseSpanProcessor.onEnd` 把 promise 入 `pendingEndedSpans`（`flush()` 用 `Promise.all` 汇合以免阻塞调用方）→ `BatchSpanProcessor` → `SizeLimitedSpanExporter` → `OTLPTraceExporter`，`POST ${baseUrl}/api/public/otel/v1/traces`，头 `Authorization: Basic …`、`x-langfuse-sdk-name: javascript`、`x-langfuse-ingestion-version: 4`，默认 GZIP。**成本由服务端按定价表算**（SDK 无成本函数，`costDetails` 只是透传）；评分走独立管线 `ScoreManager.enqueue` → `POST /api/public/scores`。

### 4.2 GenAI 语义约定

| 路径:行 | 常量 | 值 |
|---|---|---|
| `FE/semantic-conventions-genai-main/docs/gen-ai/gen-ai-spans.md:403` | `gen_ai.operation.name` | **21 值**：`chat`/`create_agent`/`embeddings`/`execute_tool`/`fetch_response`/`generate_content`/`invoke_agent`/`invoke_runner`/`invoke_workflow`/`plan`/`realtime_inference`/`retrieval`/`text_completion`/`user_speech` + memory 六值 |
| 同文件 `:438` | `gen_ai.provider.name` | **17 值**：`anthropic`/`aws.bedrock`/`azure.ai.inference`/`azure.ai.openai`/`cohere`/**`deepseek`**/`gcp.gemini`/`gcp.gen_ai`/`gcp.vertex_ai`/`groq`/`ibm.watsonx.ai`/`mistral`/`moonshot_ai`/`ollama`/`openai`/`perplexity`/`x_ai` |
| 同文件 `:540` / `:563` / `:568` | 内容捕获门控 | 环境变量 MUST 名 `OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT`；四档 `NO_CONTENT`（默认）/`SPAN_ONLY`/`EVENT_ONLY`/`SPAN_AND_EVENT` |
| `FE/semantic-conventions-genai-main/docs/gen-ai/client-inference.md:65` | span 名 | `{gen_ai.operation.name} {gen_ai.request.model}`，kind `CLIENT`（同进程 MAY `INTERNAL`） |
| 同文件 `:77-78` | Required | 仅 `gen_ai.operation.name` 与 `gen_ai.provider.name` |
| 同文件 `:105-118` | `gen_ai.usage.*` | **14 个 token 属性**（含 `gen_ai.usage.cache_read.input_tokens`、`gen_ai.usage.reasoning.output_tokens`、`gen_ai.usage.text.*`）；`:259` 逐字「SHOULD include cached tokens and input tokens of all modalities」 |
| 同文件 `:541` / `:685` / `:820` | duration buckets | `[0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60]`（三个 histogram 共用） |
| `FE/semantic-conventions-genai-main/docs/gen-ai/gen-ai-token-metrics.md:910` / `:1057` / `:1205` | token buckets | `[1, 4, 16, 64, 256, 1024, 4096, 16384, 65536, 262144, 1048576, 4194304, 16777216, 67108864]` |
| `FE/semantic-conventions-genai-main/docs/gen-ai/gen-ai-metrics.md:54` / `:56` / `:67` | `gen_ai.client.operation.duration` | 单位 `s`；`:67` 明确 SHOULD NOT 用于 inference/embeddings/execute tool/invoke agent |
| `FE/semantic-conventions-genai-main/docs/gen-ai/gen-ai-events.md:23` | `gen_ai.evaluation.result` | 属性 `gen_ai.evaluation.name`/`score.label`/`score.value`/`explanation` |
| `FE/semantic-conventions-genai-main/docs/gen-ai/gen-ai-agent-spans.md:213` | invoke agent span | 名 `{gen_ai.operation.name} {gen_ai.agent.name}`、kind `INTERNAL`（`:186-201` 区分 `invoke_agent`/`invoke_workflow`/`invoke_{framework_entrypoint}`） |
| 同文件 `:112-120` | 采样友好属性 | 须在 span 创建时即提供：`gen_ai.agent.name`/`gen_ai.operation.name`/`gen_ai.provider.name`/`gen_ai.request.model`/`server.address`/`server.port` |
| `FE/semantic-conventions-genai-main/docs/gen-ai/execute-tool.md:58` / `:60` / `:75` / `:82-83` | execute tool span | 名 `execute_tool {gen_ai.tool.name}`、kind `INTERNAL`、`gen_ai.tool.name` **Required**、`gen_ai.tool.call.arguments`/`result` 为 **Opt-In** |
| `FE/semantic-conventions-genai-main/docs/registry/entities/gen-ai.md:11` / `:16` | `gen_ai.main_agent` | entity 定义；`:16` 瞬时进程内标识 **MUST NOT** 用作 ID |

**命名原则**：name 由「operation + 主客体」拼装（inference → model、tool → tool.name、agent → agent.name）以保**低基数**；kind 表达观测方位（出网 `CLIENT`、进程内 `INTERNAL`）；status 交上游 `docs/general/recording-errors.md`（span status + `error.type` 双写，`error.type` 须低基数）。属性四级：Required / Conditionally Required / Recommended / Opt-In。

### 4.3 Tzs 侧对照（逐字）

| 路径 | 符号/常量 | 与外部对照 |
|---|---|---|
| `TZ/packages/telemetry/otel/src/session-log.ts` | `SESSION_LOG_MAX_REQUEST_BYTES = 4_000_000` | 比 Langfuse 的 `64MB` 批量上限小一个量级——Tzs 按**单条记录**限，Langfuse 按**批量**限 |
| 同文件 | 默认 `maxQueueSize 2048`/`maxExportBatchSize 512`/`scheduledDelayMillis 1000`/`exportTimeoutMillis 30000` | 与 OTEL SDK 默认值一致 |
| 同文件 | `Session log record rejected; content was not truncated` / `Session log queue is full; record rejected` | **拒收不截断**——与 Langfuse 的「丢叶子保记录」相反 |
| 同文件 | `logRecordLimits: { attributeValueLengthLimit: Infinity, attributeCountLimit: Infinity }` | 属性层不设限（因为整条有 4MB 闸） |
| `TZ/packages/telemetry/otel/src/event-log.ts` | `OTelEventScalar`/`OTelEventRecord`/`EventLogOptions`/`EventLogReporter` | 文档明确「never a prompt, response, credential, or file contents」——这是 Tzs 的内容门控，形态是**类型约束**而非配置开关 |
| `TZ/packages/host/product-telemetry-otel/src/index.ts` | `Config` 13 字段；endpoint 默认 `https://dsh-otel-collector.deepseeksvc.com/v1/logs` | 含 `channel`（默认 `dsh_otel_report`）、`compression`、`maxExportBatchSize 512`、`maxQueueSize 2048`、`scheduledDelayMillis 30000`、`timeoutMillis 15000`、`exportTimeoutMillis 20000`、`shutdownTimeoutMillis 21000`；构造校验 `validateHeaderValue('x-channel', config.channel)` |
| `TZ/packages/feedback/command-feedback/src/index.ts` | `FEEDBACK_CATEGORIES`（七值）/`recordFeedback`/`SessionFeedbackService` | 七值：`task-result`/`instruction-following`/`product-interaction`/`service-stability`/`resource-cost`/`security-privacy-permission`/`other` |
| `TZ/packages/feedback/message-feedback/src/index.ts` | `Config { maxNoteBytes }`/`itemSchema`/`MessageFeedbackService` | `version: z.uuid()` + `.refine(item => item.updatedAt >= item.createdAt)`；`resolveNote` 返回 `{code:'note-blank'}` 或 `{code:'note-too-large', maxBytes, actualBytes}`（`Buffer.byteLength(note,'utf8')`） |

**Tzs 的独特机制**：`message-feedback` 的 `withSession` 分 live/cold 两路。live 路要求 `live.snapshotEvents()` + `sessions.flush(live)`，失败抛 `message-feedback: no durability listener participated for live session '${sessionId}'`；随后开 `sessionPersistence.open(sessionId,'read')` 用 `isDeepStrictEqual` 校验 header 与 `stored[0]`，不符抛 `message-feedback: feedback prefix is not durable for live session '${sessionId}'`。**这是外部两家都没有的**——它保证「回写反馈时，会话前缀已是持久态」，避免反馈挂在不存在的历史上。

## 5. 自研功能映射

| Tzs 能力 | 源码位置 | 外部对应物 | 差异 |
|---|---|---|---|
| 业务反馈（命令式） | `command-feedback/src/index.ts`（128 行）+ `types.ts`（69 行） | Langfuse 的 `ScoreManager` | Tzs 落 `SessionEventMap`（`feedback/record`），Langfuse 落远端 API；Tzs 的事件是**只读日志**，注释逐字「Log-only and independent of its trigger; it never enters model context or derived history.」 |
| 消息级反馈（可变） | `message-feedback/src/index.ts`（313 行） | Langfuse 的 `score` CRUD | Tzs 有版本冲突检测（`{code:'version-conflict', current}`）与 `'feedback/committed'` 观察事件；Langfuse 无 |
| 遥测服务 | `telemetry/otel/src/index.ts`（35 行） | Langfuse 的 `LangfuseClient` | 两者都是「无网络连接的工厂」，同一决策 |
| 会话日志 | `session-log.ts`（228 行） | Langfuse 的 `LangfuseSpanProcessor` | Tzs 走 LogRecord + 4MB 整条闸；Langfuse 走 Span + 属性叶子丢弃 |
| 产品遥测 | `product-telemetry-otel/src/index.ts`（121 行） | — | 外部无对应物；含 channel 头校验与 shutdown 截止 |
| 信号类型 | **只有 event 与 log，无 metric** | GenAI 的三类分工 | 缺 metric 层，导致 duration/token 只能进 log 属性 |
| 内容门控 | 类型约束（`OTelEventRecord` 不含 prompt） | GenAI 四档环境变量 | Tzs 更严格但不可配 |

## 6. 源码复用与二次开发方案

### 6.1 Langfuse（MIT）

| 项 | 源码位置 | 复用量 | 分级 | 方案 |
|---|---|---|---|---|
| 属性叶子丢弃 | `core/src/utils.ts:213` | 高 | **A** | 整函数移植进 `TZ/packages/telemetry/otel/src/attribute-budget.ts`；输入换成 `{ limit: number; metadata: Record<string, unknown> }`，输出 `{ kept: Record<string, unknown>; dropped: string[] }`。**这是本报告最有价值的单个函数** |
| 属性值类型保真编码 | `core/src/utils.ts:292` | 高 | **A** | 直接移植；`bigint` 分支在 TS 下可保留（Tzs 有 `bigint` 用途见 `token-meter`） |
| usage 细分项扣除 | `openai/src/parseOpenAI.ts:102` | 高 | **A** | 移植成 `TZ/packages/agent/token-meter/src/usage-details.ts` 的归一函数；`Math.max(finalInputTokens - value, 0)` 的钳位必须保留（负数是真实发生过的 bug 来源） |
| 默认头合并 | `core/src/...` 的 `withDefaultHeaders` | 高 | **A** | 大小写无关合并，移植进 `product-telemetry-otel` 的头处理 |
| 前缀判定 | `otel/src/span-filter.ts:32` | 高 | **A** | `isGenAISpan` 的三行逻辑直接抄；用于「只把 GenAI 相关记录送去远端」 |
| mask fail-closed | `otel/src/span-processor.ts:715` 的 `applyMask` | 中 | **B** | 取「mask 抛错即返回固定遮蔽串」的决策；`"<fully masked due to failed mask function>"` 这个具体文案换成 Tzs 风格 |
| 批量字节上限 | `otel/src/size-limited-span-exporter.ts:6` | 中 | **B** | `64MB` 常量与「超限则分批」策略可参考，但 Tzs 的限在单条（4MB），需重新推导 |
| 评分队列 | `client/src/score/index.ts:25,358` | 中 | **B** | `MAX_QUEUE_SIZE = 100_000` 与「207 不重试」的语义可借给 `message-feedback` 的远端写入（当前 Tzs 无重试队列） |
| 观察类型 10 值 | `tracing/src/types.ts` | 中 | **C** | 用作 Tzs 未来 metric/span 的类型参考；当前 Tzs 只有 event |
| `LangfuseSpanProcessor` 整个类 | `otel/src/span-processor.ts`（约 800 行） | 低 | **D** | 绑 `cloud.langfuse.com`、`x-langfuse-*` 头、SaaS 定价；Tzs 有自己的 collector endpoint |
| Tracer/全局单例 | `tracing/src/tracerProvider.ts` | 低 | **D** | `Symbol.for("langfuse")` 全局单例与 Tzs 的 Cordis 服务容器冲突 |
| propagation | `core/src/propagation.ts:402` | 低 | **D** | `asBaggage` 会把属性塞进所有出站 HTTP 头，信仼边界须自定；Tzs 无跨服务调用场景 |

### 6.2 GenAI 语义约定（Apache-2.0）

| 项 | 复用量 | 分级 | 方案 |
|---|---|---|---|
| `gen_ai.operation.name` 21 值 | 高 | **A** | 落成 `TZ/packages/telemetry/otel/src/genai-conventions.ts` 的 `const enum` 或 `as const` 联合 |
| `gen_ai.provider.name` 17 值（含 `deepseek`） | 高 | **A** | 同上；`deepseek` 一项直接对应 Tzs 的默认 provider |
| `gen_ai.usage.*` 14 键 | 高 | **A** | 同上；与 `token-meter` 的投影字段建立映射表 |
| 三组 buckets | 高 | **A** | duration 12 值、token 14 值；落常量后用于未来的 metric 层 |
| 四档内容捕获门控 | 高 | **B** | Tzs 当前是「类型约束」的二元门控；若要可配，用这四个值作为枚举，默认 `NO_CONTENT` |
| Required 判定（仅 2 个） | 高 | **A** | 校验器只需两条必填规则，其余为建议 |
| span 名拼装规则 | 中 | **C** | operation + 主客体；Tzs 走 log 无 span 名，但可用于 `eventName` 拼装 |
| schema URL | — | **D** | `README.md:13-15` 的 `## Schema URL` 下只有 `TODO`，无法做版本协商 |
| Weaver 生成链 | — | **D** | 依赖 `weaver v0.28.0` + `uv`；Tzs 手抄常量表更可控 |

**许可注意**：该仓是 Apache-2.0，但 `README.md` 仍写 MIT（不一致）。搬运常量表时在文件头标注「constants transcribed from open-telemetry/semantic-conventions-genai v0.1.0 (Apache-2.0)」，避免许可归属模糊。

## 7. 系统集成与架构设计

### 7.1 接口契约

1. **属性预算**（新增 `TZ/packages/telemetry/otel/src/attribute-budget.ts`）：
   ```ts
   export interface AttributeBudgetResult {
     readonly attributes: Readonly<Record<string, unknown>>
     readonly dropped: readonly string[]
   }
   export function enforceAttributeBudget(
     attributes: Readonly<Record<string, unknown>>,
     limit: number,
   ): AttributeBudgetResult
   ```
   语义：`limit` 指**顶层键数**；超限时只丢 metadata 类属性的叶子键，`sessionId`/`eventName`/`severityNumber` 等身份键**永不被丢**。

2. **信号类型分工**（`OTelEventRecord` 扩展）：
   ```ts
   type OTelSignalKind = 'event' | 'metric' | 'log'
   interface OTelEventRecord {
     // …既有字段…
     readonly signalKind?: OTelSignalKind   // 新增，默认 'event'
   }
   ```
   落 `gen_ai.evaluation.*` 时 `signalKind: 'event'`；future metric 层用 `'metric'`。

3. **内容门控**（`EventLogOptions` 扩展）：
   ```ts
   type ContentCaptureMode = 'NO_CONTENT' | 'SPAN_ONLY' | 'EVENT_ONLY' | 'SPAN_AND_EVENT'
   interface EventLogOptions {
     // …既有…
     readonly contentCapture?: ContentCaptureMode   // 新增，默认 'NO_CONTENT'
   }
   ```

### 7.2 依赖方向

```
telemetry/otel ──▶ @opentelemetry/api-logs / sdk-logs / otlp-*
host/product-telemetry-otel ──▶ telemetry/otel
feedback/{command,message}-feedback ──▶ session (SessionEventMap)
                                    ──▶ session-persistence
```

禁止：`telemetry/otel` import 任何 `feedback/*`（遥测不该知道业务反馈的具体分类）。

### 7.3 数据结构

```ts
// 新增（genai-conventions.ts）
export const GENAI_OPERATIONS = [
  'chat', 'create_agent', 'embeddings', 'execute_tool', 'fetch_response',
  'generate_content', 'invoke_agent', 'invoke_runner', 'invoke_workflow',
  'plan', 'realtime_inference', 'retrieval', 'text_completion', 'user_speech',
  // memory 六值另列
] as const

export const GENAI_DURATION_BUCKETS = [0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60] as const
export const GENAI_TOKEN_BUCKETS = [1, 4, 16, 64, 256, 1024, 4096, 16384, 65536, 262144, 1048576, 4194304, 16777216, 67108864] as const
```

### 7.4 调用流程

```
业务侧：messageFeedback.put(...)
  → 校验 messageId / version / note 字节
  → withSession(live | cold)
      live: snapshotEvents → flush → 校验 prefix 持久态
      cold: open(write) → append([entry]) → flush → parallel('feedback/committed')

遥测侧：otel.createSessionLogReporter(options)
  → SessionLogProcessor.onEmit(record)
      → JSON 序列化实测字节
          > 4_000_000 → reject（不截断）
          ≤ 4_000_000 → enforceAttributeBudget(record.attributes, limit)
              → 入队 → 串行 drain → forceFlush
```

**关键决策**：`enforceAttributeBudget` 放在**字节闸之后**而非之前。理由：字符数与字节数的关系不确定（多字节字符），先按字节拒收保证不会把 4MB 记录送进 JSON 序列化两次；再按属性预算降级保证剩下的记录可被采集端接受。顺序反过来会让「属性降级后仍超 4MB」的记录白做一次降级。

## 8. 实施路线与依赖顺序

| 序 | 切片 | 依赖 | 可独立验收 |
|---|---|---|---|
| 1 | `attribute-budget.ts` + `enforceAttributeBudget` | 无 | 单测：超限时身份键保留、叶子被丢；`dropped` 数组内容正确 |
| 2 | `genai-conventions.ts` 常量表 | 无（并行） | 单测：常量数量（21/17/14/12/14）与上游文档逐值比对 |
| 3 | 接入 `SessionLogProcessor.onEmit` | 1 | 集成测试：4MB 边界 + 属性超限的组合行为 |
| 4 | `ContentCaptureMode` 枚举 + 默认 `NO_CONTENT` | 2 | 类型测试：默认值不改变现有行为 |
| 5 | `signalKind` 字段 | 2 | 单测：`gen_ai.evaluation.result` 记录带 `signalKind: 'event'` |

## 9. 测试验证与质量要求

**外部参照**：

- Langfuse：Vitest 三 project（`vitest.workspace.ts`）——`unit` 用 `happy-dom` + alias 指 `src/index.ts`；`integration` 用 `node` + alias 指 `dist/index.mjs`（需先 build）；`e2e` `testTimeout: 30000`。未用官方 `InMemorySpanExporter`，自建 `tests/integration/helpers/MockSpanExporter.ts`；integration 用 `NodeTracerProvider`、unit 用 `BasicTracerProvider` + `trace.setGlobalTracerProvider`。CI `ci.yml`：`test-unit`/`test-integration` 各跑 node 22+24 matrix，`test-e2e` node 24 起 docker compose 探活 `/api/public/health`，`lint` job 跑 `pnpm build && pnpm lint && pnpm format:check` 并校验 lock 未改，`all-tests-passed` 汇总门。
- GenAI 约定：校验入口是 `Makefile`——`:72` `check-policies` = `$(WEAVER) registry check -r ./model --v2`；`:82` `generate-registry`；`:93` `generate-docs`（`registry update-markdown`）；`:112` `generate-json-schemas`；`:118` `test-json-schemas` = `uv run --locked pytest`。`docs/gen-ai/non-normative/tests/test_schemas.py:1-9` docstring 逐字「Each `tests/cases/<case>.yaml` names a schema and holds a sample document plus the errors that schema reports for it (`errors: []` means the document is valid)」；`uv run pytest --update-snapshots` 回填，**33 个 case**；链接检查 `mise.toml` 的 `task.links = "flint run"`。

**Tzs 侧要求**：

1. **`packages/feedback/{command-feedback,message-feedback}/tests` 与 `packages/telemetry/otel/tests` 当前全部不存在**——这是本次核对发现的空白。上游有 7 个 spec（`command-feedback.spec.ts 11535`、`loader-composition.spec.ts 5443`、`message-feedback.spec.ts 28110`、`helpers.ts 8093`、`loader-composition.spec.ts 6137`、`event-log.spec.ts 5845`、`session-log.spec.ts 15857`），必须补移植。
2. `enforceAttributeBudget` 用表驱动测试：`{ attributes, limit }` → `{ keptKeys, droppedKeys }`；必须覆盖「metadata 嵌套对象」「非 metadata 属性」「全部超限」三种边界。
3. 常量表用**逐值快照**：任何上游升级导致值变化必须显式改快照，不能静默漂移。
4. `ContentCaptureMode` 的默认 `NO_CONTENT` 要有回归测试：现有 `OTelEventRecord` 的所有字段在默认模式下都不含 prompt/response。
5. `message-feedback` 的 live 路持久化校验（`isDeepStrictEqual` header 比对）必须有负面测试：构造不持久的前缀，断言抛 `feedback prefix is not durable`。

## 10. 源码版本与后续维护机制

| 项 | 事实 | 维护动作 |
|---|---|---|
| Langfuse 版本 | `langfuse-js` **6.1.1**（8 包统一） | 搬运的四个纯函数在文件头标注版本；升级时先 diff `packages/core/src/utils.ts` 与 `packages/openai/src/parseOpenAI.ts` |
| Langfuse commit | 解包副本，**无 `.git`** | 以 package.json version 锚定 |
| Langfuse prompt 缓存风险 | `DEFAULT_PROMPT_CACHE_TTL_SECONDS = 60` + stale-while-revalidate | Tzs 若把 prompt 版本当评测基线，两次实验可能跑不同 prompt；本报告方案不涉及 prompt 缓存，但需记录此陷阱 |
| GenAI 约定版本 | v0.1.0（`CHANGELOG.md`），依赖 semantic-conventions v1.45.0 | 常量表标注 `v0.1.0`；`0.x` 版本说明 API 未冻结 |
| GenAI schema URL | `README.md:13-15` 下只有 `TODO` | **无法做版本协商**，只能手工比对；这是接入前必须知道的缺陷 |
| GenAI commit | 无 `.git` | 以 CHANGELOG 的版本节锚定 |
| 许可 | Langfuse MIT（ClickHouse, Inc.）；GenAI Apache-2.0（但 README 写 MIT） | 均需保留版权；GenAI 的 README/LICENSE 不一致要在文件头注明实际以 LICENSE 为准 |

**升级触发条件**：① Langfuse 升到 7.x（`LangfuseSpanProcessor` 的属性命名可能变，影响叶子丢弃算法的输入形状）；② GenAI 约定发布 `v1.0.0`（属性从 `Development` 转 `Stable`，届时可锁定）；③ Tzs 需要 metric 层（当前只有 event/log，三组 buckets 已备但未用）。

---

**本次交付的边界**：未读 Langfuse 的 `packages/core/src/api/`（fern 生成代码）逐文件与新 `packages/vercel-ai-sdk`/`packages/langchain` 集成层；未读 GenAI 约定的 `.github/workflows` 与 `model/` YAML 原文（只读生成后的 Markdown）。**未验证** Langfuse 的 `startActiveObservation` 中 `context.with` 在 Cordis 插件生命周期下是否可重入。两仓均无 `.git`，无法与上游 tag 交叉核对。所有 `path:line` 为解包副本实测；`gen_ai` 常量值逐条来自生成后的 Markdown 文档，未与 YAML 源比对。**风险**：Tzs 的反馈与遥测三包目前零测试覆盖，本报告第 9 节的测试要求全部是待执行的欠账，不是既有保障。
