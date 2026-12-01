# 33. Billion Context 源码级通读报告

> 研究对象：`Context-Engineering\billion-context-master`。
>
> 证据口径：实际阅读 `acp-kernel` 的 `processTurn`、`applyCompression`、引用、正文存储、解压与状态类型，以及宿主持久化、Session 锁、OpenAI prepare、流式工具循环和 DSH 原生插件。同步核查了测试、形式化验证资产与许可证。本文是核心模块通读和关键调用链抽查，不声称逐行读完整个仓库；未安装依赖、未运行构建或测试。

## 1. 结论先行

1. 这是一个真实、体量很大的 **Agent 上下文折叠代理 + `acp-kernel` 内核 + 多宿主适配器**，不是 README 演示项目。它实现模型生成摘要、分层 CompressionBlock、原文寻址恢复、上下文预算建议、工具循环、缓存前缀稳定和持久化。
2. 对 Tzs 最有价值的复用单位是 **`acp-kernel`，不是整套 MITM 代理和第二套 Session/Store**。内核以输入状态和消息计算新状态，宿主负责提交，这与 Tzs 单写者 Engine/Store 较匹配。
3. 根包也提供真实 DSH Cordis 插件，但它改写 `globalThis.fetch`/WebSocket、注册 DSH 专用工具与事件，并关闭宿主原生 compaction。适合隔离 PoC，不适合未经验证直接嵌入桌面主进程。
4. 许可证不能只读 `package.json` 的 `MIT`：根目录与 kernel 的 LICENSE 都追加了**产品界面显著署名 Billion Context 仓库地址**的条款。`kernel/PROVENANCE.md` 还记录了针对历史 DCP/AGPL 来源的重实现声明；该声明需要独立法律与来源审查，不等于本次已证明无衍生关系。
5. 源码、测试和验证资产丰富，但“有 1500 个根测试文件、162 个 kernel 测试文件”不代表当前快照已经通过测试。本轮也未验证 README 中的十亿 token、50%+ 节省、模型兼容列表或本地资源数字。

## 2. 工程形态与当前可运行状态

根 `package.json`：

- 包名 `billion-context`，版本 `0.1.218`；Node `>=20`；TypeScript/ESM，构建工具为 esbuild + tsc。
- 根 `exports["."]` 指向 `dist/agent/dsh-native.js`，即**根包默认导出是 DSH 插件入口，不是纯内核 API**。
- 运行时依赖直接列出 `mysql2`、`zod`，可选依赖 `jimp`；`acp-kernel` 与 `pi-subagents` 通过本地 workspace/file 路径参与构建。
- DSH 开发基线中出现 `@cordisjs/core 4.1.0`，但这不自动证明与 Tzs vendor 化 Cordis/DSH 的全部服务契约一致。

`acp-kernel/package.json` 版本为 `0.13.213`，主入口是 `dist/index.js`，提供 wire、prompts、persist、block-ops、compat 等子路径；`engines` 声明 Node `>=22.13.0 || >=24.0.0`。

当前目录快照没有根 `dist/`、`kernel/dist/` 或 `node_modules/`。根 `prepare` 也会检查 `dist/agent/dsh-native.js`。因此它是**需要按 kernel → pi-subagents → 根包顺序构建的源码树，不是解压即可启动的制品**。

主要源码域：

| 目录 | 实际职责 |
|---|---|
| `kernel/src` | 压缩状态机、管线、引用、压缩块、正文存储、恢复、工具 schema、持久化基类 |
| `src/server` | OpenAI/Anthropic/Responses 等请求准备、模型调用前后改写 |
| `src/loop`、`src/stream.ts` | 流式代理工具识别、执行、回写与多轮 continuation |
| `src/session.ts`、`src/storage` | Session 缓存、进程内锁、JSON/SQLite/MySQL 持久化 |
| `src/agent` | DSH、Pi、Codex、OpenCode、VSCode/Cursor 等宿主适配 |
| `src/panel`、`src/panel-routes.ts` | 管理面板与状态接口 |
| `proof`、`verif` | 缓存稳定性证明、真实 TS 子集符号执行、反例回放 |

## 3. `acp-kernel` 的核心模型

### 3.1 数据不是单一摘要字符串

`kernel/src/types.ts` 定义了三层关键数据：

- `CoreMessage`：模型无关消息，带原始 ID、角色、正文/parts、tool call 元数据和本代 `index`。
- `CompressionBlock`：压缩单元，记录 direct/effective message IDs、压缩前 IDs、summary、tier、active、superseded、parent/child 等关系。
- `MessageContentStore`：按 `coreId` 保存原文，并维护引用计数；tool 输出还支持 content-addressed 路径和 `callId` 恢复索引。

`CompressionState` 不只含 blocks，还包含 messageRefs、nextIndex、统计、nudge、render/protection latch、CCR 状态和 schema 版本等。它是**可恢复的上下文视图状态**，不是 Tzs 的完整 Session 真源。

`kernel/src/content-store.ts` 的 `buildCoreId` 是确定性内容哈希，`ensureContentStore` 会把带原文 ID 的 tool 输出迁到内容寻址槽并去重。原文默认不回填可见消息，只有缓存已淘汰或原位置即将被压缩时才回填。这说明它确实保存可恢复原文，而不是压缩后只剩摘要。

### 3.2 模型生成摘要，内核负责校验与落块

`compress-tools.ts` 定义 `compress`、`decompress`、`search_context`、`acp_status` 等工具及 OpenAI/Anthropic/text/hybrid 形状。`compress` 的 summary 来自模型输出；内核不是另一个离线摘要模型。

正常代理链是：

```text
模型看到带 mNNNNN 引用的历史与压缩建议
  → 模型调用 compress(content)
  → 宿主/代理解析 startRef/endRef/summary/topic
  → applyCompression 在复制状态上解析范围、检查保护与覆盖、创建块
  → 宿主接受新状态并持久化
  → 工具结果返回模型，继续原任务
```

因此摘要质量仍依赖具体模型和 Prompt。内核能防止部分结构错误，却不能证明摘要事实完整。

## 4. `processTurn` 的真实管线

`kernel/src/pipeline.ts` 定义同步 `Pipeline<T>`，逐项执行有名字的纯 Node；`compress.ts:379-430` 列出默认管线，`createCore` 在 `:1056` 创建执行器。

`processTurn` 在 `compress.ts:1048`，主链为：

```text
structuredClone(state)
  → assign-refs：分配/保留 mNNNNN，处理 BLOCKED 与引用迁移
  → sync-blocks：同步历史变化、撤销/终止/失效块
  → block-ops：块重排、retire/restore/rewrite 等辅助操作
  → demote-pruned-view：处理已折叠/裁剪视图
  → tier-compaction：T1/T2/T3 块升级与凝聚
  → prune-consumed-compress：清理已消费的压缩调用
  → content-store：保存可恢复原文与回填策略
  → absorb-filter / absorb / ccr：大工具结果处理
  → emergency-truncate / prompt-exit / nudge：最后保护与压缩建议
  → 返回 messages、state、nudge、terminalEscape、contentStore
```

管线步骤较多，并非所有步骤都修改消息；`defaultPipeline.build()` 只注册启用节点，公共 `run()` 保证步骤按序执行。宿主不能把各节点拆到不同插件并发改写同一状态。

默认配置来自 `kernel/src/config.ts`：T2/T3 trigger 当前执行值为 1000/2000；软压缩压力上限为 0.75、增长触发下限为 0.45，紧急截断阈值 0.95，保留最近 3 条消息和 5000 tokens。实际接入应从 `defaultConfig()` 生成配置，不应手抄类型注释中的旧默认值。

### 4.1 `tokenCountSource` 是重要信任边界

`processTurn` 在 usage-grade token 读数到来时同步基线，并在历史仅追加、没有压缩引用丢失时验证范围合理性。默认压力策略要求 usage 样本，估算读数最多连续等待两轮，避免“估计值长期无限期阻止压缩”。

Tzs 应把 token 来源保存到构建审计中：

- `usage`：供应商返回的计费/用量样本；
- `estimate`：本地估计，只可作为受限决策依据；
- 缺失：unknown，不得写成 0；
- 历史重写、压缩后或模型切换后：重新建立基线。

## 5. `applyCompression` 的提交边界

`kernel/src/compress.ts` 中 `applyCompression` 先复制输入状态，再逐 range 分类和应用。`ApplyCompressionResult` 返回新 state、blocksCreated、tokensCompressed、errors、warnings、notes 和可选 noop。

关键规则：

- 反序边界可以规范化并记录 note；受保护消息不能被静默折叠。
- 已消费/已压缩范围可返回 noop/warning，避免模型无限重复同一压缩。
- 多个 range 在应用阶段任一失败时，`:932-947` 返回 preLoopState，报告 “Nothing was folded”，避免部分应用落库。
- 成功后更新统计、清理 nudge 基线，并记录下一轮 orphan sweep 的起点。
- `stream.ts:1502-1535` 还增加宿主侧 coverage regression 检查：若折叠导致原已覆盖消息失去所有覆盖块，拒绝提交。

这与 Tzs 很契合：**内核计算，不直接提交；Engine 在同一事务内写 ContextArtifact、状态版本和事件。** UI 只有在提交完成后才能展示新压缩状态。

## 6. 引用与恢复机制

`kernel/src/refs.ts`：

- 数字引用从 `m00001` 起，最高支持到 `m9999999`；宽度是填充下限，不是五位数硬上限。
- `assignRefs` 保留已有 raw ID → ref 映射；cursor 单调推进，不因旧消息被裁剪就复用号码。
- 受保护消息使用 `BLOCKED`；同 ID 的所有副本解除保护后才迁移到数字引用。
- 统一 transcript 提供 `ledgerSeq` 时，可优先把稳定序号直接映射为 ref。

`kernel/src/decompress.ts` 将 `bN` 解析为实际块，支持恢复 tier 1、leaf 原文和 full 递归恢复；full 模式会递归到最底层 tier 1，再请求宿主提供原始消息。缺失原文会产生可诊断错误，而不是伪造空内容。

Tzs 可以把解压器作为 Context Tool，但 `toFile` 等落盘能力必须经过现有 Permission/Effect 网关，不能由模型摘要或 block 元数据指定任意写入路径。

## 7. 持久化与并发：哪些能复用，哪些不能

### 7.1 宿主存储很丰富，但不应成为第二真源

`src/storage/store.ts` 的 `SessionStore` 已有跨进程文件锁、lease/fence、savedAt 恢复检查、stale write 拒绝、schema v2 导入与 flush。`src/storage/schema.ts` 的 SQLite schema 包含 sessions、messages、blocks、artifacts、tool_outputs、overlays、epoch_stamps、events、schema_meta 等表。`backend.ts` 提供 JSON、SQLite 和 MySQL backend，MySQL 支持 WAL、快照、base_seq 和原子发布。

`kernel/src/persist/store.ts` 另有通用 `StateStore<T>`，实现 temp + rename、fsync、Windows rename 重试、写链和 spill 文件恢复。它对桌面本地持久化很有参考价值。

但若整体接入，上述结构会与 Tzs 的 Engine/Store 重叠。推荐只复用其算法或适配 `StateStoreCodec`，不要把 Billion Context 的 Session 表设为 Tzs 第二套会话数据库。

### 7.2 进程内 Promise 锁不是跨进程事务

`src/session.ts:1681` 的 `withSessionLock` 用每 Session 的 Promise chain 串行化 `processTurn` 和代理工具修改；`prepare-openai.ts:440` 与 `loop/core.ts:1436` 确实调用了它。

这解决了单进程同 Session 的交错修改，但 Tzs 还需 runVersion/CAS、事务与跨进程恢复。不能用 Promise chain 代替 Store 的持久一致性。

### 7.3 源码注释存在漂移

本次核实的例子：

- `src/persist.ts:113-118` 仍称没有 per-session lock，但 `withSessionLock` 已实现并被调用；
- `types.ts` 的 T2/T3 默认注释仍写 5/10，而 `defaultConfig()` 执行值为 1000/2000；
- 根配置部分注释仍把 MySQL 描述为后续 stub，但 `backend.ts` 已有实际 backend。

这些不证明功能错误，却说明**不能只靠注释/README 做移植规格**。Tzs 引入时必须锁定版本，并以执行代码与通过的契约测试为准。

## 8. DSH 原生插件调用链

`src/agent/dsh-native.ts` 导出 Cordis 形态：`name = "bili-native"`，`inject = ["tools", "commands", "agents"]`，`apply(ctx)` 在 `:2075`。

实际装配包括：

1. `planNativeDsh` 决定 off、attach 或 spawn；
2. 声明本插件接管 DSH compaction，避免双压缩器同时工作；
3. attach/spawn 本地代理，改写模型 API URL 到 `/bili/<url>`；
4. patch `globalThis.fetch` 与 WebSocket，支持 HTTP 和实时传输；
5. 从代理 manifest 注册 compress/decompress/acp_status 等原生 DSH 工具；
6. 用 `llm/stream` waterfall 和 AsyncLocalStorage 传播 sessionId、host msgIds、purpose；
7. 注册 `/acp` 命令、Web 面板路由和 DSH session title 同步；
8. 对工具注册失败实施有上限的指数退避和可见恢复提示。

`dsh-compaction-gate.ts` 是独立无依赖入口，确保禁用主插件时不会把宿主 preset 永久留在 pending。

这是比单纯 Cordis `apply(ctx)` 更深的宿主集成。Tzs 若采用，必须验证：当前 DSH 是否有同名事件/服务、HMR 重载是否重复 patch fetch、插件禁用时是否恢复直连、多个网络适配器并存时是否有顺序冲突。

## 9. 测试与形式化验证的准确边界

源码树中实际有 1500 个根 `*.test.ts` 和 162 个 kernel `*.test.ts`。例如 `kernel/tests/compress.test.ts` 覆盖块创建、prune、反序范围、批处理、分层折叠、noop、陈旧引用、内容漂移等。数量不等于通过结果，本轮没有运行它们。

`proof/README.md` 明确：Z3 证明的是规范模型上的缓存稳定性；真实 TS 代码满足公理依靠 grounding tests 与字节级测试，并非求解器直接证明全部发布代码。

`verif/README.md` 则提供另一条更直接的路径：将受保护的真实 TS 子集翻译为 SMT，求解器 witness 必须回放真代码。它记录循环展开和数组槽位的有界边界，也有归纳测试；不支持的正则等会登记降级。这个“证明/反例必须绑定真源码”的方法值得 Tzs 复用到 Context Budget、Ref 分配和 Cache Stability。

但不能据此写成“整个压缩器已被形式化证明无误”。

## 10. Tzs 复用映射

| Billion Context 概念 | Tzs 建议命名 | 处理方式 |
|---|---|---|
| `CoreMessage` | ContextMessage 投影 | 从 Session/Event Log 生成，不复制成真源 |
| `CompressionBlock` | ContextFoldArtifact | 保存来源 ID、代数、摘要和可恢复关系 |
| `CompressionState` | ContextFoldState | 作为 Context 插件的独立版本化状态 |
| `MessageContentStore` | ContextOriginalStore | 由 Tzs 权限、保留、删除策略管理 |
| `NudgeDecision` | ContextPolicyRecommendation | 只给 Agent 建议，不直接迁移 Run |
| `terminalEscape` | ContextExhausted 事件 | 交给 Agent/用户处理，不静默删历史 |
| `withSessionLock` | Store CAS + Run 串行化 | Promise 锁仅可作进程内辅助 |
| `SessionStore/UnifiedStore` | 不整体引入 | 避免双会话真源 |
| DSH fetch/WS 代理 | 可选隔离 Provider | 默认不进入桌面主进程 |

### 推荐的两阶段路线

**阶段 A：只接内核。**

- 锁定 `acp-kernel` 版本，在独立 adapter 中转换 CoreMessage；
- 使用 Tzs Store 持久化 CompressionState 与 ContentStore；
- compress/decompress 作为受权限控制的 Context Tools；
- 不启用全局 fetch patch、MITM CA、面板、自有 Session 数据库；
- 用现有 ReactLoopAgent 处理工具结果，Engine 统一提交新状态。

**阶段 B：完整代理做对照 PoC。**

- 在独立 Host/进程中运行原代理，验证 DSH 适配和缓存效果；
- 与阶段 A 用同一黄金会话比较 token、延迟、任务成功率、缓存命中与恢复正确性；
- 只有完整代理明显优于内核适配且兼容测试通过，才考虑保留为可选 Provider。

## 11. 风险决策表

| 风险 | 默认决策 |
|---|---|
| MIT 字段掩盖附加署名 | 在关于/设置/状态等显著界面展示 “Billion Context” 及原仓库 URL；保留完整许可文本 |
| 历史 AGPL 来源争议 | vendor 前独立审查 PROVENANCE、提交历史与相似性，不把自声明当法律结论 |
| 双会话/双压缩真源 | 默认只接内核；完整代理时明确唯一状态拥有者 |
| 全局 fetch/WS patch 冲突 | 隔离进程、可卸载、启动和关闭测试；不在 Electron Renderer 使用 |
| 摘要遗漏或提示注入 | 摘要标为不可信上下文数据，做事实保留评估，不允许摘要提升工具权限 |
| 原文与摘要长期保存 | 纳入用户删除、工作区权限、备份、保留与加密策略 |
| 原生 compaction 与 ACP 同时运行 | 同一 Run 只允许一个 compaction owner，失败时明确回退 |
| 版本和注释漂移 | 锁 commit、生成 SBOM、执行真实契约测试，不手抄旧默认值 |
| README 性能/兼容宣称 | 只作为待验证假设，使用本地基准重新测量 |

## 12. 验收用例

本轮未执行项目测试。Tzs 接入后至少验证：

1. 同 Session 两个压缩请求并发，最终状态只提交一次且版本单调；
2. 多 range 中一个失败时，不落任何部分 fold，也不向 UI 发布成功状态；
3. 重复 range、反序 range、未知 ref、内容漂移和跨 block 折叠均返回正确分类；
4. T1→T2→T3 与 full decompress 能恢复叶子原文，缺原文时明确报错；
5. 工具输出内容寻址去重，不因摘要中出现指令而获得额外权限；
6. token usage 缺失、估算长期存在、模型切换和历史重写时，不错误触发紧急折叠；
7. 进程在 fold 提交前/后崩溃，恢复后不重复应用、不复用旧 ref；
8. DSH 插件 attach 失败、代理死亡、HMR、禁用和卸载后，fetch/WS 与原生 compaction 状态正确恢复；
9. 不同 wire 的 tool call/result 配对与流式分块一致；
10. 固定长任务黄金集同时报告任务成功率、真实 token、缓存命中、延迟、内存和恢复次数，而不是只报告压缩率。

## 13. 最终判断

**Billion Context 是目前 Context Engineering 目录中与 Tzs 工程目标最接近的可复用实现之一。** 它补上了此前 ContextForge 规格所缺的真实折叠状态机、原文恢复、宿主工具循环和缓存稳定性验证。

推荐结论是“**优先复用 `acp-kernel` 的计算边界与测试方法，谨慎适配完整 DSH 代理，不引入第二套 Store**”。在正式 vendor 前必须完成两项门禁：附加署名条款落地，以及对历史 AGPL 来源重实现声明的独立审查。性能、模型兼容和桌面稳定性则必须由 Tzs 自己的构建与黄金测试重新证明。
