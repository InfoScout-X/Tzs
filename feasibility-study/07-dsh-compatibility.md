# 07 · DSH 插件兼容方案

## 1. 兼容的对象是什么（源码核实的 DSH 插件契约面）

| 契约面 | 内容 | 源码依据 |
|---|---|---|
| 模块形态 | Cordis 函数/类/对象插件：`name/inject/Config/apply` | `SA/src/index.ts`；`DSH/vendor/cordis/src/registry.ts:92` |
| 包清单 | `package.json.dsh`：manifestVersion 1、`bundle.patch`（string\|string[]）、`client{platform,inject}`、`engines.dsh` | `DSH/packages/util/package-manifest/src/types.ts:32-96` |
| 配置方言 | cordis.yml / cordis.patch.yml：insert/remove、id/name/config/disabled、group/isolate、`!!js` 表达式 | `SA/cordis.patch.yml`；`DSH/vendor/include/`（V11 导出 applyEntryPatches/parseEntryYaml） |
| 装载 | Loader EntryTree + commit + volatile-update + patch-context；profile/bundle 分层合并 | `DSH/vendor/loader/src/index.ts`；`app-boot/src/profile-context.ts` |
| 服务注册 | `Service` 子类 / `ctx.provide`；declare module 增补 Context | `DSH/vendor/cordis/src/service.ts:45-62` |
| 事件 | declare module Events + 5 种 dispatch；session/event 词汇（format v4 指纹） | `vendor/cordis/src/events.ts:31`；`DSH/packages/session/session-format/` |
| 依赖声明 | inject 数组/对象 + peerDependencies semver + engines.dsh 预检 | `SA/package.json:63-87`；`app-boot/src/plugin-compatibility.ts` |
| 生命周期 | fiber 状态机 + effect 可逆清理 + restart/update | `vendor/cordis/src/fiber.ts` |
| 配置注入 | schemastery Config + settings 服务自动表单（可 `{auto:false}` 关闭）+ volatile 热提交 | `SA/src/index.ts:13`；`vendor/loader/src/index.ts:34` |
| 卸载清理 | effect disposer 逆序 + 服务自动注销 + 自卸载八情形 | `vendor/loader/src/index.ts:149-195` |
| 动态加载 | plugin-manager 安装（pnpm/git）→ entry 插入 → 激活；HMR（开发态） | `DSH/packages/boot/plugin-manager/src/operations.ts` |
| UI 扩展 | `dsh.client.inject` 声明 client 服务（locale/ui-settings/ui-renderer/ui-layout/ui-sidebar/ui-workspace/ui-slots）；slot 挂载 | `SA/package.json:35-45`；`DSH/packages/client/` |
| 工具注册 | `ctx.tools` ToolDefinition + guard/restrict + 执行管线 | `DSH/packages/core/tools/src/contracts.ts` |
| 保留域 | `appendPluginRecord` 仅限 experimental；SessionEventMap 新事件需格式迁移 | CF 禁止清单（与 DSH 源码一致） |

## 2. 兼容策略：保留契约，而非翻译契约

**核心裁决**：新产品直接复用 DSH 基础设施包（A 级），因此 `agents/sessionController/sessionPersistence/tools/llm/systemPrompt/skills/webServer/subprocess/jobs/subagents/settings/storageDomain/tokenMeter/compaction/…` 这些服务**本来就是同一个实现**。兼容层不需要"模拟 DSH"，只需要：

1. **锁定契约基线**：以 DSH 0.2.2-rc.5 的服务签名为兼容基线（vendor cordis 4.1.0）。建立 `compat-baseline/` 契约快照（类型 + 行为测试），CI 断言不回归（继承 DSH `verify-cordis-api/gen-cordis-catalog` 模式）。
2. **补缺失服务 shim**：新产品未引入的 DSH 服务（如 DeepSeek 账号、官方市场、product-telemetry）提供**显式降级 shim**：要么返回"不可用"错误码，要么以本地实现顶替（如账号→本地 credentials）。shim 必须声明降级语义，禁止静默假成功。
3. **隔离新产品内部实现**：新编排服务用新名字（orchestrator/workerRuntime/watchdog/ameMemory/contextForge），**不复用 DSH 名字空间**；DSH 插件永远不 import 新产品内部包。反向：新产品插件消费 DSH 服务只经契约。
4. **配置/清单方言不变**：manifest v1、patch 方言、`!!js`、engines.dsh 预检全部保留；新产品自有 manifest 扩展（permissions 等）放独立字段，DSH 读取器忽略未知字段。

## 3. 兼容等级判定（按插件类别，非笼统宣称）

| DSH 插件类别 | 例子 | 依赖服务 | 等级 | 说明 |
|---|---|---|---|---|
| 纯工具/技能/压缩/提示词插件 | tool-todo、skill-filesystem、compaction-basic、time-context、persona | tools/skills/systemPrompt/compaction | **原生兼容** | 服务同实现；entry 直插 |
| 会话/存储域插件 | session-title-llm、session-query-sqlite、storage-json | session*/storageDomain | **原生兼容** | 格式 v4 与迁移链原样保留 |
| shell/fs/jobs/沙箱插件 | bash-sandbox、pwsh-sandbox、tool-fs、tool-jobs | shell/jobs/sandbox | **原生兼容** | 平台分派逻辑保留（win32 禁 bash-sandbox 等 `!!js` 条件照旧） |
| 子代理/MCP 插件 | tool-subagent、subagent-spawn、mcp-client | subagents/mcp | **原生兼容** | 0.2.2 API（waitForTreeWork/drainDescendants）为基线 |
| 编排类 bundle（SuperAgent 系） | dsh-superagent + github/feishu/local-watch | 11+ 服务 + preset 名 + settings 行为 | **适配兼容** | 服务齐备，但 preset id（dsh-superagent-worker/router）、ROUTER_PRESET/WORKER_PRESET 常量、settings.describe 时序需对齐；新产品若自研编排则此类插件与自研编排**二选一**（双编排写者冲突） |
| 依赖 DeepSeek 账号/官方市场/遥测的插件 | llm-deepseek-account、plugin-package-inventory-deepseek、product-telemetry-otel | deepseek 专有服务 | **适配兼容或不兼容** | 账号类→shim 到本地 credentials 为适配；官方市场源→不兼容（替换自有索引） |
| client UI 插件 | ui-sidebar 扩展、SuperAgent 面板 | client slot 服务 + UI 原语 | **适配兼容** | slot 契约保留则原生；若 require `dsh-client-ui-primitives`（版本漂移白屏风险，CF 禁止清单）则需重打包 |
| 调用保留域/新增会话事件的插件 | experimental 系（appendPluginRecord、新 SessionEventMap 事件） | 保留 API | **不兼容（默认拒绝）** | 与 DSH 本体政策一致：仓库外插件不得调用；格式指纹不容私改 |
| engines.dsh 超出基线的插件 | 要求 ≥0.3 的未來插件 | 新契约 | **不兼容（预检拒绝）** | 兼容预检失败拒绝激活，提示适配 |

## 4. Compatibility Layer 组成

```
packages/platform/compat/
├─ baseline/            # 0.2.2-rc.5 服务契约类型快照 + 行为契约测试
├─ shims/               # 缺失服务降级 shim（每个声明降级语义与错误码）
├─ manifest/            # dsh manifest v1 读取（复用 package-meta，不执行插件代码读图标/文案）
├─ preflight/           # engines.dsh + peerDeps + 服务可用性预检（复用 plugin-compatibility）
└─ conformance/         # 兼容性测试套件（见 §5）
```

**卸载清理保证**：兼容插件的 effect 由同一 fiber 机制回收；conformance 套件对每个兼容插件跑"装载→激活→卸载→断言服务注销/定时器清理/无残留监听"（继承 vendor V6 加固语义）。

## 5. 测试方法

1. **契约快照测试**：gen-cordis-api/catalog 模式生成服务 API 快照，CI diff 即破坏性变更告警。
2. **插件一致性套件**：选代表插件集（tool-todo、compaction-basic、session-title-llm、tool-subagent、mcp-client、dsh-superagent bundle）在 Host 内真实装载，跑其自带测试 + 装载/卸载/热配置/重启循环。
3. **bundle patch 读取一致性**：继承 `SA/tests/bundle-patch.spec.ts` 模式——用与 Host 相同的解析器读 patch，断言 preset 与 entry 形状。
4. **会话格式回归**：用 DSH session-format 迁移测试夹具（v0→v4）验证持久化互认。
5. **降级语义测试**：每个 shim 断言"不可用"路径返回明确错误码而非假成功。

## 6. 边界声明（不宣称什么）

- 不承诺兼容未来 DSH 版本（0.3+）插件；基线升级是显式工程决策。
- 不承诺兼容依赖 DeepSeek 云端账号的插件开箱即用。
- 不承诺 experimental 保留域插件。
- SuperAgent 系 bundle 与自研编排**互斥运行**（同一 Ticket 域单写者），兼容模式二选一。