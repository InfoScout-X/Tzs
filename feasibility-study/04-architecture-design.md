# 04 · 目标整体架构设计

## 1. 架构总览

产品名：**Tzs**（本 AI Agent 的正式命名；包作用域 `@tzs/*`、配置目录 `~/.tzs`、插件清单 `tzs.plugin.json`）。一句话：**一个以 vendor Cordis 为运行时、以 DSH 插件集为基础设施、以 SuperAgent 编排内核为大脑、以 Electron 壳为脸面的独立桌面 Agent。**

```mermaid
flowchart TB
  subgraph Desktop["Desktop Application（Electron 壳进程）"]
    shell[窗口/托盘/更新/系统集成]
    renderer[Web Renderer（React，仅展示与交互）]
  end
  subgraph Host["Agent Host（独立 Node 子进程，独立生命周期）"]
    subgraph Cordis["Cordis Runtime（vendor 九包）"]
      ctx[Context/Reflect/Registry]
      fiber[Fiber 生命周期 + Effect]
      events[Events 5 种 dispatch]
      loader[Loader/Include/Group/HMR]
    end
    subgraph Plugins["Plugin System（一切皆插件）"]
      direction TB
      infra[基础设施插件：llm / tools / session / shell / fs / sandbox / approval / mcp / jobs / subagent / compaction / skill / storage]
      orch[编排插件族：orchestrator-core / effects / worker-runtime / watchdog / sources / assessor]
      cxm[Context & Memory 插件族：context-forge(M1-M3,M5,M7) / ame-memory(S1-S9)]
      compat[DSH Compatibility Layer（服务契约保持 + 缺失服务 shim）]
      mgmt[管理插件：plugin-manager / settings / permission / telemetry / logging]
    end
    persist[(Persistence：会话 jsonl/sqlite · 编排 SQLite · storageDomain · spill)]
  end
  external[External Integrations：LLM APIs / MCP servers / GitHub·Feishu CLI / 浏览器 / 远程 connector（可选）]
  renderer -- "HTTP/WS（127.0.0.1，token 认证）" --> infra
  shell -- "Node IPC（process.send，secret 握手）" --> Host
  Cordis --> Plugins
  Plugins --> persist
  Plugins --> external
```

## 2. 层职责与依赖方向

| 层 | 职责 | 依赖方向（只允许向下/向契约） |
|---|---|---|
| Desktop Shell | 窗口/多窗口、托盘、自动更新、OS 集成、Host 进程监管（启动/崩溃重启/退出裁决） | 依赖 IPC 契约，**不 import 任何 Agent 代码** |
| Renderer | 会话 UI、编排面板、插件 UI slot 渲染 | 依赖 Host webserver 的 HTTP/WS API 与 client 服务契约 |
| Agent Host | 进程入口：认证握手、profile 加载、Cordis root 创建、webserver、优雅停机 | 依赖 Cordis + boot；**不含领域逻辑**（继承 `DSH/apps/desktop-host/src/index.ts` 模型） |
| Cordis Runtime | Context/Service/Inject/Event/Effect/Fiber/Loader | 仅依赖 cosmokit/schemastery（vendor 内闭环） |
| Plugin System | 全部业务能力 | 插件间**只经 Service/Event/接口契约**；禁止 import 他插件内部实现（继承 SA 依赖规则，`SA/docs/007-architecture.md` "Dependency rules"） |
| Persistence | 三类存储分治（见 §4） | 被插件经服务访问；不反向依赖 |
| External Integrations | LLM/MCP/CLI/浏览器/远程机器 | 只被 provider/connector 插件访问 |

**关键裁决：UI 关闭 ≠ Agent 停止。** Host 是独立子进程；Shell 退出时按策略选择：a) 有活跃 Assignment → Host 驻留（托盘/后台），b) 无任务 → 优雅停机。SA 的 resume 语义（`SA/src/core/engine.ts:240-247`）保证 Host 崩溃/重启后中断任务可裁决恢复。

## 3. 统一运行时裁决（回应"不许多套 Runtime 桥接"）

1. **唯一 Agent Loop**：`ReactLoopAgent`（`DSH/packages/core/agent-loop/src/agent.ts:112`）。编排层的"worker"不是新运行时，而是**带角色 preset 的普通 Session**（SA 已验证：`workerSessionId = worker-<ticketId>`）。
2. **外部 CLI Agent**（Claude Code/Codex/pi）：一律经 `subagent-claude-code|codex|acp` provider 作为**子代理工具**接入，不获得编排层 Worker 地位（V1）。SIG WorkerManager 不引入。
3. **编排内核唯一**：SA Engine 单写者；DSH 的 team/workflow 插件保留为会话内能力，不与编排层争写 Ticket 状态。
4. **持久副作用唯一**：SA Effects 队列；DSH jobs 仅管 shell 进程生命周期（语义不同，不合并）。
5. **远程机器（V2 可选）**：SIG protocol 作为 connector 插件族，远端 worker 在 Host 内仍映射为 Assignment/Session 记录，**不产生第二编排写者**。

## 4. 持久化分治

| 存储 | 内容 | 来源 | 写者 |
|---|---|---|---|
| 会话日志（jsonl/sqlite + format v4） | 模型历史、工具调用、事件词汇 | DSH session-persistence | session 服务 |
| 编排 SQLite（schema 11 起步） | Trigger/Thread/Decision/Ticket/Assignment/effect/outbox/kv | SA Store | Engine/Effects/Outbox/Settings（单写者表） |
| storageDomain | 记忆（AME）、Context 账本（CF）、插件域数据 | DSH storage | 各域 owning 插件 |
| spill | 大输出外置 | DSH spill | spill 服务 |

目录锁继承 SA（proper-lockfile，`SA/src/app/runtime.ts:90-94`）；Host 单实例由 Shell + 目录锁双保险。

## 5. 与 SuperAgent 理念的继承映射

| SA 理念 | 新架构落点 |
|---|---|
| 最小人类注意力（000-philosophy） | 通知策略插件：只在"需要人行动/可用结果"时打扰；面板"待人优先"排序 |
| 少概念/少设置 | 领域概念保持 Source/Trigger/Thread/Ticket/Assignment；行为差异走 prompt 而非设置 |
| 单写者/事务/afterCommit | orchestrator-core 原样继承 |
| 角色窄接口（Pick） | 所有插件间契约用 Pick/接口，Runtime 只以窄接口暴露自身 |
| 命令式 vs 事实过去式命名 | 继承为 API 设计规范 |
| 健康条目单写者（HealthBoard） | 升级为 host 级 health 服务，插件 claim 条目 |
| 中断恢复裁决 | worker-runtime resume 原样继承 |

## 6. 修正建议（对原定设想的主动修正）

1. **"兼容 DSH 插件"不等于"翻译 DSH 服务"**：正确路径是保留 DSH 服务名与契约（见 07），否则兼容层成本无界。
2. **"一切皆插件"不等于 30 个能力 30 个包**：按生命周期与业务边界合并（见 05 §1），如 Tool Registry+Executor 同包、Context 账本+预算+排序同族。
3. **Watchdog 不是现成件**：需按"SIG 检测算法 + SA2 契约"新实现（见 06 §5），不能宣称继承即得。
4. **ContextForge M4 并入 AME**：避免两套记忆存储双写（见 09）。
5. **DSH 的 DeepSeek 账号/市场/遥测默认值必须剥离**，否则"独立"名不副实（见 12 风险 R8）。