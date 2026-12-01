# 卷七 · 系统性风险攻坚、疑难排查、集成/测试/运维与质量控制

> 所属手册：[总目录](./00-INDEX.md) · 主规格：[TZS-SPEC-19 v1.4](../19-dsh-ecosystem-integration-and-ponytail-spec.md)

---

## 1. 系统性问题预判与跨领域技术攻坚清单（`SYS-01`–`SYS-18`）

以下 18 项覆盖全部 18 个系统级审查维度，引入数据库 WAL/Saga 补偿、分布式 Fencing Token、Unicode 码点边界安全、Win32 Junction 重指等跨领域工程解法，并严格分级为 **【必须解决】/【建议解决】/【暂不解决】**。

---

### SYS-01 · 逻辑漏洞：`PluginManager` 与 `app-boot` 清单字段裂脑（【必须解决】）
- **问题来源**：`SPEC-GAP-02`（源码调查 `packages/boot/plugin-manager/src/index.ts:988` vs `packages/platform/app-boot/src/profile.ts:165`）
- **问题表现**：`PluginManager.selectBundle` 写入 `dsh.profile.bundles`，而 `app-boot` 读取 `tzs.profile.bundles`，导致通过管理接口安装选中的包在重启后可能不被启动器识别。
- **根本原因**：早期移植保留了 `readProfileManifest('dsh', ...)` 硬编码参数，未接入 §5.3 的统一读写优先级。
- **影响范围**：`S17.3–S17.4` 全部包管理、`S21` 内置 `tzs-base` 启停。
- **发生概率 / 严重程度**：必然发生（100%）/ 严重（阻断 G1/G2）
- **推荐解决方案**：在 `app-boot/profile.ts` 抽取统一 `readUnifiedProfileBundles` / `writeUnifiedProfileBundles`（§5.3 `tzs` 优先、缺才回退 `dsh`，格式错直接报错），让 `PluginManager` 与 `D1` 共用同一函数。
- **具体实施步骤**：见 [卷四 S17.3 Step 1](./04-SLICES-S13-TO-S17.md#小切片-s173接真实-pnpm持锁选择与失败补偿)。
- **验证方式**：安装一个仅声明 `tzs.bundle.patch` 的包及仅声明 `dsh.bundle.patch` 的包，重启 Host 验证两者均正常激活。
- **是否需要修改原规格说明书**：否（19 号 §5.3 已规定优先级，仅落地对齐）。

---

### SYS-02 · 隐性架构耦合：三套独立 Cordis `Context` 割裂共享服务（【必须解决】）
- **问题来源**：`SPEC-GAP-07`（`direct-chat.ts:2787`、`plugin-host.ts:292`、`llm-runtime.ts:91`）
- **问题表现**：`DirectChatService`、`DesktopPluginHost` 与 `DesktopLlmRuntime` 各自 `new Context()`，若不显式透传共享句柄，会导致 `TokenCalibrator`、`SelectionLedger` 与 `LlmService` 各自为政。
- **根本原因**：三个子系统按模块独立初始化，缺乏统一的宿主持有层注入共享实例。
- **影响范围**：`S18.1–S18.6` 双模式上下文账本与校准、外部插件 `LlmService`/`Settings` 可见性。
- **发生概率 / 严重程度**：高 / 严重
- **推荐解决方案**：**不强行合并三棵 Cordis 树**（避免重启插件时连累 Direct Chat 断流，破坏 R2）；改为由 `apps/desktop-host/src/index.ts` 统一持有唯一 `LlmService`（用 `unwrapTraceable` 去代理注入）、唯一 `TokenCalibrator`、唯一 `SelectionLedger` 与唯一 `AmeMemoryStore` 实例透传给各上下文。
- **具体实施步骤**：见 [卷五 S18.2 Step 1](./05-SLICES-S18-TO-S19.md#小切片-s182共享运行时并打通真实出站预算和校准)。
- **验证方式**：在 `DirectChat` 和 `Worker` 各发 1 次请求，检查 `/api/v1/health` 同一 `calibrator` 与 `context-ledger.sqlite` 均准确累加。
- **是否需要修改原规格说明书**：否。

---

### SYS-03 · 模块边界与运行缺失：`mods/` 全仓无运行期加载器（【必须解决】）
- **问题来源**：`SPEC-GAP-01`（全仓检索 `hooks.json`/`.tzs-plugin` 零业务命中）
- **问题表现**：`mods/` 下已有 7 个扩展及后续 `S19` 的 `mods/tzs-ponytail`，但 `packages/` 与 `apps/` 中没有任何代码扫描并调用它们的 `register(on)`。
- **根本原因**：`mods/` 从上游移植时只迁移了模块与单测，尚未接通与 Cordis `ReactLoopAgent` 的生产事件桥。
- **影响范围**：`S19.1–S19.3`（ponytail 规则注入与台账）、`S21`（7 mods 纳入 `tzs-base`）。
- **发生概率 / 严重程度**：必然发生（100%）/ 严重（阻断 M6）
- **推荐解决方案**：在 `packages/platform/compat/src/mod-hook-bridge.ts` 实现轻量 Mod Hook Bridge，仅映射 `session.start`/`prompt.context`/`agent.spawn`/`tools.post-execute` 到 Cordis `Context`（**严禁引入第二套插件调度内核**）。
- **具体实施步骤**：见 [卷五 S19.2 Step 1–2](./05-SLICES-S18-TO-S19.md#小切片-s192四类-hook-与真实提示顺序)。
- **验证方式**：`T8` / `H-1` / `H-2` 实测出站系统提示变化与释放清理。
- **是否需要修改原规格说明书**：建议补充登记（已在卷一 §4 `SPEC-GAP-01` 单列）。

---

### SYS-04 · 循环依赖风险：跨层复用导致 `util`/`platform` 逆流引用 `agent`/`apps`（【必须解决】）
- **问题来源**：`TZS-SPEC-19 附录 E.1b`（`.oxlintrc.json` 无 import 边界规则）
- **问题表现**：随着 `S17–S21` 编写新适配代码，开发者可能图省事在 `packages/platform/compat` 直接 import `apps/desktop-host` 或 `packages/agent/`，破坏可独立单测性。
- **根本原因**：Oxlint 配置目前仅开启 基础规则，缺少分层依赖方向约束。
- **影响范围**：全仓 288 包分层架构、`S20.2` 门禁。
- **发生概率 / 严重程度**：中 / 高
- **推荐解决方案**：依赖倒置（定义窄 Port 接口，如 `PluginManagementPort`、`TaskRuntimePort`，由 `apps/desktop-host` 实现并注入底层）+ `S20.2` 启用 `check:reuse` 检查 Q2 四条逆流规则。
- **具体实施步骤**：见 [卷六 S20.2 Step 1](./06-SLICES-S20-TO-S22.md#小切片-s202f1f6q2-边界与-ci-门禁)。
- **验证方式**：`T9` 故意编写 4 条逆流案例，确认全部被 `check:reuse` 拦截。
- **是否需要修改原规格说明书**：否。

---

### SYS-05 · 数据模型与状态不一致：多文件安装事务崩溃导致 `package.json`/锁文件/Fiber 分裂（【必须解决】）
- **问题来源**：跨域参考（数据库 WAL + Saga 两阶段补偿模式，对应 `TZS-SPEC-19 §8.1/§8.5`）
- **问题表现**：`pnpm add` 修改了 `package.json` 和 `node_modules` 后宿主被杀死，重启后磁盘已装但 `bundles` 未选，或选了包但 Fiber 没起来。
- **根本原因**：文件系统重命名与包管理器多文件改写不具备跨文件 OS 原子性，且原规格禁止修改 SQLite v11。
- **影响范围**：`S17.1–S17.5`、`S22.3` 实机装入成功率（≥9/10）。
- **发生概率 / 严重程度**：中 / 严重
- **推荐解决方案**：采用 **profile 局部 WAL (`operations.json`) + 写前物理字节快照 + 进程退净后补偿 + 启动期 `reconcileOnBoot`**（只有全部阶段及运行态确认后才更新 `revision` 并删除快照）。
- **具体实施步骤**：见 [卷四 S17.1 & S17.3](./04-SLICES-S13-TO-S17.md)。
- **验证方式**：`D-1`、`D-2`、`D-3`、`M3`（杀真实 pnpm 进程还原字节）。
- **是否需要修改原规格说明书**：否。

---

### SYS-06 · 异步竞态：旧代次客户端挂载晚到回报激活新插件或覆盖失败态（【必须解决】）
- **问题来源**：分布式系统 Fencing Token（单调递增代次令牌）模式，对应 `§5.9/§6.1.1/S16.3`
- **问题表现**：插件停用再启用，或等待 30 秒已超时转 `failed` 后，浏览器上一轮迟到的 `POST /plugins/client-status`（`ok: true`）到达，若不校验代次会把新实例或失败态误改成 `active`。
- **根本原因**：HTTP 异步回报与 Host 内部 Fiber 生命周期异步并发。
- **影响范围**：`S16.3`、`S17.4` 插件热加载与卸载生命周期。
- **发生概率 / 严重程度**：中 / 高
- **推荐解决方案**：Host 每次挂载新 Fiber 分配全局唯一不透明 `generation`（Fencing Token），浏览器原样携带回报；服务端校验 `report.generation === currentRecord.generation` 且当前处于 `client_mounting`，旧代或终态异报告一律返回 **409 `conflict`**。
- **具体实施步骤**：已实现于 `ExternalPluginHostLoader`；`S17.4` 卸载/重装时必须同步撤销并刷新 `generation`。
- **验证方式**：运行 `apps/web/tests/plugin-client-generation.spec.ts` 与 `s13-plugin-unload-and-reenable.spec.ts`。
- **是否需要修改原规格说明书**：否。

---

### SYS-07 · 异步竞态与内存泄漏：热卸载外部插件后 `Settings`/Hook/CSS 监听残留（【必须解决】）
- **问题来源**：Cordis `ctx.effect` 与 `TZS-SPEC-19 X8`
- **问题表现**：插件停用后 `configForms.whileServed` 或 `tools.post-execute` 回调仍在触发，或客户端样式残留影响其他插件。
- **根本原因**：回调未绑定插件自有 `Fiber` 的 `ctx.effect` 释放器，而是挂到了宿主根 `ctx`。
- **影响范围**：`S16.3`、`S18.1`、`S19.2`。
- **发生概率 / 严重程度**：中 / 高
- **推荐解决方案**：所有注册动作（`settings.configure`、`tools.register`、`ModHookBridge`、`ctx.on`）必须绑定**插件自身 Fiber 作用域的 `ctx.effect`**，并在卸载用例中显式断言回调计数与样式节点数为 `0`。
- **具体实施步骤**：在 `S18.1`（`T6`）、`S19.2`（`H-2`）分别校验 dispose 后不触发回调。
- **验证方式**：`T6`、`T11`、`s13-plugin-unload-and-reenable.spec.ts`。
- **是否需要修改原规格说明书**：否。

---

### SYS-08 · 权限与安全隐患：AME 跨工作区检索泄露与产品源码硬编码只读 DSH 目录（【必须解决】）
- **问题来源**：`context-ame-bridge.ts:97`（缺失 `scope`）、`llm-runtime.ts:227`（硬编码 `D:\DeepSeek_Harness_tools`）
- **问题表现**：多工作区共享 `ame.sqlite` 时关键词召回可能把其他项目的私有记忆拼入 Prompt；`importExistingPools` 默认扫描外部目录违反 R12/R15。
- **根本原因**：桥梁层未传可信 `scope`；早期迁移逻辑将操作者本地目录写入了默认搜索列表。
- **影响范围**：`S18.3`、`S20.3`、全系统安全合规（M8）。
- **发生概率 / 严重程度**：高 / 严重
- **推荐解决方案**：`S18.3` 强制先按可信 `scope` SQL 过滤后排序，无 scope 跳过；`S20.3` 清除默认扫描改为显式环境变量配置且只读不写。
- **具体实施步骤**：见 [卷五 S18.3](./05-SLICES-S18-TO-S19.md#小切片-s183ame-作用域与证据链对齐) 与 [卷六 S20.3](./06-SLICES-S20-TO-S22.md#小切片-s203清理独立性和打包工具发现)。
- **验证方式**：`F-2`、`M8`（`grep -r 'DeepSeek_Harness' packages apps scripts` 零产品命中）。
- **是否需要修改原规格说明书**：否。

---

### SYS-09 · 安全与脱敏盲区：第三方异常嵌套 `cause` 或 `AggregateError` 泄露密钥/提示词（【必须解决】）
- **问题来源**：`TZS-SPEC-19 §4.4.1`、`agent-loop/src/agent.ts:392`
- **问题表现**：外部插件或 `fetch` 抛出嵌套错误，若仅用简单正则脱敏 `error.message`，隐藏在 `error.cause`、`error.config.headers.Authorization` 或 `pnpm` stderr 的 Bearer Token 会落入 `pnpm.log` 或 `/health`。
- **根本原因**：Node 24 错误链携带原始请求上下文且序列化未裁剪嵌套结构。
- **影响范围**：`S17.5`、`S18.4`、`S18.6`。
- **发生概率 / 严重程度**：中 / 高
- **推荐解决方案**：实现白名单深度遍历脱敏器（限深度 6、剥除 `headers`/`body`/`prompt`/`config` 非白名单键、全量过 `@tzs/outbound-guard`）。
- **具体实施步骤**：见 [卷四 S17.5 Step 1](./04-SLICES-S13-TO-S17.md#小切片-s175安全诊断黄金样例-d-与-m1-安装复测)。
- **验证方式**：`T1`、`T4`、`G-1`、`G-2` 注入 4 组合成敏感标记验证全链路零泄露。
- **是否需要修改原规格说明书**：否。

---

### SYS-10 · 字符编码与边界：`ToolResultPruner` 截断拆分 UTF-16 代理对导致乱码（【必须解决】）
- **问题来源**：跨领域 Unicode 标量值安全切片（对应 `TZS-SPEC-19 R5 & F-4`）
- **问题表现**：含 emoji 或扩展汉字（非 BMP，占用 2 个 UTF-16 码元）的长工具输出在固定偏移处被 `.slice()` 截断后生成孤立代理 `\uD83D`，破坏下游 JSON 或触发模型 API 拒绝。
- **根本原因**：JS `string.length` 按 UTF-16 码元而非 Unicode 代码点计数。
- **影响范围**：`S18.5`。
- **发生概率 / 严重程度**：中 / 中
- **推荐解决方案**：使用码点序列计数与边界对齐（若截断点位于高/低代理之间自动退回 1 码元）。
- **具体实施步骤**：见 [卷五 S18.5 Step 2](./05-SLICES-S18-TO-S19.md#小切片-s185实际工具结果的内联裁剪与外置失败)。
- **验证方式**：`F-4` 构造刚好超 1 代码点且尾端含非 BMP 字符的样本断言无孤立代理。
- **是否需要修改原规格说明书**：否。

---

### SYS-11 · 跨时区/跨午夜/时钟跳变：超时与 24h 清理出现负值或提前失效（【必须解决】）
- **问题来源**：`TZS-SPEC-19 §5.8, §9.1` &  golden sample `J`
- **问题表现**：使用 `Date.now()` 算 30s 挂载或 120s `pnpm` 超时，在系统校时或跨夏令时/闰日时可能出现倒计时跳变；或本地时区日期拼接导致 24h 归档误删。
- **根本原因**：混淆了挂钟时间（Wall Clock）与单调时钟（Monotonic Clock）。
- **影响范围**：`S17.2–S17.4`、`S18.4`。
- **发生概率 / 严重程度**：低 / 高
- **推荐解决方案**：所有超时倒计时强制使用 `performance.now()`（或 `setTimeout` 单调语义）；所有持久化时间戳、保留期清理与幂等过期一律使用 ISO 8601 UTC（`toUtcInstant`）。
- **具体实施步骤**：在 `bundle-installer.ts` 与 `plugin-host.ts` 统一时间注入接口，单元测试使用可注入假时钟验证跨午夜与闰日（`2024-02-29T23:59:59.900Z`）。
- **验证方式**：`J` 样本测试。
- **是否需要修改原规格说明书**：否。

---

### SYS-12 · 平台特有故障：Windows `Copy-Item` 破坏 `pnpm` Junction & 路径含空格（【必须解决】）
- **问题来源**：`tzs-spec-19-s16-review-v1.4.txt:74-83` 与 `X3`
- **问题表现**：复制 DSH 插件时用 PowerShell `Copy-Item` 丢失 161 项 `node_modules/.pnpm` 链接报 `Cannot find package 'typebox'`；`pnpm` 若用 `shell: true` 遇到 `C:\Program Files\...` 或中文用户名目录立即参数劈裂失败。
- **根本原因**：Windows NTFS ReparsePoint 与 `cmd.exe` 引号转义陷阱。
- **影响范围**：`S17.3`、`S17.5`、`S22.3`、所有 R15 副本操作。
- **发生概率 / 严重程度**：高 / 严重
- **推荐解决方案**：① 复制必用 `robocopy /E /SJ` + 副本内 junction 重指脚本；② 代码内启动 `pnpm` 与外部工具一律用 `spawn(exe, argsArray, { shell: false, windowsHide: true })`。
- **具体实施步骤**：见 [卷四 S17.3](./04-SLICES-S13-TO-S17.md#小切片-s173接真实-pnpm持锁选择与失败补偿) 与 [总控 §4.1](./00-INDEX.md#41-开工前强制动作每次开启新会话必做)。
- **验证方式**：在带空格和中文目录名路径执行 `bundle-installer.spec.ts` 安装与回滚测试。
- **是否需要修改原规格说明书**：否。

---

### SYS-13 · 静态门禁全红与许可合规风险：`office-kit` MPL-2.0 与测试类型老化（【必须解决】）
- **问题来源**：`PRE-01`、`PRE-02`、`PRE-03`
- **问题表现**：`pnpm test`、`typecheck`、`build`、`lint`、`verify:third-party-notices` 均处于 `exit 1`。
- **根本原因**：排除包残留依赖链（MPL-2.0）、TS6 废弃配置与接口演进后未同步更新的旧测试 mock。
- **影响范围**：`S20.3`、`S22.1` 全量发布门禁。
- **发生概率 / 严重程度**：已发生（100%）/ 严重
- **推荐解决方案**：按本卷 `PRE-01`–`PRE-03` 方案根治，**绝不允许靠删除测试用例掩盖**。
- **具体实施步骤**：见 [卷六 前置清障表 & S22.1](./06-SLICES-S20-TO-S22.md)。
- **验证方式**：13 道门禁全部 `exit 0`。
- **是否需要修改原规格说明书**：建议记录移除 `office-kit` 依赖确认（`SPEC-GAP-03`）。

---

### SYS-14 · 前端性能与包体积瓶颈：74+3 包引入后首屏 JS 超 6 MB（【必须解决】）
- **问题来源**：`TZS-SPEC-19 §12.4 & X1`
- **问题表现**：全量客户端插件激活后，若未做合理分包或将重型渲染依赖（shiki/katex/mermaid）打入首屏入口，未 gzip JS 总字节可能突破 6,000,000 B。
- **根本原因**：72 个客户端包总量 ~19 万行，`apps/web/dist/assets/index-*.js` 目前已达 1.63 MB，加上 77 模块 combo 容易逼近阈值。
- **影响范围**：`S21`（内置 bundle 装配）、`S22.3` 五项硬指标验收。
- **发生概率 / 严重程度**：中 / 高
- **推荐解决方案**：保持重型预览组件（文档预览、mermaid、非首屏设置分节）按路由/面板懒加载；修复 `ui-sidebar-documentpreview` 的 `rolldown-runtime` external 配置避免重复打包；在 `S22.3` 用干净浏览器抓包实测去重解压字节。
- **具体实施步骤**：在 `S21.1` 与 `S22.3` 逐项审计网络面板加载清单。
- **验证方式**：§12.5 实测首次可交互前全部去重 JS 解压总字节 `<= 6,000,000 B`。
- **是否需要修改原规格说明书**：否。

---

### SYS-15 · 构建稳定性与测试覆盖不均：Windows 16 GiB OOM 与 `client`/`session` 单测薄弱（【建议解决】）
- **问题来源**：`tzs-spec-19-slices.txt:59,180`（Typert/tsdown 子进程曾报 `3221226505`/`3221225477`）、`PROJECT_INVENTORY.md:187-194`
- **问题表现**：并发打包在 16 GiB Windows 易堆栈溢出/OOM；`packages/client`（30% 代码量）仅 13 个测试。
- **根本原因**：TS 6 AST 类型分析内存占用高；前端改造早期重 UI 联调轻单测沉淀。
- **影响范围**：`S22.1` CI 稳定性（≤12 min）与长期可维护性。
- **发生概率 / 严重程度**：中 / 中
- **推荐解决方案**：严格坚持 `--serial` + `RAYON_NUM_THREADS=1` + `NODE_OPTIONS=--max-old-space-size=8192`；在 `S21` 针对高频回归包（`ui-sidebar-documentpreview` 等）补充轻量契约测试。
- **具体实施步骤**：写入 CI 与开发手册固定参数；`S22.1` 计时调优。
- **验证方式**：连续 2 次全量构建与双平台 CI 稳定绿灯 ≤12 min。
- **是否需要修改原规格说明书**：否。

---

### SYS-16 · 跨包 `instanceof` 失效：`AttachmentError` / `TzsError` 跨编译边界失配（【建议解决】）
- **问题来源**：`tzs-spec-19-slices.txt:251`（S15 实测 `AttachmentError` 跨 bundle 不共享构造器导致误报 `gateway/internal`）
- **问题表现**：当主机与插件或不同打包产物各自内联了同一错误类定义时，`err instanceof CustomError` 返回 `false`，错误码丢失退化为 500。
- **根本原因**：ESM bundle 产物各自封闭了类构造函数引用。
- **影响范围**：`S17`（`ManagementFailure` / `ApiError`）、`S18`（`ManualCompactionError`）。
- **发生概率 / 严重程度**：中 / 中
- **推荐解决方案**：所有跨边界错误捕获优先检查稳定机器字段 `code`（如 `isErrorWithCode(err, '...')` 或 `name + code` 守卫）辅助 `instanceof`，确保无论单包还是 bundle 产物均精准映射 HTTP 状态。
- **具体实施步骤**：在 `D1` 与 `routes.ts` 统一使用基于稳定错误码的识别辅助函数。
- **验证方式**：在打包产物（`electron-host-smoke`）上复测错误码保留。
- **是否需要修改原规格说明书**：否。

---

### SYS-17 · 离线装包与环境可复现性：`xlsx` 直链 tarball & `pnpm` 版本漂移（【建议解决】）
- **问题来源**：`PROJECT_INVENTORY.md:75,133`
- **问题表现**：`xlsx` 走非 npm registry 的 `cdn.sheetjs.com` 直链，全离线新机 `pnpm install` 会卡住；本机 `pnpm 12.14.0` 与锁文件 `11.28.5` 不一致。
- **根本原因**：历史依赖选型及宿主机全局工具链未用 `corepack` 锁定。
- **影响范围**：新机开发环境搭建与 `S22.1` 发布复现。
- **发生概率 / 严重程度**：中 / 中
- **推荐解决方案**：保留本地 pnpm store 缓存满足 `--offline` 安装；`S22.1` 前统一切换至 `pnpm@11.28.5` 验证冻结锁文件零差异。
- **具体实施步骤**：在 `S22.1` 使用 `corepack prepare pnpm@11.28.5 --activate` 复跑。
- **验证方式**：`pnpm install --frozen-lockfile` 在 `11.28.5` 下退出 `0`。
- **是否需要修改原规格说明书**：否。

---

### SYS-18 · 远期范围防膨胀：外部引擎/向量库/云端遥测诱惑（【暂不解决】）
- **问题来源**：`TZS-SPEC-19 §2.2, §15.1`（`OpenViking`、`sqlite-vec`、`billion-context`、`langfuse`、`SIG steward`）
- **问题表现**：开发过程中易产生“顺便把 AME 换成向量检索”、“顺便接 Langfuse 后台”或“迁入 `billion-context`”的过度设计冲动。
- **根本原因**：上游参考仓丰富，容易混淆“借鉴测试思路”与“引入代码实现”。
- **影响范围**：架构复杂度、工期与 **AGPL-3.0 / UI 署名法律合规**。
- **发生概率 / 严重程度**：中 / 高
- **推荐解决方案**：**严格暂不引入**（明确列入 §2.2 排除清单），所有此类扩张需求一律推迟至 V4 另行立项。
- **具体实施步骤**：由 `S20.2` 的 `check:reuse` 门禁与代码评审守门。
- **验证方式**：`package.json` 零新增排除列表中的外部引擎依赖。
- **是否需要修改原规格说明书**：否。

---

## 2. 疑难问题排查手册（`TSG-01`–`TSG-12`）

| 编号 | 故障现象 | 常见根因 | 精准定位与根治步骤 |
|---|---|---|---|
| **TSG-01** | Typert RPC 调用报错 `has an inconsistent typertRemote binding` | 跨 Cordis `Context` 共享服务时直接传了 traceable `Proxy` 而非原始实例 | 查调用处（如 `plugin-host.ts:298`），使用 `unwrapTraceable(service)`（读取 `symbols.original`）后再 `ctx.reflect.provide(...)` |
| **TSG-02** | `build` / `host-typert` / `tsdown` 在 Windows 无输出报错退出 `3221226505` 或 `3221225477` | 16 GiB 内存下多核并发堆溢出或原生线程竞争 | 强制设 `NODE_OPTIONS=--max-old-space-size=8192`、`RAYON_NUM_THREADS=1`、`TOKIO_WORKER_THREADS=1` 并传 `--serial` 重跑 |
| **TSG-03** | 加载复制的 DSH 插件报错 `Cannot find package 'typebox'` | 使用了 `Copy-Item` 破坏 pnpm junction 链接，或 `/SJ` 链接穿透回源目录 | 删掉残损副本，改用 `robocopy <源> <副本> /E /SJ` + junction 重指脚本把源前缀替换为副本路径 |
| **TSG-04** | 插件一直停在 `client_mounting`，30 秒后转为 `failed` | 缺 `inject` 声明的服务（如未挂 `'settings'` 或 `clientModules`）、或旧代次回报 `409 conflict` | 查 Host 启动日志与 `traceId`，核对 `availableServices` 与客户端 7 键是否全在同一个客户端 `ctx` 就绪 |
| **TSG-05** | WorkBuddy 装入已 `active` 但输入框旁无额度角标 | 缺 `modelSelection`、未切到 WorkBuddy 模型、`usage !== 'signed-in'` 或 `creditPosition !== 'composer'` | 按 [卷四 S16.4 四阶排查表](./04-SLICES-S13-TO-S17.md#s164-workbuddy-角标缺失四阶排查速查表) 逐阶检查 |
| **TSG-06** | `/compact` 返回 `503 compaction-unavailable` 或 token 无明显下降 | `CompactionEngine` 未挂载到当前 `Context`，或历史全为不可拆工具块/空对话 | 确认 `DirectChatService`/`Worker` 均挂载了 `BasicCompactionEngine`；检查 `SelectCompactableRange` 保留窗口配置 |
| **TSG-07** | `/compact` 后重启出现重复 checkpoint 或 `SelectionLedger` 缺行 | 未按 `checkpointId` 做幂等补账检查，或崩溃恢复未调 `recordMissingLedgerRow` | 核对 `S18.4` 恢复逻辑：先读最新已落盘 `checkpoint`，查 ledger 存在则跳过、缺失则补 1 行 |
| **TSG-08** | AME 检索召回不到 1–2 个中文词，或召回出其他项目记忆 | `scope` 未先传入 SQL 过滤，或 `1-2` 字错误走了 FTS5 Trigram（最少需 3 字符） | 查 `ame-memory/src/search.ts#resolveSearchQuery` 与 `context-ame-bridge.ts` 是否传入可信 `scope` 数组 |
| **TSG-09** | 管理 API `POST /plugins/bundles` 持续返回 `503` 或 `409` | `operations.json` `schemaVersion > 1`、存在 `recovery_required` 阻塞，或客户端没更新 `ETag`/`If-Match` | 查 `/api/v1/health` 中 `bundles` 故障归因；检查 `.plugin-manager/operations.json` 阶段与快照 |
| **TSG-10** | Electron 窗口标题显示 `DSH 本地构建` 或桌面 `check:identity` 命中上千条 | 未更新 `client-locale/src/locales/*.ts`（含 `zh.ts:34` 等 8 语种 `brand.localBuild`）或 `.tmp-qa/` 临时副本未清理 | 改齐 8 语种 `brand.localBuild` 并重编 `client-locale`；跑门禁前清理 `.tmp-qa/`、9 个 `_slot*.mjs`、48 个 `scripts/.probe*` 及 18 个 `*.dsh-bak*` 等临时文件 |
| **TSG-11** | 启动报 `DirectoryLockedError` 或 `db-newer` | 上一个 Host 进程未优雅退出仍锁住目录，或用旧版程序打开了新版数据库 | 检查任务管理器残留 `tzs-desktop-host` / `electron` 进程；遇 `db-newer` 禁止强删或降级，换用匹配版本或按 `ROLLBACK.md` 操作 |
| **TSG-12** | 浏览器控制台报错 `ui-sidebar-documentpreview: require("./client.rolldown-runtime.js") missed the module table` | 客户端包构建时将 rolldown runtime helper 拆成外部 chunk 但未列入 `client-packages` / combo 图 | 在 `S21.1` 调整该包 `tsdown` / vite 配置将 runtime helper 内联进 `client.js` |

---

## 3. 系统集成方案

按以下 4 层顺序递增集成，每层通过后再叠加下一层：
1. **层 1（基础设施与单写者存储集成）**：启动 `AmeMemoryStore` + `AgentRunStore` + `Orchestrator Store (v11)` + `SelectionLedger` + `BundleInstaller (S17)`，验证锁互斥、启动恢复与 503 格式门控。
2. **层 2（共享运行时集成）**：在 `apps/desktop-host/src/index.ts` 将同一 `LlmService`（`unwrapTraceable`）、`TokenCalibrator`、`SelectionLedger`、`AmeMemoryStore` 与 `BasicCompactionEngine` 分别注入 `DirectChatService`（`ownerKind='direct'`）、`ReactLoopWorkerAdapter`（`ownerKind='superagent-worker'`）与 `DesktopPluginHost`（`S18`）。
3. **层 3（治理扩展与内置 Bundle 集成）**：接入 `ModHookBridge` + `mods/tzs-ponytail` + 原 7 个 `mods/`（`S19`），打包进 `tzs-base`（`S21`），接入 `routes.ts` 全部 HTTP 路由与 `DesktopPluginHost` RPC/WS 升级流。
4. **层 4（客户端与 Electron 端到端集成）**：`apps/web` 通过 `bootClient → mountClient → mountHostClientPlugins` 渲染 74+3 模块与外部插件槽位；`apps/desktop` 通过 `ELECTRON_RUN_AS_NODE=1` 拉起 `primary-runtime/index.mjs` 完成 `§8.13` 双向 IPC 握手与有序停机（`S22`）。

---

## 4. 全面测试方案 & 5. 回归测试方案

### 4.1 四条 Vitest 执行通道（严格分工）
1. **Unit Lane**（`pnpm vitest run --pool=threads --maxWorkers=2`）：覆盖 `packages/*/*/tests`、`apps/*/tests`、`scripts/**/*.spec.ts` 及登记后的 `mods/tzs-ponytail/tests/mode.spec.ts`（`T1–T12`、`D/F/G/H`）。
2. **Contract Lane**（`pnpm run test:contract`）：验证端口契约、vendor `cordis-api` 目录与外部插件导出接口。
3. **Conformance Lane**（`pnpm run test:conformance`）：全状态机矩阵（8 台核心状态机 + 插件 9 态）与组合生命周期一致性。
4. **E2E Lane**（`pnpm run test:e2e`）：真实子进程启动 `tzs` CLI、`tzs-desktop-host` 与 `electron-host-smoke`。

### 4.2 改动触发最小回归矩阵（每次编辑后必跑）

| 修改域 | 必跑最小回归集（全部 `--maxWorkers 1`） |
|---|---|
| 修改 `compat/` / `plugin-manager/` / `app-boot/` | `bundle-installer.spec.ts` + `select-bundle.spec.ts` + `bundles-api.spec.ts` + `cli` boot e2e |
| 修改 `settings/` / `plugin-host.ts` / `routes.ts` | `s13-settings-service.spec.ts` + `gateway.host.spec.ts` + `bundles-api.spec.ts` + `verify:cordis-api` |
| 修改 `agent-loop/` / `context-forge/` / `ame-memory/` / `compaction*/` / `direct-chat.ts` | `s13-compaction-wired.spec.ts` + `s13-cf-direct-chat.spec.ts` + `s10-direct-chat-fullstack.spec.ts` + `s3-react-loop-integration.spec.ts` |
| 修改 `mods/tzs-ponytail/` / `system-prompt/` / `panel/` | `mods/tzs-ponytail/tests/mode.spec.ts` + `s13-settings-service.spec.ts` |
| 修改任何包依赖 / 打包脚本 / 命名 | 全量 13 道门禁 + `build:desktop-electron` + `test:e2e` |

---

## 6. 部署、升级、迁移及恢复方案

1. **全新部署（Windows x64 离线）**：运行 `Tzs-Setup-0.2.0-x64.exe` 安装至 `$LOCALAPPDATA\Programs\Tzs`，全部运行依赖（Electron 44.7、Node Host `primary-runtime/index.mjs`、`koffi` win32-x64 addon、`web-dist`、`presets/`）100% 自包含离线运行。
2. **从 `0.1.0` 升级至 `0.2.0`**：
   - 先通过托盘/UI 优雅退出 `0.1.0`（确保释放 `orchestrator.lock.lock` 与 SQLite WAL checkpoint）；
   - 安装 `0.2.0`；首启对旧 profile 幂等初始化 `.plugin-manager/operations.json` (`schemaVersion: 1, revision: 1`)，保留既有会话（Session v4）、`orchestrator.sqlite`（Schema v11 不变）、`ame.sqlite`、`agent-runs.sqlite` 及用户 `cordis.patch.yml` 覆盖。
3. **异常恢复与数据库回滚（`docs/runbooks/ROLLBACK.md`）**：
   - **数据库备份/回滚**：停 Host 后用 `scripts/db-backup.ts` 备份；回滚走 `scripts/db-rollback.ts`（支持 `clean` / `reconcile` 双模式），**严禁把本机 `D:\DeepSeek_Harness_tools\backup/` 当回滚源**。
   - **Profile 安装卡死 (`recovery_required`)**：读取 `.plugin-manager/operations.json` 中报错记录的 `snapshotRef` 与 `error.safeDetail`，确认无残留 `pnpm` 进程后按备份 `manifest.json` 核对并手工还原文件，随后清除对应 `Residual` 标记。
   - **降级回退至 `0.1.0`**：停止 `0.2.0` Host，确认无在途 `installing`/`applying` 操作后启动旧版；若目标写入了未来版本格式（`schemaVersion > 1` 或更高 SQLite schema），旧版按 `D-3` / `db-newer` 自动拒写保护现场。

---

## 7. 开发过程质量控制机制（12 条红线 + 缺陷闭环）

所有参与施工的 AI Coding Agent 与开发人员必须无条件遵守：
1. 严格按 `TZS-SPEC-19 v1.4` 原需求与验收口径执行，不得擅改条文。
2. 严格按 `S17.1 → S17.2 → … → S22.3` 顺序推进，**严禁跳切片**。
3. 上一切片交付标准未 100% 满足前，**严禁开启下一切片**。
4. 禁止降低验收阈值、禁止把未运行或 `skip` 的测试计为通过。
5. 禁止删除或放宽既有失败测试（如 `PRE-03` 必须修代码或更新对齐过期的 mock 契约，不得删测试）。
6. 禁止用纯内存 Mock 替代规格要求的真实集成验证（如真 Host、`robocopy` 真实固定插件工件、真子进程 E2E、真 Electron 实机）。
7. 禁止用占位逻辑冒充正式实现（严禁保留 `events.length * N` 假压缩或假 `applied` 状态）。
8. 每个测试必须同时覆盖正常流、边界值（0/空/超限/代理对/跨午夜）与异常回滚流。
9. 禁止破坏 `S13–S16` 已验收能力与 `Orchestrator Schema v11`。
10. 禁止忽略任何编译警告、Oxlint error/warning、未捕获异常或泄露日志。
11. 禁止未先做根因调查就大规模重写既有模块（遵守 `ponytail` 最小改动原则）。
12. **缺陷闭环**：遇任何失败 → 停步保存完整报错日志与退出码 → 追溯根因 → 在当前或所属早先切片修复 → 重跑本切片及受影响回归 → 发现原规格缺陷先在 `SPEC-GAP` 登记评估，不绕过问题赶进度。

---

## 8. 最终项目验收流程与交付签收单

只有下表全部 **6 项总闸门** 均取得实测可复核证据并落盘 `docs/acceptance/` 后，项目方可通过终验发布 `0.2.0`：

| 闸门序号 | 验收项 | 核验依据 | 通过判定（一票否决） |
|---|---|---|---|
| **GATE-1** | `S17–S21` 全量小切片出口 | 本手册卷四–卷六共 18 个小切片交付标准 | 18/18 全部 `通过`，无任何 `skip` 或未验证项 |
| **GATE-2** | 功能验收 `M1–M10` & 黄金样例 `A–J` + `D/F/G/H` | `TZS-SPEC-19 §12.0–12.1` | 全部真实通过，M1 同时覆盖本地登记（S16）与管理安装（S17） |
| **GATE-3** | 双平台 13 道 CI 门禁 | `TZS-SPEC-19 §12.2, §12.6` | Ubuntu & Windows 在 `pnpm@11.28.5` 下 13/13 全绿，单平台耗时均 `≤ 12 min` |
| **GATE-4** | `0.2.0` 离线安装器与产物指纹 | `S22.2` | `Tzs-Setup-0.2.0-x64.exe` 与 `SHA256SUMS.txt` 一致且源码冻结追溯无误 |
| **GATE-5** | 干净 Windows x64 SSD 8 步实机 + 升级/回退 | `TZS-SPEC-19 §12.3` | 8/8 步含真实账号 OAuth 与托盘/杀进程恢复全过 |
| **GATE-6** | 5 项硬指标 & R15 零污染签收 | `TZS-SPEC-19 §12.4–12.5, R15` | 装入 ≥9/10、首屏 ≤6 MB、冷启 ≤4 s (×3)、压缩 ≥30%、门禁 ≤12 min；`D:\DeepSeek_Harness*` 前后 mtime 与清单零变化 |
