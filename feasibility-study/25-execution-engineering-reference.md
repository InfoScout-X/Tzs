# 25 · 执行层（Execution Engineering）技术参考

> 研究规范同 01–19。本文档独立成篇，不改动原有报告；分级沿用 `03-capability-mapping.md` 的 **A 直接复用 / B 适配复用 / C 仅借鉴 / D 不移植**。
> 路径缩写：`EE/` = `D:\MyProject\Test.Project\personal-agent\Execution-Engineering\`；`TZ/` = `D:\MyProject\Test.Project\personal-agent\Tzs\`。
> 与目标产品（Tzs）的关系：**工具执行面的两条对照线**。Cline 是「IDE 内编码 agent」的执行层（TS，工具集合窄但打磨深），OpenHands SDK 是「通用 agent 框架」的执行层（Python，事件溯源 + 可插拔工具）。Tzs 的执行层（`packages/{agent/tools,agent/tool-executor-*,shell,subprocess,sandbox,fs,tool-fs,execution/*}`）需要这两条线的三种东西：**输出截断的字节纪律**、**审批闸门的失败语义**、**工具结果的配对模型**。

## 1. 项目背景与技术参考目标

Tzs 的执行层是最厚的一层（实测包体量）：

- 工具契约与执行：`agent/tools`（`contracts.ts`/`executor.ts`/`json-schema.ts`/`pipeline.ts`/`presentation.ts`/`schema.ts`/`error-codes.ts`）、`agent/tool-executor-native`（1 文件 1379B）、`agent/tool-executor-ptc`（11 文件 83328B）。
- 沙箱与子进程：`sandbox`（5 文件 35412B）、`sandbox-local`（33270B）、`sandbox-policy`（16533B）、`sandbox-windows-acl`（11 文件 **100214B**）、`subprocess`（26070B）、`subprocess-local`（17 文件 **202153B**）、`win32-process`（43776B）。
- 文件与 shell：`fs`（27437B）、`fs-local`（62682B）、`fs-patch`（13728B）、`fs-sandbox`（11342B）、`tool-fs`（21 文件 116149B）、`tool-fs-search`（72735B）、`tool-str-replace-editor`（20860B）、`shell`（16787B）、`shell-env`（10626B）、`bash-local`（18499B）、`bash-sandbox`（8981B）、`pwsh-local`（24469B）、`pwsh-sandbox`（14281B）、`tool-bash`（40793B）、`tool-bash-persistent`（18922B）、`tool-pwsh`（45719B）、`tool-pwsh-persistent`（19594B）。
- PTC 执行：`execution/ptc-runtime`（18080B）、`ptc-runtime-node`（31 文件 **203372B**）。

三个待决策点：

1. **工具输出超限时怎么办**。Tzs 的 `tool-fs`/`tool-bash` 有自己的限额，但没有统一的输出预算层。Cline 的 `output-limits.ts` 是 52 行零依赖的完整答案，且文件头给了理由（工具输出每轮重发，代价按平方增长）；OpenHands 的 `MAX_CMD_OUTPUT_SIZE = 30000` 注释明确「matches the default `max_message_chars`」——两者从不同角度得出接近的数字。
2. **审批被拒之后返回什么**。Cline 的答案值得抄：`TOOL_REJECTION_SUFFIX` 逐字 `"NOT a tool or system failure. Clarify with user before proceeding."`——把「用户拒绝」建模成**可继续的结果**而非异常。Tzs 的 `error-codes.ts` 有 `APPROVAL_REJECTED`/`APPROVAL_CANCELLED`/`APPROVAL_UNAVAILABLE`，但语义是错误码而非结果。
3. **并行工具调用的默认值该是几**。Cline 是「相邻并行」（注释逐字 `Only adjacent parallel calls overlap.`）；OpenHands 的 `tool_concurrency_limit` 默认 **1**（串行），并发是显式开启的。两个成熟产品的默认完全相反——这说明默认值必须由产品形态决定，不能主观拍。

**目标**：给出输出预算、审批语义、并发默认三份可落码的规范；**非目标**：不搬 Cline 的 VS Code/webview/protobuf 层、不搬 OpenHands 的 FastAPI agent-server 与 Docker workspace。

## 2. 开源项目选型清单

| repo | GitHub | 版本（实测） | 许可证 | 技术栈 | 选它的理由 |
|---|---|---|---|---|---|
| Cline | `github.com/cline/cline`（README 内 discussions 链接）、文档 `https://docs.cline.bot` | 根 `package.json` → `"name": "@cline/packages"`, `private: true`, `"type": "module"`, `"engines": {"bun": "1.4.2", "node": ">=22"}`；SDK 包统一 `0.2.2` | Apache-2.0（`LICENSE` 第 1–2 行 `Apache License` / `Version 2.0, January 2004`） | Bun 1.4.2（`AGENTS.md` 逐字 `Toolchain is **Bun 1.4.2** (package manager + task runner) with **Node >=22** as the runtime. Do not use npm/yarn/pnpm.`）+ Biome 2.4.5 + Vitest | **同语言**（TS）+ 编码 agent 的执行层打磨最细：输出截断、审批闸门、进程树 kill、补丁解析各有独立模块 |
| software-agent-sdk | `github.com/OpenHands/software-agent-sdk`，docs `https://docs.openhands.dev/sdk` | 四包同版本 `1.64.1`（uv workspace）；`openhands-sdk` 要求 `requires-python = ">=3.12"` | MIT（`LICENSE` 逐字 `MIT License` / `Copyright (c) 2026 OpenHands contributors`） | Python 3.12+，ruff `target-version = "py313"`/`line-length = 88`；FastAPI + SQLAlchemy/aiosqlite（agent server） | **事件溯源式执行**的代表：`EventLog` 是审计真相源、`ToolExecutor` 有 `close()`/`interrupt()` 生命周期、`_execute_action_event` 单一漏斗做 observation 归一 |

**排除项**：Cline 的 `apps/vscode`（webview gRPC protobuf 层）与 `apps/desktop`（Tauri v2 + Next.js）只作为前端形态参考；OpenHands 的 `openhands-agent-server`（FastAPI + SQLAlchemy + WebSocket）与 `DockerWorkspace` 远超 Tzs 需求。

## 3. 技术架构分析

### 3.1 Cline：三层 + 两代消息协议并存

三层：**前端**（VS Code 扩展包名 `claude-dev`，webview 走 protobuf 生成 gRPC client；CLI 在 `apps/cli`，`bun run cli` 会自动 spawn `@cline/cline-hub` daemon；另有 Tauri v2 + Next.js 桌面 app，Bun sidecar 监听 `127.0.0.1:3126`）→ **会话编排**（`sdk/packages/core/src/runtime/orchestration/session-runtime-orchestrator.ts`，`SessionRuntime` 在 327 行，聚合 hook、loop 检测、mistake 记录）→ **Agent 循环**（`sdk/packages/agents/src/agent-runtime.ts` 的 `AgentRuntime`，543 行）→ **工具执行器**（`sdk/packages/core/src/extensions/tools/`，工厂 + 可替换 executor）。

**两代消息协议并存**是这里的架构特征：旧 `ClineSay`/`ClineAsk` 联合类型在 `apps/vscode/src/shared/ExtensionMessage.ts`（`ClineAsk` 225 行、`ClineSay` 245 行、`ClineSayTool` 284 行，`ClineAskResponse = "yesButtonClicked" | "noButtonClicked" | "messageResponse"`）；新引擎用 `AgentRuntime` 事件 + `AgentMessagePart`。真正的源码根有三个：`sdk/packages/{shared,llms,agents,core}`（执行引擎）、`apps/vscode/src`、`apps/cli/src`；`apps/vscode/src/core/controller/index.ts` 仅 6 行 re-export 壳。

### 3.2 OpenHands：三层 + 事件溯源

**SDK**（`LLM`/`Agent`/`Conversation`/`Tool`/`Workspace`，纯 Python 库）→ **Agent Server**（FastAPI + WebSocket + SQLAlchemy/aiosqlite）→ **Tools 包**（`file_editor`/`terminal`/`apply_patch`/`task_tracker`/`browser_use`，第三方依赖与 SDK 解耦）。

核心抽象五件套，其中两个的分层值得注意：

- `Tool`（`spec.py:12`，只是 server 侧 schema 载体，docstring 逐字 `This is only used in agent-sdk for type schema for server use.`）与 `ToolDefinition`（`tool.py:347`，可执行定义）**分开**——这是「schema 可序列化、实现不可」的清晰边界。
- `Workspace`（`workspace.py:49`）按 `host` 存否分派 `LocalWorkspace`/`RemoteWorkspace`——同一个 `execute_command(..., timeout: float = 30.0)` 契约跨本地/远程。

**事件是唯一真相源**：`ConversationState` 只是 `_events` 的缓存投影（`state.py:318-321` 注释逐字 `Derived state — never persisted.`），支持 `fork`/`navigate_to(event_id)` 回溯分支。

### 3.3 Tzs 的形态与两参照的差异

| 维度 | Cline | OpenHands | **Tzs** |
|---|---|---|---|
| 工具契约 | `AgentTool`（`inputSchema`/`executionMode`/`policyDependencies`/`timeoutMs`/`execute`） | `ToolDefinition` + `ToolExecutor` 双层 | `ToolDefinition`(`contracts.ts`) + `ToolExecutionPipeline`(`pipeline.ts`) |
| 执行位置 | 本地 executor（`executionMode: "client" \| "provider"`） | 本地 workspace / 远程 agent-server | `tool-executor-native` / `tool-executor-ptc`（PTC 沙箱内） |
| 沙箱 | **无沙箱抽象，仅 `policy` 闸门** | Docker workspace（444 行） | `sandbox`/`sandbox-policy`/`sandbox-local`/`sandbox-windows-acl`（**四包，含 Windows ACL 专项 100KB**） |
| 输出限额 | `output-limits.ts` 五个常量 + 头尾对半切 | `MAX_CMD_OUTPUT_SIZE = 30000` / `truncate.py` hash 落盘 | 分散在各 tool 包，**无统一层** |
| 审批 | `policy.autoApprove` + 桌面文件 IPC | `ConfirmationPolicy`（`ConfirmRisky`，四档 risk） | `error-codes.ts` 的 `APPROVAL_*` 错误码 |
| 并行 | 「仅相邻并行」（`executionMode` 分批） | `tool_concurrency_limit` **默认 1** | 待定 |
| 审计 | checkpoint（`refs/cline/checkpoints/…`） | `EventLog`（JSONL + flock） | `SessionEventMap` + `session-persistence-*` |

**关键差异**：Tzs 是唯一有**四包沙箱**（含 Windows ACL）的；Cline 完全没有沙箱抽象（只有 `policy` 决策）；OpenHands 只有 Docker。这意味着 Tzs 的沙箱层是自有优势，不应向下对齐到「只有 policy」。

## 4. 核心源码分析与定位

### 4.1 Cline

| 路径:行 | 符号 | 机制 |
|---|---|---|
| `EE/cline-main/sdk/packages/shared/src/agent.ts:211` | `AgentTool` | `inputSchema: Record<string, unknown>`、`executionMode?: "sequential" \| "parallel"`、`policyDependencies`、`timeoutMs`、`execute(input, context)` |
| 同文件 `:58` / `:68` | `AgentToolCallPart` / `AgentToolResultPart` | 配对模型；`execution?: "client" \| "provider"` 区分本地/厂商侧执行 |
| `EE/cline-main/sdk/packages/core/src/extensions/tools/constants.ts:1` | `DefaultToolNames` | 9 个具名工具：`read_files`/`search_codebase`/`run_commands`/`fetch_web_content`/`apply_patch`/`editor`/`skills`/`ask_question`/`submit_and_exit` |
| `EE/cline-main/sdk/packages/core/src/extensions/tools/types.ts` | `DefaultToolsConfig` | 每工具独立超时：`fileReadTimeoutMs` 10000、`bashTimeoutMs` 30000、`skillsTimeoutMs` 15000；`enableSubmitAndExit` 默认 **false** |
| `EE/cline-main/sdk/packages/core/src/extensions/tools/definitions.ts:955` | `createDefaultTools` | 注册入口；各工具为 `createXxxTool` 工厂（268/364/509/569/662/711/774/850/879） |
| `EE/cline-main/sdk/packages/agents/src/agent-runtime.ts:2432` | `prepareToolExecution` | 审批闸门：`policy.enabled === false` → `Tool "${toolCall.toolName}" is disabled by policy`；`policy.autoApprove === false` → `requestToolApproval` |
| 同文件 `:2534` | `requestToolApproval` | 无回调即拒，原因逐字 `requires approval but no approval callback is configured` |
| `EE/cline-main/sdk/packages/shared/src/llms/tools.ts:104` | `TOOL_REJECTION_SUFFIX` | `"NOT a tool or system failure. Clarify with user before proceeding."` —— **拒绝被建模为可继续的结果而非异常** |
| `EE/cline-main/sdk/packages/core/src/extensions/tools/executors/bash.ts:1133` | `createShellExecutor` | 默认 `timeoutMs = 30000`(1138)；超时前把已产出内容落 detached log 并回填 `[Command is still running. Output will continue in ${detachedLog.path}]`(887) |
| 同文件 `:773` | `killProcessTree` | Windows `taskkill.exe`，Unix `process.kill(-childPid, "SIGKILL")`，均带 watchdog |
| `EE/cline-main/sdk/packages/core/src/extensions/context/compaction-shared.ts:15` | 压缩常量群 | `DEFAULT_MAX_INPUT_TOKENS = 128_000`、`COMPACTION_TRIGGER_RATIO = 0.9`、`DEFAULT_PRESERVE_RECENT_TOKENS = 20_000`、`TOOL_RESULT_CHAR_LIMIT = 2_000` |
| `EE/cline-main/sdk/packages/core/src/hooks/checkpoint-hooks.ts:630` | 私有 ref | `` `refs/cline/checkpoints/${options.sessionId}/${runCount}` ``；用 `git stash create` 合成第三父提交保存未跟踪文件，**不污染 `refs/stash`** |
| `EE/cline-main/sdk/packages/core/src/runtime/safety/loop-detection.ts:113` | `DEFAULT_CONFIG` | `{ softThreshold: 3, hardThreshold: 5 }`；签名键排序后 `JSON.stringify` 比对 |
| `EE/cline-main/sdk/packages/core/src/extensions/mcp/client.ts:9` | `Client` | 直接复用 `@modelcontextprotocol/sdk/client/index.js`；manager 侧 `DEFAULT_TOOLS_CACHE_TTL_MS = 5000` |
| `EE/cline-main/sdk/packages/core/src/extensions/tools/executors/output-limits.ts` | 输出限额（**全文常量**） | `MAX_COMMAND_OUTPUT_CHARS = 48_000`、`MAX_READ_LINES = 2_000`、`MAX_LINE_CHARS = 2_000`、`MAX_READ_OUTPUT_CHARS = 48_000`、`MAX_SEARCH_OUTPUT_CHARS = 48_000`；头尾对半切并插入 `[... output truncated: ${totalChars} chars total. Refine the command (grep, head, tail) to view the elided middle ...]` |
| `EE/cline-main/sdk/packages/core/src/runtime/tools/tool-approval.ts` | `requestDesktopToolApproval` | 文件 IPC（`${sessionId}.request.${requestId}.json` / `.decision.`），`timeoutMs = 5 * 60_000`、`pollIntervalMs = 200` |

**一次「模型输出工具调用 → 执行 → 观察回填」**：`AgentRuntime.run` 判 `this.config.maxIterations === undefined || this.state.iteration < this.config.maxIterations`(850) → 调模型得到 assistant message（含 `tool-call` parts）→ `executeToolCalls`(2370) 串行 `prepareToolExecution`，再按 `executionMode` 分批（注释逐字 `Only adjacent parallel calls overlap.`），并行段 `await Promise.all(...)`(2400) → 每个工具产出 `tool-result` part → 拼回 `AgentMessage` 进入下一迭代；超限抛 `Agent runtime exceeded maxIterations (...)`(1039)。

**审批链**：`hooks.beforeTool` 聚合器(251-266) 可在不 `stop`/`skip` 的前提下改 `input` → `resolveToolPolicy` 决定 `enabled`/`autoApprove` → 桌面端 `requestDesktopToolApproval` 走文件 IPC。

**重试**：`PROVIDER_ERROR_MAX_RETRIES = 3`、base 1 000ms、cap 15 000ms，退避用 `abortableDelay` 以免打断 `abort()`。

**未取证**：`maxIterations` 的默认值——`agent.ts:601` 只有 `maxIterations?: number`，源码内无默认常量。

### 4.2 OpenHands

| 路径:行 | 符号 | 机制 |
|---|---|---|
| `EE/software-agent-sdk-main/openhands-sdk/openhands/sdk/tool/tool.py:283` | `ToolExecutor[ActionT, ObservationT]` | `__call__(action, conversation)` 抽象；另有 `close()`(308)、`interrupt()`(317)——docstring 要求「thread-safe and idempotent」 |
| 同文件 `:347` | `ToolDefinition` | `frozen=True`；`name` 由 `__init_subclass__` 从类名自动 snake_case(403-408)；`ends_turn`(395) 声明「成功即结束对话」 |
| 同文件 `:631` | `__call__` | **出口唯一漏斗**：按 `observation_type` 强制 `model_validate`，末尾 `registry.mask_secrets_in_model(observation)`(667) |
| `EE/software-agent-sdk-main/openhands-sdk/openhands/sdk/tool/registry.py:130` | `register_tool` | 实例须 `executor` 非 None、子类须实现具体 `create`；重名仅 `logger.warning`；`resolve_tool`(160) 未注册回落 `builtin_tool_class` |
| `EE/software-agent-sdk-main/openhands-sdk/openhands/sdk/tool/schema.py:387` | `Observation` | `ERROR_MESSAGE_HEADER = "[An error occurred during execution.]\n"`(390)；`follow_up_events()`(404) 允许工具追加非 LLM 事件 |
| `EE/software-agent-sdk-main/openhands-sdk/openhands/sdk/event/llm_convertible/observation.py:32` | `ObservationEvent` | `action_id` **反向配对**；`extended_content`(39) 追加路径触发规则；`to_llm_message()`(66) 产出 `role="tool"` 消息 |
| `EE/software-agent-sdk-main/openhands-sdk/openhands/sdk/conversation/impl/local_conversation.py:2670` | `_run` | `while True` 状态机：PAUSED/STUCK break(2698)、`self.agent.step(...)`(2756)、`iteration` 与预算判定(2782-2810) |
| `EE/software-agent-sdk-main/openhands-sdk/openhands/sdk/agent/agent.py:1697` | `_execute_action_event` | 工具执行后构造 `ObservationEvent`(1753) 并 `return [obs_event, *observation.follow_up_events()]`(1759)；`ValueError` 转 `AgentErrorEvent` |
| `EE/software-agent-sdk-main/openhands-sdk/openhands/sdk/agent/parallel_executor.py:98` | `execute_batch` | 单动作或 `max_workers == 1` 直接串行；否则 `ThreadPoolExecutor`，每任务 `contextvars.copy_context().run`(115) |
| `EE/software-agent-sdk-main/openhands-tools/openhands/tools/terminal/terminal_session.py:608` | `execute` | **双超时**：无输出变化 `NO_CHANGE_TIMEOUT_SECONDS`(911) 与硬 `action.timeout`(935)；阻塞命令跳过软超时(906) |
| `EE/software-agent-sdk-main/openhands-tools/openhands/tools/file_editor/editor.py:198` | `str_replace` | 重叠匹配全文扫描；多重命中报 `Multiple occurrences of old_str ... in lines {line_numbers}`(257-259)；成功后只回填 `SNIPPET_CONTEXT_WINDOW` 行 |
| `EE/software-agent-sdk-main/openhands-sdk/openhands/sdk/conversation/event_store.py:315` | `EventLog.append` | 文件锁 30s + 长度 marker；重复 ID/父事件缺失均抛 `ValueError`；`# Never reuse an on-disk index`(357) |
| `EE/software-agent-sdk-main/openhands-sdk/openhands/sdk/security/confirmation_policy.py:43` | `ConfirmRisky` | `threshold = SecurityRisk.HIGH`、`confirm_unknown = True`；`should_confirm` = `risk.is_riskier(self.threshold)` |
| `EE/software-agent-sdk-main/openhands-sdk/openhands/sdk/llm/utils/retry_mixin.py:187` | `retry_decorator` | `num_retries=5`、`min_wait=8`、`max_wait=64`、`multiplier=2.0`；`_StopAfterTimeoutBudget(2 × timeout)`(222) |

**调用链**：`LocalConversation.run`(2647) → `_run`(2670) 建立 `CancellationToken`(2675) → `agent.step`(846) → LLM 产出 `ActionEvent`（`action.py:39`，带 `tool_call_id`、`llm_response_id` 用于并行分组、`security_risk`）→ `_execute_actions` → `ParallelToolExecutor.execute_batch`（`max_workers=self.tool_concurrency_limit`，`agent/base.py:315` 定义 `default=1`）→ `_execute_action_event`(1697) 取 `self.tools_map.get(...)`，缺失抛 `RuntimeError(f"Tool '{...}' not found. ...")` → `tool(action, conversation)` → `ObservationEvent` → `EventLog.append`(315) 落盘 → 下一轮。

### 4.3 可复现常量

**Cline**：`MAX_COMMAND_OUTPUT_CHARS = 48_000`、`MAX_READ_LINES = 2_000`、`MAX_LINE_CHARS = 2_000`、`MAX_READ_OUTPUT_CHARS = 48_000`、`MAX_SEARCH_OUTPUT_CHARS = 48_000`；`DefaultToolsConfig` 三超时（10000/30000/15000）；`PROVIDER_ERROR_MAX_RETRIES = 3`、base 1000ms、cap 15000ms；`DEFAULT_MAX_INPUT_TOKENS = 128_000`、`COMPACTION_TRIGGER_RATIO = 0.9`、`DEFAULT_PRESERVE_RECENT_TOKENS = 20_000`、`TOOL_RESULT_CHAR_LIMIT = 2_000`；loop detection `{ softThreshold: 3, hardThreshold: 5 }`；`DEFAULT_TOOLS_CACHE_TTL_MS = 5000`；桌面审批 `timeoutMs = 5 * 60_000`、`pollIntervalMs = 200`。

**OpenHands**：`max_iteration_per_run: int = 500`（`conversation.py:75/106`）；`MAX_CMD_OUTPUT_SIZE = 30000`（注释：matches the default `max_message_chars`）；`NO_CHANGE_TIMEOUT_SECONDS = 30`、`POLL_INTERVAL = 0.5`、`HISTORY_LIMIT = 10_000`；`MAX_FOREGROUND_TIMEOUT_RATIO = 0.9`（前景超时上限 = idle × 0.9）；`MAX_RESPONSE_LEN_CHAR = 16000`、`SNIPPET_CONTEXT_WINDOW = 4`、`MAX_FILE_SIZE_MB = 10`、`FileHistoryManager(max_history_per_file=10)`；`DEFAULT_TEXT_CONTENT_LIMIT = 50_000`（超出即 hash 命名落盘）；stuck 阈值 `action_observation=4` / `action_error=3` / `monologue=3` / `alternating_pattern=6`，`MAX_EVENTS_TO_SCAN_FOR_STUCK_DETECTION = 20`；`LOCK_TIMEOUT_SECONDS = 30`；`BaseWorkspace.execute_command(..., timeout: float = 30.0)`。

**两参照的数字对照**：输出上限 48000（Cline）vs 30000（OpenHands）；超时 30000（Cline bash）vs 30000（OpenHands 命令）/ 30（idle）；重试 3 次/1000-15000ms（Cline）vs 5 次/8-64s（OpenHands）；最大轮次 未定义→外部（Cline）vs 500（OpenHands）。**输出上限与命令超时两处独立收敛到同一量级，说明这些数字有工程依据而非拍脑袋。**

## 5. 自研功能映射

| Tzs 能力 | 源码位置 | 与 Cline / OpenHands 的差异 |
|---|---|---|
| 工具契约 | `agent/tools/src/contracts.ts` — `RUN_CODE_NAME`/`ToolDefinition`/`ToolExecution`/`ToolExecutionMode`/`ToolResult`/`ToolActivationContext` | 比 Cline 的 `AgentTool` 多了 `ToolActivationContext`（激活时机），比 OpenHands 少了 `ends_turn` |
| 执行管道 | `agent/tools/src/pipeline.ts` — `ToolExecutionPipeline`/`ToolExecutionSource`/`ScheduledToolPreparation`/`ScheduledToolDispatch`/`toolErrorMessage` | **比两者都细**：Cline 是 `executeToolCalls` + `executionMode` 分批；OpenHands 是 `ParallelToolExecutor`。Tzs 把「准备」与「派发」拆成两个类型 |
| 结果视图 | `agent/tools/src/presentation.ts` — `ToolCallView`/`TerminalCallView`/`DiffCallView`/`ToolResultView`/`FileDiff` | 两参照都把展示留给前端；Tzs 在工具层就定义了视图类型 |
| 错误码 | `agent/tools/src/error-codes.ts` — `APPROVAL_ERROR_NAME`/`APPROVAL_REJECTED`/`APPROVAL_CANCELLED`/`APPROVAL_UNAVAILABLE`/`TOOL_CONTEXT_UNAVAILABLE` | **语义差异**：Tzs 是错误码，Cline 是「带 suffix 的成功结果」（`TOOL_REJECTION_SUFFIX`），OpenHands 是 `AgentErrorEvent` |
| JSON Schema 校验 | `agent/tools/src/json-schema.ts` — `assertObjectJsonSchema`/`validateJsonSchemaValue`/`JsonSchemaNode` | Cline 靠 `inputSchema: Record<string, unknown>` 不校验；OpenHands 靠 pydantic `model_validate` |
| 沙箱 | `sandbox`/`sandbox-policy`/`sandbox-local`/`sandbox-windows-acl`（4 包，共 ~165KB） | **Cline 无沙箱抽象；OpenHands 只有 Docker workspace**。Tzs 是唯一有 Windows ACL 专项的 |
| 子进程 | `subprocess`(26070B)/`subprocess-local`(202153B)/`win32-process`(43776B)；`SENSITIVE_ENV_PATTERN`/`scrubbedParentEnv` | 对应 Cline 的 `bash.ts`(1182 行) 与 OpenHands 的 `terminal_session.py`；Tzs 多了环境变量脱敏 |
| PTC 执行 | `execution/ptc-runtime`(18080B)/`ptc-runtime-node`(203372B) — `RESERVED_BINDING_GLOBALS`/`RESERVED_ERROR_MEMBERS`/`RESERVED_BINDING_WORDS`/`PTC_RUNTIME_ERROR_CODES` | **两参照都无对应物**；Cline 的 `executionMode: "provider"` 只是「厂商侧执行」，不是沙箱内代码执行 |
| Shell 双栈 | `bash-local`/`bash-sandbox`/`pwsh-local`/`pwsh-sandbox`（四包）+ `tool-bash`/`tool-bash-persistent`/`tool-pwsh`/`tool-pwsh-persistent` | **Cline 只有 bash 一套**（`run_commands`），OpenHands 只有 terminal；Tzs 的 PowerShell 双栈是独有 |
| 输出限额 | 分散在 `tool-fs`/`tool-bash`/`tool-pwsh` 各自实现 | **两参照都有统一定义**（Cline 的 `output-limits.ts`、OpenHands 的 `MAX_CMD_OUTPUT_SIZE`）；Tzs 缺统一层 |
| 审批 | `error-codes.ts` 的错误码 | Cline 有 `policy.autoApprove` + 文件 IPC；OpenHands 有 `ConfirmationPolicy` 四档 risk。Tzs 只有码，缺决策层与 IPC |

## 6. 源码复用与二次开发方案

### 6.1 Cline（Apache-2.0，TS→TS 可直接翻译）

| 项 | 源码位置 | 复用量 | 分级 | 方案 |
|---|---|---|---|---|
| 输出限额模块 | `executors/output-limits.ts`（52 行，零依赖） | 高 | **A** | **整文件移植**进 `TZ/packages/agent/tools/src/output-limits.ts`；五个常量与「头尾对半切 + 中间提示」逻辑照搬，注意保留文件头那段「工具输出每轮重发、代价按平方增长」的理由注释 |
| 循环检测 | `runtime/safety/loop-detection.ts`（162 行，零依赖） | 高 | **A** | 移植；`{ softThreshold: 3, hardThreshold: 5 }` 两档 + 签名键排序 `JSON.stringify` 比对 |
| 补丁解析器 | `executors/apply-patch-parser.ts`（520 行，纯字符串状态机） | 高 | **A** | 移植进 `TZ/packages/fs/fs-patch`（13728B，当前可能只有应用逻辑无解析器） |
| 编辑器执行器 | `executors/editor.ts`（268 行，仅需 `line-endings.ts`） | 高 | **A** | 与 `tool-str-replace-editor`(20860B) 合并或替代其一 |
| 桌面审批 IPC | `runtime/tools/tool-approval.ts`（102 行，仅 `node:fs`） | 高 | **A** | 移植；`timeoutMs = 5 * 60_000`、`pollIntervalMs = 200` 两常量保留 |
| 拒绝结果语义 | `shared/src/llms/tools.ts:104` 的 `TOOL_REJECTION_SUFFIX` | 高 | **A** | **这是本报告最值得抄的一条决策**：把「用户拒绝」做成带 suffix 的成功结果，模型能继续对话；Tzs 当前用错误码会中断循环 |
| shell 执行器 | `executors/bash.ts`（1182 行，`node:child_process` + detached log） | 中 | **B** | 整段可搬但要去掉 Cline 的 `resolveClineDataDir`；与 Tzs 的 `bash-local`(18499B)/`bash-sandbox`(8981B) 合并需先比对 |
| 进程树 kill | `executors/bash.ts:773` `killProcessTree` | 高 | **B** | Windows `taskkill.exe` / Unix `process.kill(-childPid, "SIGKILL")` + watchdog；Tzs 的 `win32-process`(43776B) 可能已有等价物，先比对 |
| checkpoint 私有 ref | `hooks/checkpoint-hooks.ts`（710 行，`simple-git`） | 低 | **C** | 只借「`git stash create` 三父提交 + 私有 ref 命名空间 `refs/cline/checkpoints/<sessionId>/<runCount>`」思路；实现依赖 `simple-git` 且 worktree 场景需实测 |
| 压缩常量群 | `extensions/context/compaction-shared.ts`（823 行） | 中 | **B** | 纯函数可搬，但 `createTokenEstimator` 与 provider 绑定；四个常量（128k/0.9/20k/2000）可单独取 |
| `ClineSay`/`ClineAsk` 协议 | `apps/vscode/src/shared/ExtensionMessage.ts` | — | **D** | VS Code webview 专用；Tzs 走 Cordis 服务 |
| webview gRPC protobuf | `apps/vscode` | — | **D** | 前端专属 |
| Tauri 桌面壳 | `apps/desktop` | — | **D** | Tzs 的桌面形态另议 |

### 6.2 OpenHands（MIT，Python→TS 需重写但结构照搬）

| 项 | 源码位置 | 复用量 | 分级 | 方案 |
|---|---|---|---|---|
| 取消令牌 | `conversation/cancellation.py`（43 行） | 高 | **A** | `threading.Event` → `AbortSignal` 直译；Tzs 已有 AbortSignal 用法，此处是补齐生命周期 |
| stuck 检测 | `stuck_detector.py`（539 行，纯事件窗口比对） | 高 | **A** | 四个阈值（4/3/3/6）+ `MAX_EVENTS_TO_SCAN_FOR_STUCK_DETECTION = 20` 直接落成 TS |
| 风险分级与确认策略 | `security/confirmation_policy.py`（61 行）+ `security/risk.py`（147 行） | 高 | **A** | 四档 risk + `ConfirmRisky(threshold = SecurityRisk.HIGH, confirm_unknown = True)`；对应 Tzs 的 `sandbox-policy` 决策层 |
| 文本截断与 hash 落盘 | `utils/truncate.py`（118 行） | 高 | **A** | `DEFAULT_TEXT_CONTENT_LIMIT = 50_000` 超出即 hash 命名落盘；对应 Tzs 的 `spill-local`(30975B) |
| 终端超时策略 | `terminal/timeout_policy.py`（95 行）+ `terminal/constants.py`（58 行） | 高 | **A** | 双超时（no-change 30s / 硬 timeout）+ `MAX_FOREGROUND_TIMEOUT_RATIO = 0.9`；PS1 标记协议在 POSIX 下需改 shell 钩子 |
| 事件日志 | `conversation/event_store.py`（519 行，`filelock`） | 中 | **B** | `filelock` → Tzs `fs` 包的 `lock()`；JSONL/目录 `event-{idx:05d}-{event_id}.json` 命名可原样保留；**flock 在 NFS 上不可靠**（源码 docstring 自述），跨机场景不可照抄 |
| 并行执行器 | `agent/parallel_executor.py`（367 行） | 中 | **B** | `ThreadPoolExecutor` → `Promise.all` 分批；`max_workers` 语义要换成并发度 + **`ResourceLockManager` 资源锁**（Python 版有资源锁，TS 版需自己造） |
| 工具双层定义 | `tool/tool.py`（964 行，`ToolDefinition`/`ToolExecutor`） | 中 | **B** | `__init_subclass__` 自动 snake_case → 装饰器；`Tool`（schema 载体）与 `ToolDefinition`（可执行）分离的边界值得保留 |
| 重试 mixin | `llm/utils/retry_mixin.py`（305 行，tenacity） | 中 | **B** | tenacity 语义在 TS 侧需自写；「预算 = 2 × timeout」与 `before_sleep` 抬温度两条策略值得照搬 |
| `follow_up_events` | `tool/schema.py:404` | 中 | **B** | 「工具可追加非 LLM 事件」的机制对应 Tzs 的 `ToolResult`；Tzs 的 `presentation.ts` 也许能承接 |
| Docker workspace | `openhands-workspace/.../docker_workspace.py`（444 行） | — | **D** | 绑 docker SDK + `ghcr.io/agenthands/agent-server` 镜像 + 120s 健康检查 |
| agent-server | `openhands-agent-server/`（177 个测试文件） | — | **D** | FastAPI/SQLAlchemy/WebSocket，远超 Tzs 需求 |
| tmux 池化终端 | `libtmux` 依赖 | — | **D** | Tzs 用 `node-pty`（见 `allowBuilds`） |
| litellm / browser-use / tree-sitter | 各工具 | — | **D** | 依赖体量与 Tzs 技术栈不符 |

**对 Tzs 的映射要点**：
- `packages/agent/agent-loop` ← `LocalConversation._run` 状态机（PAUSED/STUCK 两个 break 条件）
- `packages/agent/tools` ← `ToolDefinition` + `registry` 的「实例/类双注册」
- `packages/execution/attachment` ← `extended_content`
- `packages/orchestration/worker-runtime` ← `ParallelToolExecutor` + `ResourceLockManager`

**并发默认值的关键警告**：OpenHands 默认 `tool_concurrency_limit = 1`（串行），并发是**显式开启**；Cline 是「相邻并行」自动启用。两者相反。Tzs 若两者都要支持，应在 `agent-loop` 层保留策略开关而非写死——这条必须写进 `pipeline.ts` 的注释，否则后续会有一方被"优化"掉。

## 7. 系统集成与架构设计

### 7.1 接口契约

1. **统一输出预算**（新增 `TZ/packages/agent/tools/src/output-limits.ts`）：
   ```ts
   export const MAX_COMMAND_OUTPUT_CHARS = 48_000
   export const MAX_READ_LINES = 2_000
   export const MAX_LINE_CHARS = 2_000
   export const MAX_READ_OUTPUT_CHARS = 48_000
   export const MAX_SEARCH_OUTPUT_CHARS = 48_000

   export interface TruncationResult {
     readonly text: string
     readonly truncated: boolean
     readonly totalChars: number
   }
   export function truncateMiddle(text: string, limit: number): TruncationResult
   ```

2. **拒绝结果语义**（`error-codes.ts` 旁新增）：
   ```ts
   export const TOOL_REJECTION_SUFFIX = 'NOT a tool or system failure. Clarify with user before proceeding.'
   export interface ToolRejectionResult {
     readonly kind: 'rejected'          // 不叫 error
     readonly reason: string
     readonly message: string           // reason + '\n\n' + TOOL_REJECTION_SUFFIX
   }
   ```
   `APPROVAL_REJECTED` 错误码保留（供审批层内部使用），但**工具结果**走 `ToolRejectionResult`。

3. **并发策略开关**（`pipeline.ts`）：
   ```ts
   type ToolConcurrencyMode = 'adjacent' | 'explicit' | 'serial'
   // adjacent  = Cline 语义，仅相邻的 parallel 调用重叠
   // explicit  = OpenHands 语义，默认串行，显式声明才并发
   // serial    = 全串行
   ```

### 7.2 依赖方向

```
agent/tools ◀── tool-fs / tool-fs-search / tool-str-replace-editor
           ◀── tool-bash / tool-bash-persistent / tool-pwsh / tool-pwsh-persistent
           ◀── tool-exexecutor-native / tool-executor-ptc
agent/tools ──▶ sandbox (SandboxPolicy)
           ──▶ fs (FileSystem)
           ──▶ shell (ShellExecutor)
execution/ptc-runtime ──▶ agent/tools (ToolDefinition)
execution/ptc-runtime-node ──▶ execution/ptc-runtime
```

禁止：`agent/tools` import 任何具体 tool 包（工具注册靠 Cordis 插件，不靠硬编码）。

### 7.3 数据结构

```ts
// 新增（output-limits.ts）
interface TruncationResult { text: string; truncated: boolean; totalChars: number }

// 新增（rejection.ts）
interface ToolRejectionResult { kind: 'rejected'; reason: string; message: string }

// 修订（pipeline.ts）
interface ToolExecutionPipelineOptions {
  readonly concurrency?: ToolConcurrencyMode   // 新增，默认 'adjacent'
  readonly maxOutputChars?: number              // 新增，默认 MAX_COMMAND_OUTPUT_CHARS
}
```

### 7.4 调用流程

```
工具调用（Tzs 现状 + 本次补强）：
  ScheduledToolPreparation  → 按 mode 分组
    adjacent: 相邻 parallel 调用合并为一批
    explicit: 仅显式 parallel 的合并，其余逐个
    serial:   逐个
  ScheduledToolDispatch
    → 每批 Promise.all
    → 每个工具输出经 truncateMiddle(text, limit)
    → 审批拒绝 → ToolRejectionResult（不是 error）
    → 结果汇入 ToolResult
```

**关键决策**：`truncateMiddle` 而非 `truncateEnd`。Cline 的做法是头尾对半切并在中间插提示——理由是命令输出的**头部**（执行了什么）与**尾部**（结果/错误）都比中间段重要。Tzs 若用 `truncateEnd` 会丢掉尾部错误信息，这是实际踩过的坑。

## 8. 实施路线与依赖顺序

| 序 | 切片 | 依赖 | 可独立验收 |
|---|---|---|---|
| 1 | `output-limits.ts` + `truncateMiddle` | 无 | 单测：五常量边界 + 中间提示文案 + 未超限时逐字节不变 |
| 2 | `ToolRejectionResult` + `TOOL_REJECTION_SUFFIX` | 无（并行） | 单测：拒绝结果不是 `Error` 实例，模型可见文本含 suffix |
| 3 | `ToolConcurrencyMode` 三态 | 1 | 单测：三种模式下同一组调用的执行顺序快照 |
| 4 | 循环检测（`loop-detection.ts` 移植） | 无（并行） | 单测：soft/hard 两档 + 签名一致/不一致 |
| 5 | `truncate.py` 的 hash 落盘接入 `spill-local` | 2 | 集成测试：超限内容落盘且 hash 命名可复现 |

## 9. 测试验证与质量要求

**外部参照**：

- Cline：Vitest 多项目（根 `vitest.config.ts` 的 `test.projects` 列出 `sdk/packages/{agents,core,llms,shared,ui}/vitest.config.ts` + `apps/cli` + `apps/examples/vscode`）。单测约 **984 个**且不需要 VS Code host；集成用 `@vscode/test-electron`；E2E 用 Playwright。Lint/格式全交给 Biome 2.4.5（`bun biome check --diagnostic-level=error`），`check` 脚本串 `biome → build:sdk → 全 workspace typecheck → sdk/scripts/check-publish.ts`。CI 共 17 条 workflow（`sdk-test.yml`、`ext-vscode-test*.yml`、`desktop-test.yml`、`repo-*.yml` ×4 等），发布按 `sdk-publish.yml`/`cli-publish.yml` 拆分。**mock 策略**偏「依赖注入 + 假宿主」：工具层通过 `ToolExecutors` 接口注入，测试替换 executor 而不 mock 模块。
- OpenHands：`tests/` 按包镜像分层：`sdk`（**459 个 .py**）、`tools`（120）、`agent_server`（177）、`cross`（58）、`integration`（49）、`workspace`（9）。dev group 含 `pytest>=9.2.0`、`pytest-xdist`、`pytest-timeout`、`pytest-asyncio`、`pyright[nodejs]`、`ruff>=0.17.6`、`pyinstaller`。`Makefile`：`REQUIRED_UV_VERSION := 0.8.13`，`format` = `uv run ruff format`，`lint` = `uv run ruff check --fix`，`build-server` = pyinstaller spec，**`test-server-schema`(88) 导两次 OpenAPI 后 `cmp` 比对** + swagger-cli 校验。`.pre-commit-config.yaml` 除 ruff/pyright/pycodestyle(88) 外还有 **6 个自研守卫脚本**：`check_tool_registration.py`、`check_import_rules.py`、`check_secret_fields.py`、`check_execution_status_writes`、`check-async-store-access`（仅 agent-server）、`check_forbidden_dynamic_attributes.py`（仅 `openhands-sdk`）。CI 38 条 workflow。**mock 策略**：`tests/conftest.py` 用 `pytest_forked` + `MagicMock` + `InMemoryFileStore`，并用正则屏蔽 `SESSION_API_KEY|OH_SESSION_API_KEYS_\d+` 等真实凭据。

**Tzs 侧要求**：

1. `truncateMiddle` 必须有「未超限时逐字节不变」的测试——任何 `trim()`/normalize 都是缺陷。
2. `ToolRejectionResult` 必须断言「不是 `instanceof Error`」，否则上层 `catch` 会误捕。
3. 三种 `ToolConcurrencyMode` 要有执行顺序快照测试（不是只测结果）。
4. 移植 `loop-detection.ts` 时保留 `softThreshold`/`hardThreshold` 两档语义测试：soft 只告警、hard 才中断。
5. **OpenHands 的 `check_secret_fields.py` 与 `check_forbidden_dynamic_attributes.py` 两个守卫值得 Tzs 借**：前者保证敏感字段不被序列化进日志，后者禁止动态属性（防止 `setattr` 破坏类型）。这两个都能直接写成 oxlint 规则或独立脚本。

## 10. 源码版本与后续维护机制

| 项 | 事实 | 维护动作 |
|---|---|---|
| Cline 版本 | 根 `@cline/packages`（无 version，private）；SDK 包统一 `0.2.2` | 以 SDK 包版本为锚；`exports` 只指向 `dist/`，改 SDK 必须先 `bun run build:sdk` |
| Cline 工具链约束 | `AGENTS.md` 逐字 `Do not use npm/yarn/pnpm.` | Tzs 用 pnpm，**不要把 Cline 的脚本直接搬**（`bun run` 调用要改） |
| Cline `maxIterations` | 源码中不存在默认值（只有类型 `maxIterations?: number`） | 移植时需自定默认，不要假设 |
| OpenHands 版本 | 四包同版本 **1.64.1** | 以 `pyproject.toml` 为锚；`[tool.uv] exclude-newer = "7 days"` 是发布纪律 |
| OpenHands 许可 | MIT（`Copyright (c) 2026 OpenHands contributors`） | 搬运代码需保留声明 |
| OpenHands flock 风险 | `event_store.py` docstring 自述 flock 在 NFS 上不可靠 | Tzs 若跨机共享状态不能照抄 `EventLog` |
| Cline checkpoint 风险 | 依赖 `git stash create` 的第三父语义 | Git 老旧版本或 worktree 场景需实测 |
| 两仓 commit | 均解包副本，**无 `.git`** | 以 package.json / pyproject.toml 版本为唯一锚点 |

**升级触发条件**：① Cline 的 SDK 升到 0.3.x（`AgentTool` 契约可能变，影响 `executionMode`）；② OpenHands 的 `ToolExecutor` 加 `close()`/`interrupt()` 之外的第三个生命周期方法（说明资源管理模型变了）；③ Tzs 引入远程 workspace（届时 `Workspace` 双分派契约才有落点）。

---

**本次交付的边界**：未读两仓的 `clients/`（TS 客户端）、`evals/`、`apps/examples`；未展开 OpenHands 的 Agent Server SQLite schema 与 `conversation_service.py`（142KB）。**未验证** Cline 的 `maxIterations` 默认值（源码中不存在）；未实测 Cline checkpoint 的 `git stash create` 三父语义在老旧 Git 或 worktree 场景下的行为。两仓均无 `.git`，无法与上游 tag 交叉核对；所有 `path:line` 为解包副本实测。**风险**：OpenHands 的 `EventLog` flock 在 NFS 上不可靠（源码自述），Tzs 若做跨机共享状态不能照抄；Cline 与 OpenHands 的并发默认值完全相反，Tzs 必须显式选择而非继承任一方的默认。
