# 卷二 · 14 个上游参考源码深度研究与复用方案

> 所属手册：[总目录](./00-INDEX.md) · 规则依据：[TZS-SPEC-19 §7 R7 & 附录 B/E](../19-dsh-ecosystem-integration-and-ponytail-spec.md)
> **硬原则**：所有评估均基于本对话直接读取的上游具体源码文件与导出符号，禁止凭 README 臆断。每项均给出完整 7 点结论，并标明**F1–F6 复用形态**及许可证红线（严禁引入 AGPL-3.0 源码或未审查署名传染条款）。

---

## 总览矩阵：14 个上游参考源定位与处置结论

| # | 上游目录 | 核心参照源码路径 | 复用形态 | 对 S17–S22 的实际价值 | 许可证警示 |
|---|---|---|---|---|---|
| 1 | `deepseek-harness-master` | `vendor/*`、`packages/boot/plugin-manager`、`packages/bundle/web-app/cordis.patch.yml`、`packages/client/modules` | **F1 / F3 / F4** | 核心基座，S17 复用 `PluginManager` 与 `app-boot` | MIT（保留 `THIRD_PARTY_NOTICES.md`） |
| 2 | `superagent` | `dsh-superagent-prototype-main/src/core/engine.ts`、`dsh-superagent-v2-dev/src/app/{outbox,effects,passes}.ts` | **F5** | 提供编排原型与状态契约；Tzs 已演进为 SQLite v11，不回搬 | MIT |
| 3 | `claude-code-main` | `mods/sec-default/hooks/register.ts`、`mods/privacy/hooks/outbound/*`、`mods/types/claude-code.d.ts` | **F4 / F5** | 7 个 `mods/tzs-*` 已移植；S19/S21 需补运行期 hook 桥接 | 闭源引擎不可搬；`mods` 已完成命名清洗 |
| 4 | `sig-main` | `apps/connector/src/{watchdog,descendants,worker-manager}.ts` | **F4 / F5**（部分排除） | CPU 双采样 Stall 检测思路；不搬云端 DO `steward` 与 `WorkerManager` | MIT |
| 5 | `Context-Engineering` | `ContextForge_V2.0.md`、`billion-context-master/kernel/src/types.ts`、`modelcontextprotocol-main/schema/draft/schema.ts`、`OpenViking-main/.../budget.py` | **F5**（OpenViking/BC 禁抄码） | M1–M7 蓝图；MCP `ResourceLink` 对照 `SpillRef`；OpenViking 为 **AGPL-3.0 严禁搬码** | **AGPL-3.0 (OpenViking)** / UI 署名条款 (Billion Context) |
| 6 | `Memory-Engineering` | `AME-V1-规格说明书.md`、`letta-code-main/src/agent/memory-filesystem.ts`、`mem0-main/mem0/memory/main.py` | **F5** | AME S1–S9 已落地；S18.3 借鉴 `mem0` 查询前身份/作用域硬过滤模式 | Apache-2.0 |
| 7 | `Orchestration-Engineering` | `langgraphjs` (`last_value.ts`)、`openai-agents-js` (`steps.ts`)、`adk-js` (`workflow.ts`)、`temporal sdk` (`workflow.ts`) | **F5** | S17 事务日志并发写互斥、状态穷尽枚举、版本化重放与中断恢复设计对照 | MIT / Apache-2.0 |
| 8 | `Execution-Engineering` | `cline-main` (`output-limits.ts`)、`software-agent-sdk-main` (`truncate.py`) | **F5** | S18.5 工具结果头尾保留、省略提示置于边界、内容哈希外置与失败回退 | Apache-2.0 / MIT |
| 9 | `Feedback-Engineering` | `langfuse-js-main` (`tracerProvider.ts`)、`semantic-conventions-genai-main` (`metrics.yaml`) | **F5** | S17/S18/S20 警告勿用 `globalThis` 共享隔离状态；借鉴 `/health` 有限标签集指标口径 | MIT / Apache-2.0 |
| 10 | `prompt-engineering` | `ai-main` (`prune-messages.ts`)、`dspy-main` (`signature.py`)、`gpt-prompt-enginerring.md` | **F5** | S18.4 工具调用/结果成对裁剪；S19.2 `SystemPrompt` 具名段顺序快照 | Apache-2.0 / MIT |
| 11 | `plugins-main` | `advisor/hooks/hooks.json`、`third_party/`、`orchestrate/` | **F4**（数据）/ 多数待评 | 140 条 MCP 预设已进 `presets/mcp/catalog.json`；`advisor` 事件链思路参考，不引入外部脚本 | MIT |
| 12 | `skills-main` | `skills/{engineering,productivity,in-progress,misc}/*/SKILL.md` | **F4**（纯 Markdown） | 25–27 份已迁 `presets/skills/ms/`；余下按需 F4 补迁并留许可证 | MIT |
| 13 | `elephant-goldfish-model-main` | `skills/egm-review-loop/SKILL.md`、`agents/`、`resources/document_standards/` | **F4**（已完成） | 8 技能+评审人格+5 文档标准已全部迁入；`test_scenarios.yaml` 可参考案例隔离设计 | Apache-2.0 |
| 14 | `ponytail-main` | `ponytail-main/skills/ponytail/SKILL.md`、`ponytail-{review,audit,debt}/SKILL.md` | **F4 + `sync-upstream: no`** | **S19 核心素材**：仅取 ~16 KB 规则正文与 3 个子命令，重写存储/呈现/`shortcut:` 台账 | MIT |

---

## 逐项目源码级深度分析（含 7 项强制结论）

### 1. `deepseek-harness-master`（DSH `0.2.2-rc.5`）

- **核心源码点**：
  - `vendor/{cordis,loader,include,group,hmr,timer,logger-console,cosmokit,schemastery}`
  - `packages/bundle/web-app/cordis.patch.yml`（632 行）：定义了客户端 74+3 包组成图及 `!!js` 表达式配置。
  - `packages/boot/plugin-manager/src/index.ts`（`PluginManager`：`installBundle`、`removeBundle`、`runPnpm`、`readRestoredFiles`/`restoreFiles`、`selectBundle`、`bundleRows`）。
  - `packages/client/modules/src/`（combo URL 3072 字节分批）、`packages/core/agent-loop/`、`packages/session/*`、`packages/api/*`、`packages/typert/*`。
- **7 项结论**：
  1. **可直接复用**：`vendor/` 9 包及已在 `Tzs` 中完成 `@tzs/*` 改名的核心 Runtime、Session v4、Typert、Client 74+3 模块、`PluginManager`。
  2. **借鉴需改造**：`PluginManager.selectBundle` / `readProfileManifest('dsh', ...)` 须改造成遵循 §5.3（`tzs` 优先、缺省回退 `dsh`）并包裹在 S17 的版本化操作日志（D1 `bundle-installer.ts`）事务内。
  3. **不适合当前项目**：`deepseek-account`、`deepseek-auth`、`llm-deepseek-account`、`plugin-package-inventory-deepseek`、`product-telemetry-otel`、实验包及 `document/office-kit`（MPL-2.0）。
  4. **兼容性问题**：`dsh-*` 旧包名与 `@deepseek-ai/*` 外部插件依赖需严格限制在 `@tzs/compat` 的单向 `registerHooks` 别名表和 `client/web` 别名表内；`pnpm` junction 复制易断裂。
  5. **技术风险**：若将第二份 `cordis`/`react`/`schemastery` 打入同一运行体，会导致服务注入和 `instanceof`/Proxy 身份全部失效。
  6. **集成方式**：通过 `pnpm-workspace.yaml` 的 `overrides` 锁定单份 vendor；通过 `unwrapTraceable` 跨 `Context` 共享 `LlmService`。
  7. **前置条件**：锁定 `0.2.2-rc.5` 基线；严禁反向别名映射（R10）。

---

### 2. `superagent`（`dsh-superagent-prototype-main` & `dsh-superagent-v2-dev`）

- **核心源码点**：
  - `dsh-superagent-prototype-main/src/core/engine.ts`（270 行）：`Engine` 类、`receive`/`bindThread`/`threadClosed`/`evaluateDue`/`decide`/`attach` 同步事务模型及 role-scoped `Pick` 接口划分。
  - `dsh-superagent-v2-dev/src/app/{outbox,effects,assessment,passes}.ts`：持久外发与评估循环设计。
- **7 项结论**：
  1. **可直接复用**：无（`Tzs/packages/orchestration/` 已是独立演进的 2,468 行 SQLite v11 实现，禁止直接覆盖）。
  2. **借鉴需改造**：`dsh-superagent-v2-dev` 的 Watchdog Finding 与 Intervention 契约思路已融入 `Tzs` Schema v11；`S18.2` 只需保证 `ReactLoopWorkerAdapter` 不破坏 `Engine` 单写者契约。
  3. **不适合当前项目**：原型的内存态 `repo`、SA2 的临时测试探针 `reports/_tmp_*.mjs` 及 `reports/shadow/`。
  4. **兼容性问题**：SA 原型允许评估器直接驱动旧适配器，`Tzs` 必须强制一切状态修改过 `Engine` + `Decider`。
  5. **技术风险**：混入原型代码会绕过 `Decider` 四步门禁造成并发写冲突或丢失审计链。
  6. **集成方式**：仅供查阅架构语义比对，不产生任何新代码依赖。
  7. **前置条件**：保持 `orchestrator.sqlite` Schema v11 零改动。

---

### 3. `claude-code-main`（`mods/` 与插件类型声明）

- **核心源码点**：
  - `mods/privacy/hooks/outbound/{index,names-user-agent,outgoing-text,refusal,script-names,shell-tools,text-of}.ts`：出站 DLP 检测。
  - `mods/sec-default/hooks/register.ts`：`on('classic.*', ...)`、`next.to(e, 'append')` 三层 seating 权限防越权机制。
  - `mods/types/claude-code.d.ts`（21,695 行）：`On`、`Register` 等插件接口契约。
- **7 项结论**：
  1. **可直接复用**：已改名为 `Tzs/mods/tzs-{policy-seat,outbound-guard,compliance,agents-md,diff-view,telemetry,easel}` 与 `types/tzs-plugin-api.d.ts`（已迁移完毕）。
  2. **借鉴需改造**：`mods/sec-default` 的 `register(on)` 拦截模型在 `S19` 被 `mods/tzs-ponytail` 复用，并需在 `Tzs` 中补充一个轻量 Cordis Mod Hook Bridge 将 `session.start` / `prompt.context` / `agent.spawn` / `tools.post-execute` 接到 `ReactLoopAgent`。
  3. **不适合当前项目**：二进制闭源引擎本身；`mods/` 内任何残留的 `claude`/`anthropic`/`all rights reserved` 版权/命名。
  4. **兼容性问题**：`mods/` 无 `package.json`，依赖根 `types/tzs-plugin-api.d.ts` 与 `vitest.config.ts` 的显式路径登记。
  5. **技术风险**：遗漏 `identity` 规则会导致 `check:identity` 失败；hook 未随 Fiber/session 释放会造成内存泄漏与跨会话污染。
  6. **集成方式**：`S19` 在 `mods/tzs-ponytail` 复用 `register(on: On)` 规范；`S21` 纳入 `tzs-base` 默认装配。
  7. **前置条件**：严格过 `node tools/identity/gate.mjs .` 与 `generate-tzs-plugin-dts.mjs --check`。

---

### 4. `sig-main`（Cloudflare DO Steward + 本地 Connector）

- **核心源码点**：
  - `apps/connector/src/watchdog.ts`（301 行）：`sampleTreeCpu`、`parseCpuTimeMs`、`parseProcStatCpuMs`、`StallWatchdog`（静默 8 min 后做 2.5s 进程树累计 CPU 双采样，区分“编译中安静”与“真正卡死”）。
  - `apps/connector/src/{descendants,worker-manager}.ts`、`packages/protocol/src/`。
- **7 项结论**：
  1. **可直接复用**：无（`ProcessStallDetector` 与 `win32-process-times.ts` 已在 `Tzs/packages/orchestration/worker-runtime` 落地）。
  2. **借鉴需改造**：双采样 + `pid@startTime` 进程树身份校验用于监控 Windows `pnpm` 或 `Worker` 子进程；若样本不可读（`undefined`）绝不误判为卡死。
  3. **不适合当前项目**：`apps/steward/`（绑定 Cloudflare Durable Object + `@earendil-works/pi-durable`）与 `apps/connector/src/worker-manager.ts`（会引入第二套 Agent 运行时）。
  4. **兼容性问题**：原版仅支持 `/proc/<pid>/stat` 与 `ps -o time=`，Windows 必须使用 `koffi` FFI 调用 `GetProcessTimes`。
  5. **技术风险**：Windows 短命子进程 PID 复用会导致误杀，必须绑定创建时间或句柄。
  6. **集成方式**：仅维持现有 `worker-runtime` 集成，不新引入 `sig-main` 运行代码。
  7. **前置条件**：Windows 采样异常时安全退回不可判定，不触发误重启。

---

### 5. `Context-Engineering`（4 个独立子项分别评估）

1. **`ContextForge_项目规格说明书_V2.0.md`**：M1–M7 架构蓝图，`Tzs/@tzs/context-forge` 已依此落地。**形态：F5**。
2. **`billion-context-master/kernel/src/types.ts`**：`CoreMessage`、`CompressionBlock`（T1/T2/T3 分层折叠）、`summaryOfBlockId`、`ledgerSeq`、`ts` 前缀缓存不变量。
   - **7 项结论**：可借鉴 `ts` 固定时间戳与 `ledgerSeq` 保序思想以保护前缀缓存（**F5**）；**严禁直接引入根包**（会全局劫持 `globalThis.fetch` 并关闭原生 compaction）；**重大许可风险**：根目录与 kernel `LICENSE` 追加了**必须在产品 UI 显著署名 Billion Context 仓库地址**的条款，且 `PROVENANCE.md` 存在历史 DCP/AGPL 来源重实现审查需求。**前置条件**：S18 直接使用 `Tzs` 自有的 `@tzs/context-forge` + `@tzs/compaction-basic`，不引入 `billion-context`。
3. **`modelcontextprotocol-main/schema/draft/schema.ts`**：`ResourceLink`（line 1720）与 `CallToolResult`（line 1813）。
   - **7 项结论**：**S18.5** 对照其“内联内容 vs 资源引用”语义分离，校验 Tzs 既有 `SpillRef` 读取权限与字节一致（**F5**）；不引入 draft 尚未定稿的新资源协议。
4. **`OpenViking-main/openviking/retrieve/context_assembler/budget.py`**：`per_entry_cap` 与按层深/降级回退填充逻辑（`plan_entries`）。
   - **7 项结论**：**标红警报——文件头明确为 `SPDX-License-Identifier: AGPL-3.0`**，且为 Python 运行时。**绝对禁止复制任何一行代码**，仅在 **S18.2** 测试设计时借鉴其“临界预算回退与禁止截断坏摘要”的测试用例思路（**F5**）。

---

### 6. `Memory-Engineering`（`AME-V1` + `letta-code-main` + `mem0-main`）

- **核心源码点**：
  - `AME-V1-规格说明书.md`：S1–S9 受控版本化操作与 FTS5 Trigram + LIKE 混合检索（已在 `Tzs/packages/context/ame-memory` 实现）。
  - `letta-code-main/src/agent/memory-filesystem.ts`：`MEMORY_TREE_MAX_LINES` / `MAX_CHARS` / `MAX_CHILDREN_PER_DIR` 层级预算硬限制。
  - `mem0-main/mem0/memory/main.py`：`MemoryBase` 与基于元数据/租户身份的前置过滤查询模式。
- **7 项结论**：
  1. **可直接复用**：`Tzs` 已有 `@tzs/ame-memory`。
  2. **借鉴需改造**：**S18.3** 直接借鉴 `mem0` “先按可信身份/作用域过滤，再进行相似度/词频排序”的原则修复 `context-ame-bridge.ts`，确保整句匹配与关键词提取回退路径使用同一个可信 `scope`，绝不越域召回；借鉴 `letta` 分层硬帽思路构建 `F-2` 1024 token 临界夹具（**F5**）。
  3. **不适合当前项目**：`mem0` 向量库存储管线（违反 §2.2 禁用向量检索/Embedding）与 `letta` 本地文件树存储（与 AME SQLite 冲突）。
  4. **兼容性问题**：`AmeMemoryStore` 无物理删除，只认 `archived` 与 `CONFLICTED`，任何注入必须保留版本与 `EvidenceRefSchema`。
  5. **技术风险**：若先全局检索 top-K 再过滤 scope，会导致高分异项目记忆挤占 1024 token 配额或造成空召回漏洞。
  6. **集成方式**：在 `context-ame-bridge.ts` 构造 `trustedScope` 传入 `selectForContext`。
  7. **前置条件**：无有效工作区/会话授权时直接跳过本轮 AME 召回。

---

### 7. `Orchestration-Engineering`（4 个 JS/TS 编排框架）

- **核心源码点**：
  - `langgraphjs-main/libs/langgraph-core/src/channels/last_value.ts`：`LastValue.update(values)` —— 单周期内收到 `values.length !== 1` 立即抛 `InvalidUpdateError('INVALID_CONCURRENT_GRAPH_UPDATE')`。
  - `openai-agents-js-main/packages/agents-core/src/runner/steps.ts`：`nextStepSchema` 判别联合（`next_step_handoff` / `final_output` / `run_again` / `interruption`）与 `SingleStepResult`。
  - `adk-js-main/core/src/workflow/workflow.ts`：`WorkflowConfig` 互斥约束与 `reconstructNodeRuns` 重放恢复逻辑。
  - `sdk-typescript-main/packages/workflow/src/workflow.ts`：Temporal `patched` 版本感知重放与 `CancellationScope`。
- **7 项结论**：
  1. **可直接复用**：无（四个均自带独立的运行态模型）。
  2. **借鉴需改造**：**S17.1–S17.3** 借鉴 `LastValue` 单写者冲突显式 409 拒绝、`nextStepSchema` 判别联合穷尽校验安装操作阶段（`preflight`/`awaiting-approval`/`installing`/`applying`/`committed`/`compensating`/`rolled-back`/`recovery-required`）、以及 Temporal 的 `schemaVersion` 前置版本检查（遇 `schemaVersion > 1` 立即 503 拒绝写操作而不猜测重放）与 ADK 的“已提交不重跑、未提交按磁盘事实补偿”（**F5**）。
  3. **不适合当前项目**：引入 LangGraph 超步、Temporal Server/Worker 或 ADK 图调度引擎。
  4. **兼容性问题**：JS 内存态 channel 与 `Tzs` 的 `proper-lockfile` + JSON WAL 文件持久化边界不同。
  5. **技术风险**：混淆“客户端断线”与“服务端未提交”会导致重复执行 `pnpm add` 破坏 `package.json`。
  6. **集成方式**：将上述模式直接编写入 `D1 bundle-installer.ts` 状态机与恢复逻辑中。
  7. **前置条件**：所有状态转移必须发生在获取 profile 目录锁之后。

---

### 8. `Execution-Engineering`（`cline-main` & `software-agent-sdk-main`）

- **核心源码点**：
  - `cline-main/sdk/packages/core/src/extensions/tools/executors/output-limits.ts`：`truncateCommandOutput`（保留头尾、将 `[... output truncated ...]` 提示置于边缘中间接缝处防止被二级截断抹掉）。
  - `software-agent-sdk-main/openhands-sdk/openhands/sdk/utils/truncate.py`：`maybe_truncate` + `_save_full_content`（基于 SHA-256 落盘，写入失败时安全退回无文件引用的内联裁剪）。
- **7 项结论**：
  1. **可直接复用**：无（`Tzs` 已有 `@tzs/compaction-tool-result-pruner`、`@tzs/spill-policy`、`@tzs/spill-local`）。
  2. **借鉴需改造**：**S18.5** 借鉴 OpenHands “先写磁盘成功再生成引用；写入失败绝不返回伪造文件路径”的原子顺序，以及 Cline “裁剪提示置于头尾接缝且不破坏恢复引导”与 `ToolResultPruner` 的 Unicode 代码点/非 BMP 代理对边界保护（**F5**）。
  3. **不适合当前项目**：引入 Cline 的硬编码 `48_000` 字符上限（`Tzs` 须用配置的 `maxInlineTokens` 与 `ToolResultPruner` 代码点阈值）或 OpenHands Python 代码。
  4. **兼容性问题**：JavaScript `string.slice()` 若落在 UTF-16 高低代理对中间会产生 `\uFFFD` 乱码或非法 JSON，必须用 `Array.from()` 或码点边界步进校验。
  5. **技术风险**：外置目录无权限或磁盘满时若仍返回 `SpillRef`，下一轮模型调用 `read_file` 会死循环报错。
  6. **集成方式**：在 `DirectChatService` 与 `ReactLoopWorkerAdapter` 工具执行后置通道挂载 `spill-policy` + `ToolResultPruner`。
  7. **前置条件**：绑定当前执行会话的所有权校验，禁止跨会话读取 `spill/`。

---

### 9. `Feedback-Engineering`（`langfuse-js-main` & `semantic-conventions-genai-main`）

- **核心源码点**：
  - `langfuse-js-main/packages/tracing/src/tracerProvider.ts`：`Symbol.for("langfuse")` 全局单槽与显式注释警告——独立 `TracerProvider` **无法隔离**异步上下文中的 `traceId` 传播。
  - `semantic-conventions-genai-main/model/gen-ai/metrics.yaml`：`gen_ai.client.operation.duration`、`gen_ai.client.inference.duration` 等标准指标与属性分组。
- **7 项结论**：
  1. **可直接复用**：无。
  2. **借鉴需改造**：**S17.5 & S18.6** 汲取 `langfuse` 教训，绝不用 `globalThis` 全局变量存放请求 `traceId` 或模式诊断状态，全部通过显式参数传递；借鉴 OTel GenAI 将耗时与 token 计数分离、使用有限枚举标签（`direct` / `worker`、`phase`、`result`）聚合到 `/api/v1/health`（**F5**）。
  3. **不适合当前项目**：引入 Langfuse SDK、外部 OTLP 上报服务或将高基数 `sessionId`/用户路径打入指标标签。
  4. **兼容性问题**：外部插件抛出的嵌套 `cause` 或 stderr 可能夹带 `Bearer`、API Key 或提示词正文。
  5. **技术风险**：未脱敏日志直接写入 `pnpm.log` 或 `/health` 违反 §4.4.1 安全契约。
  6. **集成方式**：在 `bundle-installer.ts` 和 `routes.ts` 复用 `@tzs/outbound-guard` 脱敏投影函数。
  7. **前置条件**：用合成敏感标记（`Bearer spec19-test-auth` 等）做序列化全字段断言。

---

### 10. `prompt-engineering`（`ai-main`、`dspy-main` & `gpt-prompt-enginerring.md`）

- **核心源码点**：
  - `ai-main/packages/ai/src/generate-text/prune-messages.ts`：`pruneMessages` —— 保留尾部消息中已引用的 `keptToolCallIds` 与 `keptApprovalIds`，避免只删调用或只删结果导致模型 API 400 报错。
  - `dspy-main/dspy/signatures/signature.py`：`SignatureMeta` —— 指令由单一声明源生成、字段保持确定性顺序、不可变替换。
- **7 项结论**：
  1. **可直接复用**：无（`Tzs` 已有 `@tzs/compaction` 的 `tool-pairing.ts` 与 `@tzs/system-prompt`）。
  2. **借鉴需改造**：**S18.4** 对照 `pruneMessages` 验证压缩与裁剪后 `tool-call` / `tool-result` 配对完整性；**S19.2** 借鉴 `DSPy` 确定性字段顺序理念，在 `T8` 中采集 `SystemPrompt.getSectionOrder()` 与 `getContextOrder()` 具名快照验证前缀缓存不被动态路径破坏（**F5**）。
  3. **不适合当前项目**：引入 `@ai-sdk/*` 全家桶或 Python DSPy 优化器。
  4. **兼容性问题**：系统提示动态段落（`cwd`、进程端点）必须留在 `CONTEXT_ORDERS` 注入的运行时上下文消息末尾，绝不能写进静态系统段破坏前缀缓存。
  5. **技术风险**：`DirectChatService` 若在每步动态拼接 `systemPrompt.section` 会导致前缀缓存失效（Cache Miss）。
  6. **集成方式**：固化 `mods/tzs-ponytail` 在 `prompt.context` 的插入顺序，只读当前 session 档位。
  7. **前置条件**：保持 `SECTION_ORDERS` 与 `CONTEXT_ORDERS` 注册常量稳定。

---

### 11. `plugins-main`（Cursor/Agent 插件集）

- **核心源码点**：`advisor/hooks/hooks.json`（`afterFileEdit` → `afterAgentResponse` → `subagentStop` → `stop` 生命周期状态驱动）、`third_party/`（140/142 条 MCP 预设来源）、`orchestrate/`、`thermos/`、`ralph-loop/`。
- **7 项结论**：
  1. **可直接复用**：MCP 预设数据已抽取到 `Tzs/presets/mcp/catalog.json`；`advisor`/`ralph-loop`/`thermos` 提示词已在 `presets/skills/cp/`。
  2. **借鉴需改造**：**S19.3** 借鉴 `advisor` 的 `afterFileEdit` 记录待检查项思路，改为在 `tools.post-execute` 钩子内监听成功编辑事件并增量扫描 `shortcut:`（**F5**）。
  3. **不适合当前项目**：`orchestrate`（与 Tzs 双模式独立架构冲突）及外部 shell hook 脚本（`.sh` 依赖 `CURSOR_PLUGIN_ROOT`，Windows 兼容性差）。
  4. **兼容性问题**：Tzs 使用 Node TypeScript 钩子而非 bash 脚本。
  5. **技术风险**：盲目移植剩余 11 个插件会触发范围膨胀（违反 §2.2）。
  6. **集成方式**：剩余候选按 §7 R7 四问逐个评审，S17–S22 不做范围外扩充。
  7. **前置条件**：通过 `S19` 台账测试与工作区路径守卫。

---

### 12. `skills-main` & 13. `elephant-goldfish-model-main`（技能与评审资产）

- **核心源码点**：
  - `skills-main/skills/{engineering,productivity}/*/SKILL.md`（纯 Markdown，MIT，如 `writing-for-agents/SKILL.md` 条件-动作结构）及 `in-progress/`（8 个）+ `misc/`（4 个）。
  - `elephant-goldfish-model-main/skills/egm-review-loop/SKILL.md`（Apache-2.0）：Elephant（持久上下文起草）+ Goldfish（零历史子代理对抗审计）模式及 `resources/document_standards/`。
- **7 项结论**：
  1. **可直接复用**：`presets/skills/ms/` 与 `presets/skills/egm/` 及 `@tzs/skills` 已完成主力迁入。
  2. **借鉴需改造**：本手册小切片编写与排查规则直接采用 `writing-for-agents` 的条件指针规范；`skills-main` 剩余 12 个 Markdown 技能可按 **F4**（注明来源与 MIT 许可）按需补齐（不阻塞 S17–S22 主线）。
  3. **不适合当前项目**：EGM 中硬编码针对 Claude Code/Codex CLI 特定目录的说明段落。
  4. **兼容性问题**：`workbench.ts:213` 在 S16 实机日志显示 `skillsCount 0`，需在构建/打包阶段确认 `presets/skills` 路径解析正确。
  5. **技术风险**：若子代理未隔离历史上下文，Goldfish 评审会退化为自我确认。
  6. **集成方式**：`presets/skills/` 随 `package-win-exe.ts:113` 打包进 `resources/presets/`。
  7. **前置条件**：校验 `SkillRegistry.discover()` 能正常索引 `presets/skills/**`。

---

### 14. `ponytail-main`（`@dietrichgebert/ponytail` v5.3.3，MIT）

- **核心源码点**（**注意双层套壳**：真根在内层 `ponytail-main/ponytail-main/`）：
  - `skills/ponytail/SKILL.md`（52 行，3,496 B）：极简资深工程师规则正本（不写多余代码、最小工作改动、先查调用点、`shortcut: <limit>, <when to upgrade>` 债务标记、非平凡逻辑必须附测试/自检）。
  - `skills/ponytail-{review,audit,debt}/SKILL.md`（共 12,329 B）：三个核心命令定义。
  - `hooks/ponytail-mode-tracker.js` / `ponytail-config.js` / `ponytail-instructions.js`（对照参考，不直接复制）。
- **7 项结论**：
  1. **可直接复用（F4 + `sync-upstream: no`）**：仅取 `skills/ponytail/SKILL.md` 全文（去除 frontmatter 与 `lite/ultra` 档位表，仅保留核心原则与 `full`）以及 `review/audit/debt` 三份子命令文本，合共约 **16 KB / 0.14%**（附录 D）。
  2. **借鉴需改造（三处必重写，F5）**：
     - **存储改造**：原版写 `$CLAUDE_CONFIG_DIR/.ponytail-active` 进程级 flag 文件 → **Tzs 改为 `tzs.session.<id>` 会话级 settings**（Worker 与只读子代理默认不继承）。
     - **末尾总结呈现改造**：原版靠提示词自觉在回复末尾写跳过/未测/风险 → **Tzs 改为 `agent-tool-presentation` + `client/panel` 固定区块呈现**，保证模型不写也有明确空态/风险展示。
     - **`shortcut:` 台账改造**：原版靠 `/ponytail-debt` 临时扫仓 → **Tzs 改为 `tools.post-execute` 增量扫描并持久化到 `tzs.project.<root>`（上限 500 条、游标分页）**。
     - **内部第 2 条冲突改写（附录 D.4）**：在 288 包 Tzs 仓库中“先翻全仓找现有代码”会导致过度耦合，改写为“按 `package.json` 描述与导出签名核对契约，找不到即按最小实现处理”。
  3. **不适合当前项目**：`lite` / `ultra` 档位、15 个宿主目录、`commands/*.toml`、`benchmarks/`、`assets/`（11.3 MB 图片）、`hooks/ponytail-runtime.js`。
  4. **兼容性问题**：系统提示注入严格 ≤4 KB（UTF-8）；禁止将规则注入只读评审子代理（破坏 Goldfish 独立性）与 SuperAgent Worker。
  5. **技术风险**：若在每轮拼接时重复写入 `systemPrompt` 而不清理旧段，会导致单次请求出现多个 ponytail 段落。
  6. **集成方式**：在 **S19** 落地为 `mods/tzs-ponytail/` 与 `presets/skills/ponytail/`。
  7. **前置条件**：`S18.1` 的 `SettingsForms` 与会话级 settings 可写，且 S19.2 的 Cordis Mod Hook Bridge 已经就绪。
