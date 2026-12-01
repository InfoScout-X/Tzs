# 29. Feedback Engineering 源码级通读报告

> 研究对象：`Feedback-Engineering\langfuse-js-main` 与 `semantic-conventions-genai-main`。
>
> 证据口径：实际阅读 Langfuse tracing、OTel processor、client 等核心源码，以及 GenAI 语义约定的 model、metrics、reference 和模板。未运行构建或测试。

## 1. 结论先行

1. Langfuse JS 是完整的观测与评估客户端 SDK，涵盖 Trace/Observation、OTel 导出、Prompt、Dataset、Score、Experiment 与媒体处理；它不是本地 Agent 反馈裁决器。
2. `semantic-conventions-genai-main` 是 OpenTelemetry GenAI 语义约定开发仓库，定义 Agent、模型调用、工具、检索、MCP/A2A 的 span、metric、event 与属性；不是采集 Agent。
3. Tzs 应建立**本地结构化运行事件为真源，OTel 为标准导出，Langfuse 为可选后端**的三层结构。不能让 Langfuse 网络可用性影响 Agent 主事务。
4. 语义约定当前 manifest 明确标为 `development`、schema 为 `0.2.0-unreleased`，字段应经 Tzs 内部别名层隔离，不能将开发态名称永久写入所有业务表。
5. 两仓库根许可分别为 MIT 与 Apache-2.0；这解决的是代码/规范使用授权，不解决遥测隐私、数据驻留和用户授权。

## 2. Langfuse JS：源码组成

根 `package.json` 显示当前快照版本 `6.1.1`、许可 MIT、Node `^22.13.0 || >=24.0.0`，采用 pnpm/Turbo，多包包括：

| 包 | 实际职责 |
|---|---|
| `packages/core` | API client、media、propagation 与公共类型 |
| `packages/tracing` | `startObservation`、`startActiveObservation`、`observe`、span wrappers |
| `packages/otel` | SpanProcessor、导出过滤、大小限制、媒体处理 |
| `packages/client` | Prompt、Dataset、Score、Experiment、Media 管理器 |
| `packages/openai` | OpenAI 调用观测与请求/响应解析 |
| 其他包 | Browser、LangChain、Vercel AI SDK 等适配 |

`packages/tracing/src/spanWrapper.ts:64-74` 的 `LangfuseObservation` 联合类型覆盖 span、generation、event、agent、tool、chain、retriever、evaluator、guardrail、embedding。这与 Agent 运行事件的类型划分高度匹配，但不代表每个类型都必须成为 Tzs 的业务实体。

## 3. Tracing 到 Langfuse 的真实链路

### 3.1 Observation 封装

`packages/tracing/src/index.ts` 提供 `startObservation`、`startActiveObservation` 和 `observe` 等入口；`spanWrapper.ts` 用包装类统一 ID、traceId、属性更新、子 Observation 与 end 生命周期，并落到 OTel Span。

推荐 Tzs 映射：

```text
Run / Assignment        → trace / agent observation
ReactLoop iteration     → turn span
LLM request             → generation
Tool/Effect execution   → tool / span
Memory retrieval        → retriever
Snapshot/Guardrail      → guardrail / event
本地评分与验收           → evaluator / score
```

该映射是可观测投影，不能反向要求 Store 保存 Langfuse 专有对象。

### 3.2 导出器配置与降级边界

`packages/otel/src/span-processor.ts:250` 的 `LangfuseSpanProcessor` 持有 pendingEndedSpans、API client、内部 processor、MediaService、mask 和 shouldExportSpan。

构造函数实际行为包括：

- 从构造参数或 `LANGFUSE_*` 环境变量读取 public/secret key 和 baseUrl；
- 未配置 exporter 且缺 key 时记录 warning，后续导出会失败；
- 默认 OTLP endpoint 为 `${baseUrl}/api/public/otel/v1/traces`；
- 默认设置超时与 gzip，可用 SizeLimitedSpanExporter 限制批次大小；
- `exportMode === "immediate"` 使用 SimpleSpanProcessor，否则使用 BatchSpanProcessor；
- 支持 mask、span 过滤、environment、release、mediaUploadEnabled。

因此 Tzs 必须将导出放在事务之后：本地事件先提交，遥测队列异步消费；mask 在导出前执行；导出失败只影响 telemetry 状态，不回滚 Run。

### 3.3 Client 不是只有 Trace

`packages/client/src/LangfuseClient.ts:102` 的 `LangfuseClient` 组合 `PromptManager`、`DatasetManager`、`ScoreManager`、`MediaManager` 和 `ExperimentManager`。其中 Experiment 支持数据项、task、evaluator、runEvaluator、自动追踪与结果格式化。

可直接借鉴的是评估任务契约：固定 dataset 版本、输入、期望输出、执行器、评分器和实验 ID。不能把远端 Prompt Manager 作为本地每次模型调用的同步硬依赖；应使用版本化缓存、离线默认 prompt 和明确过期策略。

## 4. GenAI Semantic Conventions：可复用的字段契约

### 4.1 规范状态

`model/manifest.yaml` 写明：

- 名称为 `semantic-conventions-genai`；
- 覆盖 LLM inference、agents、tool calling、embeddings 与 MCP；
- schema URL 含 `semconv-genai-dev/0.2.0-unreleased`；
- `stability: development`；
- 依赖 OpenTelemetry semantic-conventions `1.45.0` model。

这表明该快照可用于对齐前沿字段，但需要版本钉住和升级审查。

### 4.2 属性、指标与场景

`model/gen-ai/spans.yaml` 定义 usage、cache token、conversation.id、operation.name、finish reasons、model 等属性及 requirement level；`model/gen-ai/metrics.yaml` 包括：

- client/server inference duration；
- time to first chunk / first token；
- time per output chunk/token；
- invoke agent duration、inference calls、tool calls；
- execute tool duration；
- retrieval duration。

`model/a2a` 与 `model/mcp` 还覆盖 Agent 间协议和 MCP 相关信号。`reference/scenarios` 中有多个真实框架场景，`reference/src/semconv_genai/conformance.py` 等提供一致性检查入口；`templates/registry` 用 Jinja/Weaver 模板生成 registry 文档和 YAML。

这些 reference scenario 是观测契约测试素材，不是对应框架的可复用实现。

### 4.3 Tzs 内部指标建议

即使不接 Langfuse，也应先在本地记录：

- `run.duration`、`run.iterations`、`run.terminal_reason`；
- `llm.duration`、`llm.ttft`、input/output/cache tokens；
- `tool.duration`、结果状态、错误类别、是否审批；
- `context.build.duration`、候选数、入选数、预算与降级；
- `memory.retrieve.duration`、召回数、served 数；
- `effect.retry`、导出队列长度与导出失败数。

内部字段使用稳定 Tzs 名称，exporter 再映射到指定版本的 GenAI 约定。

## 5. 反馈与观测的职责边界

| 数据 | 本地是否必需 | 远端发送策略 |
|---|---|---|
| Run/Tool/Effect 状态与错误 | 必需，用于恢复与审计 | 可只发摘要和关联 ID |
| 用户消息、工具正文、文件路径 | 本地按权限保存 | 默认不发送或先 mask |
| Token、延迟、状态码 | 必需指标 | 可聚合发送 |
| Prompt 版本、模型与策略版本 | 必需，用于回放 | 可发送非敏感版本号 |
| 评分与人工反馈 | 必需关联到 run/item | 用户选择项目后发送 |
| API key、session token、凭据 | 不进入普通事件正文 | 禁止导出 |

`traceIncludeSensitiveData` 类配置不能替代数据分类。Tzs 应在事件生成时标记敏感级别，在 exporter 再做一次 deny-by-default 过滤。

## 6. 复用决策表

| 资产 | 决策 | 理由 |
|---|---|---|
| Langfuse `tracing` API 形态 | 参考，不强制依赖 | 简洁但需映射到 Tzs 事件 |
| Langfuse OTel SpanProcessor | 作为可选 adapter 或参考其实现 | 已有批处理、mask、过滤、超时与大小限制 |
| Langfuse Prompt/Dataset/Score/Experiment | 远端可选评估能力 | 不能阻塞本地执行 |
| GenAI span/metric 名称 | 锁定版本后映射 | 当前为 development，不应散落硬编码 |
| Reference scenarios | 转成离线契约测试 | 验证字段，不引入所有框架 |
| 远端观测失败阻断 Run | 禁止 | 主事务与反馈网络解耦 |

## 7. 接口与异常契约建议

```ts
interface TelemetrySink {
  publish(event: TzsObservabilityEvent): Promise<void>;
  flush(signal?: AbortSignal): Promise<void>;
  close(): Promise<void>;
}
```

- `publish` 只写本地有界队列；队列满时按策略丢弃低优先级遥测并计数，不丢业务事件。
- 每个事件含 `eventId`，同一事件重试使用稳定 eventId；远端支持去重时才依赖其幂等。
- `flush` 有总超时，应用退出不无限等待。
- mask 抛错时删除该事件的敏感正文并导出错误摘要，不能原样 fallback。
- 未配置 Langfuse 时 NullSink 正常工作；本地日志与指标仍可查询。

## 8. 验收用例

本轮未执行项目测试。接入后至少验证：

- 无凭据、无网络、远端 429/500、超时均不改变 Run 业务结果；
- 大 payload 被截断/分批，队列有上限，退出时可诊断丢弃数量；
- secret、token、绝对路径和用户正文按策略被移除；
- 同一 event 重试不会生成无法关联的新本地 ID；
- span parent/traceId 在并行工具、子 Agent 和恢复后仍正确；
- token 缺失时保持 unknown，不把 0 当成真实用量；
- development schema 升级时只修改映射层和契约 fixture；
- Langfuse Experiment 失败不影响正常对话与任务执行。

## 9. 许可证与最终判断

`langfuse-js-main/LICENSE` 为 MIT；`semantic-conventions-genai-main/LICENSE` 为 Apache-2.0。实际复制源码或生成物仍需保留对应许可、版权和变更记录。

本目录最值得复用的是**统一观测契约和可重复评估方法**。Tzs 应先让每次执行在本地可追踪、可测量、可脱敏，再把 Langfuse 作为一个可替换 Sink；不要把反馈系统做成第二个运行时，也不要把远端指标当成 Run 成功的唯一证据。
