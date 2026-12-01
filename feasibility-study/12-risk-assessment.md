# 12 · 技术风险与架构冲突分析

> 主动找冲突，而非证明可组合。每项：冲突事实（源码依据）→ 裁决/解法 → 残余风险。

## 1. 任务书列明的 15 类冲突

### R1 · 技术栈冲突（云端 vs 本地）
- 事实：SIG steward 跑在 Cloudflare Durable Objects（`SIG/apps/steward/src/steward.ts:25-27` 导入 agents/pi-durable），与本地 Cordis Host 根本不同构。
- 裁决：steward 不迁移（C 级）；仅摘 connector 侧纯 Node 代码。
- 残余：无（已排除）。

### R2 · Node/TypeScript 版本
- 事实：DSH Node≥24.9/TS6.0.3；SIG Node≥22.18/TS7.0.2；SA Node^22.19||≥24/TS6.0.3。
- 裁决：统一 Node 24 LTS + TS 6.0.x；SIG 摘取代码（watchdog/protocol）按 6.0 校验，未见 7 专属语法。
- 残余：Electron 44 内嵌 Node 版本需发布前核对（11 §4.5）。

### R3 · 包管理差异
- 事实：pnpm 10.33（SIG）/11.7（SA）/11.28.5（DSH）；DSH 用 workspace:~ 与两级 packages/*/*。
- 裁决：corepack 锁 pnpm 11.28.5；摘取包脱离原 workspace 重写依赖声明。
- 残余：低。

### R4 · 依赖版本冲突
- 事实：zod 4.4.3（SA）vs 4.6.6（DSH）；yaml 版本对齐已有先例（vendor V2/V10：单副本防 ESM race）。
- 裁决：pnpm overrides 单版本；zod 统一 4.6.6。
- 残余：SA schema 在 zod 4.6 的行为差异需跑其自带测试验证。

### R5 · Agent Loop 执行模型冲突（最关键）
- 事实：三个"执行体"模型并存——DSH ReactLoopAgent（进程内异步 turn）、SA Worker（=DSH Session+编排事实）、SIG WorkerManager（外部 CLI 子进程+stdout 观测）。
- 裁决：**唯一 Loop = ReactLoopAgent**；SIG 管理器不引入；外部 CLI 走 subagent provider（DSH 已有 claude-code/codex/acp）。SA 编排层与 DSH Loop 的同步/异步桥接已由 Effects+afterCommit 解决（Engine 同步事务内只排队，适配器提交后执行，`SA/src/core/ports.ts:55-69`）。
- 残余：无第二运行时；但 subagent provider 的 CLI 版本漂移需契约测试。

### R6 · 工具调用协议冲突
- 事实：DSH ToolDefinition/ToolExecution（JSON Schema + guard/restrict）vs CC 插件层 hooks（`($,e,next)` 中间件）vs SIG worker 的 CLI 原生工具。
- 裁决：统一 DSH 工具契约作为工具面；CC hooks 不另立协议，而是映射为 Cordis waterfall 监听（host 侧用 `ctx.on` 注册同一批 hook 点），两套事件名词按 15 对齐后再接线；CLI 工具封装在 subagent provider 内，不暴露为编排工具。
- 残余：低。

### R7 · Context 数据结构冲突
- 事实：DSH 会话事件词汇（SessionEventMap，format v4 指纹）vs CF 账本候选结构 vs AME 记忆条目。
- 裁决：三者分域存储（09）；CF/AME 不新增会话事件（规格禁止清单已对齐）；候选归一由 M3 Ranker 纯函数承担。
- 残余：M3 归一模型需黄金数据集验证（M6）。

### R8 · Session 数据结构冲突 + 产品独立性
- 事实：DSH session-format v0→v4 迁移链 + `appendPluginRecord` 保留域；DSH 默认账号/市场/遥测指向 DeepSeek 云端。
- 裁决：格式与迁移链原样继承（兼容前提）；保留域政策继承；**剥离 llm-deepseek-account/官方市场/product-telemetry 默认端点**，替换本地 credentials/自有索引/默认关闭遥测。
- 残余：剥离不彻底则"独立"名不副实——列入验收清单（13 M1）。

### R9 · 事件机制冲突
- 事实：Cordis 5 种 dispatch（进程内）vs SA DomainEvents（域事件，经 emit 钩子）vs SIG WS 协议事件（跨机）。
- 裁决：进程内统一 Cordis events；DomainEvents 保持 SA 定义；SIG WS 事件仅在 connector-remote 插件内翻译为 DomainEvents/Trigger，**不进入内核**。
- 残余：远程事件幂等（epoch/ack）由协议包保证，V2 再启用。

### R10 · 插件生命周期冲突
- 事实：SA Runtime 自管 start/stop（锁/Store/effects drain）与 Cordis fiber 生命周期叠加；DSH settings 在插件重启期不服务 entry（`SA/src/index.ts:14-17` TODO 记录）。
- 裁决：继承 SA 模式（ctx.effect 挂 runtime.stop；restart 后主动 describe()）；兼容层把该时序 quirks 写入契约测试。
- 残余：vendor V6 已修重入处置，但自研插件仍需遵守"UNLOADING 期不注册 effect"。

### R11 · 并发模型冲突
- 事实：Engine 同步单写者 vs DSH agent 异步 turn vs jobs 多进程 vs SIG watchdog 周期 tick。
- 裁决：写路径单写者+事务；异步世界经 Effects 排队；watchdog tick 单飞+generation（SIG 已实现）；Passes 单飞。
- 残余：SQLite 写竞争由目录锁+单 Host 进程消除；多窗口不引入多写者。

### R12 · 权限与安全模型冲突
- 事实：DSH 审批/沙箱面向"工具调用"；SA Policy 面向"工作授权"；CC seating 面向"插件分层"；三者正交但易被误合并。- 裁决：分层模型（10 §1）L1 授权≠L2 工具面≠L3 审批≠L4 沙箱；插件级权限 V1 只做声明+审批+guard，**不做进程级插件沙箱**（同进程服务模型是 Cordis 根基，进程隔离会破坏 Service 直调）。
- 残余：恶意第三方插件在 V1 有同进程能力面——以安装审批+来源白名单缓解，V2 评估隔离。

### R13 · 持久化结构冲突
- 事实：SA Store schema 11（编排域）vs DSH session format v4（会话域）vs storageDomain（插件域）vs SIG DO SQLite。
- 裁决：三域分治（04 §4）；SIG 云存储不迁移；迁移纪律继承（SCHEMA_VERSION 只增、拒新启旧、afterCommit）。
- 残余：SA "记录无限增长"问题（docs 007 Persistence 明示无清理）——新产品需补归档/保留策略插件（列 V1.1）。

### R14 · UI 技术栈冲突
- 事实：DSH client React18+slot 契约 vs SA 面板本地控件副本（不 require primitives，`SA/src/client/controls.tsx` 注释）vs SIG steward 自有 Web。
- 裁决：统一 React18+slot；继承 SA"本地控件副本"策略规避 primitives 版本漂移；SIG UI 不迁移。
- 残余：slot 契约变更需 conformance 测试。

### R15 · 来源标识残留（命名一致性）
- 事实：CC 插件层（mods 7 个 / types 21695 行 / examples / scripts）整段移植后，**指涉来源产品的标识**散落在六处：包名与模块说明符（`claude-code`）、插件 id 与目录名、配置目录（`.claude/`、`.claude-plugin/`）、环境变量前缀（`CLAUDE_CODE_*`）、指令文件名与 userConfig 选项值（`CLAUDE.md`、`claude-md*`）、拒绝文案与版权头。任何一处漏改都会在运行时暴露来源产品名。
- 已判为**不必改写**的：`tier` 五档词（`prepend/user/append/builtin/core`）、hook 事件名词（`tool.check`/`session.identity`）、`$.noun` 服务名、`On`/`Register`/`plugin.json`/`refusal.ts` 等通用名词——判定依据与实测见 15 §3。改这些词不减少来源可识别性，反而制造类型撞车与引用断裂（`builtin→core` 与既有 `core` 撞档；`append` 157 处绝大多数是 `session.append`）。
- 裁决：移植即改写，一次做完（15 §2 的七条改写轴）；工具已落地 `Tzs/tools/identity/codemod.mjs`（实测 455 文件 / 1213 处，重跑 0 改动）；CI 门禁 `scripts/check-tzs-identity`（实现体 `tools/identity/gate.mjs`，10 条规则）对 `mods/**`、`packages/**`、`apps/**` grep 违规标识，命中即失败；MIT 资产保留署名 + LICENSE + 修改日志（这条与命名改写并行，不冲突）。
- 残余：改写只覆盖静态文本，不解析引用图——改了文件名要同步导入、改了目录要同步 `tsconfig.include`，这层靠 15 §6 的验收清单兜。`types/tzs-plugin-api.d.ts` 是生成物，来源侧生成器未随仓库分发（`scripts/generate-plugin-dts.ts` 与 `src/plugins/functionHooks/types/` 均缺失），因此必须在 M1 自建生成链，否则只能靠一次性替换维护、上游 API 增补需手工重做（15 §5）。

## 2. 额外识别的风险

### R16 · DSH 预发布契约漂移
0.2.2 仍改 API（subagents 变形记录于 `SA/src/executor/background.ts:19-28`）。解法：契约基线快照+一致性套件（07）；升级显式决策。

### R17 · Watchdog 期望落差
任务书假定 Watchdog 已存在；事实是"SIG 有检测器、SA2 有契约、无人有完整实现"。解法：06 §5 新实现，工作量列入路线（13 M3），不宣称继承即得。

### R18 · Windows 平台缺口
SIG watchdog 无 Windows 采样；DSH bash-sandbox 在 win32 禁用（preset `!!js`）；Landlock 仅 Linux。解法：Windows 走 pwsh-sandbox+windows-acl；watchdog Windows 采样新写（GetProcessTimes）；macOS 沙箱覆盖度待确认（10 §4）。

### R19 · 编排双写者
若同时运行自研编排与 SuperAgent bundle，Ticket 域出现双写者。解法：兼容模式二选一（07 §6）；profile 层互斥声明。

### R20 · Electron 内嵌 Node 与 Host 门槛
见 R2/11 §4.5；DSH primary-runtime 机制提供独立 Node 兜底。

## 3. 风险等级汇总

| 等级 | 风险 |
|---|---|
| 高（必须工程投入） | R5 统一运行时纪律、R8 独立性剥离、R16 契约漂移、R17 Watchdog 新实现 |
| 中（有明确解法） | R2/R4 版本、R10 生命周期 quirks、R12 插件权限边界、R13 数据增长、R15 类型生成链自建、R18 Windows |
| 低（已排除/缓解） | R1/R3/R6/R7/R9/R11/R14/R19/R20 |