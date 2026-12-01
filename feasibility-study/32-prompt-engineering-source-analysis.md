# 32. Prompt Engineering 源码级通读报告

> 研究对象：`prompt-engineering\ai-main`、`dspy-main` 与 `gpt-prompt-enginerring.md`。
>
> 证据口径：实际阅读 Vercel AI SDK 的 prompt/generateText/ToolLoopAgent，DSPy 的 Signature/Predict/Adapter/ReAct/Teleprompter，以及随附中文提示词资料。未运行构建、优化或测试。

## 1. 结论先行

1. Vercel AI SDK 是模型与工具调用的基础设施，不是“提示词自动优化器”；DSPy 才把输入/输出 Signature、Adapter、示例、metric 和优化器组成可编译的提示词程序。
2. 两者都有完整源码。AI SDK 适合补强 Tzs 的 prompt 标准化、provider 适配、结构化输出和工具流式处理；DSPy 适合离线评估与提示词候选生成，不适合直接接管桌面端在线主循环。
3. Tzs 应把 Prompt 当作**有版本、有 schema、有测试、有回滚的构建产物**，而不是散落在 Agent 代码中的长字符串。
4. 保持 ReactLoopAgent 为唯一主循环；AI SDK 的 ToolLoopAgent 与 DSPy ReAct 只用于兼容验证、离线实验或独立 Provider，不能再成为第二个事务裁决者。
5. 随附 `gpt-prompt-enginerring.md` 是厂商资料快照，不是跨模型定律，也不是源码。其时间和产品状态相关描述需另行核验，不能无条件用于其他模型。

## 2. 工程与许可

| 资产 | 已核实信息 | 主要价值 |
|---|---|---|
| Vercel AI SDK `ai-main` | `packages/ai` 为 `7.0.184`，Apache-2.0；大型 pnpm workspace，含大量 provider、UI、MCP、workflow 与 harness 包 | 标准化 Prompt/Model/Tool 调用与广泛 provider 适配 |
| DSPy `dspy-main` | 包版本 `3.5.0`，Python `>=3.10,<3.16`，根 LICENSE 为 MIT | Signature、结构化输出、few-shot 与 metric 驱动编译 |
| `gpt-prompt-enginerring.md` | 中文提示词资料，含代码管理、消息结构、上下文、缓存和 Agent 建议 | 编写规范与评审清单，不是运行时代码 |

注意：`pyproject.toml` 中 DSPy 的 Development Status 标为 Alpha；这与功能数量无关，但意味着接口升级需要契约测试。AI SDK 的多包也不能只按根许可推定每个外部服务的使用条件。

## 3. Vercel AI SDK：真实生成与工具循环

### 3.1 Prompt 标准化

`packages/ai/src/generate-text/generate-text.ts:754` 通过 `standardizePrompt` 统一 instructions、system、prompt、messages 和 allowSystemInMessages。调用前还会：

- 合并总超时、step 超时和外部 AbortSignal；
- 准备可取消 retry；
- 生成语言模型调用参数和 callId；
- 建立 telemetry dispatcher；
- 记录 model、prompt、tools、toolChoice、activeTools、runtimeContext 等 start event。

这提供一个重要边界：**Prompt 编译产物必须在模型调用前固定并进入审计**。运行中 prepareStep 可以按规则修改下一步，但每次修改都应成为可回放的 step 输入，而非不可见全局变量。

### 3.2 `generateText` 不是只能调用一次

`generateText.ts:257` 暴露 `generateText`，内部支持 `prepareStep`、`stopWhen`、工具执行、step messages 和 usage 汇总。默认 `stopWhen = isStepCount(1)`；调用方显式配置后才进行多步。

`:1828-1854` 显示每步结束后保存 currentStepResult、将 response messages 加入下一步 messages，再根据 `shouldStartNextStep()` 决定是否继续。`:1860` 后聚合 usage、files、sources、toolCalls 与 toolResults。

Tzs 可复用“StepInput/StepResult”概念，但最终 Run 状态、工具 Effect 和提交顺序仍由 Tzs Store 管理。

### 3.3 ToolLoopAgent 有明确终止条件

`packages/ai/src/agent/tool-loop-agent.ts:45-52` 规定循环在以下情况停止：

- finish reason 不是 tool-calls；
- 被调用工具没有 execute；
- 工具需要 approval；
- 满足 stop condition。

`ToolLoopAgent` 默认 stop condition 为 20 steps，`prepareCall` 校验 callOptionsSchema 并允许调用级覆盖。它证明 SDK 已具备 Agent 封装，但也说明若直接采用，就会引入另一套 stop/approval 语义。

Tzs 建议只复用底层 Model/Prompt/Tool 类型或独立 provider 包，不在主进程中同时运行 ToolLoopAgent 与 ReactLoopAgent。

### 3.4 结构化输出与工具错误

`generate-text` 目录包含 output schema、parse/repair tool call、approval、active tool filtering、message pruning、response message 与 telemetry 等源码及大量测试。适合转化为以下 Tzs 测试：

- schema 验证失败是否允许 repair，repair 次数与成本是否有上限；
- 工具没有 execute 时如何进入可恢复状态；
- approval 后流式消息是否保持 tool call/result 配对；
- provider 不支持某参数时 warning 是否进入审计；
- abort/total timeout/step timeout 的区别是否可观察；
- usage 字段缺失是否保持 unknown，而非伪造 0。

## 4. DSPy：从手写 Prompt 到可编译程序

### 4.1 Signature 是不可变 schema 变体

`dspy/signatures/signature.py:271` 定义基于 Pydantic 的 `Signature`。`with_instructions`、`:306` 的 `append_instructions` 和 `with_updated_fields` 都返回新的 Signature 类，而不是原位修改旧类。

这与 Tzs 的 PromptVersion 非常匹配：字段、说明、指令变化生成新版本；正在运行的 Run 固定旧版本，不受后续编辑影响。

### 4.2 Predict 的调用链

`dspy/predict/predict.py:45` 定义 `Predict`。`forward` 在 `:262`：

```text
_forward_preprocess
  → 选择 signature、demos、config 和已配置 LM
  → 填充默认值，检查额外/缺失字段与类型
  → resolve_adapter
  → adapter(lm, signature, demos, inputs)
  → Prediction.from_completions
  → 写入受长度限制的 trace（如启用）
```

DSPy 的 Prompt 不是单独模板文件，而是 Signature + instructions + demos + adapter + LM 配置的组合。Tzs 若做等价模型，应把这些项全部纳入 `promptDigest`，不能只哈希模板文本。

### 4.3 Adapter 决定输出协议

`dspy/adapters/chat_adapter.py:31` 的 `ChatAdapter` 使用 `[[ ## field_name ## ]]` 分隔字段；遇到 `AdapterParseError` 时可回退 JSONAdapter。

回退有重要限制：已有可见流输出、当前已是 JSONAdapter 或禁用 fallback 时不重试。也就是说，**不能在用户已经看到一段输出后，再用另一种协议悄悄重试并拼接**。

Tzs 应将该约束推广到所有结构化输出：修复发生在新模型调用前必须评估流式副作用、token 成本和重复工具调用风险。

### 4.4 ReAct 的异常与终止

`dspy/predict/react.py:139` 的 `forward` 以 `max_iters` 为上限；解析失败和上下文窗口超出会结束常规循环，无 tool call 会终止，submit 工具产生最终输出；其他终止原因进入 forced submit。未知工具与工具异常转为给模型的错误结果，而不是进程直接崩溃。

这可作为 Tzs 的行为参考，但 forced submit 不能绕过 Tzs 的安全策略或输出 guardrail。

### 4.5 Teleprompter 是离线优化，不是自动进化

`dspy/teleprompt/bootstrap.py:36` 的 `BootstrapFewShot` 以 metric、teacher、trainset、bootstrap/demo 数量和 rounds 为参数；`compile` 在 `:87` 准备 student/teacher、建立 predictor 映射、bootstrap、训练并标记 compiled。

仓库还包含 MIPRO、SIMBA、GRPO、random search 等优化器。它们都需要评估数据、模型调用和明确目标，不能描述成“Agent 上线后自己越用越好”。Tzs 应将其放在离线 Prompt Lab，候选通过评估、审核和发布后才进入桌面运行。

## 5. 随附提示词资料的使用边界

`gpt-prompt-enginerring.md:548-560` 建议在代码中管理生产 Prompt，使用带类型参数、代码审查、代表性测试、部署和功能开关；`:564-575` 建议使用 Markdown/XML 区分身份、指令、示例和上下文。

这些建议适合转化为 Tzs 规范：

- 指令与不受信上下文分区；
- 动态值通过 schema 注入；
- 每个 Prompt 变更带版本与评估报告；
- 示例不得包含真实秘密或个人信息；
- 缓存稳定前缀，易变上下文后置；
- 模型特定规则按 provider/model profile 覆盖，不写成通用真理。

文档 `:552` 还包含带具体日期的 Prompt API 停用计划。该描述属于资料快照，不应当作所有供应商的当前状态；如要据此实现，应再查官方实时公告。文档中的模型名和示例也不能作为 Tzs 可用模型清单。

## 6. Tzs Prompt 数据契约

```ts
interface PromptDefinition {
  promptId: string;
  version: string;
  schemaVersion: 1;
  purpose: string;
  instructions: string;
  inputSchema: unknown;
  outputSchema?: unknown;
  examples: PromptExample[];
  providerOverrides?: Record<string, unknown>;
}

interface CompiledPrompt {
  promptId: string;
  version: string;
  digest: string;
  modelProfile: string;
  messages: ModelMessage[];
  outputSchema?: unknown;
  evaluationRef?: string;
}
```

- 时间和 locale 作为显式输入，不由隐式全局状态拼接；
- `null`、空字符串和字段缺失在 inputSchema 中分别定义；
- examples 顺序固定并计入 digest；
- providerOverrides 参与编译和审计；
- 发布状态建议为 `draft → evaluating → approved → active → retired`；
- 回滚是切换到另一个已批准版本，不修改历史版本；
- 模型调用记录 promptId/version/digest，但敏感正文按权限存储。

## 7. 复用决策表

| 能力 | 决策 | 理由 |
|---|---|---|
| AI SDK Prompt/Provider/Output 类型 | 可选依赖或适配器 | 与 TS 主栈一致，减少 provider 重复工作 |
| AI SDK ToolLoopAgent | 不作为主 Agent | 避免第二套 stop/approval/Run 状态 |
| DSPy Signature | 借鉴不可变输入/输出契约 | 可直接映射 PromptVersion |
| DSPy Adapter fallback | 借鉴限制条件 | 防止流式重复输出与协议漂移 |
| DSPy Teleprompter | 独立离线 Python 工具链 | 需要 trainset、metric、审核与预算 |
| 随附厂商资料 | 转为 checklist，按模型覆盖 | 不是代码，也不是跨模型保证 |
| 在线自动修改生产 Prompt | 禁止默认开启 | 必须评估、审批、发布、可回滚 |

## 8. 验收与黄金样例

本轮未运行任何项目测试。Tzs Prompt Lab 至少应固定：

1. 纯文本、JSON、工具调用、拒绝、空输出、截断输出样例；
2. 中英文、长上下文、XML/Markdown 注入边界与恶意上下文样例；
3. 缺失字段、null、空字符串、额外字段、类型不符样例；
4. provider 不支持 system、结构化输出或并行工具时的降级样例；
5. retry、超时、abort、parse repair 和 approval 恢复样例；
6. 同 PromptVersion 与同输入 digest 的可回放比较；
7. 候选版本不得仅因单次主观输出更好就发布，必须通过固定 metric 和人工审核。

完成标准不是“生成了更漂亮的 Prompt”，而是：schema 校验通过、黄金集回归通过、成本/延迟可比较、运行事件可追踪、旧版本可回滚、主循环状态不受 Prompt Lab 影响。

## 9. 最终判断

本目录应拆成两条链：**AI SDK 支撑在线、可取消、可观测的 Prompt 执行；DSPy 支撑离线、metric 驱动的 Prompt 编译与优化。** 随附资料提供写作规范。三者通过版本化 PromptDefinition 和黄金评估集连接，而不是让优化器、Agent Loop 与业务 Store 相互穿透。
