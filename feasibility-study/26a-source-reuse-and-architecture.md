# 26A 源码调查、复用决策与系统架构

[实施手册目录](26-engineering-implementation-handbook.md) · [规格 19 v1.4](19-dsh-ecosystem-integration-and-ponytail-spec.md)

## 1. 当前工程与差距

下表以当前源码、[切片台账](../docs/acceptance/tzs-spec-19-slices.txt)及 [S16 专项矩阵](../docs/acceptance/tzs-spec-19-s16-matrix.txt)为证。按规格 §0.1 找施工起点，按 §12.7 判断历史证据和实际运行证据各覆盖哪些要求。

| 技术面 | 已有实现和入口 | 剩余差距及改动策略 |
|---|---|---|
| Electron、SPA 与客户端图 | `apps/desktop/electron/main.ts` 启 Host 并发布连接信息。 `apps/desktop-host/src/web-frontend.ts` 服务 web dist 与 revisioned combo。 `apps/web/src/main.tsx` 进 `prepareDesktopClientModules → bootClient → mountClient`，另有无图 AppShell 入口。 | 复用生产引导，查真实 Electron 和浏览器装配。kernel 的外部插件管理目前是启动一次快照，须按 S16 验热禁用、重挂和释放。 |
| 槽位、RPC 与设置 | `packages/client/ui-slots/src/contract/slot-inventory.json`、renderer、ConfigForms 已有。 `plugin-host.ts` 装 Gateway、Typert、Remote Access、SettingsForms，`session-rpc.ts` 对生成描述符映射至 Direct Chat，S13–S15 已留证。 | S16 保留已有 `modules` 兼容键，按 R14 对同一客户端 ctx 的 `clientModules` 等七键逐字检查，并取实际 UI 证据。S18 在既有 settings owner 补业务命名空间。 |
| 模型适配 | `apps/desktop-host/src/index.ts` 把 `activeLlm.llm` 注入 `DesktopPluginHost`。 `packages/agent/llm/src/registry.ts` 已有 `warmAdapterModels` 和 `mergeModelCatalog`。 | 同名 canonical provider 会跳过外部适配器预热，且只按 provider 排序。修 provider bridge 与外部 adapter 的所有权和合并行为，保留查询及卸载。 |
| 插件管理 | `packages/boot/plugin-manager/src/index.ts` 有 `runPnpm`、`RESTORED_FILES`、`selectBundle`、`bundleRows`。 `app-boot/src/profile.ts` 有 `loadProfileDirectory` 和 `composeEntries`。 `desktop-host/src/index.ts` 仍用 `new PluginInstaller({ resolver })`。 | S17 补统一写执行、审批、三路由和独立操作日志。D1 文件当前未见。沿原解析、锁和子进程边界施工。 |
| 两模式上下文 | 桌面生产 Worker 为 `ReactLoopWorkerAdapter`；旧 `worker-runtime/src/coding-agent.ts` 已有 `buildContextForModel`、`compactForOverflow` 的调用参考。 `agent-loop/src/context-ame-bridge.ts` 有校准和 AME 入口。 `context-forge/src/pipeline.ts`、`ledger.ts`、压缩和外置包已有实现。 | S18 先从当前正常入口追到 provider，再验证哪些调用已接。旧 Worker 适配器的调用不能作为现生产路径证据。补共享输入预算、作用域、持久检查点和下一轮证据。 |
| 工程治理与默认装配 | `.github/workflows/ci.yml` 现有 12 步，根脚本尚无 `check:reuse`。`profiles/cordis.yml` 是 echo 基线。 `mods/` 有七个既有 mod。 `scripts/package-win-exe.ts` 有本机工具路径兜底。 | S19 增 ponytail，S20 补第 13 道门禁和独立性，S21 固化默认 bundle，S22 用 0.2.0 工件验证。 |

## 2. 运行边界与控制流

```mermaid
flowchart LR
  UI[Electron 与 Web 客户端] --> GW[Gateway 与生成描述符]
  UI --> MG[管理 HTTP 与工作台]
  MG --> PM[PluginInstaller 与 PluginManager]
  PM --> PF[Profile 选择、操作日志与运行代次]
  PF --> PH[DesktopPluginHost 与 Fiber]
  PH --> UI
  GW --> DC[Direct Chat 会话所有者]
  MG --> EN[Engine 与 Worker 适配器]
  DC --> LOOP[共享 Agent Loop]
  EN --> LOOP
  LOOP --> CF[ContextForge、AME 与 checkpoint]
  CF --> LLM[共享 LlmService 与 provider 出站]
  LLM --> LOOP
```

1. 管理 HTTP 层负责原有鉴权、输入解析和错误信封。Profile 的 manifest 是选择权威，运行态来自当前 Fiber 和客户端代次。插件审批、包操作、补偿和重放由同一写执行路径承接。客户端只发请求和报告当前运行结果。持久数据和临时运行态分别按规格 §5.9 管理。
2. 宿主加载器负责服务与资源生命周期。客户端的 `WebBootEntry` 由实际资源和声明生成，随 revision 获取。Core 插件和旧式外部插件的入口协议按 §8.2 分别核对，业务就绪得等依赖和当前 Fiber 激活。失败缩小到该包，互不回收其他实例。
3. Direct Chat 以 `ownerKind` 和 Session v4 为持久边界。Ticket、Assignment 等编排数据由 Engine 单写。分隔运行配置、会话、编排和外置结果，读投影不得获得额外写权限。Worker 的真实出站走当前桌面选用的适配器。
4. 请求经 provider 能力、预算、候选、压缩、最终发包进入模型，usage 回到校准与健康指标。Checkpoint 确立后才补账并发布。AME 由可信会话授权作用域控制，工具外置读取沿既有路径授权。
5. HTTP 使用 §6.5–6.6 的错误信封。Gateway 使用 §6.7 的方法权限和错误传递。保留原取消信号，根据 §8.6 当前提交阶段决定取消、补偿或重试。端口之间共享 trace，各自只记录安全投影。

## 3. 本地参考源码与集成判断

以下路径以 `personal-agent` 为根，引用点取自本地源码。表中“复用”指在 Tzs 现有端口上使用能力，真正移植代码前按 R7、附录 E 记录具体行、快照、许可证、依赖方向与适用测试。20–25 号报告的独立扩展建议服从 19 号 §2.2 和 §15.1。

| 项目与取证点 | 读到的机制与本次取法 | 前置、成本及排除 |
|---|---|---|
| DeepSeek Harness · `packages/bundle/web-app/cordis.patch.yml`，`packages/client/modules/src/index.ts`，`packages/boot/plugin-manager/src/index.ts` | 顺序补丁形成客户端 roster，图与资源在模块注册表生成，包管理在锁内调用 pnpm、更新选择和 reload。S13–S17 直接复用已迁 Tzs 包，从各自产品入口对照。 | pin 0.2.2-rc.5 本地快照并校验名单。对比类型和实际导出，避免第二个 Cordis/React、旧 DSH home 探测、同名依赖或重复的包管理器。 |
| Vercel AI SDK · `prompt-engineering/ai-main/packages/ai/src/generate-text/prune-messages.ts` 的 `pruneMessages`，`stop-condition.ts` 的 `isStopConditionMet` | 裁剪逐内容块辨别 tool call 和 result，结束条件独立求值。S18 借用工具对和真实请求回归思路。 | Tzs 使用 Session v4 事件和持久替代关系，继续用原裁剪/循环，保留工具块顺序，不引 SDK。 |
| DSPy · `prompt-engineering/dspy-main/dspy/signatures/signature.py` 的 `instructions`、`fields`、`with_instructions` | 提示指令从单一来源生成，字段有稳定顺序，显式替换创建新签名。S19 对具名段落做顺序和正反快照。 | TypeScript `SystemPrompt` 已有注册与排序，Python DSL、优化器和新结构化修复钩子不纳入。 |
| MCP · `Context-Engineering/modelcontextprotocol-main/schema/draft/schema.ts` 的 `ResourceLink`、`CallToolResult` | 资源引用和实际工具结果区分类型。S18 用于核对外置引用在读取时能被解析，采用 Tzs 现有 `SpillRef`。 | 本次只处理已有支持的工具路径与权限，不启 MCP 草案、新资源候选协议或类型生成。 |
| OpenViking · `Context-Engineering/OpenViking-main/openviking/retrieve/context_assembler/budget.py` 的 `per_entry_cap` 和超预算降级 | 先分预算，再决定是否加深上下文，溢出可以保留低层。S18 采用临界预算和下一轮出站的测试思路。 | 不切换 Tzs 现有取舍策略，不引向量检索、新的降级模式或 Python 运行时。 |
| LangGraph JS · `Orchestration-Engineering/langgraphjs-main/libs/langgraph-core/src/channels/last_value.ts` 的 `LastValue.update` | 一个周期多个写入显式报冲突。S17 借用单写者与并发测试形态，Profile 保持原目录锁。 | Tzs 工单由 Engine 事务驱动，禁止以超步或 channel 作第二权威状态。 |
| OpenAI Agents JS · `Orchestration-Engineering/openai-agents-js-main/packages/agents-core/src/runner/steps.ts` 的 `nextStepSchema` | 步骤是判别联合，handoff、重跑、终态、中断分开。S17 用阶段枚举和穷尽验证，S18 校准只消费合法完成。 | 独立 SDK 的 RunState 范式不替换 Engine 与 SQLite，也不添加本规格以外的代理编排。 |
| Google ADK JS · `Orchestration-Engineering/adk-js-main/core/src/workflow/workflow.ts` 的 `Workflow`、`rerunOnResume` | 恢复前检查缓存结果与中断，区分是否允许再执行。S17 对照已提交重放与未完成补偿。 | Profile 恢复用磁盘事实和版本化阶段，不能把全部操作重新跑一遍，不搬图调度与新 trigger。 |
| Temporal TS · `Orchestration-Engineering/sdk-typescript-main/packages/workflow/src/workflow.ts` 的 `patched/deprecatePatch` | 版本感知重放保护在途状态。S17 只借格式先验和兼容分支思想。 | 原级别使用 schemaVersion、操作日志和文件事务，不引 Worker、服务端或事件重放 API。 |
| Langfuse JS · `Feedback-Engineering/langfuse-js-main/packages/tracing/src/tracerProvider.ts` 的 `LANGFUSE_GLOBAL_SYMBOL` | 全进程 provider 不会自动隔离 trace。S17/S18 沿现有 Host trace 与日志字段白名单，按失败链测试隔离。 | 不引全局 provider、新反馈服务、外部上报或后台 exporter。 |
| OTel GenAI · `Feedback-Engineering/semantic-conventions-genai-main/model/gen-ai/metrics.yaml` 的 `gen_ai.client.operation.duration` 和 token 指标清单 | 持续时间与 token 分开计量。S17/S18 按 §4.4.1 用有限聚合标签，保留原健康字段。 | 不新添指标后端与高基数 ID，数据与计量口径由规格决定。 |
| Letta Code · `Memory-Engineering/letta-code-main/src/agent/memory-filesystem.ts` 的 `maxLines/maxChars/maxChildrenPerDir` 约束 | 每层有限额，裁剪有提示。S18 借用分层约束和预算边界夹具。 | 不引目录树记忆或其上限数值，保持 AME 1024 token 与剩余预算较小值。 |
| mem0 · `Memory-Engineering/mem0-main/mem0/memory/main.py` 的 `_build_filters_and_metadata`、`search/history` | 检索带调用身份与元数据过滤。S18 在查询前传租界作用域并验证整句/关键词同口径。 | AME 已有 SQLite FTS5、状态和证据验证，保持本地实现，无向量库、历史新端口或融合算法。 |
| Cline · `Execution-Engineering/cline-main/sdk/packages/core/src/extensions/tools/executors/output-limits.ts` 的 `truncateCommandOutput` | 超限保留头尾和省略提示。S18 用既有 pruner 验 Unicode 代码点与短结果字节。 | Cline 字符阈值不等同 Tzs token 或 Unicode 规定，保留原配置和边界，免引第二裁剪器。 |
| OpenHands SDK · `Execution-Engineering/software-agent-sdk-main/openhands-sdk/openhands/sdk/utils/truncate.py` 的 `maybe_truncate` 与哈希落盘 | 大输出写文件并返回短文本定位信息。S18 仅参考真实落盘、哈希和读取验证。 | Tzs 已有 `spill-policy`、`spill-local` 和授权读取。沿用内容标识、权限及回退，不搬 Python 或新格式。 |

| 其他本地候选 | 具体审查与决策 |
|---|---|
| `ponytail-main/ponytail-main` | 取 `skills/ponytail/SKILL.md` 规则、review/audit/debt 子命令，按附录 D 去 frontmatter 与档位表并保留许可证。原 `hooks/ponytail-mode-tracker.js` 的进程文件和多宿主注入仅作对照。Tzs 会话 settings、既有 hook 和呈现层是三处改造前提。 |
| `claude-code-main`、`plugins-main` | 前者 `mods/sec-default/hooks/register.ts` 的 `on('tool.call',…)` 展示拦截边界，核对本地已迁权限 mod。后者 `advisor/hooks/hooks.json` 的 `afterFileEdit → mark-pending`、`subagentStop → record-consult` 说明副作用随生命周期走；本次仅借鉴步骤证据，不引外部 shell 协议、审查代理或子智能体。 |
| `elephant-goldfish-model-main`、`skills-main` | `skills/egm-review-loop/SKILL.md` 与 `test_scenarios.yaml` 可对照案例隔离与复测步骤。 `skills/productivity/writing-for-agents/SKILL.md` 的条件指针用于本手册的根因定位。两者无需随产品装入。 |
| `superagent`、`sig-main` | 比较 `dsh-superagent-v2-dev/src/app/outbox.ts` 的 `Outbox` 与 Tzs `OutboxService`，保留 Tzs 独立写边界。 `sig-main/apps/connector/src/worker-manager.ts` 把线程绑定工作树与进程状态，当前仅用于理解隔离代价。两种旧引擎、云端 steward 与实验队列均不进入目标运行时。 |

这些是按 19 号涉及的功能路径做的源码抽查，其他模块的全部调用与上游 tag 未逐项验证。引用外仓时记录实际文件哈希、源码行与本地许可证。各切片施工前复读它实际依赖的函数及用例，对复制不适配的候选保留不用理由。

## 4. 文件组织及验证位置

| 目录或文件 | 职责与工程约定 |
|---|---|
| `apps/desktop-host/src/{index,plugin-host,workbench,web-frontend,direct-chat,llm-runtime}.ts` | 装配、Host 生命周期、管理投影、图资源、会话 owner、共享模型服务。通过构造端口注入，避免业务包反依赖应用层。 |
| `apps/web/src/{main.tsx,api/,plugins/}`、`packages/client/{modules,ui-renderer,web,ui-settings}` | 浏览器引导、授权载体、外部实例管理、资源与配置镜像。状态由真实图、Fiber 与现有 settings/RPC 驱动。 |
| `packages/api/`、`packages/typert/`、`packages/orchestration/api/src/routes.ts` | 生成 RPC 合同与运行时 RBAC、管理 HTTP 契约及错误信封。接口测试走公开入口。 |
| `packages/platform/{app-boot,compat}`、`packages/boot/plugin-manager` | profile 真源、兼容读取、审批和包副作用。S17 新增 D1 模块，日志不进入 SQLite。 |
| `packages/agent/{agent-loop,llm,system-prompt,agent-tool-presentation}`、`packages/context/`、`packages/spill/` | 预算、模型、设置来源与提示词，裁剪、账本、记忆和外置共用组件。真实出站证据在桌面测试夹具层采集。 |
| `mods/`、`presets/skills/`、`profiles/`、`scripts/`、`docs/acceptance/` | ponytail 和既有 mod 目录，默认 profile、脚本/门禁以及切片证据。新路径按原规格 D1–D15、T1–T12 和各小切片登记。 |

本机 DSH 目录（`D:\DeepSeek_Harness`、`D:\DeepSeek_Harness_tools`）不属于上表任何一类，也不落在本仓库内。它们按规格 §7 R15 只读：需要其中插件工件、备份或快照时复制到隔离目录，在副本上改，不在来源目录内新增、移动或删除文件。`importExistingPools` 对 `D:\DeepSeek_Harness_tools` 的既有兜底扫描只读账号 JSON，S20.3 收敛为显式配置来源。
