# 20 · 提示词工程（Prompt Engineering）技术参考

> 研究规范同 01–19。本文档独立成篇，不改动原有报告；分级沿用 `03-capability-mapping.md` 的 **A 直接复用 / B 适配复用 / C 仅借鉴 / D 不移植**。
> 路径缩写：`PE/` = `D:\MyProject\Test.Project\personal-agent\prompt-engineering\`；`TZ/` = `D:\MyProject\Test.Project\personal-agent\Tzs\`。
> 与目标产品（Tzs）的关系：**提示词装配与工具声明** 这条链在 Tzs 里已由 `@tzs/system-prompt` + `@tzs/llm` 自建完成，本报告的价值不在"补一个装配器"，而在三处外部参照——提示词与消息的**类型层互斥**、结构化输出的**兜底与修复**、以及提示词优化的**可度量闭环**。

## 1. 项目背景与技术参考目标

Tzs 的提示词面已经成型，但三个决策缺少外部对照，这正是本报告的落点：

1. **system 消息该放哪儿**。Tzs 用 `PromptSection`（order 排序、`complete` 互斥、`interpolate` 变量替换）把 system 内容拆成可插拔段落，再叠 `PromptContext` 作为「durable user-role snapshot」。外部两个项目给出的答案不同：AI SDK 用**类型层禁止** system 混进 messages（`allowSystemInMessages` 默认 `false`，违反即抛 `InvalidPromptError`）；DSPy 干脆不用 system/messages 二分，把 instructions 塞进 Signature 的 `__doc__`，让 pydantic 模型本身当 prompt 模板。这两个取向对应 Tzs 的两条路径（`sections` vs `contexts`），需要给出取舍依据。
2. **结构化输出的失败面**。Tzs 的 `STRUCTURED_OUTPUT: 9900` 段落只是提示词，没有配套的解析—校验—修复管道。AI SDK 的 `parseAndValidateObjectResultWithRepair` 定义了修复的触发边界；DSPy 的 `JSONAdapter.parse` 用 `json_repair` + 递归正则截取最外层对象做双重兜底。
3. **提示词优化的可度量性**。Tzs 的 `context-forge` 有 `evaluateStrategy`/`compareStrategies`，但提示词侧只有静态装配，没有"改了提示词，效果变好还是变差"的闭环。DSPy 的 teleprompt 家族（BootstrapFewShot / MIPROv2 / GEPA）提供了预算公式与采样策略。

**非目标**：不引入 Python 运行时；不引入 AI SDK 的 provider 生态；不把 Tzs 的 `Skill` 体系改成 DSPy 的 Signature DSL。

## 2. 开源项目选型清单

| repo | GitHub | 版本（实测） | 许可证 | 技术栈 | 选它的理由 |
|---|---|---|---|---|---|
| Vercel AI SDK | `github.com/vercel/ai` | `packages/ai/package.json` → `"name": "ai"`, `"version": "7.0.184"` | Apache-2.0（`LICENSE` 首行 `Copyright 2023 Vercel, Inc.`） | TS 6.0.3、pnpm+Turborepo、Vitest 4.1.11、oxlint/oxfmt（经 `ultracite` 7.3.2）、Changesets 2.27.10 | 唯一把「提示词归一化 → 工具编译 → 工具选择 → 消息转换」拆成**纯函数流水线**且每段都单测的 TS 实现；`engines.node "^22.13.0 \|\| ^24.0.0 \|\| ^26.0.0"` 与 Tzs 的 Node 24 基线一致 |
| DSPy | `github.com/stanfordnlp/dspy` | `pyproject.toml` `version = "3.5.0"`（`dspy/__metadata__.py` 的 `__version__ = "3.5.0"`，`dspy/__init__.py:47` 从中导入） | MIT（`Copyright (c) 2023 Stanford Future Data Systems`） | Python `>=3.10,<3.16`、pydantic>=2.11.0、json-repair>=0.54.2、uv | 声明式签名 + 适配器渲染/解析双协议 + 可度量的优化器；`[tool.uv] required-version = ">=0.13.4"`，classifier 仍为 `Development Status :: 3 - Alpha` |

两者定位互补：**AI SDK 是运行时形状的参照**（装配管线、类型约束、错误分类），**DSPy 是方法论参照**（签名即契约、解析容错、优化闭环）。二者的共同前提是"提示词是可编程对象而非字符串拼接"——这与 Tzs 的 `PromptSection` 数组设计同源。

## 3. 技术架构分析

### 3.1 AI SDK：四层适配器，依赖单向

`AGENTS.md` 原文的分层：**Specifications**（`@ai-sdk/provider`，接口如 `LanguageModelV4`）→ **Utilities**（`@ai-sdk/provider-utils`）→ **Providers**（`@ai-sdk/<provider>`）→ **Core**（`ai`：`generateText`/`streamText`/`generateObject`）。依赖图 `ai ──▶ @ai-sdk/provider-utils ──▶ @ai-sdk/provider`，单向不回指。

`packages/ai/src` 下 29 个一级目录，文件数（实测）：`generate-text` 124、`util` 78、`ui` 41、`prompt` 35、`ui-message-stream` 33、`model` 31、`realtime` 31、`types` 30、`error` 28、`middleware` 23、`agent` 19、`telemetry` 18、`generate-object` 17、`registry` 12、`tool-search` 5。

**关键取舍**：`prompt/` 只有 35 个文件却承担全部装配职责——因为它**不做模型调用**，只产出 `LanguageModelV4Prompt` 这个纯数据。模型调用在 `generate-text/`。这条边界让 prompt 层可以零 mock 单测（实测该目录 `__snapshots__` 齐全）。

### 3.2 DSPy：四层单向，签名是 schema 不是字符串

16 个子包：`signatures`（声明层）→ `adapters`（渲染/解析层）→ `predict`（执行层）→ `primitives`（数据类型），上层是 `teleprompt`/`evaluate`/`propose`。依赖方向 `signatures ← adapters ← predict ← teleprompt/evaluate`。

核心抽象四个：`Signature`（pydantic `BaseModel` 子类，**类本身即 schema**）、`FieldInfo`（`InputField`/`OutputField` 产出 pydantic `Field`）、`Adapter`（`format` + `parse` 双向协议）、`Module`（`forward`/`aforward`）。全局状态经 `dspy.settings` / `dspy.context(...)` 传递。

**与 Tzs 的同构点**：`Adapter` 的 `format`/`parse` 配对，等价于 Tzs 的 `renderPrompt()` + 上游解析器；`Signature.fields` 强制"输入字段排在输出字段之前"，等价于 Tzs `SECTION_ORDERS` 用数字排序把工具段夹在人设与 persona-suffix 之间。

### 3.3 两种架构的共同盲点

两者都假设**提示词在一次请求内只建一次**。Tzs 的场景更复杂：`'system-prompt/assemble'` 是 `@mode waterfall`，注册的 `complete` 段落会在 waterfall 之后被恢复（源码注释逐字：`A registered complete section is restored after this waterfall, so listeners cannot add to or replace that scope's system prompt`）。这意味着 Tzs 需要处理"多作用域各自完整"的问题，两个参照项目都没有对应机制——**这块必须自建**。

## 4. 核心源码分析与定位

### 4.1 AI SDK：装配流水线的七段

| 路径:行 | 符号 | 机制 |
|---|---|---|
| `PE/ai-main/packages/ai/src/prompt/prompt.ts:6` | `type Instructions` / `Prompt`(:15) | 判别联合：`prompt` 与 `messages` 互斥。`type Instructions = string \| SystemModelMessage \| Array<SystemModelMessage>`；`Prompt = { instructions?: Instructions; system?: Instructions /* @deprecated */; allowSystemInMessages?: boolean } & ({ prompt: string \| Array<ModelMessage>; messages?: never } \| { messages: Array<ModelMessage>; prompt?: never })` |
| `PE/ai-main/packages/ai/src/prompt/standardize-prompt.ts:27` | `standardizePrompt({ allowSystemInMessages = false, system, instructions = system, prompt, messages })` | `system` 降级为 `instructions` 别名；messages 出现 system 即抛 `InvalidPromptError`，文案逐字 `System messages are not allowed in the prompt or messages fields. Use the instructions option instead.` |
| `PE/ai-main/packages/ai/src/prompt/prepare-tools.ts:15` | `prepareTools<TOOLS extends ToolSet>({ tools, toolOrder, toolsContext, experimental_sandbox })` | zodschema/jsonSchema 双栈经 `asSchema(tool.inputSchema).jsonSchema` 收敛为单一 JSON Schema；`default` 分支用 `const exhaustiveCheck: never = toolType as never` 做穷尽性检查，抛 `Unsupported tool type: ${exhaustiveCheck}` |
| `PE/ai-main/packages/ai/src/prompt/prepare-tool-choice.ts:4` | `prepareToolChoice({ toolChoice })` | 三态收敛：`null` → `{ type: 'auto' }`；字符串 → `{ type: toolChoice }`；对象 → `{ type: 'tool', toolName }` |
| `PE/ai-main/packages/ai/src/prompt/convert-to-language-model-prompt.ts:36` | `convertToLanguageModelPrompt({ prompt, supportedUrls, download, abortSignal, provider, warnings })` | `instructions` 摊成 system 消息前置，`prompt.messages` 逐条转换，随后合并连续 tool 消息；媒体资源在转换期预下载 |
| `PE/ai-main/packages/ai/src/generate-text/stop-condition.ts:27` | `isStepCount` / `isStopConditionMet`(:64) | 停止条件是纯谓词数组；`isStopConditionMet` 用 `(await Promise.all(stopConditions.map(c => c({ steps })))).some(r => r)` —— 天然并行、任一为真即停 |
| `PE/ai-main/packages/ai/src/agent/default-stop-condition.ts:38` | `createDefaultStopCondition(stepCount, onWarning)` | 到步数上限时**发警告而非静默截断**：`if (steps.length !== stepCount) return false;` 然后 `logDefaultStopConditionWarning({ stepCount, provider, modelId, onWarning })` 并返回 `true` |
| `PE/ai-main/packages/ai/src/middleware/wrap-language-model.ts:25` | `wrapLanguageModel({ model, middleware, modelId, providerId })` | `[...asArray(middlewareArg)].reverse().reduce(...)` —— 首个中间件最先改参数、最后一个最贴模型 |
| `PE/ai-main/packages/ai/src/generate-object/inject-json-instruction.ts:8` | `injectJsonInstruction({ prompt, schema, schemaPrefix, schemaSuffix })` | 常量 `DEFAULT_SCHEMA_PREFIX = 'JSON schema:'`、`DEFAULT_SCHEMA_SUFFIX = 'You MUST answer with a JSON object that matches the JSON schema above.'`、`DEFAULT_GENERIC_SUFFIX = 'You MUST answer with JSON.'` |
| `PE/ai-main/packages/ai/src/generate-object/parse-and-validate-object-result.ts:77` | `parseAndValidateObjectResultWithRepair(...)` | 修复**只在解析失败或类型校验失败时**触发：`if (repairText != null && NoObjectGeneratedError.isInstance(error) && (JSONParseError.isInstance(error.cause) \|\| TypeValidationError.isInstance(error.cause)))`；`repairText` 返回 `null` 则 rethrow 原错误 |

**调用链**（`generate-text.ts`）：L742 `prepareRetries` → L754 `standardizePrompt` → L1041 `do {` 步循环 → L990 `shouldStartNextStep()`（客户端工具结果未齐时置 `steeringEndReason = 'waiting-for-tool-results'`）→ L1032 `isStopConditionMet` → L1054 `steeringRun?.takeMessages()` 取插话 → L1097 `prepareStep?.()` → L1132 `filterActiveTools` → L1150 `prepareTools` → L1166 `prepareToolChoice` → L1199 `convertToLanguageModelPrompt` → L1220 `prepareStepCallSettings` → 模型调用 → 工具执行 → `steps.push`。

### 4.2 DSPy：Adapter 五段与 Signature 的 docstring 技巧

| 路径:行 | 符号 | 机制 |
|---|---|---|
| `PE/dspy-main/dspy/signatures/field.py:79` | `InputField(**kwargs)` / `OutputField`(:84) | 字段类型藏在 pydantic 的 `json_schema_extra`：`return pydantic.Field(**move_kwargs(**kwargs, __dspy_field_type="input"))` |
| `PE/dspy-main/dspy/signatures/signature.py:224` | `SignatureMeta.instructions` getter/setter | instructions 直接读写 `__doc__`——`inspect.cleandoc(getattr(cls, "__doc__", ""))` / `cls.__doc__ = instructions`；`with_instructions`(:278) 不 mutate 而是构造新类 |
| `PE/dspy-main/dspy/signatures/signature.py:240` | `SignatureMeta.fields` | `# Make sure to give input fields before output fields` → `return {**cls.input_fields, **cls.output_fields}` |
| `PE/dspy-main/dspy/adapters/base.py:264` | `Adapter.__call__(lm, lm_kwargs, signature, demos, inputs)` | 五段：`_call_preprocess` → `self.format(...)` → `_place_tool_result_media(build_request(...))` → `[lm(candidate) for …]` → `_call_postprocess` |
| `PE/dspy-main/dspy/adapters/base.py:397` | `format_system_message(signature)` | system 三段固定结构：`format_field_description` + `format_field_structure` + `format_task_description` |
| `PE/dspy-main/dspy/adapters/chat_adapter.py:114` | `ChatAdapter.format_field_description` | 输入/输出字段各一段编号列表，模板由 `adapters/utils.py:297 get_field_description_string` 统一 |
| `PE/dspy-main/dspy/adapters/chat_adapter.py:170` | `user_message_output_requirements` | 输出格式末尾强制终止标记：`message += ", then ".join(f"\`[[ ## {f} ## ]]\`{type_info(v)}" …)` + `", and then ending with the marker for \`[[ ## completed ## ]]\`."` |
| `PE/dspy-main/dspy/adapters/chat_adapter.py:216` | `ChatAdapter.parse(signature, completion)` | 逐行正则 `field_header_pattern` 切段；末尾 `if fields.keys() != signature.output_fields.keys(): raise AdapterParseError(...)` |
| `PE/dspy-main/dspy/adapters/json_adapter.py:129` | `JSONAdapter.parse` | 双重兜底：先 `json_repair.loads(completion)`；非 dict 则 `regex.search(r"\{(?:[^{}]|(?R))*\}", completion, regex.DOTALL)` 截取最外层对象再 `json_repair.loads` |
| `PE/dspy-main/dspy/predict/predict.py:262` | `Predict.forward(**kwargs)` | `_forward_preprocess` → `resolve_adapter(...)` → 按 `_should_stream()` 二分支（`settings.context(caller_predict=self)` / `settings.context(send_stream=None)`）→ `_forward_postprocess` |
| `PE/dspy-main/dspy/predict/chain_of_thought.py:37` | `ChainOfThought.__init__` | 思维链不是新执行器：`extended_signature = signature.prepend(name="reasoning", field=rationale_field, type_=rationale_field_type)` 后 `self.predict = dspy.Predict(extended_signature, **config)` |
| `PE/dspy-main/dspy/predict/react.py:140` | `ReAct.forward` | 轮次上限 + 四值 `break_reason`（`max_iters` 默认 20 / `context_window_exceeded` / `empty_tool_calls` / 正常），超限走 `_forced_submit(history, pending_inputs, break_reason, max_iters)` |
| `PE/dspy-main/dspy/teleprompt/bootstrap.py:185` | `BootstrapFewShot._bootstrap_one_example(example, round_idx=0)` | `# Use a fresh rollout with temperature=1.0 to bypass caches.` → `lm.copy(rollout_id=round_idx, temperature=1.0)`；跑完 `trace = dspy.settings.trace` 当 few-shot 素材；metric 三参 `self.metric(example, prediction, trace)` |
| `PE/dspy-main/dspy/teleprompt/mipro_optimizer_v2.py:280` | `_set_num_trials_from_num_candidates` | `num_trials = int(max(2 * num_vars * math.log2(num_candidates), 1.5 * num_candidates))` |
| `PE/dspy-main/dspy/teleprompt/gepa/gepa.py:510` | `GEPA.auto_budget(...)` | `total = V` + `num_candidates * 5` + `N * M` + `(periodic_fulls + extra_final) * V`；`full_eval_steps` 默认 5 |

### 4.3 可复现常量

- AI SDK：`maxRetries` 默认 **2**（`generate-text.ts:224` JSDoc 与 `prepare-retries.ts:15` 的 `defaultMaxRetries = 2`）；退避 `initialDelayInMs = 2000`、`backoffFactor = 2`（`retry-with-exponential-backoff.ts:38-40`）；`maxOutputTokens` 必须 `>= 1` 整数；默认停止 `isStepCount(20)`；`toolChoice` 默认 `'auto'`；`allowSystemInMessages` 默认 `false`；`toolSearch` 的 `maxResults` 默认 **5**；`toolCallConcurrency` JSDoc 逐字 `Default: unlimited.`；超时三级 `totalMs`/`stepMs`/`toolMs`（`request-options.ts:16-20`），单工具覆盖 `timeout.tools?.[\`${toolName}Ms\`] ?? timeout.toolMs`。
- DSPy：`ReAct` 的 `max_iters` 默认 **20**（`react.py:52`）；`BootstrapFewShot` 的 `max_bootstrapped_demos=4`、`max_labeled_demos=16`、`max_rounds=1`（`bootstrap.py:37-46`）；`LabeledFewShot` 的 `k=16` 且 `rng = random.Random(0)`；`MIPROv2` 的 `BOOTSTRAPPED_FEWSHOT_EXAMPLES_IN_CONTEXT = 3`、`LABELED_FEWSHOT_EXAMPLES_IN_CONTEXT = 0`、`MIN_MINIBATCH_SIZE = 50`、`AUTO_RUN_SETTINGS = {"light": {"n": 6, "val_size": 100}, "medium": {"n": 12, "val_size": 300}, "heavy": {"n": 18, "val_size": 1000}}`、`seed = 9`、`init_temperature = 1.0`；`dsp/utils/settings.py` 的 `max_errors=10`、`max_history_size=10000`。

## 5. 自研功能映射

Tzs 侧已实现的对应物（实测路径与导出）：

| Tzs 能力 | 源码位置 | 与外部参照的差异 |
|---|---|---|
| 段落式 system 装配 | `TZ/packages/agent/system-prompt/src/index.ts` — `PromptSection { name, order, text \| (ctx) => string, interpolate?, complete? }`(:59-73)、`SECTION_ORDERS`(:136-173)、`SystemPrompt extends Service`(:437) | 比 AI SDK 的「单一 instructions 字符串」表达力强（36 个具名 order），比 DSPy 的「docstring 即 instructions」可组合性强；代价是 `complete` 段落必须保证互斥 |
| 动态上下文快照 | 同文件 `PromptContext { name, order, text, interpolate?, required? }`(:75-88)、`CONTEXT_ORDERS`(:178-187)、`renderContextSnapshot(assembly)`(:310)、`renderContextSections(assembly)`(:338) | 外部两项目都没有「process-specific 信息不进缓存 system prompt」的机制；Tzs 用 `PLUGIN_CLIS: 220` 注释 `// Process-specific paths and endpoints stay out of the cached system prompt.` 明确这条边界 |
| 变量插值 | `VARIABLE_NAME = /^[a-z][a-z0-9_]*$/`(:204)、`GROUP_AT = /^\{\{([^{}]*)\}\}/`(:207)、`PromptPresentation.variables: Record<string, string \| undefined>` | AI SDK 无插值层（交给用户模板）；DSPy 交给 Jinja 等价物。Tzs 的 `{{var}}` 与 `GROUP_AT` 前缀分组是自建 |
| 工具声明变更语义 | `TZ/packages/agent/llm/src/protocol/types.ts:431` `ToolUpdate = 'in-history' \| 'addition-only'`、`:420` `SystemPromptUpdate = 'in-history'` | **AI SDK 与 DSPy 都没有这个概念**。这是 Tzs 独有的判别联合——决定工具声明变化进对话历史（`in-history`）还是只对后续请求生效（`addition-only`） |
| 工具 schema 与展示 | `TZ/packages/agent/tools/src/schema.ts`（`ValueSchemaSpec`/`ObjectValueSchemaSpec`/`ParameterPropertySpec`）、`json-schema.ts`（`assertObjectJsonSchema`/`validateJsonSchemaValue`）、`presentation.ts`（`ToolCallView`/`TerminalCallView`/`DiffCallView`） | AI SDK 只有 `prepareTools` 一个方向（Tzs 已对位）；DSPy 无 JSON Schema 层。Tzs 的 `presentation.ts` 是 AI SDK 没有的（工具调用可视化契约） |
| Skill 注入 | `TZ/packages/context/skills`、`TZ/packages/skill/skill-filesystem/src/index.ts`(40825B)、`tool-skill`(20026B)、`tool-workspace-dependencies`(18713B) | 对应 DSPy 的 few-shot demos 位置，但 Tzs 用文件系统发现而非数据集采样 |
| 提示词策略评测 | `TZ/packages/context/context-forge/src/evaluation.ts` — `GoldenCase`/`StrategyCaseMetrics`/`evaluateStrategy`/`compareStrategies` | 已有骨架，缺 DSPy 那样的**候选采样与预算分配** |

## 6. 源码复用与二次开发方案

### 6.1 AI SDK（Apache-2.0）

| 项 | 源码位置 | 复用量 | 分级 | 方案 |
|---|---|---|---|---|
| 提示词归一化 | `prompt/standardize-prompt.ts`（63 行，import 仅 `InvalidPromptError` + 两个类型） | 高 | **A** | 整文件改写为 TS 后放 `TZ/packages/agent/system-prompt/src/standardize.ts`；把 `InvalidPromptError` 换成 `TzsError` 子类。核心价值是 `allowSystemInMessages` 的**类型 + 运行时双闸** |
| 工具选择归一 | `prompt/prepare-tool-choice.ts`（15 行） | 高 | **A** | 直接移植；三态收敛逻辑无需改动 |
| 停止条件原语 | `generate-text/stop-condition.ts`（77 行，import 全为 `type`） | 高 | **A** | 直接移植成 `TZ/packages/agent/agent-loop/src/stop-condition.ts`；`isStepCount`/`isStopConditionMet` 与 Tzs 的 `DEFAULT_WORKER_MAX_STEPS` 天然对齐 |
| 步数上限警告 | `agent/default-stop-condition.ts`（57 行） | 高 | **A** | 移植；注意其 `logDefaultStopConditionWarning` 依赖 `createLogWarnings`，Tzs 侧换成 `ctx.logger.warn` |
| JSON 指令兜底 | `generate-object/inject-json-instruction.ts`（30 行） | 高 | **A** | 移植成 `STRUCTURED_OUTPUT: 9900` 段落的文本生成器；三档 suffix 常量原样保留 |
| 修复钩子契约 | `generate-object/repair-text.ts`（12 行）+ `parse-and-validate-object-result.ts:77` 的触发条件 | 高 | **A/B** | `repair-text.ts` 整体移植；触发条件（仅 `JSONParseError \| TypeValidationError`）写成 Tzs 的判别分支，不做泛化 catch |
| 活跃工具过滤 | `prompt/filter-active-tools.ts`（38 行） | 高 | **A** | 移植；这是 `addition-only` 语义的落点 |
| 工具编译 | `prompt/prepare-tools.ts`（127 行） | 中 | **B** | 拿走「逐工具产出 `{ type:'function', name, inputSchema, description?, strict? }` + `exhaustiveCheck`」骨架；`asSchema` 换 Tzs 的 `assertObjectJsonSchema` |
| 中间件包裹序 | `middleware/wrap-language-model.ts`（113 行） | 中 | **B** | 只取 `reverse().reduce()` 的包裹序语义（首个中间件最先改参数）；`asLanguageModelV4` 换 Tzs 的 provider 接口 |
| 重试策略 | `prompt/prepare-retries.ts`（54 行） | 中 | **B** | 常量 2 / 2000 / 2 一并带入；`retry-with-exponential-backoff.ts` 与 `TZ/packages/agent/llm/src/protocol/retry-policy.ts` 合并，避免两套退避 |
| 消息裁剪 | `prompt/prune-messages.ts`（270 行） | 中 | **B** | Tzs 已有 compaction 四包（`compaction-basic` 72398B 等），此文件仅作「按 token 预算裁剪但保留工具对」的算法参考 |
| 步循环骨架 | `generate-text.ts`（1904 行） | 低 | **C** | 体量与 provider 深度耦合，只借 L990-L1220 的步骤名与顺序 |
| 消息转换 | `convert-to-language-model-prompt.ts`（913 行）、`content-part.ts`（304 行） | 低 | **C** | 取「instructions 前置摊平 + 连续 tool 消息合并」两条规则 |
| Agent 薄壳 | `agent/tool-loop-agent.ts`（363 行） | 低 | **C** | 取 `prepareCall` 顺序：剥回调 → 合并 `stopWhen` → 再跑 `prepareCall` |
| UI 消息流 | `src/ui`（41 文件）、`src/ui-message-stream`（33 文件）、`agent/create-agent-ui-stream.ts`（166 行） | — | **D** | React/Next 边界，与 Tzs 的 `@tzs/client-ui-*` 自有体系冲突 |

**改造注意**：AI SDK 的错误类用 `Symbol.for('vercel.ai.error.<Name>')` marker 做跨 realm `isInstance`；Tzs 的 `TzsError` 已用原型链判断，移植 `InvalidPromptError` 时不要连带那套 marker。`AGENTS.md` 另有一条硬规则——生产代码禁止直接 `JSON.parse`（必须 `parseJSON`/`safeParseJSON`），移植 `json_adapter` 类逻辑时应沿用。

### 6.2 DSPy（MIT）

| 项 | 源码位置 | 复用量 | 分级 | 方案 |
|---|---|---|---|---|
| 固定种子采样 | `teleprompt/vanilla.py`（30 行） | 高 | **A** | `LabeledFewShot` 的「`rng = random.Random(0)` 固定采样 k 条」整体移植；JS 侧用可复现 PRNG（如 mulberry32）替代 `random.Random` |
| 字段标记法 | `signatures/field.py`（127 行） | 高 | **A** | `__dspy_field_type` 藏在 `json_schema_extra` 的做法可用 zod 的 `.meta()` 等价表达；用于区分 input/output 字段的渲染顺序 |
| 分隔协议与解析 | `adapters/chat_adapter.py`（292 行） | 中 | **B** | `[[ ## field ## ]]` + `[[ ## completed ## ]]` 终止标记 + 逐行切段逻辑可改写；`AdapterParseError` 换 `TzsError` |
| JSON 双重兜底 | `adapters/json_adapter.py`（279 行） | 中 | **B** | `json_repair` 在 npm 有等价物（`jsonrepair`）；递归正则 `\{(?:[^{}]|(?R))*\}` 需换成迭代式括号匹配（JS 正则无 `(?R)`） |
| 评测三行核心 | `evaluate/evaluate.py`（402 行） | 中 | **B** | `prediction = program(**inputs)` / `score = metric(example, prediction)` / `round(100 * ncorrect / ntotal, 2)` 三行是全核；`failure_score` 占位保证长度对齐这一点必须保留 |
| 签名 DSL | `signatures/signature.py`（873 行，含 `_parse_signature`:644 / `_parse_type_node`:685 / `infer_prefix`:829） | 低 | **C** | 字符串签名 DSL 在 TS 侧应由 zod 推导替代；只借「instructions 存在 `__doc__`」的单一真相原则 |
| Adapter 五段流水线 | `adapters/base.py`（681 行） | 低 | **C** | 取 `__call__` 五段与 `format_system_message` 的三段结构（字段描述 / 字段结构 / 任务描述） |
| ReAct 中断语义 | `predict/react.py`（419 行） | 低 | **C** | `break_reason` 四值枚举 + `_forced_submit` 兜底值得照抄；工具实现绑定 DSPy 适配器，不搬 |
| 优化器预算公式 | `teleprompt/mipro_optimizer_v2.py`（866 行）、`teleprompt/gepa/gepa.py`（691 行） | 低 | **C** | `num_trials = max(2·M·log2(N), 1.5·N)` 与 `auto` 档位表可移植进 `context-forge/evaluation.ts`；调度主体不搬 |
| 沙箱与解释器 | `primitives/python_interpreter.py`（858 行）、`sandbox_guest.py`（631 行）、`predict/rlm.py`（1191 行） | — | **D** | Deno/Pyodide 耦合，与 Tzs 的 `@tzs/execution/ptc-runtime` 冲突 |
| 内嵌 vendor | `dspy/_vendor/**` | — | **D** | 内嵌 lm15，ruff 亦显式 exclude |

**改造注意**：`dspy/__init__.py:1-11` 是星号导出聚合（`from dspy.predict import *` 等），跨包循环引用风险会随搬运一并带入；Tzs 若照搬包结构，必须在打包层显式列出 `index.ts` 导出而非 `export *`。

## 7. 系统集成与架构设计

### 7.1 接口契约

新增/修订三处，全部落在既有包内，不新建包：

1. `TZ/packages/agent/system-prompt/src/index.ts` 增加 `standardizePrompt` 的等价入口（内部使用，供 `assemble` waterfall 前置校验）：
   - 输入 `{ sections: PromptSection[], contexts: PromptContext[], variables: Record<string, string|undefined> }`
   - 校验 `complete` 段落数量 ≤ 每个 scope 一个；重复注册在注册期就抛，而不是装配期
2. `TZ/packages/agent/llm` 的 `ToolSchema` 增加 `strict?: boolean`（对齐 AI SDK `prepareTools` 的可选 strict）——这是当前 Tzs `ToolSchema`(:497) 缺失的字段。
3. `TZ/packages/context/context-forge/src/evaluation.ts` 的 `evaluateStrategy` 增加可选 `sample` 参数，签名对齐 DSPy 的 `metric(example, prediction)` 二元组。

### 7.2 依赖方向

```
context-forge/evaluation  ──▶  agent/llm (ToolSchema)
        │
        ▼
agent/system-prompt ──▶ agent/llm (ToolSchema, PromptPresentation 消费方)
        │
        ▼
agent/agent-loop (stop-condition, prepare-tools 调用方)
```

禁止反向：`agent/llm` 不得 import `system-prompt`。当前 Tzs 已满足此约束（`llm/src/protocol/types.ts` 无 system-prompt 依赖）。

### 7.3 数据结构

```ts
// 新增（system-prompt）
interface StandardizeInput {
  readonly instructions?: string | readonly PromptSection[]
  readonly allowSystemInMessages?: boolean   // 默认 false
}
interface StandardizeResult {
  readonly sections: readonly AssembledSection[]
  readonly rejected: readonly { section: string; reason: 'system-in-messages' | 'duplicate-complete' }[]
}

// 修订（llm/protocol/types.ts:497 ToolSchema）
interface ToolSchema {
  readonly name: string
  readonly description?: string
  readonly inputSchema: Record<string, unknown>
  readonly strict?: boolean          // 新增
}
```

### 7.4 调用流程

```
agent-loop 每步
  → systemPrompt.assemble(scope)            // waterfall，返回 PromptPresentation
  → standardize({ instructions: presentation.sections, allowSystemInMessages: false })
      ├─ 有 system 混入 → 收集 rejected，不中断（Tzs 语义：降级而非抛）
      └─ 通过 → convertToMessages(presentation)
  → tools.prepare({ tools, activeTools })
      └─ 逐工具 assertObjectJsonSchema，产出 ToolSchema[]（含 strict）
  → llm.call({ messages, tools, toolChoice })
      └─ 结构化输出失败 → repairText 钩子（仅 JSONParseError | TypeValidationError）
```

**关键决策**：`standardize` 在 Tzs 里**收集 rejected 而非抛错**。理由：Tzs 的 section 来源是插件，插件写错不该拖垮整个会话；这一点与 AI SDK 相反（它面向库调用者，抛错是正确的）。分歧点必须写进注释，否则后续维护会误判为"漏了 throw"。

## 8. 实施路线与依赖顺序

| 序 | 切片 | 依赖 | 可独立验收 |
|---|---|---|---|
| 1 | `stop-condition.ts` 移植 + 接入 `agent-loop` 步循环 | 无 | `isStopConditionMet` 的并行求值单测 |
| 2 | `ToolSchema.strict` 字段扩展 | 1 | 类型检查 + 既有工具定义快照不变 |
| 3 | `standardize` 入口 + `rejected` 收集 | 2 | 「system 混入 messages」用例收集而非抛 |
| 4 | `inject-json-instruction.ts` + `repair-text.ts` 接线到 `STRUCTURED_OUTPUT` | 3 | 三档 suffix 快照 + 修复触发边界用例 |
| 5 | `evaluateStrategy` 增加 `sample` 参数 | 4 | 固定种子采样可复现 |

## 9. 测试验证与质量要求

**外部参照的做法（可借）**：

- AI SDK：Vitest 三套配置（`vitest.config.js` 的 `createVitestConfig(environment)`、`vitest.node.config.js` 与 `vitest.edge.config.js` 各三行转发）；`include: ['**/*.test.ts{,x}']`，`exclude` 掉 `*.ui.test.ts`/`*.e2e.test.ts`，`typecheck.enabled: true`。`packages/ai/src` 实测 665 个 `.ts`，其中 `*.test.ts` **212**、`*.test-d.ts` **42**（类型测试）、`*.node.test.ts` **4**。快照与夹具落在同层 `__snapshots__`/`__fixtures__`（实测存在于 `embed`、`generate-object`、`generate-text`、`middleware`、`prompt`、`rerank`、`ui`、`realtime`）。CI `ci.yml` 首行注释逐字 `# Vercel CI runs every task tagged \`ci\` in turbo.json on Node.js 24 (Linux).`；本仓补位 job 为 `node`（matrix `node: [22, 26]`，`VITEST_MAX_WORKERS: '2'`）与 `windows`。
- DSPy：pytest + `pytest-mock` + `pytest-asyncio>=0.26.0` + `pytest-xdist>=3.5.0`；`tests/` 实测 141 个 `test_*.py`。`tests/conftest.py` 用标记门控重型用例：`SKIP_DEFAULT_FLAGS = ["reliability", "extra", "llm_call", "deno"]`，`pytest_addoption` 为每个 flag 注册 `--<flag>`，`pytest_collection_modifyitems` 在未显式给 flag 时统一 `skip`；autouse fixture `clear_settings` 每例重置缓存（`dspy.configure_cache(enable_disk_cache=False, enable_memory_cache=True, disk_cache_dir=None)`）。CI `run_tests.yml` 分 6 job（`workflow-lint` / `fix` / `test` matrix Python 3.10–3.15 / `extra_test` / `mcp_v2_test` / `llm_call_test` / `build_package`）。

**Tzs 侧要求**：

1. `stop-condition` 与 `standardize` 必须有纯函数单测（无 Context、无 mock），放 `TZ/packages/agent/system-prompt/tests/`。
2. 段落顺序是硬契约：新增测试断言 `SECTION_ORDERS` 与 `CONTEXT_ORDERS` 的完整快照，任何顺序调整必须显式改快照——这条防的是"插件改 order 悄悄改变缓存前缀"。
3. `repair-text` 的触发边界用表驱动测试：仅 `JSONParseError`/`TypeValidationError` 触发，其余错误原样冒泡。
4. 类型测试：`strict` 字段的可选性用 `expectTypeOf`（vitest 内置）验证，不引入 `*.test-d.ts` 额外配置。
5. 报告的每次改动需带 `tsc -b` 与 `vitest run <package>` 真实输出（项目 A5 锚点）。

## 10. 源码版本与后续维护机制

| 项 | 事实 | 维护动作 |
|---|---|---|
| AI SDK 版本锚 | `packages/ai/package.json` `"version": "7.0.184"` | 移植时把版本号写进 `TZ/packages/agent/system-prompt/src/standardize.ts` 的文件头注释；升级参照时先 diff `prompt/` 目录 |
| AI SDK commit | 解包副本，**无 `.git`**，无法取 commit | 以 `package.json` 的 version 为唯一锚点；需精确溯源时重新拉官方仓库并记录 commit |
| AI SDK 里程碑信号 | `contributing/decisions/` 存 ADR | 每次升级先读新增 ADR，尤其涉及 `Prompt` 判别联合的变更 |
| DSPy 版本锚 | `version = "3.5.0"`（`pyproject.toml` 与 `dspy/__metadata__.py` 双写） | 同法写入注释；`__metadata__.py` 是运行时真相源 |
| DSPy 成熟度 | classifier `Development Status :: 3 - Alpha` | **不许把 DSPy 的 API 形状当作稳定契约**；只借算法与常量，不借包结构 |
| DSPy 依赖边界 | `gepa>=0.1.4,<0.2.0; python_version < '3.15'` | GEPA 预算公式可移植，但 `gepa` 本体是独立发布包，不要假设其 API 稳定 |
| 许可义务 | 两者均宽松（Apache-2.0 / MIT） | AI SDK 需保留 `Copyright 2023 Vercel, Inc.` 与 Apache-2.0 全文；DSPy 保留 `Copyright (c) 2023 Stanford Future Data Systems` 与 MIT 声明。移植文件的头部注释必须标明来源与版本 |

**升级触发条件**：① AI SDK 升至 8.x（`LanguageModelV4` → 更高版本号，`prepareTools` 的 `inputSchema` 收敛方式可能变）；② DSPy 升至 4.x 或脱离 Alpha；③ Tzs 的 `ToolUpdate` 语义需要扩展（当前只有 `in-history` / `addition-only` 两值）。

---

**本次交付的边界**：未读 `PE/ai-main/packages/ai/src/telemetry/`（18 文件）与 `PE/ai-main/packages/provider/src` 的 `LanguageModelV4` 接口全文；未读 `PE/dspy-main/dspy/propose/grounded_proposer.py`（417 行）与 `bootstrap_trace.py`（132 行）的提案 prompt 模板；两个仓库都没有运行过端到端调用，全部结论来自静态源码阅读与文件统计。所有 `path:line` 行号为解包副本实测，两份仓库均无 `.git`，无法与上游 tag 交叉核对。
