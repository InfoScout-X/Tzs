# Tzs 生态整合、上下文与 ponytail 工程规格说明书

| 字段 | 值 |
|---|---|
| 文档编号 | TZS-SPEC-19 |
| 版本 | v1.4 |
| 修订日期 | 2026-12-01 |
| 状态 | 施工规格。S13–S16 有验收记录，S16 于 2026-12-01 通过，后续按 §13 |
| 规范与归档 | v1.4 在 v1.3 基础上增补 R15 及其决策行，其余条款不变。[v1.2 归档](19-dsh-ecosystem-integration-and-ponytail-spec.v1.2.ARCHIVE.md) 与 [18 号归档](18-dsh-ecosystem-migration-spec.ARCHIVE.md) 供追溯 |
| 上游基线 | DSH `0.2.2-rc.5`。Cordis `4.0.0-rc.12`（vendor 内已加固至 V31） |
| 目标版本 | Tzs `0.2.x`，S22 产物为 `Tzs-Setup-0.2.0-x64.exe`。本文 M1–M10 是功能验收编号 |

---

## 0. 阅读顺序与施工基线

实现者需要理解 Cordis Fiber、Host/Client 的不同作用域、Profile 层叠、Typert 描述符、Session v4 和编排域单写。先读 §0–§4 获取目标和边界，再按 §5–§11 校验合同，最后按 §12–§13 执行。开发时使用配套 [工程化实施手册](26-engineering-implementation-handbook.md)，本文件决定行为和验收，手册提供实施方法。实现细节按源码符号和实际运行入口定位。

v1.3 重写施工基线和接口、决策、异常、验收及小切片出口的对应关系。S13–S15 的历史证据仍可核验。当前进度与缺口见 §0.1。历史审计的覆盖口径差异见 §12.7，收敛前以本版保留的原验收条件判定。v1.2 归档 SHA-256 为 `ACC0DE1867050111C9C25F5CE6B44072A504FF78DED28D44775BCC8B97F11D03`。

v1.4 只增补 R15：本机 DSH 安装目录与工作根是只读环境，施工需要其中的插件、工件或配置时复制到隔离目录再用，禁止移动、重命名、删除或原地改写。该条同时落在 §7 决策表第 13 行、§12.1 M8 与 26 手册的单切片协议，其余条款与 v1.3 一致。

| 修订位置 | 修订依据及用途 |
|---|---|
| R15、§7 决策第 13 行、§12.1 M8、§12.0.1（v1.4） | 本机 DSH 目录只读；需要工件时复制到隔离目录再用，禁止移动或原地改写 |
| §3、§5.9、§6.6–6.7 | 按当前发布清单、DTO、路由与运行入口固定数据归属、调用形状、权限和错误 |
| R13/R14、§8.6、§9.2 | 对照实测差距与已有边界，明确模型冲突和客户端服务键，补充提交、断线、回报及恢复的决策 |
| §12.1/12.7、§13.1 | 收敛 M1/M9/M10 的取证口径，逐项映射 34 个施工任务。原发布命令、实机步骤、硬指标和黄金样例沿用 |
| §4.2、§12.0.2 与附录 D | T8 统一使用实际要求的测试路径和测试收集入口 |

| 领域术语 | 代码命名 | 含义 | 示例 |
|---|---|---|---|
| 运行配置 | `Profile` / `loadProfile` | 包选择与补丁叠加的安装域 | 默认 profile |
| Bundle | `BundleRow` / `dsh.bundle.patch` | 带可组合入口行的包 | `tzs-base` |
| 安装操作 | `installId` / `PluginInstaller` | 一次可追踪的包管理动作 | 同一重试键复用原操作 |
| 宿主插件实例 | `Fiber` / `ExternalPluginState` | 可挂载、等待和释放的一次实例 | `client_mounting` |
| 客户端槽位 | `SlotMap` / `renderSlot` | 组件与插件之间的渲染契约 | `conversation.input.right` |
| 客户端引导图 | `WebBootEntry` / `__TZS_BOOT__` | 客户端模块、依赖和资源版本的入口 | 一批 combo URL |
| 远程调用 | `TypertRegistry` / `remote` | 共享描述符、传输和方法权限 | `remote.settings` |
| 双模式会话归属 | `ownerKind` | 区分聊天、路由器及执行会话 | `direct` / `superagent-router` / `superagent-worker` |
| 上下文装配 | `buildContextForModel` / `SelectionLedger` | 预算、选择、模型请求与记账 | 记录选入哪些候选 |
| 持久记忆 | `AmeMemoryStore` | 按作用域检索和整理持久记忆 | 中文关键词召回 |
| 记忆作用域 | `scope` / `selectForContext` | 检索前由宿主依据当前会话和已授权工作区确定的可见范围 | 同一关键词可在两个工作区命中，模型只收到当前调用有权读取的条目 |
| 工具结果裁剪与外置 | `ToolResultPruner` / `spill-policy` / `SpillRef` | 前者裁剪会话活动面并追溯原节点，后者在已有支持的路径保存完整结果并返回短预览和引用 | 裁剪按 Unicode 代码点计数，外置预览按现有 token 预算计量 |
| 压缩检查点 | `compact-checkpoint` | 重放后仍生效的上下文替换记录 | 下一轮用摘要替换早期对话 |
| 插件装载代次 | `generation` | 一次新式客户端挂载的运行身份，与当前实例的成功或失败回报绑定 | 停用再启用，旧代次不能激活新实例 |
| 配置修订 | `revision` / `If-Match` / `ETag` | Profile 选择与写入的并发比较值 | 当前为 8，携带 `"7"` 的新写请求返回 409 |
| 剩余副作用 | `Residual` | 操作失败后暂时无法收敛的文件或运行态，带已知证据和待恢复阶段 | 回滚无法归位时保留快照并暂停同目标写入 |

### 0.1 已核实的当前基线

| 切片及入口 | 已有实现与证据 | 当前判定或下游责任 |
|---|---|---|
| S13 槽位与表单 | 定版上游扫描、逐名 inventory、T7/T11、平台种子及别名有验收记录。原口径为 121 个声明、98 个去重注册、115 个字面量槽位、132 处调用含 1 处动态，另有 4 处链式调用和 17 个 factory 键 | 基线可继承。真实设置与插件槽位已在 S16 验证 |
| S14 客户端引导 | 74 个业务包和 3 个基础装配包已在实际打包图逐项对账。现 `apps/web/src/main.tsx` 带图走 `bootClient → mountClient`，无图有旧 AppShell 入口 | 基线可继承。完整外部实例与真实 UI 已在 S16 验证 |
| S15 宿主 RPC | `plugin-host.ts` 与 `session-rpc.ts` 已接基础设置、会话/工作区、上传、历史和订阅。归档 65 个测试文件、1377 例通过，另有 2 个既有条件跳过，Electron 冒烟 9 例 | 基线可继承。该记录对应 S15 工件，已由 S16 的当前产物证据另行覆盖 |
| S16 真实客户端组合 | 2026-12-01 在当前 Electron 产物上复验通过。角标 `WB CN · 1,299` 与模型选择器同排可见，usage `signed-in`、`creditsTotal 1299.33000027`、`showCreditsInMainUi` 真；同一客户端七键 `allPresent` 真且七项读取全成功；固定 WorkBuddy 双 API 合并得 `contestedCount 30`（workbuddy 11 + workbuddy-global 19），`origin`/`contested` 可归因；迟到登记 2581 ms 到 active | 已通过。记录见 `docs/acceptance/tzs-spec-19-s16-review-v1.4.txt`，S17 前置门槛满足。§12.7 给出证据边界 |
| S17 包执行与恢复 | `PluginManager` 已有 pnpm、快照、`selectBundle`、`bundleRows` 和 reload。桌面现有 `PluginInstaller({ resolver })` 仍需接统一执行器 | 补版本化日志、Tzs 清单选择兼容、审批消费、三条 bundle API 和恢复。S16 已通过，可开始 S17 |
| S18 模型、会话与上下文 | 实际 Worker 为 `ReactLoopWorkerAdapter`。现有 ContextForge、AME、压缩和设置包有源码。插件 Host 与管理面已接共享 LlmService | 两模式真实预算、scope、命令、checkpoint 与账本需从实际出站与持久链复核和补线 |
| S19–S22 产品治理与交付 | 现有七个 mod、`profiles/cordis.yml` 的 echo 基线、12 道 CI 门禁与 0.1.0 产物 | ponytail、`check:reuse`、默认内置 bundle 和 0.2.0 干净机/双平台发布均为后续工作 |

详细证据见 [逐片台账](../docs/acceptance/tzs-spec-19-slices.txt) 和 [S16 专项矩阵](../docs/acceptance/tzs-spec-19-s16-matrix.txt)。矩阵记录的局部结论与本版严格出口按 §12.7 对照。

G1 的发布承诺按固定 DSH 基线、已声明服务和允许的包类型执行。M1 与 Windows 第 3、4 步验证代表插件，T7、T10、T11、T12 验证合同。对矩阵以外的外部包不得据此宣告兼容。内置能力统一走 bundle，ponytail 保持 `off/full` 默认 `full`，发布阈值沿用 §12.4。

---

## 1. 目标

让 Tzs 在无需预装 DSH 的 Windows 桌面上运行完整插件生命周期，让两种工作模式使用真实上下文，并把复用与编码规范落实到交付流程。

| 编号 | 目标 | 可判定标准 |
|---|---|---|
| G1 | **生态完整**：第三方 DSH 插件在 Tzs 上宿主侧与客户端同时激活 | 支持范围内的插件装入后满足声明的服务依赖并在实际槽位渲染，范围与样本见 §0.1 和 §12 |
| G2 | **一切皆插件**：包括 Tzs 自带能力 | `profiles/cordis.yml` 可只用 `dsh.bundle.patch` 拼出完整桌面端。内置插件可被 `disabled: true` 关掉且不影响启动 |
| G3 | **优先复用**：先核查可复用能力并选 F1–F5，无合适复用时按 F6 说明依据 | `pnpm run check:reuse` 退出码 0。每个适用的新文件带 `复用形态: F1–F6` 证据行与可解引用的行号。F6 必须带 Q1–Q4 四问理由 |
| G4 | **上下文真实生效**：Direct Chat 与 SuperAgent 双链路都走完整 CF 流水线 | `/compact` 后 `finalTokens < initialTokens` 且 `SelectionLedger` 有新增行。两条链路都能在 `/health` 看到 calibrator 采样数 |
| G5 | **写码规范内建**：LLM 产出默认是最小可工作实现，按 ponytail 规则为非平凡逻辑提供验证 | 新会话默认注入 ponytail 规则。`shortcut:` 台账可从 UI 读出 |
| G6 | **独立**：不依赖 DSH 安装、不依赖本机盘符 | `check:identity` 0 命中。全仓无 `D:\` 硬编码（测试除外，且测试须可用环境变量覆盖） |

## 2. 范围

### 2.1 纳入

| 编号 | 内容 |
|---|---|
| N1 | 包层：`pnpm add` 子进程、`RESTORED_FILES` 快照、spec-host 连通性预检、依赖差判定（`ambiguous-install` / `not-bundle` / `incompatible-version`） |
| N2 | 层叠层：`selectBundle` / `bundleRows` 写入路径。`GET/POST/DELETE /api/v1/plugins/bundles` |
| N3 | 运行层：§6.3 生成的声明、注册名与渲染调用清单的契约补齐 + `window.__TZS_BOOT__` 引导队列 |
| N4 | 客户端：按 `web-app` bundle 补 **74 个客户端包**（65 个 `dsh-client-*` + 9 个声明 `dsh.client` 的非 client 命名包，含 `ui-cordis`），并将 `apps/web/src/views/**` 自写视图替换为 bundle 组件 |
| N5 | 宿主侧 RPC 底座：`api-gateway`、`api-remotes`、`api-remote-access`、`api-session-controller`、`api-settings-controller`、`typert/{generator,loader,protocol,registry}` |
| N6 | `@tzs/settings` 落地为 runtime 服务（DesktopPluginHost 挂载 + `availableServices` 声明） |
| N7 | Direct Chat 接 CF 流水线。`/compact` 接 `BasicCompactionEngine` + `CommandCompact`。`ToolResultPruner` / `ImageOffload` 按策略挂载 |
| N8 | ponytail 移植为 `mods/tzs-ponytail`（两档）+ `presets/skills/ponytail` 文本 |
| N9 | 「复用优先」硬门禁：`scripts/check-reuse-evidence.ts`（F1–F6 形态判定 + 来源行可解引用 + Q2 逆流规则）+ CI 第 13 步 + `TZS.md` 规范段落 |
| N10 | 独立性清理：`dsh-` 字面量、硬编码盘符、`~/.dsh` 探测路径、本机 DSH 目录兜底（`D:\DeepSeek_Harness*`，按 R15 只读且需用时复制） |

### 2.2 排除（明确不做）

| 排除项 | 理由 |
|---|---|
| `packages/client` 中不在 `web-app` bundle 的 11 包（`ui-plugin-market`、`ui-directory-picker-*`、`script-realm*` 等） | boss 选定口径 2 = 官方启动清单。`ui-slots`/`ui-primitives`/`ui-dockkit`/`store`/`web`/`config` 作为内核件仍保留（Tzs 已有或另议） |
| `packages/extensions` 其余 2 包（`cordis-host-runner`、`tool-cordis`，18,388 行） | 只迁 `ui-cordis`（`web-app` bundle 引用）与 `cordis-client-runner`（**在 `web-app` bundle 内且声明 `dsh.client`，见附录 A.2**）。其余是 Cordis 自举工具，V2 再议 |
| `packages/experimental`（66 包 / 299,359 行） | 实验域，不进产品 |
| `packages/ssh`、`computer-use`、`workflow`、`sdk`、`acp`、`connector`、`document`、`feedback` | 与双模式桌面定位无关。`00-specification-v3 §2.2` 已列排除 |
| `packages/account`、`deepseek-*` 云端专有生态 | 已剥离。compat 仅留降级 shim |
| 向量检索 / Embedding | AME 只用 FTS5 trigram，符合既有决策。`sqlite-vec` 素材继续不用 |
| SIG 云端 DO steward、SIG `WorkerManager` | 与既有架构冲突（`14-final-feasibility-report` 七条不建议） |
| ponytail 的 `lite` / `ultra` 档位 | boss 决定：只留 `off`/`full` |
| ponytail 的 15 个宿主适配目录、`commands/*.toml`、`benchmarks/`、`assets/`、`hooks/ponytail-runtime.js` | Tzs 单宿主。档位只两档。无 statusline 生态 |
| `ui-settings-plugins` | 本地 DSH 基线未提供此包。按 §10 E9 核对 WorkBuddy 的依赖声明与运行语义 |
| 20–25 号参考的独立功能建议 | 新 MCP 模式和资源候选协议、结构化输出修复钩子、模型优化评估框架、编排引擎或触发器替换、外部反馈及遥测后端、记忆历史新 API 与检索融合、通用工具调度与新外置格式另行立项。§15 给出本次纳入的具体条款。 |

## 3. 假设与依赖

### 3.1 环境基线

| 项 | 值 | 来源 |
|---|---|---|
| Node | 24.9+（本机 24.22.3） | `Tzs/package.json` engines |
| pnpm | 11.28.5 | 同上 `packageManager` |
| TypeScript | 6.0.3 | 根 devDependencies |
| 构建 | `scripts/build.ts --serial`（16 GiB RAM 约束） | `00-specification-v3 §3.2` |
| 测试 | `pnpm vitest run --pool=threads --maxWorkers=2` | 同上 |
| Electron | 44.7.0 | `apps/desktop/package.json` |
| 门禁 | 12 步（见 §12.2），本文新增第 13 步 | `.github/workflows/ci.yml` |

### 3.2 上游版本锁定

| 包 | 版本 | 说明 |
|---|---|---|
| `@deepseek-ai/cordis` | 4.0.0-rc.12 | Tzs `vendor/cordis` 已加固到 V31 |
| `@deepseek-ai/schemastery` | 3.18.0 | `vendor/schemastery` |
| DSH 全部 | 0.2.2-rc.5 | `packages/*/*/package.json` 统一 |
| `@earendil-works/pi-ai` | WorkBuddy 的 optional peer | Tzs 核心不安装。5.18.2 固定工件的 Host 入口存在静态导入，清单的 optional 标记不能证明可独立执行。S16 校验工件私有依赖闭包、锁和导出 |

### 3.3 实施依赖与权限边界

| 系统、接口或数据 | 依赖项 | 权限与失败处置 |
|---|---|---|
| Cordis / Profile / Typert | 锁定 §3.2 基线，读取 package.json、补丁、锁文件和生成描述符 | Host 拥有 profile 写锁，客户端和插件调用通过已注册端口 |
| 包管理 / 网络 | pnpm、配置的 registry、Git 来源预检、暂存与恢复所需磁盘 | 经 §6.1 与 R9 审批流程加载，失败按 §8–11 恢复，日志不得包含凭据 |
| Electron / Host | 现有 loopback 握手、Bearer、RBAC、Windows 文件权限 | RPC 按 descriptor 校验角色。凭据只随已绑定 Host 目的地的 HTTP/WS 传输，调用与回报使用同一有效连接。对于不匹配目标，凭据装配阶段拒绝发送 |
| 模型和记忆 | LlmService、模型描述符、Session v4、ContextForge、AME | 复用 ownerKind、工作区与凭据边界，模型不可用如实报告 |
| 定时与恢复 | 120 秒 pnpm 限时、30 秒挂载窗口、Host 启动恢复、现有 Watchdog | 时限用单调时钟。复用现有调度，本版不新增周期性任务 |
| 实机验收 | 干净 Windows x64 SSD 环境、两款插件的固定工件、可用测试账号 | 缺工件、网络或账号标为阻塞，不能用假凭据替代真实验收 |

### 3.4 开工前证据与探测

按切片保存源快照标识、命令、结果和失败样本。无 Git 元数据时用发布版本及相关源清单 SHA-256 标识快照。S13 用同一快照重扫槽位。S14–S15 对账 74 包的入口、inject 闭包、Typert 协议及 combo 资源。S16 固定测试插件工件和缺失 inject 的处理方案。§16 的未验证项需要在首次依赖它的切片固定证据，阻塞时先追源并修复，不把假设写为现状。

源码、类型/JS 发布入口、web dist、Electron Host、安装器各有独立身份。实际运行证据同时记录命令入口、被加载文件与 SHA-256。使用工作区 Host、Chromium 或隔离 renderer 时写清运行边界。跨版本旧快照只用于其可追溯的工件和范围。

---

## 4. 交付物

### 4.1 代码交付

| 编号 | 路径 | 内容 | 预估行 |
|---|---|---|---|
| D1 | `packages/platform/compat/src/bundle-installer.ts` | 包层：`pnpm add` 子进程、日志落 `profiles/<p>/.plugin-manager/logs/operation-*/pnpm.log`、`RESTORED_FILES` 快照、`failedAt:'spec-host'` 预检、before/after 依赖差判定，复用已有 manager | 按差异 |
| D2 | `packages/platform/app-boot/src/profile.ts`（改） | 复用现有 manager 的 `selectBundle`、`bundleRows`，与 app-boot 共享 Tzs profile 读写契约 | +90 |
| D3 | `packages/orchestration/api/src/routes.ts`（改） | `GET/POST/DELETE /api/v1/plugins/bundles`。`PluginManagementPort` 扩三个方法 | +180 |
| D4 | `apps/desktop-host/src/plugin-host.ts`（改） | S15 装基础 SettingsForms 与 RPC，S18 补业务设置、压缩和外部 Host 的服务可见性 | +60 |
| D5 | `apps/desktop-host/src/llm-runtime.ts`（改） | S16 统一插件注册和模型 API 的 LlmService，S18 让双模式使用同一实例 | +40 |
| D6 | `apps/desktop-host/src/direct-chat.ts`、实际 Worker 装配与共享 Agent Loop | 两入口复用 `buildContextForModel` / `compactForOverflow` / `SelectionLedger`。`/compact` 复用 `@tzs/command-compact` 与现有 compaction seam | 按差异 |
| D7 | `packages/client/ui-slots/src/index.ts`（改） | 补齐 `SlotMap` 声明（按 §6.3 的真实快照逐名生成） | +400 |
| D8 | `packages/client/*`、附录 A.2 与桌面启动入口 | 本地 74 包有源码，逐包复用并接装配，补实际缺失项 | 按差异 |
| D9 | `packages/api/{gateway,remotes,remote-access,session-controller,settings-controller}` | 宿主侧 RPC | +13,119（5 包 src 实测。`gateway`/`remote-access` 在 `bundle/base` 而非 `web-app`） |
| D10 | `packages/typert/{generator,loader,registry}` 与 `packages/platform/typert-protocol` | RPC 代码生成与注册 | +20,760（与 Tzs 已有 1,812 行合并去重） |
| D11 | `packages/extensions/ui-cordis` | 客户端 Cordis 面板（附录 A #20） | +2,035 |
| D12 | `mods/tzs-ponytail/**` | ponytail 移植（两档） | +760 |
| D13 | `presets/skills/ponytail/**` | 规则文本 + LICENSE | +60 |
| D14 | `scripts/check-reuse-evidence.ts` | 复用门禁：F1–F6 形态解析、来源行可解引用、F3 位置白名单、Q2 逆流四条规则、F6 四问理由完整性 | +320 |
| D15 | `packages/platform/compat/src/installer.ts`（改） | 审批桩接上 D1，`onInstall` 落真实包层 | +120 |

### 4.2 测试交付

| 编号 | 路径 | 覆盖 |
|---|---|---|
| T1 | `packages/platform/compat/tests/bundle-installer.spec.ts` | 幂等 / 已装 409 / 并发 409 / spec-host 失败 / ambiguous-install / 快照回滚。含 D-1–D-2 重启与失败日志脱敏 |
| T2 | `packages/platform/app-boot/tests/select-bundle.spec.ts` | `selectBundle` 幂等、顺序保持、未知包拒绝 |
| T3 | `packages/orchestration/api/tests/bundles-api.spec.ts` | 三接口状态码矩阵 + `If-Match` 冲突。含 D-3 未来格式拒绝、健康和 trace 检查 |
| T4 | `apps/desktop-host/tests/s13-compaction-wired.spec.ts` | `/compact` 真压缩：token 下降、ledger 增行、checkpoint 落盘。含 G-1 失败保留和失败诊断脱敏 |
| T5 | `apps/desktop-host/tests/s13-cf-direct-chat.spec.ts` | Direct Chat 与桌面实际 Worker 路径的模型出站证据，含 F-1–F-4 与 G-2。覆盖 `buildContextForModel`、`compactForOverflow`、AME 作用域和工具结果边界 |
| T6 | `apps/desktop-host/tests/s13-settings-service.spec.ts` | 插件 `ctx.settings.get(ns)` 可读，`update/mutate` 独立验证写入权限和修订号。`configure()` 生效 |
| T7 | `packages/client/web/tests/s13-slot-contract.spec.ts` | 核对 SlotMap、SlotFactoryMap、普通及链式调用和动态槽位，按 §6.3 逐名对账 |
| T8 | `mods/tzs-ponytail/tests/mode.spec.ts` | `off`/`full` 切换、持久化、不重复注入。含 H-1–H-2 的两组顺序快照和实际模型请求对照 |
| T9 | `scripts/check-reuse-evidence.spec.ts` | 证据行解析（F1–F6 全形态）、来源行不存在→失败、F3 越界→失败、Q2 四条逆流各一例、F6 缺一问→失败、`reuse-exempt` 白名单 |
| T10 | `packages/client/web/tests/s13-external-plugin-ui.spec.ts` | 装入 workbuddy 后 `conversation.input.right` 有 DOM 节点 |

| T11 | `packages/client/web/tests/s13-config-forms.spec.ts` | `configForms.get/describe/whileServed` 三契约。dispose 后 `ctx.get('configForms')` 变 `undefined` |
| T12 | `packages/agent/llm/tests/s13-list-models-merge.spec.ts` | 经 `registerAdapter` 注册的 provider 必须出现在 `listModels(filter)` 结果里（R13 回归） |

### 4.3 文档交付

| 编号 | 内容 |
|---|---|
| DOC1 | `docs/cordis-api/catalog.txt` 重生成（含新增 5 服务） |
| DOC2 | `docs/persistence/format.txt` 重生成（含 bundles 表/字段，若引入） |
| DOC3 | `THIRD_PARTY_NOTICES.md` 重生成（新增 65+ 上游包版权） |
| DOC4 | `feasibility-study/18-dsh-ecosystem-migration-spec.ARCHIVE.md`（改名留档） |

### 4.4 配置、迁移与可观测性

| 类别 | 交付 |
|---|---|
| 配置 | 内置 bundle 清单及补丁、profile 示例、锁文件、生成的 SlotMap＋inventory、平台模块表、两档 ponytail 预设、插件验收样本清单 |
| 迁移与恢复 | profile 操作日志初始化和恢复脚本，旧配置迁移及回滚用例。保持 v11。若实现期发现需要改 SQLite，先提交规格修订后再施工 |
| 接口文档 | 更新 HTTP schema、RPC 描述符和 Cordis API catalog。持久化、第三方声明按实际变更重新生成 |
| 日志 | 复用结构化日志，记录 UTC、traceId、installId、phase、result、durationMs、retryable。记录真实回滚和 Residual。禁止写入 Bearer、模型凭据、原始提示词 |
| 监控 | `/health` 追加 bundle 各状态计数、安装失败与回滚次数、待恢复数、挂载超时数，以及按 direct/worker 划分的上下文请求、校准采样、压缩成功/失败、ledger 行数。缺 service 明示 degraded，指标标签不带用户路径、会话 ID 或凭据 |
| 发布 | 目标 installer、SHA256SUMS、双平台 CI 结果、干净 Windows 实机证据及测量原始记录 |

#### 4.4.1 失败诊断可观测性

安装、恢复与上下文路径复用现有结构化日志及 `/health`。诊断限制也适用于 §4.1 D1 的 `pnpm.log`。S17 随 T1/T3 验安装与恢复事件，S18 随 T4/T5 验压缩与工具结果异常。S22 归档相应证据。记录的事件按适用字段保留 UTC、`traceId`、`installId`、`phase`、`result`、`durationMs`、`retryable`，以及对应的计数。无安装操作的事件使用关联 trace，省略 `installId`。阶段定位使用稳定错误码和 `failedAt`。用于指标的维度限既有枚举和聚合标签。

| 条件 | 行为 | 结果 |
|---|---|---|
| 第三方错误、子进程输出或嵌套异常携带请求与配置 | 在发出结构化诊断前提取已声明的安全字段，复用脱敏器处理允许附带的诊断文本。检查错误消息、嵌套 `cause`、进程输出和对象值。未能安全投影的内容省略 | 凭同一 trace 定位阶段和结果。结构化事件、持久运维日志及 `/health` 不含 Bearer、模型凭据、原始提示词、工具全文或配置正文。用户按既有 HTTP 错误契约接收可操作提示 |
| 仅用于归档的测试证据 | 在测试进程内检查合成请求、响应和日志，归档用例名、trace、阶段、计数、覆盖结果与退出码 | 归档可复测，日志与测试报告都不需要生产请求正文。现有会话数据和受权限保护的外置结果沿用其存储契约 |

---

## 5. 数据契约

### 5.1 三层装入（沿用 DSH 语义，Tzs 补写入）

```
包层      dsh.bundle.patch  →  node_modules/<pkg>/cordis.patch.yml   【已有组件，S17 接入】
层叠层    dsh.profile.bundles → profiles/<name>/package.json 的 bundles 数组  【读取与组件写入均存在，S17 统一写入口】
运行层    dsh.client.inject →  window.__TZS_BOOT__ 引导队列          【现有简版，S14–S16 接完整引导图】
```

### 5.2 层叠顺序（唯一顺序，不得变更）

```
bundle patches (按 bundles 数组顺序)
  → profile patch  (profiles/<name>/cordis.patch.yml)
  → home patch     ($TZS_HOME/cordis.patch.yml)
  → overlays       (--patch 传入)
  → telemetry patch
```

Tzs 实现位置：`app-boot/src/profile.ts:348 loadProfileDirectory()` 与 `:420 composeEntries()`。**已与 DSH `dsh-app-boot/src/profile-context.ts:74-85 readProfilePatches()` 对齐**，不需要改。

### 5.3 清单解析优先级

| 字段 | 优先 | 回退 |
|---|---|---|
| bundle patch 文件 | `tzs.bundle.patch` | `dsh.bundle.patch` |
| profile bundles 数组 | `tzs.profile.bundles` | `dsh.profile.bundles` |
| 兼容基线 | `engines.tzs` | `engines.dsh` |

`bundlePatchFiles` 接受 `string | string[]`，非此二者抛 `bundle.patch must be a file path or a list of file paths`。

### 5.4 `BundleRow`（`GET /api/v1/plugins/bundles` 响应元素）

| 字段 | 类型 | 说明 |
|---|---|---|
| `id` | `string` | 规范包名，入口行 ID 单独追踪 |
| `name` | `string` | 包名（`name` 或 `@scope/name`） |
| `packageName` | `string` | 同 `name`，显式区分 |
| `version` | `string` | 包版本 |
| `selected` | `boolean` | 是否在 `bundles` 数组里 |
| `active` | `boolean` | `已选、包可解析、无预检错误且必需入口全部实际激活` |
| `source` | `'builtin' \| 'installed'` | 内置 vs 用户装入 |
| `patchPath` | `string \| null` | 解析后的 patch 绝对路径 |
| `rows` | `number` | 该 bundle 贡献的行数 |
| `lastError` | `string \| null` | 最近一次失败原因 |
| `skipped` | `boolean` | 启动时被 `skippedBundles` 记录 |

**硬约束**：`active` 只有在包层真实存在时才能为 `true`。管理执行器未就绪时，`POST`/`DELETE /plugins/bundles` 必须返回 `503`，不得返回 `applied`——否则会造出「bundles 有名、node_modules 无包」的假 active。

### 5.5 插件注册表 settings key

| key | 类型 | 默认 |
|---|---|---|
| `tzs.plugins.bundles` | `string[]` | `['tzs-base']`（内置基础 bundle） |
| `tzs.plugins.enabled` | `Record<string, boolean>` | `{}` |
| `tzs.plugins.local` | `string[]` | `[]` |
| `tzs.plugins.permissions` | `Record<string, string[]>` | `{}` |

### 5.6 ponytail 状态（不落 flag 文件）

| 字段 | 类型 | 位置 |
|---|---|---|
| `tzs.ponytail.level` | `'off' \| 'full'` | 会话级 settings 命名空间 `tzs.session.<id>` |
| `tzs.ponytail.shortcuts` | `string[]` | 项目级 `tzs.project.<root>`，由 `shortcut:` 扫描得来 |

**硬约束**：档位跟 session 走，不跟进程走。SuperAgent worker 不继承主管道档位。

### 5.7 九态枚举（沿用）

`discovered` → `preflight_checking` → `pending_approval` → `host_loading` → `client_mounting` → `active`。旁路 `unloading` / `disabled` / `failed`。

### 5.8 通用字段、ID、保留与迁移

| 字段或数据 | 契约 |
|---|---|
| 时间 | 持久化与 API 用 ISO 8601 UTC 毫秒，例如 `2026-11-29T01:00:00.000Z`。UI 按本机时区显示。超时使用单调时钟，跨日及闰日不重置倒计时 |
| 数值 | Token、计数、字节数、修订号为有限安全整数，计数允许 0，修订号从 1 开始。上下文分母必须大于 0。费用沿用 `estimateCost`，先以 token × 单价累加并按未舍入值判断预算，存储聚合 USD 半入到 6 位，显示半入到 4 位。无单价为 null，已知免费为 0。本版不新增金额字段 |
| 字符与路径 | JSON、YAML、日志采用 UTF-8。展示文本按 Session v4 的 NFC 规则。npm 包名按包名语法校验，标识符严格匹配。路径先解析再检查真实路径位于许可根。拒绝逃逸、绝对 patch 路径和 symlink 越界 |
| 空值 | 缺失可选字段采用本节默认，例如 `version` 省略用 registry 默认版本。显式 null 只允许在声明为 nullable 的字段。空字符串不能代表包名、版本、路径、权限或幂等键。空集合返回 `[]`。计数为 0 表示已测为零 |
| 排序、分页 | GET bundles 最多 64 项，完整返回，不接受分页参数。已选按 profile 的叠加顺序，其余按包名代码点顺序。台账按规范化相对路径、行号和正文排序，默认页 50、最大 200，用现有不透明游标，失效游标返回 400 |
| ID | Bundle ID 使用规范化包名，plugin row ID 保留 patch 定义，两者不得混用。`installId` 与 `traceId` 用服务端 UUID。会话 ID 和 Ticket/Assignment ID 沿用当前生成规则。不得把模型 ID 转成数字或截断 |
| 幂等 | POST/DELETE bundles 接受 `Idempotency-Key`，正则 `^[A-Za-z0-9._:-]{1,128}$`。键作用域为 profile、调用方主体、方法和路径。保存规范化请求摘要、原操作 ID 与响应，同键同请求等原结果或重放，同键不同请求返回 409。无键的等价在途操作复用记录，冲突操作返回 409。客户端对可重试写操作应带键 |
| 权威来源 | profile manifest 的 bundles 数组为选择真源。`tzs.plugins.bundles` 为只读投影，任何设置写入转入 S17 写入口。插件运行态来自实际 Fiber 与当前引导图代次，客户端不直接写磁盘 |
| 保留与迁移 | 创建 profile 局部版本化操作日志，原子写入请求摘要、结果、修订号、恢复阶段和快照引用，不存密钥。待审批及终态幂等结果保留 24 小时，pnpm 日志用现有保留策略，未设置时保留 7 天。未完成或未补偿的快照不可清理。成功完成或确认补偿后立即删除快照。Session、AME、Ledger 沿用现有保留策略。`tzs.ponytail.shortcuts` 只读最近扫描的当前项目快照，最多保留 500 条，以分页返回 |
| 向后兼容 | 不改 Orchestrator SQLite Schema v11。首启为旧 profile 初始化操作日志与 revision=1，保留原文件和选择顺序。settings 迁移复用现有导入。新增文档字段遵循版本化默认值。未知更高格式拒绝写入，提示换用支持该格式的版本。旧 profile 无日志文件时才按首次启动初始化。提供幂等初始化、失败恢复与旧 profile 验证脚本 |

| 文件或记录 | 格式与写入点 |
|---|---|
| profile 操作日志 `<profile>/.plugin-manager/operations.json` | UTF-8 原子替换。根为 `{schemaVersion:1,revision:1,operations:[]}`。每行含 installId、principal、method、target、requestDigest、phase、createdAt、updatedAt。可选 idempotencyKey、approval、terminalResponse、snapshotRef、error。提交或补偿在同一目录锁下写状态，启动先恢复后接收请求 |
| 快照 `<profile>/.plugin-manager/operations/<installId>/` | 受 profile 同一访问控制。存原文件存在标记、SHA-256、相对名及原字节。未完成时保留。路径持久化使用 profile 相对路径 |
| Bundle 查询投影 | 不建 Bundle SQL 表。根据 manifest、实际包清单和当前运行实例计算，操作日志只用于恢复和重放 |

profile 操作日志使用独立的 `schemaVersion`。加载器在迁移、写入和恢复副作用前检查格式，沿用 SQLite store 的先检版本、再执行写入的顺序（`packages/orchestration/store/src/store.ts`）。SQLite 的 `db-newer` 仍属于数据库域。profile 日志不可写时，已就绪的宿主通过现有 `bundle-management-unavailable` 对 bundle 写入口返回 503，并按 §4.4 记录安全的格式归因。错误处置见 §8.1 和样例 D-3。

### 5.9 存储归属、可观测字段与回收

| 实体与主键 | 写入权威和边界 | 生命周期与空值 |
|---|---|---|
| Profile 选择 `profile + packageName` | 由 S17 事务写规范清单，读取按 §5.2 层叠。Bundle 查询与 `tzs.plugins.bundles` 是只读投影 | 包存在但未选或未实际就绪可有记录，`active=false`。缺失的 `patchPath` 与 `lastError` 用 `null`，列表为空用 `[]` |
| 安装操作 `installId`；查重键 `profile + principal + method + path + Idempotency-Key` | Host 生成 UUID，在同一个 profile 锁中校验、变更阶段、提交 revision 或补偿。摘要包含规范化已验证输入与审批决定。日志仅存安全响应或快照引用 | 已完成/待审批 24 小时，pnpm 日志按既有策略且缺省 7 天。非终态或待恢复快照不可清除，终态确认后按 §5.8 回收 |
| 挂载实例 `pluginId + generation` | Host 分配不透明代次，客户端带原值回报。同代相同已接受结果可重放。重挂由 Host 开启新代次，浏览器不能合成或恢复代次 | 新式模块代次为非空字符串；在报告中按原校验最大 128 字符。旧式报告省略代次，`null` 与空串拒绝。已终止代次退出所有运行查询 |
| Session v4 `sessionId + eventSeq`；checkpoint ID | 归属的 Agent/Session 日志持久化事件与投影。压缩日志与满足提交条件的 checkpoint 才能影响下一轮。Ticket/Assignment 仍只经 Engine 写 | 会话过期以原归档协议响应。Session 既有时间、序号、修复及保留规则不变。压缩失败保留最后有效 checkpoint |
| SelectionLedger 与 AME | 出站装配用实际 build ID，checkpoint 补账按 checkpoint ID；AME 由可信宿主 scope 过滤，证据使用原版本/引用结构 | 缺可信 scope 跳过 AME。没有有效 usage 不制造采样。重复恢复只补空缺行，禁止把越权内容或引用留在选入账本 |
| ponytail 会话档位与项目台账 | 会话 settings `tzs.session.<id>` 只写当前会话，项目设置 `tzs.project.<root>` 记录授权范围内最新快照 | 档位缺省 `full`，显式值仅 `full/off`。台账无项返回 `[]`，最多保留 500、分页与排序见 §5.8 |

操作日志的空 profile 最小合法 JSON 如下。非空记录以 §5.8 的字段、§8.5 的状态机和相对路径规则校验。快照丢失时进入可追踪的恢复失败，不能用空文件替代原字节。

```json
{"schemaVersion":1,"revision":1,"operations":[]}
```

## 6. 接口契约

### 6.0 既有 HTTP 接口与变更范围

管理入口在 `packages/orchestration/api/src/routes.ts` 的 `/api/v1` 分发中，以下表中行号为旧快照定位参考。沿用既有同源标记、Bearer、限流与 body 上限；新增/修改的对外合同在 §6.1、§6.1.1、§6.6。未涉及的入口由源码当前 schema、生成物与既有测试约束。

| 方法 | 路径 | 用途 | 分发点 |
|---|---|---|---|
| `POST` | `/triggers` | 建 Trigger（SuperAgent 入口） | `:978` |
| `POST` | `/tasks` | 建 Task | `:981` |
| `GET` | `/tickets` | 列 Ticket | `:985` |
| `GET` | `/tickets/bindings` | 列 Ticket 绑定 | `:986` |
| `GET` | `/tickets/{id}` | Ticket 详情 | `:989` |
| `GET` | `/tickets/{id}/run-log` | 运行日志 | `:992` |
| `POST` | `/tickets/{id}/input` | 追加输入（`If-Match`） | `:995` |
| `POST` | `/tickets/{id}/stop` | 停止 | `:998` |
| `POST` | `/tickets/{id}/decide` | 人工裁决（`If-Match`） | `:1001` |
| `GET/POST/DELETE` | `/workspaces` | 工作区增删列 | `:1005-1008` |
| `GET` | `/workspaces/files` | 工作区文件列表 | `:1009` |
| `GET` | `/workspaces/file` | 读工作区文件 | `:1012` |
| `GET` | `/watchdog/findings` | Watchdog 发现 | `:1016` |
| `POST` | `/watchdog/interventions/{requestId}/decide` | 干预裁决 | `:1019-1026` |
| `GET` | `/memory/search` | AME 检索（`§8.9`） | `:1028` |
| `GET` | `/plugins` | 插件列表（内置 + 外部） | `:1032` |
| `POST` | `/plugins/install` | 装插件（`§8.10`，现为审批桩） | `:1033` |
| `POST` | `/plugins/toggle` | 启停插件 | `:1034` |
| `POST` | `/plugins/register-local` | 登记本地插件目录 | `:1037` |
| `POST` | `/plugins/client-status` | 客户端装载回报 | `:1040` |
| `GET` | `/skills` | 技能列表 | `:1044` |
| `GET` | `/mcp` | MCP 预设目录 | `:1048` |
| `GET/POST` | `/mcp/servers` | MCP 服务器增列 | `:1051-1053` |
| `DELETE` | `/mcp/servers/{name}` | 删 MCP 服务器 | `:1054` |
| `GET/PUT` | `/preferences` | 双模式偏好（`defaultMode`/`lastActiveMode`/`defaultPermissionPreset`/`theme`/`locale`） | `:1059-1061` |
| `GET` | `/llm/providers` | Provider 列表 | `:1065` |
| `GET` | `/llm/models` | 模型列表。已合并独立 provider 的 adapter 目录。同 provider 补缺及 model ID 排序按 R13 验收 | `:1068` |
| `GET` | `/llm/models/{provider}/{modelId}/context-profile` | 模型上下文预算画像 | `:1071-1082` |
| `GET` | `/llm/pools` | 账号池状态 | `:1084` |
| `GET/PUT` | `/llm/defaults` | 默认模型 | `:1087` / `:1108` |
| `GET` | `/llm/workbuddy/oauth/{state}` | 轮询 OAuth | `:1090` |
| `POST` | `/llm/workbuddy/oauth/start` | 起 OAuth | `:1095` |
| `POST` | `/llm/channel-pack/accounts` | 加 channel-pack 账号 | `:1098` |
| `DELETE` | `/llm/channel-pack/accounts/{provider}/{accountId}` | 删账号 | `:1110` 之后 |
| `POST` | `/llm/pools/probe` | 探测账号池 | `:1101` |
| `POST` | `/llm/pools/import` | 导入本机已有账号池 | `:1104` |
| `GET/POST` | `/sessions` | Direct Chat 会话增列 | `:1124-1125` |
| `GET/PATCH/DELETE` | `/sessions/{id}` | 会话读写删 | `:1126-1133` |
| `POST` | `/sessions/{id}/messages` | 发消息（prompt/steer/followup） | `:1135` |
| `POST` | `/sessions/{id}/cancel` | 取消当前 Turn | `:1138` |
| `GET` | `/sessions/{id}/stream` | SSE 事件流 | 见 §6.5 说明 |
| `POST` | `/sessions/{id}/approvals/{approvalId}` | 审批裁决 | `:1141` |
| `POST` | `/sessions/{id}/questions/{questionId}` | 回答问题 | `:1148` |
| `POST` | `/attachments` | 上传附件 | `:1156` |
| `GET/POST/DELETE` | `/terminals` | PTY 增列删 | `:1159-1168` |
| `POST` | `/terminals/{id}/input` | PTY 输入 | `:1162` |
| `POST` | `/terminals/{id}/resize` | PTY 调整 | `:1165` |
| `GET/POST/DELETE` | `/browser/sessions` | Browser 会话 | `:1172-1179` |
| `POST` | `/browser/sessions/{id}/action` | Browser 动作 | `:1175` |
| `GET` | `/lsp/status` | LSP 状态 | `:1182` |
| `GET/POST/DELETE` | `/schedules` | 定时任务 | `:1185-1189` |
| `GET` | `/health` | 健康板 | `:1192` |
| `GET` | `/state` | 全量状态 | `:1195` |
| `*` | 未匹配 | `ApiError('not-found', 'no route for {method} {segments}')` | `:1198` |

验证作用域权限先于资源查找或修改。编排域的 Ticket/Assignment 写入只经 `Engine`，Direct Chat 使用原 Agent/Session owner，安装/卸载使用 profile 写锁。HTTP 路由层只解析、鉴权和封装响应。沿用 `TICKET_READ_PRINCIPALS = ['root_user','admin','watchdog']` 与 `HUMAN_PRINCIPALS = ['root_user','admin']` 的对应入口。

### 6.1 新增 Bundle HTTP 接口

下列路径均以 `/api/v1` 开头，沿用 `X-Tzs-Request: 1`、Bearer、既有限流和 JSON 错误信封。读取角色沿用插件列表 `root_user/admin/watchdog`，写入限 `root_user/admin`。权限不足沿用 401 `unauthorized`。GET 上限为 30 秒。POST/DELETE 的 Host 与调用端使用单独的 180 秒请求上限，pnpm 阶段累计最多 120 秒、客户端首次确认最多 30 秒，余量用于预检与提交。请求先超时不等于操作失败。在锁内完成取消回滚或保存终态后才释放写锁，客户端用原幂等键重查。未连接执行器时写接口返回 503。

| 方法与路径 | 请求 | 成功响应 | 失败与重复 |
|---|---|---|---|
| GET `/plugins/bundles` | 无 query/body | 200 `{items:BundleRow[]}`，响应 `ETag: "<revision>"` | 读取失败 500。空 profile 返回 `{items:[]}` |
| POST `/plugins/bundles` | `{name,version?,patch?,approval?}`。`name` 为裸包名，`version` 为合法版本或 range，`patch` 为包清单已声明的单个相对 patch 路径。省略 patch 使用全部声明路径。可带 `If-Match` 和幂等键 | 200 `{status:"applied"\|"restart-required"\|"overridden",row,restartReason?}`。需人工审批返回 202 `{status:"pending-approval",installId,permissions}`。有匹配的拒绝决定则返回 200 `{status:"cancelled",installId}` | 重放规则见 §5.8。已装的独立请求返回 409。不兼容 422。失败以原操作状态为准 |
| DELETE `/plugins/bundles/{name}` | name 单段 URL 编码，如 `%40example%2Ftzs-tools`，无 body。可带 `If-Match` 和幂等键 | 200 `{status:"removed"}`。移除内置 bundle 仅取消选择且卸载，不删安装器自带的文件 | 不存在或已移除且无匹配旧键则 404。失败时恢复原选择与进程状态，不能把半卸载报为 removed |

`If-Match` 接受带引号的正整数 revision，未给出时在锁内使用最新 revision。带旧 revision 返回 409。成功写响应带当前 ETag。明确发生配置覆盖时为 `overridden`，保持实际运行态，不当作已激活。需要重启时 `restartReason:"no-hmr"`，重启前保留实际版本与状态。POST 的审批决定为 `{installId,decision:"approve"|"reject"}`，由人工界面显式提交，需与原 profile、包名、预检版本、权限集合和未过期记录匹配。审批请求使用新幂等键，原键仍重放审批提示。审批前不得加载包入口。安装产物与预检权限不一致时拒绝并回滚，重新提出请求才能再次审批。该 202 分支补齐既有审批桩的用户交互，既有 `POST /plugins/install` 的响应形状保持原样，内部共用同一安装执行器。

示例请求及响应。授权头里的 token 为占位符。

```http
POST /api/v1/plugins/bundles
Authorization: Bearer <token>
X-Tzs-Request: 1
Content-Type: application/json
If-Match: "7"
Idempotency-Key: install-demo-01
```

```json
{"name":"@example/tzs-tools","version":"1.2.3","patch":"cordis.patch.yml"}
```

```json
{"status":"applied","row":{"id":"@example/tzs-tools","name":"@example/tzs-tools","packageName":"@example/tzs-tools","version":"1.2.3","selected":true,"active":true,"source":"installed","patchPath":"C:/Tzs/profile/node_modules/@example/tzs-tools/cordis.patch.yml","rows":1,"lastError":null,"skipped":false}}
```

```json
{"items":[]}
```

```json
{"status":"removed"}
```

```json
{"status":"pending-approval","installId":"d9221304-8d4e-42f2-9c53-2c39dc1b19ba","permissions":["network"]}
```

```json
{"name":"@example/tzs-tools","version":"1.2.3","approval":{"installId":"d9221304-8d4e-42f2-9c53-2c39dc1b19ba","decision":"approve"}}
```

```json
{"error":{"code":"stale-revision","message":"State has changed; please refresh","traceId":"624abe31-090c-472c-aadd-148ab5dad82d","details":{"field":"If-Match","currentRevision":8}}}
```

### 6.1.1 本次修改的既有边界

| 方法、路径或函数 | 参数 → 成功 | 失败契约、权限和重试 |
|---|---|---|
| POST `/plugins/install` | 沿用 `{spec:string}`，长度 1–500，版本包含在包标识中。原 `{installId,status}` 响应不变，status 为 `pending-approval` 或 `installing`。内部接 S17 共用执行器 | 继续走现有权限及审批，执行器超时和回滚同 §6.1。不可旁路包层 |
| POST `/plugins/client-status` | 保留原路径及 `{id,ok,error?}`，新引导图另带 `generation`。返回既有 PluginSummary | 人工角色，30 秒。旧调用只可作用于旧式模块。新图中的旧代次回报 409，同代同结果幂等，终态迟到成功不恢复失败 |
| GET `/llm/providers`、`/llm/models` | 保持原响应 `{items:[...]}` 与查询。模型继续支持 provider 和 includeHidden。先合并 canonical 与 adapter，再过滤排序 | 既有读权限、30 秒。某适配器取目录失败时保留其最近有效目录并记录降级。从未成功过则该 provider 模型为空，禁止编造 |
| POST `/sessions/{id}/messages` | 保持原消息契约及命令结果形状。`/compact` 真压缩，`/ponytail off\|full` 只写当前会话 | 人工角色并校验会话归属。引擎缺席 503，未产生可提交摘要不报成功，过期会话 404，非法参数 400。命令按 session 写锁排队。传输超时用既有错误信封，相同写重试使用原键。带键时由 session 写锁内的去重记录返回原结果，禁止再次产生 checkpoint 或设置写入 |
| GET `/health`、既有 session 事件流 | 在现有健康结构追加 §4.4 聚合，压缩事件沿用消息流与真实前后 token。SSE 认证与序号不变 | 沿用读权限。断线按既有序号续接，事件不得携带上下文正文或凭据 |

```json
{"id":"external-tools","ok":true,"generation":"bundle-rev-8"}
```

```json
{"delivery":"prompt","text":"/compact"}
```

成功响应为 202，保留 `SendDirectMessageResponse` 结构。

```json
{"accepted":true,"sessionId":"dc-2ba11cdb-a22f-46d8-a082-c158ad804148","delivery":"prompt","turnState":"idle","commandResult":"Session context compacted."}
```

引擎缺席时返回 503。

```json
{"error":{"code":"compaction-unavailable","message":"Context compaction is unavailable","traceId":"624abe31-090c-472c-aadd-148ab5dad82d"}}
```

请求体以既有 Direct Chat 请求 schema 为准。客户端发 slash 命令时走该入口，成功以事件 trace 与新 checkpoint 对账，失败以 §6.5 的统一信封为准。

### 6.2 Cordis、RPC 与执行端口

这些调用沿用原包的导出类型。表列本次调用的语义，函数返回值、RPC 序列化字段以其声明与生成契约为准。仅已注册的角色可调用 RPC。进程内函数受 Cordis 注入与所属会话限制，无独立 HTTP status。设置 RPC 使用既有 Gateway 取消与错误语义。写调用按 revision 去重，读调用可重试一次，写失败先读回状态。

| 方法或服务 | 输入 → 成功 | 失败、重试、权限 |
|---|---|---|
| 安装执行器 `installBundle(spec, options)` | 合法 spec、审批约束和操作 ID → `ChangeResult`。包定位后由 profile 层统一选择 | 仅 Host。复用现有 manager，限时见 §6.1。失败返回阶段、归因、补偿结果 |
| `removeBundle(name)` | 规范名 → 卸载结果 | 仅 Host 锁内。先快照。失败回到原状态或留下恢复记录 |
| `selectBundle(name,enabled)` / `bundleRows(name)` | profile 已解析的规范包名及布尔值 → 原子更新选择／有序入口行 | 写只在 S17 事务持锁，已为目标态无额外写入。未知包或无效 patch 不生成入口 |
| `settings.get(ns)` / `settings.configure({auto})` / `settings.describe(options?)` | 读取命名空间快照／返回按 Fiber 释放的 disposer／返回描述符列表 | `get` 为 Tzs 补充有类型的只读入口，返回 `SettingsDescriptor` 或 `undefined`，复用现有描述符并默认脱敏，未知名返回 undefined。configure 属当前 Fiber，不跨插件作用域 |
| `remote.settings.describe()` / `update(ns,patch,rev)` / `replace(ns,section,rev)` / `mutate(ns,ops,rev)` | 文档及 redacted namespaces／校验后返回新 redacted namespace | 读与写角色分别验证。旧 revision `settings/conflict`，非法路径、权限或 schema 按既有 RPC 错误。禁止裸重试 mutate |
| `configForms.get(ns)` / `describe()` / `whileServed(names,cb)` | 表单访问器／配置描述／可释放的服务监听 | 依赖 `remote.settings`。空数据返回空视图、未服务命名空间不触发监听。释放后无回调。S13 在测试装配验证，S16 用真实 RPC 验证 |
| `clientModules` / `TypertRegistry` / `remoteAccess` / `remote` / `layout` / `pluginNavigation` | 生成 boot graph 和 combo／注册描述符与鉴权／提供布局和导航插槽 | 复用迁入组件。图环或缺服务只阻塞受影响条目，30 秒进入失败。别名不得引入第二 React 或 Cordis 实例 |
| `buildContextForModel(input)` / `compactForOverflow(input)` / `CompactionEngine.compact()` / `SelectionLedger.record(...)` | 模型、作用域内候选、预算与信号 → 可发送消息、验证快照或写账结果 | 两条链路走同一策略，已取消或空快照不提交。单会话锁下用 checkpoint ID 幂等补账。引擎缺席 503。事件在提交后发布 |
| `session.start` / `prompt.context` / `agent.spawn` / `tools.post-execute` | 读取当前档位／按会话注入／按策略显式传递／登记 shortcut | 只对当前操作上下文生效。重复钩子按指令来源去重。关闭或只读场景按 §7 处理，不阻断合法执行 |

RPC JSON 示例中的数组为方法参数，响应字段仍以 RPC schema 为准。无设置数据时 describe 返回 `{"writable":true,"hasDocument":true,"namespaces":[]}`。写调用示例 `["tzs.plugins",{"enabled":{"demo":true}},7]`，旧版本失败 `{"code":"settings/conflict","message":"Settings changed; refresh and retry","details":{"ns":"tzs.plugins","expected":7,"actual":8}}`。

### 6.3 客户端槽位（必须全部可渲染）

**固定扫描输入。** 本地 DSH `0.2.2-rc.5` 的 `packages/client`，排除测试、依赖及产物目录。上游 `packages/bundle/web-app/cordis.patch.yml` SHA-256 为 `E8423C124CA0B2E7C9CF28DAA2A05753233C4F8BF49A0E4DA4364AF75BC8701D`。在 Tzs 根目录执行：

```powershell
node tools/slots/scan-slot-map.mjs --upstream ../deepseek-harness-master/packages --scope ../deepseek-harness-master/packages/client --out packages/client/ui-slots/src/contract
```

该快照有 **121 个声明名、98 个去重注册名、115 个字面量渲染名称、132 处调用**，其中 131 处字面量、1 处动态分派。测试先逐名对齐声明和调用归属，再核对调用次数及动态参数允许值。动态调用的 `seat` 由 `SidebarRight.tsx` 限定为 `sidebar.right.pane.tab` 或 `sidebar.right.pane.tab.title`。S13 交生成清单，S14 对账运行组件归属，S16 检验关键插件实际渲染。另行核对 4 处 `renderSlotChain()`（`shell.quota-notice`、`conversation.chat.user.before`、`conversation.composer`、`sidebar.right.tab.guide`）和 17 个 `SlotFactoryMap` 声明键，不计入 132 和 121。S13 的生成清单与契约用例须分别留证，S14 接入对应渲染器，S16 验证关键链式槽位。更新快照时评审差异，不删减已有入口以匹配计数。下表为优先实机覆盖槽位。

| 槽位 | 宿主包 | 用于 | 优先级 |
|---|---|---|---|
| `sidebar.brand.mark` | `ui-sidebar` | 品牌图标（Tzs 已用） | P0 |
| `sidebar.brand.name` | `ui-sidebar` | 品牌名（Tzs 已用） | P0 |
| `sidebar.panellist` | `ui-sidebar` | 侧栏面板列表 | P0 |
| `conversation.hero.brand.mark` | `ui-chat` | 空会话主视觉（Tzs 已用） | P0 |
| `conversation.input.right` | `ui-conversation` | 输入框右侧（workbuddy 额度） | P0 |
| `conversation.input.model.label` | `ui-model-selection` | 模型名旁非交互标签 | P0 |
| `conversation.composer.dock` | `ui-conversation` | 输入区底部停靠（统计/活动） | P0 |
| `shell.quota-notice` | `ui-chat` | 配额提示链（接管式，非装饰） | P1 |
| `plugins.bundle.config` | `ui-plugin-manager` | **keyed 槽**，`entryKey: pluginId` | P0 |
| `plugins.row.config` | `ui-plugin-manager` | **keyed 槽**，行内配置入口 | P0 |
| `settings.section` | `ui-settings` | 设置分节（Tzs 已渲染） | P0 |
| `settings.onboarding` | `ui-settings` | 首次引导 | P1 |

> `conversation.composer.dock` 与 `conversation.input.right` 在本地上游 `ui-conversation/src/client/contract/slots.ts` 已声明为 list/session，`InputBar.tsx` 有对应调用。生成时同时扫描声明与调用，覆盖两类来源。

### 6.4 PLATFORM_MODULES（`window.__TZS_BOOT__` 冻结表）

必须包含（顺序无关）：

```
react, react/jsx-runtime, react-dom, react-dom/client,
@tzs/cordis, zod, @tanstack/react-virtual,
@tzs/client-store, @tzs/client-ui-slots, @tzs/client-ui-primitives,
@tzs/client-ui-dockkit, @tzs/client-locale, @tzs/client-ui-theme,
@tzs/client-modules, @tzs/client-connection, @tzs/typert-protocol
```

浏览器裸包名解析复用已有生成别名和平台种子。S13 校验表一致性，S14/S16 在真实引导验证运行实例身份一致。

### 6.5 错误码及可重试条件

HTTP 错误统一 `{error:{code,message,traceId,details?}}`。表中英文提示为稳定 API 文案，UI 按现有词条本地化。复用既有错误表，新增码同步补 `ERROR_CODES`、状态映射及客户端词条。阶段归因放 `details.failedAt`，不另造 transport code。成功与错误结果均可通过 trace 对账。

| 错误码 | 触发条件 | HTTP | 用户提示 | 是否重试 |
|---|---|---:|---|---|
| unauthorized | 缺凭据、标记或角色不符 | 401 | Please reconnect the application | 重新鉴权后 |
| invalid-params | 空字段、超限请求、非法路径或 revision | 400 | Invalid request parameters | 修正输入后 |
| not-found / bundle-not-found | 会话或 bundle 不存在 | 404 | Resource not found or archived / Bundle not found | 否 |
| stale-revision | Bundle 的 If-Match 已过期 | 409 | State has changed; please refresh | 重读状态后 |
| conflict | 键冲突、同目标异请求、持锁、已安装，或要求代次却缺失、代次过期、终态异报告 | 409 | Operation conflict; please retry | 原因解除后按入口处理。旧代次与同键异请求不能重试 |
| approval-timeout | 过期审批 | 408 | Tool approval timed out; action denied | 重新发起 |
| compat-preflight-failed | 不兼容、歧义、非 bundle 或注入契约失败 | 422 | Plugin compatibility preflight failed | 修复依赖或换兼容工件后 |
| bundle-patch-missing | 已声明 patch 不存在 | 422 | Bundle patch file is missing | 工件修复后 |
| bundle-install-failed | pnpm 失败、超时或撤销时发现错误 | 422 | Bundle installation failed; check operation log | 补偿完成且外因消除后 |
| plugin-host-load-failed | 宿主入口抛错 | 422 | External plugin failed to load on the host | 修复插件后 |
| rate-limited | 既有限流触发 | 429 | Too many requests; please retry later | 遵循 Retry-After |
| bundle-management-unavailable | 管理执行器未就绪或恢复中 | 503 | Bundle management is unavailable | 恢复后 |
| compaction-unavailable | 引擎未挂载 | 503 | Context compaction is unavailable | 引擎恢复后 |
| provider-unavailable | 压缩调用的模型不可用 | 502 | Model provider is temporarily unavailable | 用原请求键，先检查有无 checkpoint |
| internal | 未预期异常或请求处理超时 | 500 / 504 | Internal error / Request processing timed out | 写操作先查询原键状态 |
| reuse-evidence-missing | 新源文件证据不足 | — | 缺少复用证据，见 §7 R7 | 补证据后重跑 CI |

### 6.6 本次变更与联调的 HTTP 调用详约

路径以 `/api/v1` 开头，沿 §6.0 的鉴权和边界。成功和失败均可以用安全 trace 对账。§6.5 是失败码与用户提示的权威。既有类型的其他字段以公开 DTO 为准。

| 方法与路径 | 请求校验 | 成功及状态 | 失败举例 | 权限、时限及重试 |
|---|---|---|---|---|
| GET `/plugins/bundles` | 无 body、无分页/query | 200 `{items:BundleRow[]}` + `ETag`，顺序按 §5.8 | 非法 query 400，查询失败 500 | 读角色，30 s，读可重试 |
| POST `/plugins/bundles` | §6.1 的 name/version/patch/approval，写头按 §5.8 | 200 应用、需重启、被覆盖或取消，需批准时 202，成功写响应带 ETag | 过期 revision 409，审批失败见 §6.5，恢复中 503 | 人工角色，180 s，pnpm 120 s、挂载 30 s。响应不确定用同键重放，审批决定用新键 |
| DELETE `/plugins/bundles/{name}` | 单段 URL 编码规范名，无 body | 200 `{status:"removed"}` + ETag | 目标不存在 404，旧 revision 409，补偿未完成 503 | 人工角色，180 s，与 POST 共用锁和幂等。内置只取消选择 |
| GET `/plugins` | 无 body | 200 `{items:PluginSummaryView[]}` | 鉴权或角色不足 401 | 读角色，30 s，重连后重读 |
| POST `/plugins/register-local` | `{path}` 为有效本地插件目录，先解析实际条目 | 201 `PluginSummaryView`，有未就绪客户端时为 `client_mounting` | 空路径 400，Host 入口失败 422 | 人工角色，30 s。S16 使用此入口。响应不确定先 GET 核对 |
| POST `/plugins/toggle` | `{id,enabled}` | 200 `PluginSummaryView`，状态取实际生命周期 | 无效参数 400，未知插件 404 | 人工角色，30 s，断线先读实际状态 |
| POST `/plugins/client-status` | `{id,ok,error?,generation?}`，error 为安全提示，代次见 §5.9 | 200 `PluginSummaryView`，同代同结果重放原结果 | 格式错误 400，旧代或要求代次却缺失、终态异报告 409 `conflict` | 人工角色，30 s，只重试同一已发报告，代次过期即终止 |
| POST `/plugins/install` | `{spec:string}`，长度 1–500。版本包含在 spec 内，审批走原通道 | 202 `{installId,status}`，status 取 `pending-approval` 或 `installing`，接 S17 同一执行器 | 格式 400，不兼容或包层失败 422，已配置的执行器处于恢复门控时 503 | 既有人工权限与 §6.1 时限，旧请求继续兼容 |
| GET `/llm/providers` | 无 body | 200 `{items:LlmProviderSummary[]}`，每项 id/displayName/routes | 未授权 401 | 读角色，30 s。provider 与可用路由取真实服务 |
| GET `/llm/models?provider=…&includeHidden=true` | provider 可选，includeHidden 只有字面 true 打开 | 200 `{items:ModelDescriptor[]}`，R13 的去重、过滤和确定性排序 | 鉴权失败 401。某适配器目录失败用最近有效缓存，首次失败缺该来源并留诊断 | 读角色，30 s，读可重试 |
| POST `/sessions/{id}/messages` | 既有 body，`/compact` 无参数，`/ponytail off/full` 用会话状态 | 202 原消息回包，见 §6.1.1。无历史仅返回原空结果 | 会话和权限沿既有错误，缺引擎 503，模型不可用 502 | 人工角色与实际 session 归属，既有时限。带键同请求在会话锁内查重，不确定先查历史 |
| GET `/health`、GET `/sessions/{id}/stream` | 健康沿原读请求，SSE 用原认证、游标 | 200，健康增 §4.4 聚合，SSE 原事件系列 | 未认证 401，操作错误按原接口或事件 | 既有读权限。SSE 断线按原序号续接，无需重发写 |

以下为独立 JSON 样例。调用顺序、阶段、时限仍按上表。GET 读空列表和模型响应都允许 `{"items":[]}`。

```http
GET /api/v1/plugins/bundles
X-Tzs-Request: 1
Authorization: Bearer <token>
```

```json
{"name":"@example/tzs-tools","version":"1.2.3","patch":"cordis.patch.yml"}
```

```json
{"status":"removed"}
```

```json
{"path":"C:/Example/fixture"}
```

```json
{"id":"example-plugin","name":"example-plugin","version":"1.2.3","description":"Example","kind":"external","enabled":true,"hasClientUi":true,"state":"client_mounting","generation":"generation-8"}
```

```json
{"id":"example-plugin","ok":true,"generation":"generation-8"}
```

启用请求及旧安装请求分别如下。启用返回上面的 `PluginSummaryView`，以实际生命周期决定 state。

```json
{"id":"example-plugin","enabled":true}
```

```json
{"spec":"@example/tzs-tools@1.2.3"}
```

```json
{"installId":"123e4567-e89b-42d3-a456-426614174000","status":"pending-approval"}
```

```json
{"error":{"code":"conflict","message":"Client plugin mount report has a stale or missing generation","traceId":"624abe31-090c-472c-aadd-148ab5dad82d","details":{"pluginId":"example-plugin"}}}
```

```json
{"items":[{"id":"workbuddy","displayName":"WorkBuddy","routes":["workbuddy"]}]}
```

成功激活回包为同一个 `PluginSummaryView` 且 `state:"active"`。安装、审批、写响应 ETag、卸载和命令的完整样例另见 §6.1、§6.1.1。

### 6.7 RPC 与执行端口的权限、取消和数据形状

Typert 生成的 Host/client 描述符是序列化权威。Gateway 统一处理角色、资源 scope、取消和缺服务。HTTP 认证失败按 401。已通过传输前置的 unary 调用可以在 HTTP 200 中返回 `result.ok:false`。流式方法按原序号与取消合同。进程内函数无独立 HTTP 状态。

| 方法或入口 | 入参与成功 | 授权、失败、取消与重试 |
|---|---|---|
| `session/prompt` | `SessionPromptRequest` 的 sessionId、requestId、mode、content、可选 clientTimeZone，返回 `{accepted:true}` | Agent inbox 先持久化再回执。非法内容、作用域、时区及附件按生成错误处理。用原 requestId 重试同请求 |
| `session/updateQueue` | `{sessionId,itemId,action}`，action 按 `QueueAction`，成功 `{accepted:true}` | 当前 owner 只能修改待处理项。已处理或不在 scope 返回原错误，失败先读队列 |
| `session/fork` | sessionId、可选 atSeq、allowMigration，成功返回新的 `{sessionId}` | atSeq 含切点，省略取最近完整轮次。复用权限、迁移、持久恢复和失败补偿。响应不确定查询真实会话 |
| `session/events/page/state/projections/follow` | 各描述符的会话地址、游标、基线、增量。冷读不激活会话 | 读权限按会话地址和子会话作用域。断线从原有效游标续读 |
| `fileUploads/upload`、`fileReferences/list`、`skills/list` | 上传用 Agent scope 与 `{data,name?}`，返回 `{receiptId,file}`。文件引用以 Agent 和 query 查询。技能用 sessionId 获取元数据 | 回执只在对应 Agent 消费。文件引用遵循工作区权限，技能冷读且不返回正文 |
| `settings/describe`、`settings/update`、`settings/replace`、`settings/mutate` | 前者返回 writable/hasDocument/namespaces。写调用参数为 ns、patch/section/ops 和 expectedRevision，返回脱敏 namespace 及新 revision | 区分读写权限。旧 revision `settings/conflict`，缺服务 `gateway/service-unavailable`，取消由描述符传递。修改失败先读当前 revision |
| `settings.get/configure/describe`、`configForms.get/describe/whileServed` | 真实服务、镜像、回调与 disposer，§6.2 和包导出决定形状 | 命名空间和服务按 Fiber 生命周期，可见性归属原作用域。缺项按原空结果，释放后无监听或回调 |
| `installBundle/removeBundle`、`selectBundle/bundleRows` | 已验证输入与 profile 操作上下文，查实际状态或返回变更/补偿结果 | 仅 Host，写在 §8.1 的锁和阶段内。只读调用可以重新查询，写按操作记录查重 |
| `buildContextForModel/compactForOverflow`、`compactNow/compact`、`SelectionLedger.record` | 输入与结果复用 `context-forge/src/model-compat.ts` 和现有 compaction seam。人类命令经 `@tzs/command-compact` | 两模式同预算。锁内恢复、提交 checkpoint 与补账后发布。没有引擎或摘要无效使用原失败和恢复要求 |
| `session.start/prompt.context/agent.spawn/tools.post-execute` | 已有生产 hook 的会话/工具 payload。R6、附录 D 定义输入、输出和隔离 | 会话和项目范围获授权后生效，传递档位仅适用规定情形。退出时撤销注册 |

同一类未展开的 RPC 由其描述符和 S15 回归保证相同合同。示例中的 request 与 result 字段对应实际 endpoint。

```json
{"type":"client-request","rpcId":"fork-example","method":"session/fork","payload":{"args":{"request":{"sessionId":"dc-source","atSeq":7,"allowMigration":false}}}}
```

```json
{"result":{"ok":true,"value":{"sessionId":"dc-child"}}}
```

```json
{"result":{"ok":false,"error":{"code":"settings/conflict","message":"Settings changed; refresh and retry","details":{"ns":"tzs.plugins","expected":7,"actual":8}}}}
```

---

## 7. 业务规则

按下表的优先级从上到下匹配。拒绝或要求审批的规则优先于任何允许规则。包层、层叠层、运行层分别记录状态，只有三层全部成立才显示已激活。同域多个规则可叠加时合并限制，取更严格的上限。

| 优先级 | 条件 | 决策与顺序 | 规则 |
|---:|---|---|---|
| 1 | 鉴权失败、非法路径、超限、错误会话归属 | 先拒绝，无副作用。已归档会话按既有 API 返回 404 | R2、R9、R12 |
| 2 | 幂等键冲突、revision 已变、目录被写锁占用 | 同键同请求优先重放原结果。其余冲突按 §5.8 和 §6.5 处理 | R3、§11 |
| 3 | 安装预检结果无效，或需要审批且未审批 | 不加载任何入口。缺审批进入 pending，拒绝或过期收敛。安装后再次校验身份及权限 | R9 |
| 4 | 包清单同时有 Tzs 和 DSH 字段 | Tzs 优先。有字段但格式非法则报错，只有缺字段才回退。patch 与 bundle 上限见 §9 | R1、R10 |
| 5 | 多个补丁写同一入口 | 按 §5.2 后叠加覆盖前值。显式 disabled 优先于启用默认。版本更新缺 HMR 时保留实际运行版本直到重启 | R1 |
| 6 | 客户端依赖尚未就绪 | 先准备 platform seed、图及服务，等待依赖后挂载。未知裸包名只走兼容别名表。缺服务满 30 秒失败 | R10、R11、R14 |
| 7 | 多来源为同一 (provider,modelId) 提供描述符 | canonical 完整描述符优先，adapter 补缺。之后按 provider、hidden 过滤。响应按 provider、model ID 稳定排序 | R13 |
| 8 | 真实模型请求 | 先定能力画像，再按实际窗口、协议开销和输出预留计算输入预算。只选当前作用域候选，确定性排序去重，记账后发送 | R2、R4 |
| 9 | 自动溢出，或用户显式压缩 | 自动按现有阈值，手动进入同一压缩引擎。候选快照校验后才提交。引擎缺席、无真实降幅或摘要失败不得报成功 | R5 |
| 10 | 会话档位与子代理规则重叠 | 显式 off 优先，缺省 full。当前会话注入一次。只读子代理和 SuperAgent worker 不继承控制会话。可写子代理仅通过显式挂钩接收其档位 | R6 |
| 11 | 统计、配额与显示舍入 | 先用整数 token 和实际字节判断，再计算比例。分母 0 时不作除法、记录无可压缩输入。金额按 §5.8，仅存储或显示时舍入 | R4、R5 |
| 12 | 新增源文件或跨域复用 | 先找等价契约及生命周期，再选 F1–F6。身份、权限和依赖方向约束优先，豁免仅限附录 E | R7、R8、R12 |
| 13 | 引用本机 DSH 安装目录或工具根 | 只读探测按配置或环境变量定位。需要落入工作区、测试夹具或打包输入的，先复制到隔离目录再用。移动、重命名、删除、覆盖本机 DSH 配置一律拒绝，拒绝发生在业务查找或副作用前 | R15 |

### R1 一切皆插件（含内置）

内置能力必须可表达为 bundle。`profiles/cordis.yml` 的空态是 `@tzs/echo` 单行（现状），完整桌面端由 `tzs-base` bundle 的 `cordis.patch.yml` 拼出。内置插件的 `source` 为 `'builtin'`，默认为 `selected: true`，可被 `disabled: true` 关闭且不影响启动。

### R2 双模式状态域不互写

`direct-chat` 与 `superagent` 各自写自己的 session 域。`defaultMode`/`lastActiveMode` 只记录偏好，不迁移数据。

### R3 单写者纪律

所有 Ticket/Assignment 域写入必须经 `Engine`（`packages/orchestration/core/src/engine.ts`）。API 层只解析、鉴权、渲染。插件不得绕开。

### R4 上下文必须真实预算

两条链路都必须走 `planModelContextBudget` → 候选排序 → 截断 → 记账。Direct Chat 用 `buildContextForModel`，SuperAgent 从桌面实际选择的 `ReactLoopWorkerAdapter` 进入共享 Agent Loop。

| 次序 | 条件 | 决策 | 可观测结果 |
|---:|---|---|---|
| 1 | 正要装配真实模型请求 | 在 provider/model 确定后，用模型能力、协议开销和输出预留计算输入预算。排序、去重与取舍沿用 ContextForge | 两条入口使用同一决策入口，请求大小与选入结果可用 T5 对账 |
| 2 | 本轮可召回 AME | 从可信会话和已授权工作区派生现有 `scope`，先过滤后检索。整句、关键词回退均使用同一授权范围。仅合并该次调用已授权的共享项目或私有范围 | 默认召回上限保持 §9 的 1024 token，并受剩余输入预算约束。历史记录来自其他会话时仍可按同一授权范围召回。无可信作用域时跳过本轮 AME，继续其余上下文装配 |
| 3 | AME 有多个合格候选 | 沿用已具备的去重、状态和版本规则，排除归档项，冲突项保留 `CONFLICTED` 标记。需要证据的候选写入按现有 `EvidenceRefSchema` 校验 | 选入条目及版本可核对。证据引用在原有授权范围内可解引用。异域内容或引用不得出现在模型请求或选入账本 |
| 4 | 模型调用结束并返回有效用量 | 按既有 `observeAssistantUsage` 更新校准统计，以实际请求对账 | T5 可观察采样变化。无有效用量不得构造校准样本 |

### R5 压缩必须真压缩

`/compact` 通过现有 `@tzs/command-compact` 注册，沿 `ctx.compaction.compactNow` 调度到实际 `CompactionEngine.compact()`。有合格摘要时写入 `compact-checkpoint`，无可压缩历史时保留既有空操作结果。禁止用 `events.length * 常数` 编造 token 数。若引擎未挂载，返回 `503 compaction-unavailable`，不得返回成功文案。

| 条件 | 决策 | 可观测结果 |
|---|---|---|
| 工具结果在当前工具已有的内联上限内 | 保留原文本字节和内容块顺序，沿用既有模型请求装配 | 不额外裁剪、规范化或创建外置文件 |
| 工具结果超过当前工具的内联上限，且该路径已有外置支持 | 复用既有 `spill-policy` 或工具自己的外置入口及 `spill-local`。用当前执行会话绑定所有权，保留短预览、已省略量和可读取引用 | 下一轮模型请求可见预览和引用，授权会话通过现有读取链路能取回完整合成结果。其他作用域遵循原路径权限 |
| 历史工具结果触发会话压缩裁剪 | 复用 `ToolResultPruner` 的 Unicode 代码点阈值、头尾和省略标记，保留可由原会话审计链追溯的替代关系 | 下一轮可见裁剪后的文本和标记。原事件仍可追溯。只有已经成功外置的结果才断言外置文件引用 |
| 外置失败或没有后端 | 沿用该路径已有的内联回退或不可用提示，诊断按 §4.4.1 处理。后续模型请求继续受 R4 的整体预算约束 | 无伪造 locator。无额外权限扩张，也不因外置失败覆盖有效 checkpoint |

工具结果外置按各路径现有规则计量，测试从生效配置取得边界。`ToolResultPruner` 的字符上限和模型预算的 token 上限分别断言。

### R6 档位跟会话

ponytail 档位存 session 级 settings。新会话继承全局默认（`full`），但可被用户显式改为 `off`。Subagent 不继承，除非 `agent.spawn` 钩子显式传递。

| 条件 | 装配行为 | 可观测结果 |
|---|---|---|
| 显式 `off` 或当前会话为 `full` | 沿用 `SystemPrompt` 的段落与动态上下文排序。会话设为 `off` 时不加 ponytail 规则段，`full` 时加一段，遵循 §9 大小上限 | 同一装配输入下，按整段移除 ponytail 后比较，其他段落内容与相对顺序一致。动态工作路径、进程端点仍通过既有动态上下文路径 |
| 同一会话重复生成、重启或并行装配其他会话 | 每轮从该会话 settings 读取档位，沿用既有钩子和作用域 | 当前会话档位持久化。另一个会话及未显式传递可写档位的子代理遵守原来的默认和隔离规则 |
| 段落或动态上下文顺序表发生变化 | T8 中记录 `SECTION_ORDERS` 与 `CONTEXT_ORDERS` 的具名顺序快照。通过现有 `getSectionOrder()`、`getContextOrder()` 取值，再核对真实渲染顺序 | 测试报告可定位变动的键与顺序。变更应明确复核缓存和装配影响 |

### R7 复用优先（硬规范）

**「复用」不等于「import」。** 复用有六种形态，成本与耦合度不同，选错形态比不复用更贵。任何新增源文件在创建前，先走本节的**合适性四问**，再选形态，最后在文件头写证据行：

```
复用形态: F2 | 来源: packages/context/context-forge:src/budget.ts:112
复用形态: F4 | 来源: DSH 0.2.2-rc.5 @01b3962 packages/client/ui-conversation:src/skeleton/InputBar.tsx:540
复用形态: F5 | 来源: SA 原型 src/core/stage.ts:9-21（仅取分类表，代码全新）
复用形态: F6 | 四问全否：<Q1 理由> / <Q2 理由> / <Q3 理由> / <Q4 理由>
```

六种形态（按「耦合成本」由低到高，不是按优先级）：

| 形态 | 做法 | 何时用它 | 代价 |
|---|---|---|---|
| **F1 直接依赖** | 在 `package.json` 加 `dependencies` 后 import | 上游是独立包、契约稳定、你愿意跟它的版本 | 承担上游 break change 与整棵依赖树 |
| **F2 工作区依赖** | `workspace:*` import 本仓已有包 | 本仓内已有同义实现，且**依赖方向不逆流** | 跨域耦合。契约变更要同步改调用方 |
| **F3 别名挂载** | 运行时把上游 specifier 指到本仓实现（`registerHooks`） | **仅兼容层**：让未改动的外部插件与本仓共享单例 | 别名表会腐烂。解析失败难排查 |
| **F4 抄写适配** | 复制函数体，去掉不需要的依赖，注明来源+版本+commit | 契约不同构、或上游依赖太重、或只用一个函数 | 上游修 bug 你不会自动得到。需定「是否回跟」 |
| **F5 规格重写** | 只借鉴结论/表/算法/状态机，代码全新 | 上游语义与你冲突（如单写者纪律 vs 内存态），或上游是闭源蓝图 | 工作量最大。可能写出不如上游的实现 |
| **F6 自造** | 全新实现 | 四问全否 | 全责自担 |

**禁止的四种「假复用」**：

1. **名字像就 import**：`@tzs/typert-protocol`（1,812 行）与 DSH `typert/protocol`（2,956 行）同名不同符号集，直接替换会把 DSH 的 boot 依赖带进来。判据是导出签名与边界行为，不是包名。
2. **为复用而逆流**：`packages/util/*` 不得 import `packages/agent/*`，`packages/agent/*` 不得 import `apps/*`。逆流复用会让底层无法独立测试。
3. **把别名当移植**：177 条 `DSH_TO_TZS_PACKAGE_ALIASES` 是**兼容层**（F3），不是「已经移植好了」。它只保证外部插件能跑，不保证 Tzs 内部有该能力。
4. **抄组件带依赖**：抄 DSH 的 `.tsx` 会连带它的 hooks、store、slot 上下文。抄之前必须列出该组件的 import 闭包，闭包里有一半是 Tzs 没有的，就只能 F5。

**合适性四问**（缺一即降级到下一形态，四问全过才可用 F1/F2）：

| # | 问题 | 判否即降级 |
|---|---|---|
| Q1 | **语义同构吗？** 签名、边界行为（空值/超限/并发）、错误语义三者都要同，不是「差不多」 | 降到 F4（只取实现，不要契约） |
| Q2 | **依赖方向合法吗？** 不逆流、不跨层、不引入本层不该知道的域 | 降到 F4 或 F5 |
| Q3 | **实例必须唯一吗？** Cordis / React / zod / schemastery / typert-protocol 这类**必须单例**的，只能 F1/F2/F3。纯函数/纯类型可 F4 | 唯一实例需求优先于其他一切 |
| Q4 | **演化要跟随吗？** 上游活跃且你会跟着升 → F1。上游停滞或你要分叉 → F4 并标注「不回跟」 | 决定是否留 `sync-upstream` 注释 |

**Q3 是本仓已有的硬约束实例**：`pnpm-workspace.yaml` 的 `overrides` 已把 `@tzs/cosmokit`、`@tzs/schemastery` 强制 link 到 `vendor/`，注释原文「a second copy of cordis would create a second module singleton」。同一条约束适用于 `@tzs/cordis`、`zod`、`react`、`@tzs/typert-protocol`——这些包**只允许 F1/F2/F3，永不 F4**。

**Q4 的落地格式**（F4 必写，否则一年后没人知道该不该跟）：

```ts
// 复用形态: F4 | 来源: ponytail v5.3.3 @<commit> skills/ponytail/SKILL.md
// sync-upstream: no | 上游已停滞（最后提交 2026-10），本仓为其唯一维护者
```

**形态选择决策表**（按「要什么」直接查，比背 F1–F6 快）：

| 你要的东西 | 形态 | 本仓实例 |
|---|---|---|
| 一个必须与外部插件共享单例的服务/运行时 | F1 或 F3 | `@tzs/cordis`（vendor 内置 + `overrides` 强制单例）、177 条 `DSH_TO_TZS_PACKAGE_ALIASES` |
| 本仓别处已有的纯逻辑（预算、排序、校验、状态机转移表） | F2 | `planModelContextBudget`、`rankCandidates`、`machines.ts` 的八张状态机表 |
| 一个纯函数（无 Cordis、无 React、无 I/O） | F4 | ponytail 的 `filterSkillBodyForMode` 一行正则表、DSH 的 `MAX_COMBO_URL_BYTES` 分批算法 |
| 一整块 UI 组件树 | F5 | DSH `ui-conversation` 的 `InputBar` 只取槽位渲染点（`:540`/`:598`）与锚点语义，组件重写 |
| 一个闭源产品的行为契约（只有文档/类型声明） | F5 | CC 的 `mods/types/claude-code.d.ts`（21,695 行类型）→ Tzs 七个 mods |
| 上游语义与本仓硬纪律冲突（内存态 vs 单写者事务） | F5 | SA `core/engine.ts` 271 行 → Tzs `engine.ts` 2,468 行 SQLite 单写者 |
| 上游停滞、你将成为唯一维护者 | F4 + `sync-upstream: no` | ponytail 规则文本、EGM 的 5 个 standard |

**「必须优先复用」的正确含义**：不是「必须 import」，而是**必须证明你查过且判断过**。查过但判定不合适（附四问理由）是合格的复用决策。查都没查就自造是不合格的。门禁检查的是**证据行是否存在且可解析**，不是「有没有 import」。

### R8 门禁不可绕过

`check:reuse` 与 `check:identity` 同级。`SKIP_REUSE=1` 只允许在 `feasibility-study/` 与 `tools/` 下生效（与 identity gate 的 `SKIP_TOP` 一致）。

### R9 插件权限

`manifest.permissions` 存在且 `requiresInstallApproval` 为真时，必须走 `pending_approval`。`approved !== true` 时不得加载宿主入口。

### R10 别名层单向

`DSH_TO_TZS_PACKAGE_ALIASES` 只做 `@deepseek-ai/* → @tzs/*`。禁止反向。目的是让未改动的外部插件共享同一 Cordis Context 单例。

### R11 客户端槽位开放

槽位名是开放字符串，任何包可 `register`。类型声明（`SlotMap`）只做 IDE 补全，不做运行时校验。

### R12 独立性：不绑盘符

除测试外，源码不得出现 `D:\`、`C:\` 绝对路径。需要外部工具目录时用环境变量（`TZS_LSP_TOOLS_DIR`、`TZS_ELECTRON_PATH`、`TZS_MAKENSIS_PATH`）+ 默认值 `undefined`。

Windows 打包脚本当前使用 `TZS_ELECTRON_DIST` 和 `TZS_MAKENSIS` 并回退到硬编码路径。S20.3 先确认调用方，沿 R12 接配置。若保留旧变量，在打包入口优先读取规范配置，再读取旧变量，均缺失时在打包预检报可操作的配置错误。NSIS 输入指向 `makensis.exe`，Electron 打包输入须解析至含运行时文件的分发目录。

### R13 LLM 能力表必须合并两个注册表

插件注册、管理 API 与 S18 两个出站入口使用同一运行时 `LlmService`。同步过滤调用沿既有 `listModels(filter)` 签名，通过异步预热取得外部适配器的有效目录。按外部来源和所属注册管理缓存、重复注册、卸载、替换和迟到结果，保留原模型路由语义。当前 `warmAdapterModels` 在同名 canonical provider 存在时提前返回，`mergeModelCatalog` 只比较 provider。两处均须用 §7 决策及 T12 修正。

| 条件 | 按顺序执行 | 输出 |
|---|---|---|
| 只有 canonical 或只有 adapter 提供该模型 | 以 `(provider,modelId)` 加入已验证描述符 | 两类可见来源均能独立贡献模型 |
| 同 provider 有互补模型或同 modelId | 对同一键优先完整 canonical。外部来源填仅该来源包含的键，同名 provider 的存在不能跳过预热 | 同一键至多一项，外部独有模型仍出现 |
| 一次刷新失败、代次已撤销或被替换 | 当前来源刷新失败保留最近有效目录。首次失败缺该来源。撤销/替换后拒绝旧结果并释放其条目 | 失败有降级诊断，未验证能力不进入目录 |
| 投影到 filtered list 或 HTTP | 完成合并后应用 provider 与 hidden。按 provider、modelId 做确定性排序 | 同一输入和同一目录状态重复读取顺序一致 |

### R14 客户端须挂载 configForms

`configForms` 是客户端设置镜像与表单服务，由 `@tzs/client-ui-settings` 提供，其真实 Host 读写经过 settings RPC。必须提供 `get/describe/whileServed/developerTools.enabled`，并在释放后撤回监听。其他六项实际客户端服务为 `layout`、`pluginNavigation`、`clientModules`、`remote`、`typert`、`remoteAccess`。M10 在有权限且已装入指定插件的同一客户端 ctx 按原键查询。既有 `modules` 可以兼容保留，与对外发布的 `clientModules` 共享同一实例。缺服务按 E6 处理。

### R15 本机 DSH 目录只读，需用则复制

本机 DSH 安装目录 `D:\DeepSeek_Harness` 与本机 DSH 工作根 `D:\DeepSeek_Harness_tools` 是操作者环境，不是本仓库的输入、缓存或工作区。开发、测试、打包、探针和一次性脚本一律不得移动、重命名、删除、覆盖或原地改写这两个目录下的任何文件，包括 `plugins/`、`backup/`、`backups/`、`state/`、`baselines/`、`logs/`、`ledger.jsonl` 及其同级内容。

需要把其中的插件、工件、快照或配置用于施工时，先复制到隔离目录（`.tmp-qa/`、临时目录或规格许可的 fixture 目录），在副本上操作，并在证据行注明来源路径与副本路径。只读探测允许，但必须来自显式配置或环境变量，不得作为默认兜底路径写入产品代码。`apps/desktop-host/src/llm-runtime.ts` 的 `importExistingPools` 对 `D:\DeepSeek_Harness_tools` 的兜底扫描是既有例外：只读账号 JSON 导入账号池，不写回来源目录；S20.3 按 R12 与 R15 收敛为显式配置来源，默认不扫。

`grep -r 'DeepSeek_Harness' packages apps scripts` 的命中只允许出现在测试 fixture、一次性探针和 `feasibility-study/` 文档中；产品源码命中即为违规。副本用完即清理，不在两个 DSH 目录内留下任何新文件，也不把它们当作构建输出、缓存或 `.tmp-qa/` 的落点。

### 7.1 执行决策及优先级

| 先后 | 条件 | 决策 | 验证 |
|---:|---|---|---|
| 1 | 权限、来源、owner、body 或路径非法 | 按 R2/R9 和 §6.5 拒绝，拒绝发生在业务查找或副作用前 | T3、S15 权限及 F-2/F-3 |
| 2 | 新请求有原操作、修订号或未收敛状态 | 同键同摘要先重放，异摘要/目标冲突按 409。新写再看 ETag。无法恢复的一项按 §8.1 停写 | D-1～D-3 |
| 3 | 选择来源多层重叠 | Tzs 字段优先，格式错拒绝。后叠加覆盖前项，显式禁用优先。所需入口均真实激活才显示 `active` | T2/T3、M1/M2 |
| 4 | 到达模型出站点 | 确定 provider/model 后算输入上限。对已授权候选排序取舍，AME 上限取 1024 与剩余预算较小值。没有有效 usage 不采样 | F-1/F-2、T5 |
| 5 | 到达压缩、外置或提示装配 | R5 将短输出字节、历史裁剪、外置 token 分开计量。R6 将 `full/off` 只应用于当前会话，保留具名段落与动态上下文顺序 | F-3/F-4、G-1/G-2、H-1/H-2 |
| 6 | 统计、去重与输出 | 拒绝非法/溢出计数，比较用未舍入值，金额只在存储/展示按 §5.8 舍入。空或零分母不计算比例 | 样例 J 与 §12.4 |

## 8. 流程与状态

### 8.1 安装、卸载和失败补偿

1. 鉴权，校验请求并解析固定包版本。重复键先重放。预检 Git/registry、兼容范围、路径和权限。需要批准时只登记操作及预检摘要。
2. 获取 profile 写锁后重新读 revision、检查审批绑定和目标。不允许等待用户批准时持锁。持久记录原文件是否存在、原内容、运行代次和阶段，再启动 pnpm。子进程退出并收集结果后才恢复文件或继续。
3. 只允许一个明确的目标包。检查实际清单版本、入口和权限。调用同一 `selectBundle` 路径并装载。提交时原子记录 profile revision 与操作结果，只有运行态确证时返回 applied。无 HMR 用 restart-required。
4. 卸载时先快照，在锁内取消选择并释放已激活入口，再移除外部依赖。内置包仅取消选择并释放入口。失败按原文件与原代次恢复。恢复不完整则记 Residual，拒绝该目标后续写入，待启动 reconcile 成功后清除。
5. 缺失快照文件用“原先不存在”记录。回滚删除本操作新建的对应文件。若 package store 或客户端模块残留，记录并验证回滚后无法解析/激活该残留入口。发生崩溃时以操作阶段和实际磁盘状态补偿，不猜测提交成功。

| 启动条件 | 恢复顺序 | 副作用和结果 |
|---|---|---|
| 日志格式受支持，阶段未终结 | 取得 profile 写锁，校验阶段、当前磁盘状态和快照，按 §8.5 补偿或继续验证。补偿完成才接受该目标的新写入 | 原文件和已激活代次按原契约恢复，恢复过程复用原 `installId`。同键重试等待恢复后重放终态，无第二次 pnpm |
| 日志已有可核实的终态，且仍在 §5.8 重放期内 | 读取终态结果，按同键和请求摘要核对。无新恢复副作用 | 同键同请求返回原终态与 `installId`。同键异请求按 409 处理。无重复 pnpm 或 revision 增量 |
| 记录不支持的更高 `schemaVersion`，或当前格式含非法阶段 | 在执行该记录前停止管理写入，按 §5.8/§6.5 返回既有不可用错误并记录格式或阶段归因 | 保留日志及快照。无自动降级、覆盖、猜测恢复或 pnpm 副作用。用支持该格式的构建或已核实的恢复流程处理后再重试 |

### 8.2 客户端引导

先提交平台种子与 `WebBootEntry` 引导图，再按声明依赖排序，用现有 client-modules combo 把资源拆到每批最多 3072 UTF-8 字节的 URL。服务齐后挂载 Fiber，使用原 `POST /api/v1/plugins/client-status` 路径报告同代次结果。对被禁用、失效、重复或旧代次回报不得重新激活。客户端卸载释放 Fiber、监听、样式、模块引用。单一插件失败不卸载无关成功插件。

### 8.3 上下文与 ponytail

每次模型请求使用共享 Agent Loop 装配侧，做预算、候选选择、真实请求和用量校准。压缩持会话锁。先验证摘要及关键约束，再写唯一 checkpoint、按其 ID 幂等补账，均完成后才广播成功。进程在两次落盘之间退出时，重放先恢复缺失账本，不重复追加 checkpoint。历史审计记录保留，后续模型输入使用 checkpoint。

`session.start` 读取档位。`prompt.context` 每次生成只注入一份。`agent.spawn` 按 R6 处理。`tools.post-execute` 收集 `shortcut:` 并对缺测试追加提醒。呈现层展示跳过、未验证和实际风险，未取得信息时用明确的空态。

### 8.4 插件状态机

```mermaid
stateDiagram-v2
  [*] --> discovered
  discovered --> preflight_checking: 开始预检
  preflight_checking --> pending_approval: 需审批
  preflight_checking --> host_loading: 预检通过且无需审批
  preflight_checking --> failed: 预检失败
  pending_approval --> host_loading: 匹配审批通过
  pending_approval --> disabled: 被拒绝或取消
  pending_approval --> failed: 审批过期
  host_loading --> client_mounting: 宿主就绪且有客户端
  host_loading --> active: 宿主就绪且无需客户端
  host_loading --> failed: 宿主加载失败
  client_mounting --> active: 当前代次客户端真正就绪
  client_mounting --> failed: 加载失败或 30 秒未就绪
  client_mounting --> unloading: 禁用或卸载
  active --> unloading: 禁用或卸载
  active --> failed: 宿主崩溃或当前实例失效
  unloading --> disabled: 清理成功
  unloading --> failed: 清理失败
  disabled --> preflight_checking: 显式重新启用
  failed --> preflight_checking: 已补偿后显式重试
```

| 当前状态 → 目标 | 触发与前置条件 | 原子副作用 |
|---|---|---|
| discovered → preflight_checking | 有效请求 | 建操作记录、绑定安全主体与目标 |
| preflight_checking → pending_approval / host_loading / failed | 按 §7 权限和兼容决策 | 记录权限摘要、拒绝原因或开始加载 |
| pending_approval → host_loading / disabled / failed | 同操作的合法决定，或过期 | 一次性消费决定。拒绝和过期不执行包入口 |
| host_loading → client_mounting / active / failed | 宿主 Fiber 已挂载，按实际入口需求 | 记代次与已加载行。失败释放已挂载部分 |
| client_mounting → active / failed / unloading | 真实依赖与 UI 就绪、超过 30 秒、显式停用 | 成功发布当前代次。失败释放 Fiber 并回退。停用取消在途加载 |
| active → failed / unloading | 当前入口故障或显式停用 | 停止投递，记录诊断并进入清理 |
| unloading → disabled / failed | 资源释放和包层动作结束 | 更新快照、状态与 Residual |
| disabled / failed → preflight_checking | 人工请求，旧操作已清理 | 新代次，保留原审计记录 |
| 任意非法迁移 | 非法审批、旧代次、异请求重复 | 无状态写入，返回 409。完全相同的同代终态回报返回原状态 |

安装操作内部阶段 `preflight → awaiting-approval? → installing → applying → committed`。中途中断走 `compensating → rolled-back`，补偿失败走 `recovery-required` 并暂停同目标写入。压缩阶段 `idle → planning → summarizing → validating → committing → idle`，任何失败回到 idle、保留上一个有效 checkpoint。开始提交后取消只影响等待方，不能在半提交状态释放锁。

### 8.5 补偿与压缩状态机

```mermaid
stateDiagram-v2
  [*] --> preflight
  preflight --> awaiting_approval: 需批准
  awaiting_approval --> installing: 当前审批通过且拿到锁
  awaiting_approval --> cancelled: 拒绝或过期
  preflight --> installing: 无需批准且拿到锁
  preflight --> rejected: 校验失败
  installing --> applying: 包层校验通过
  applying --> committed: 权威配置及结果已提交
  installing --> compensating: 子进程失败或取消
  applying --> compensating: 挂载失败
  compensating --> rolled_back: 恢复已验证
  compensating --> recovery_required: 恢复异常
  recovery_required --> compensating: 启动重试补偿
```

```mermaid
stateDiagram-v2
  [*] --> idle
  idle --> planning: 获得会话写锁
  planning --> summarizing: 预算有效且有可压缩内容
  summarizing --> validating: 得到候选快照
  validating --> committing: 校验通过
  committing --> idle: checkpoint 和账本确认后广播
  planning --> idle: 输入为空或预算非法
  summarizing --> idle: 调用失败或已取消
  validating --> idle: 快照非法
  committing --> recovering: 写入中断且有待补账 checkpoint
  recovering --> idle: 幂等补账后解锁
```

### 8.6 提交、等待与取消的顺序

以下用操作记录中的连字符枚举值。图中带下划线的字形只是 Mermaid 的节点名。

| 当前态或条件 | 允许的推进 | 写入、回报及非法处理 |
|---|---|---|
| `awaiting-approval` 且决定合法 | 锁外等待，收到决定后进入锁内校验 | 拒绝/超期按原合同结束。匹配成功只消费一次，未知或已消费批准不能触发包副作用 |
| `installing`/ `applying` 时进程中断 | 持久记录后来者可核实的阶段。子进程清理后补偿或核对是否已提交 | 客户端失联不表示终态失败。服务恢复后按原键重放或恢复。非法版本/阶段不得执行副作用 |
| `client_mounting` 收当前代次报告或超过 30 s | 当前真实就绪 → active。失败或超时 → failed | 释放受影响 Fiber、路由、监听、样式和模块引用。旧代回报不改变其他条目 |
| 压缩还在计划或总结 | 可取消本轮并返回明确结果 | 原 checkpoint 保留，并发 prompt 沿原队列 |
| checkpoint 已持久化但 ledger 缺项 | 恢复态先查同 checkpoint，再幂等补账 | 保留原审计事件。发布成功前要求 ledger 与 checkpoint 对得上，避免重复写入 |

## 9. 边界

| # | 边界 | 值 |
|---|---|---|
| 1 | 单插件包体积 | ≤ 50 MiB |
| 2 | bundle patch 文件数 | ≤ 8 |
| 3 | bundles 数组长度 | ≤ 64 |
| 4 | 单个 `client.js` | ≤ 8 MiB |
| 5 | combo 批量 | URL ≤ 3 KB / 批 |
| 6 | 客户端模块总数 | ≤ 200 |
| 7 | 槽位条目数（单槽） | ≤ 100 |
| 8 | Direct Chat 步数 | 默认 100 |
| 9 | SuperAgent 步数 | 默认 48 |
| 10 | Direct Chat 并发 Turn | ≤ 4 |
| 11 | SuperAgent maxWorkersGlobal | 3 |
| 12 | Subagent 并发 / 深度 | ≤ 4 / 2 |
| 13 | 工作区 PTY | ≤ 4 |
| 14 | LSP 实例 | 按 `(workspace, language)` 复用 |
| 15 | 附件单文件 / 单消息 | 50 MiB / 10 个 |
| 16 | API JSON body | ≤ 1 MiB |
| 17 | 分页 | ≤ 200 |
| 18 | AME 召回预算 | 1024 token |
| 19 | ponytail 规则注入 | ≤ 4 KB / 次 |
| 20 | `shortcut:` 台账 | ≤ 500 条，超出分页 |

### 9.1 关键输入边界

| 条件 | 行为 | 结果 |
|---|---|---|
| 空 profile、空设置、无模型目录 | 返回显式空集合和当前健康状态 | 200，客户端显示对应空态 |
| 空包名、空锁键或重复 query | 在获取写锁前校验 | 400，无写入 |
| JSON/body、patch、模块、combo 跨上限 | 落地前检查字节及个数，拒绝超限。单 combo 资源过长明确报错 | 不产生部分激活 |
| 0 token、缺单价、负数、溢出或除零 | 0 为合法已测计数，缺单价保留 null。无可压缩输入直接停。非法计数在转换前拒绝 | 无 NaN/Infinity 或虚假统计 |
| 本机时区变化、跨午夜或闰日 | 以 UTC 记账、以单调时钟算超时。显式 UTC 边界做保留清理 | 无重复或提前超时 |
| 未授权、不同 ownerKind 读写 | 在查找或修改项目数据前拒绝 | 401 或既有会话隔离错误。无越域数据 |

### 9.2 可组合的边界场景

| 条件 | 行为 | 结果 |
|---|---|---|
| 新式客户端缺代次但插件已在 loading | 校验原报告及真实状态 | 409，无状态写入。兼容的旧式报告仅作用旧式模块 |
| 锁持有者仍在写或子进程未退出 | 让同键原请求等现有操作或读取终态，冲突按 §5.8 | 无第二个对同一状态的副作用。字节恢复发生在进程退出后 |
| 当前 workspace 或作用域权限在查询期间失效 | 续用既有取消/权限所有者中止，避免从窥视结果获得新权限 | 无未授权候选或工具结果进模型，合法的其他请求可以继续 |
| 部分包层成功但客户端、权限或 revision 核验失败 | 根据原快照补偿，保留失败阶段和安全 trace | 不产生虚假 active 或成功计数，失败补偿转需恢复 |
| 声明尺寸或校验允许，但实际 URL、文件路径或载体发生变化 | 使用实际字节、真实路径和有效连接对照 | 违反边界时拒绝目标，其他合法条目按其生命周期处理 |

## 10. 异常

| # | 场景 | 处理 |
|---|---|---|
| E1 | `pnpm add` 超时（120 s） | 回滚快照，`failedAt='pnpm-timeout'`，`attemptedPnpm:true` |
| E2 | git 源不可达 | 预检阶段失败，不改 profile 与 package store，`failedAt='spec-host'` |
| E3 | 包存在但按 §5.3 未声明 bundle | 不写 bundles，返回 `not-bundle`。已声明但格式无效时按 §5.3 预检拒绝 |
| E4 | 版本不满足 `engines.tzs` | `incompatible-version`，附 range |
| E5 | `selectBundle` 时 bundles 数组被并发改 | 持写锁重验 `If-Match`，冲突 409 |
| E6 | 客户端 `inject` 服务缺失 | 该包停在 `client_mounting`，30 s 后 `failed`，其余包继续 |
| E7 | 槽位渲染抛错 | `PluginSlotBoundary` 捕获，显示错误文本，不白屏（Tzs 已实现） |
| E8 | `/compact` 时引擎未挂载 | 503 `compaction-unavailable`，禁用该命令 |
| E9 | 插件 `inject` 含不存在的包（如 `ui-settings-plugins`） | 仅在 S16 核实该 pinned WorkBuddy 版本的废弃注入且证明等价服务存在后，才应用限定版本的本地兼容映射并记 `preflightWarning`。未知 inject 一律按 E6，不改上游文件 |
| E10 | `@tzs/*` 别名解析失败（pnpm 严格树） | 走三级降级（`module-aliases.ts:361-397`）。从运行时实际已安装 workspace 推导 anchor，仍失败按兼容错误返回，不写机器专属路径 |
| E11 | 内置插件被禁用后启动 | 跳过该 bundle，记 `skippedBundles`，不阻断 |
| E12 | 快照文件缺失（首次装入） | 对每个目标保存存在标记与原字节，回滚时删除本次新建文件并恢复旧字节 |
| E13 | 目录锁冲突 | `DirectoryLockedError`，409，提示持锁进程 |
| E14 | ponytail 规则文件缺失 | 回退到内置字符串常量，不阻断 |
| E15 | 复用门禁误报 | `// reuse-exempt: <理由>` 行内豁免，CI 输出汇总 |

## 11. 并发

| # | 场景 | 保证 |
|---|---|---|
| C1 | 两个装入同 spec | 同键同请求复用原结果。不同意图或同键异内容返回 409，无第二个 pnpm |
| C2 | 两个装入不同 spec | pnpm 串行（共用 profiles 目录锁） |
| C3 | 装入与启动并发 | profile 写入串行。启动取得一致快照并先恢复未完成操作，不读取半写状态 |
| C4 | `selectBundle` 并发 | `If-Match` + 文件原子写 |
| C5 | 客户端模块热增 | 允许。卸载需 `.dispose()` 后从 loader 摘除 |
| C6 | `/compact` 与新一轮 prompt 并发 | 压缩持 session 写锁。prompt 排队 |
| C7 | SelectionLedger 并发写 | 共用现有 Ledger 写入边界，以 checkpoint ID 约束幂等。失败重放先补账再广播 |
| C8 | 多窗口共享 Host | 同一 Host 进程，客户端各自独立 loader 实例 |
| C9 | Watchdog 与人工裁决 | 人工优先（`userActive` 抑制 Watchdog 介入） |
| C10 | 装在启动中的 bundle 更新 | 记 `restart-required`，不热替换 |

## 12. 验收标准

### 12.0 黄金样例与预期结果

先写用例和 fixture，再改生产代码。以下示例使用独立临时 profile、UTC 测试时钟、可控 pnpm 和模型适配器。对于实机用例，使用固定版本的真实工件和凭据，保留执行记录。错误代码、状态和副作用均需断言。

| 样例 | 初始数据与动作 | 必须观察的结果 | 用例 |
|---|---|---|---|
| A 槽位与服务 | 固定上游快照、生成清单。注入 fake settings RPC，依次挂载及释放 | §6.3 的声明与调用逐名对齐。平台模块表零缺项。`get/describe/whileServed` 生效，释放后服务消失且不再回调 | T7、T11、平台种子与别名测试 |
| B 插件全栈 | 固定 WorkBuddy 与 Our-Free-Model 工件，已授权人工安装。配置表单、slot、adapter-only 模型都在 fixture 声明 | WorkBuddy 真就绪后状态 active 且输入旁额度角标可见。另一工件模型标签可见。B 的模型同时出现在 providers 和 models。七服务均实际可调用 | M1/M9/M10，T10/T12 |
| C Bundle 覆盖 | revision 7，bundle A/B 依次定义同入口，B 覆盖 A。启停 tzs-base | B 生效。停用基础 bundle 只剩 echo，重新启用后完整桌面恢复。只读 GET 无数据时 items 是空数组 | M2，T2/T3 |
| D 回滚与冲突（另见 D-1–D-3） | package.json 预置固定字节、lockfile 可选缺失。写入后杀 pnpm。两个客户端发同键和旧 revision | 配置原字节恢复，新建锁文件删除，无 active 幽灵。同键只执行一次。旧 revision 返回 409。与不同键冲突时无第二次并发写 | M3，T1/T2/T3 |
| E 挂载失败 | 当前代次等待服务超过 30 秒。之后收到旧代成功。另一无关插件已激活 | 该包 failed 并清理，不接纳迟到回报，无关插件保持 active，错误和回滚可按 trace 查询 | T10 与 §8.4 |
| F 真实上下文（另见 F-1–F-4） | 真实产品装配分别创建 direct 与 worker 会话。固定模型适配器计量，输入含任务约束、关键决定、未完成任务及长工具输出，示例计数 12000 → 8000 | 两边实际发包使用预算结果且校准采样增加。Direct Chat 真实降幅达到 30%，下一轮使用 checkpoint，三项关键信息仍在。ledger 增一行。杀进程后重放无重复 | M4，T4/T5 |
| G 失败压缩（另见 G-1–G-2） | 无引擎、空对话、超时、坏摘要及压缩期间有 prompt | 无引擎返回 503。空输入不计算比例。失败不覆盖上次 checkpoint。prompt 在提交或补偿后排队进入 | T4/T5 |
| H 设置与 ponytail（另见 H-1–H-2） | 新会话 A/B、worker C，A 执行 off 然后重启。通过插件读 tzs.plugins 并配置表单 | A 状态保持且提示词无规则，B 默认 full 且只出现一次，C 不继承 A。项目台账 UI 可读。describe 条目、释放行为及真实 RPC 均核对 | M5/M6，T6/T8/T11 |
| I 门禁与独立 | 新增缺失复用证据的源文件。加入合法引用再重跑。干净机无 DSH、无固定盘符 | 首轮明确失败并定位，修订后通过。CI 的 identity 零命中。打包入口用实际环境启动 | M7/M8，T9 |
| J 数值、日历、权限 | 0 token、未知费用、溢出、闰日及跨午夜，在不同角色发读写，断网后恢复 | 正确区分 0/null，没有非法数字或越权修改，UTC 与超时不受换日影响，外部失败有归因及可重试条件 | T1/T3/T4/T6 |

### 12.0.1 实机样本输入

| 样本 | 固定版本 | 本地核实的 package.json SHA-256 |
|---|---|---|
| WorkBuddy | `dsh-connect-workbuddy@5.18.2` | `F8B0F8BEB4168BF26AFE8983897195EE9950B8614FD291F401DFA215FFC59231` |
| Our-Free-Model | `dsh-our-free-model@2.8.0` | `F651733E3EDEBE71726B922C512E310E66D70FBE4BB2560846872FCAB86D1FE6` |

用明确配置的工件目录或本地包路径。若工件取自本机 DSH 目录，按 R15 先复制到隔离目录再打包和安装，不得移动或原地改写来源目录。S16 对实际安装 payload 记录 SHA-256、打包方式、来源路径与副本路径、lockfile 版本。上述 hash 用于验证本地来源清单。实际安装和 OAuth 在 §12.3 验证。兼容修复单独记录适用版本、前后 hash 与理由。

### 12.0.2 六层工程参考补充用例

这些用例从属于样例 D/F/G/H 及 T1/T3/T4/T5/T8。统一使用隔离的临时 profile、工作区和 Session v4 数据，固定模型能力、计量器和工具回包。用受控 pnpm 或模型适配器替换外部 I/O，保留真实 Host 路由、持久化、Agent Loop、权限与装配。T4/T5 在最终模型适配器入口采集实际请求，断言请求、响应和持久化副作用。测试名包含以下用例编号，结果按 §12.5 归档。

**S17 安装与恢复（T1/T3）**

固定已授权的调用方、初始 revision 7、幂等键 `spec19-install-A`、可识别的 `package.json` 原字节，以及可计数的 pnpm 替身。lockfile 用已有和缺失两个分支。故障点由可验证的事件或文件标记触发。

| 用例 | 数据与动作 | 通过条件 |
|---|---|---|
| D-1 未完成操作重启 | 等待 pnpm 修改文件且操作阶段已持久化，在提交前中断并以同一 profile 重启。恢复准备完成后重发原键原请求两次，再发相同键、不同包版本的请求 | 原字节恢复，新建的 lockfile 被删，无幽灵 active 实例和 revision 增量。补偿结果与恢复后的两次同键同请求返回同一终态和 `installId`，pnpm 总调用数为 1。同键异请求 409。恢复记录可用 trace 定位 |
| D-2 已提交但响应丢失 | 先确证选择、运行态和终态已持久化，在客户端收到返回前断开。重启后重发原键原请求 | 重放原终态 HTTP 状态和操作结果，`installId` 相同，目标只应用一次，revision 从 7 只增到 8，pnpm 总调用数为 1。请求级 trace 按原契约关联 |
| D-3 未来格式和非法阶段 | 在独立 profile 分别写入 `schemaVersion: 2`，以及 `schemaVersion: 1` 但阶段非法的日志。各自保留快照及原配置，启动并尝试 POST/DELETE | 写入返回 503 `bundle-management-unavailable`。日志、快照、选中项、revision 和包文件保持原字节或原值，pnpm 调用数为 0。健康及日志显示安全归因。对照无日志的旧 profile，只初始化一次 `schemaVersion: 1` 和 revision 1 |

T1 的故障替身在子进程 stderr、错误消息与嵌套 `cause` 中放入合成标记。测试至少使用 `Bearer spec19-test-auth`、`spec19-test-model-secret`、`spec19-test-prompt-private` 和 `spec19-test-config-private`。读实际产生的诊断与健康数据，断言失败阶段、结果及 trace 可查，逐字段及在序列化结果中均无这些原值。补偿后的诊断仍符合 §4.4.1。

**S18 真实模型请求（T4/T5）**

同组用例通过 Direct Chat 和桌面实际 `ReactLoopWorkerAdapter` 进入，使用独立会话，固定同一模型能力和计量规则。模型替身提供有效 usage，超时和坏摘要由可控替身触发。F-1 使用同一组任务约束、决定和未完成项的唯一标记。比较请求内的实际数据和内部账本，保留 §12.4 的 Direct Chat 30% 门槛。

| 用例 | 数据与动作 | 通过条件 |
|---|---|---|
| F-1 预算边界与重放 | 从固定模型输入预算构造恰好可容纳、超 1 token 和长对话样本。真实发起模型调用，触发自动溢出及 Direct Chat 的 `/compact`，在 checkpoint 已写而账本未补齐时中断一次 | 两入口按同一预算契约选择，等于预算时不因超限触发压缩，超限时按既有溢出策略处理，实际出站请求满足预算。下一轮使用有效 checkpoint 并保留三类关键标记，usage 校准样本增加。Direct Chat 实测达到 §12.4。重启只补缺少的账本行，同一 checkpoint 只记一次 |
| F-2 AME 作用域和证据 | 先写入同关键词的已授权项目候选、异项目候选及另一会话私有候选，各含不同正文标记与证据引用。授权项目候选来自本会话以外的历史，另加归档项和冲突项。分别触发整句匹配、关键词回退和无可信作用域 | 权限校验先于排名。授权共享候选可选入，归档、异项目与私有越界候选及其引用均不出站、不记为选入。在有充足预算的冲突候选分支，选入条目须标记 `CONFLICTED`。无可信作用域时仅跳过本轮 AME。使用现有注入和证据结构核对版本及可解引用性。留足本轮输入预算，用固定计量构造恰好覆盖 1024 token 的授权候选及额外 1 token 的候选，按现有顺序选入前者并排除越界候选。再压低剩余预算，验证选入受较小上限约束 |
| F-3 外置边界和读取 | 复用已有外置工具，例如 `grep`。沿 `packages/agent/agent-loop/tests/s4-engineering-tools.spec.ts` 的工件和组装方式固定 `spill-policy.maxInlineTokens` 为阈值 `L`，确保引用提示能放入该预算。用含首尾空白、换行和非 BMP 字符的合成数据构造 `L-1`、`L`、`L+1` 内联计量值。走真实工具结果处理，捕获下次模型调用。尝试从授权会话及无该路径权限的工作区读取引用 | 未超限文本 UTF-8 字节及内容块顺序一致，无新外置文件。超限样例模型可见预览、遗漏说明和实际引用，授权读取可还原完整字节，未授权读取遵循原路径拒绝规则。整个请求仍满足 R4 |
| F-4 历史结果裁剪 | 禁用该夹具工具的外置分支，直接构造处在 `ToolResultPruner` 生效阈值和超 1 个 Unicode 代码点的历史工具结果，再触发会话压缩 | 阈值内原样保留。超限内容保留头尾和一个既有标记，不拆 UTF-16 代理对，后续请求不带被裁掉的中段，原会话事件和替代关系可重放 |
| G-1 压缩失败 | 分别构造无引擎的非空会话和空会话。用另一个已有有效 checkpoint 的会话触发模型超时与坏摘要。在实际压缩持锁的分支提交另一个 prompt | 按样例 G 和 §6.5 返回对应失败或空结果。空会话不计算比例。原 checkpoint 存在时保留，无 checkpoint 的失败分支不新增。各失败分支均不增加成功账本，prompt 按 §11 排队后进入。失败诊断查得 trace，按 §4.4.1 对已注入的原始内容标记断言脱敏 |
| G-2 外置失败 | 在 F-3 的超限用例令受控存储抛出带合成敏感标记的错误，再测一次无外置后端 | 回包沿用该路径的内联回退或不可用提示。下一轮无指向不存在文件的引用，仍满足整体预算，无成功外置证据、权限扩张或 checkpoint 覆盖。沿实际日志路径断言错误正文、嵌套值及工具全文标记不泄露 |

**S19 提示词装配（T8）**

| 用例 | 数据与动作 | 通过条件 |
|---|---|---|
| H-1 顺序、段落与缓存前缀 | 固定 persona、工具、工作目录、进程端点和内容。记录两组具名顺序快照并从真实模型请求提取渲染结果。对同一会话依次采集默认 `full`、`off`、再切回 `full`。另起一次只更改进程端点或工作路径的对照 | 顺序快照可定位每个变化。三次装配的 ponytail 段数依次为 1、0、1，`full` 遵循 §9 大小上限。剥离该段后其他段落的内容与相对顺序一致。运行时路径和端点可见于动态项，缓存前缀不因动态值变化 |
| H-2 重启、隔离和作用域 | A 持久化 `off` 后重启，同时装配 B（缺省）及受控的只读子代理与 SuperAgent Worker。可写子代理增加一组显式传档位的对照 | A 仍为 `off`，B 仍以 `full` 注入一次。只读子代理及 Worker 按自身规则处理，无 A 的档位继承。可写子代理只有通过已有显式钩子才收到约定档位。台账和设置仍满足样例 H |

**切片复测命令**

从 Tzs 根目录执行对应切片的命令。S19 在根 `vitest.config.ts` 的单元测试 `include` 显式登记 T8 的确切路径，使单跑和现有全量门禁均可发现该文件。T2、T6 及其他原用例仍随各切片执行。

```powershell
pnpm exec vitest run packages/platform/compat/tests/bundle-installer.spec.ts packages/platform/app-boot/tests/select-bundle.spec.ts packages/orchestration/api/tests/bundles-api.spec.ts
pnpm exec vitest run apps/desktop-host/tests/s13-compaction-wired.spec.ts apps/desktop-host/tests/s13-cf-direct-chat.spec.ts apps/desktop-host/tests/s13-settings-service.spec.ts
pnpm exec vitest run mods/tzs-ponytail/tests/mode.spec.ts
```

v1.2 修订时，以上命令对应的七个测试文件尚待各切片交付。每个切片保存该次运行识别出的测试文件、用例编号、通过/失败数和退出码。逐个核对本切片要求的文件和用例均已执行。单一文件通过或空用例不能作为整个切片通过的依据。日志和模型请求的取证按 §4.4.1 保存所需字段与断言结果。

### 12.1 功能验收 M1–M10

| 编号 | 验收项 | 通过条件 |
|---|---|---|
| M1 | 第三方插件全栈激活 | 固定 `dsh-connect-workbuddy` 工件装入，`GET /plugins` 显示当前代次 `active`。真实桌面进入选中 WorkBuddy 模型的实际会话，在规定的登录/额度显示条件下观察输入旁实际角标。S16 验本地登记，S17 复测安装入口 |
| M2 | 内置一切皆插件 | 删掉 `tzs-base` bundle → 启动只剩 echo。加回 → 完整桌面端 |
| M3 | 装入可回滚 | 杀掉 pnpm 进程 → `package.json` 与 `pnpm-lock.yaml` 字节级还原 |
| M4 | Direct Chat 真压缩 | 长会话触发 `/compact`，`finalTokens < initialTokens`，ledger 增行 |
| M5 | 设置服务可用 | 插件里 `ctx.settings.get('tzs.plugins')` 返回对象，`configure({auto:true})` 后 `describe()` 含该命名空间 |
| M6 | ponytail 生效 | 新会话系统提示含 ponytail 段落。`/ponytail off` 后不含 |
| M7 | 复用门禁生效 | 故意提交无证据行新文件 → CI 红，错误信息含 F1–F6 形态提示与 Q1–Q4 四问 |
| M8 | 独立性 | `check:identity` 0 命中。`grep -r 'D:\\' packages apps scripts` 仅测试与 `feasibility-study`。`grep -r 'DeepSeek_Harness' packages apps scripts` 仅测试 fixture、一次性探针与 `feasibility-study`，产品源码零命中（R15） |
| M9 | LLM 能力表完整 | 固定 WorkBuddy 工件装入后，真实 Host 的 `GET /llm/providers` 有对应 provider，`GET /llm/models` 有其模型。记录实际注册来源与卸载。T12 另验证同 provider 的独有模型补缺、冲突优先、hidden 与按 model ID 排序 |
| M10 | 客户端服务齐备 | 在装入插件的真实客户端同一个 `ctx` 逐个查询 `configForms`、`layout`、`pluginNavigation`、`clientModules`、`remote`、`typert`、`remoteAccess`，七键均非 `undefined`，并按 R14、黄金样例 B 验真实服务调用 |

### 12.2 门禁（现有 12 + 新增 1）

```
1  install --frozen-lockfile
2  build
3  typecheck
4  lint
5  vitest run
6  test:contract
7  test:conformance
8  test:e2e
9  verify:cordis-api
10 verify:persistence-format
11 verify:third-party-notices
12 check:identity
13 check:reuse                ← 新增
```

### 12.3 实机验收（Windows）

1. 干净机装 `Tzs-Setup-0.2.0-x64.exe`
2. 首启无 DSH 安装、无 `~/.dsh` 存在 → 正常启动
3. 装入 `dsh-our-free-model` → 客户端 UI 出现模型标签
4. 装入 `dsh-connect-workbuddy` → 扫码 OAuth → 额度角标可见
5. 长会话 `/compact` → token 真实下降
6. `/ponytail off` → 系统提示变化
7. 关闭窗口（有活跃 assignment）→ 驻留托盘。无 → 优雅退出
8. 杀 Host 进程 → Shell 自动重启，残留记 Residual

### 12.4 五条硬指标

| 指标 | 阈值 |
|---|---|
| 装入成功率（10 次连续） | ≥ 9 |
| 客户端首屏 JS（gzip 前） | ≤ 6 MB |
| 冷启动到可交互 | ≤ 4 s（本机 SSD） |
| `/compact` 后 token 降幅 | ≥ 30% |
| 门禁全绿耗时 | ≤ 12 min（CI 双平台） |

### 12.5 测量协议与完成定义

| 指标 | 固定测法与证据 |
|---|---|
| 连续安装成功率 | 记录 10 次固定版本安装，各次恢复同一干净 profile 和空依赖状态，保持同一 registry 与环境。只有包层、选择和所需 UI 全部就绪才计成功，保留 10 条原始记录 |
| 首屏 JS | 干净浏览器缓存，统计首次可交互前实际加载的去重 JS 响应解压字节，含 combo、插件和启动 chunk。保存资源清单与字节数，6 MB 按 6,000,000 字节 |
| 冷启动 | SSD 机记录硬件、Windows/Electron、工件 hash 和冷启条件。计时从进程启动到页面完成 Host 握手且首条输入可提交。固定条件跑 3 次，三次都应满足 4 秒 |
| token 降幅 | 固定模型、计量器、工具配置与黄金样例。比较同一会话第一次真实发送与压缩后的等价下一轮输入口径，按 `(initial-final)/initial` 未舍入值判断，不含显示舍入。保留 checkpoint、ledger 与请求计量，不保存提示词正文 |
| CI 总耗时 | 同一源码、Ubuntu 与 Windows 现有锁定 runner，分别从执行第一道门禁到最后一道结束，记录两条耗时。双平台均绿且各不超过 12 分钟 |

S13 对应组件契约，S14–S15 分别验客户端引导及宿主运行服务，S16 验实际桌面组合。每个切片至少保留代码/配置差异、命令及退出码、正常/失败样例、适用的日志 trace 与健康数据。无关既有用例失败不计入已通过，先定位根因。第 4 节 T1–T12 跑对应测试文件，用 `pnpm exec vitest run <该切片的测试文件>`。S22 顺序执行 §12.2 全部命令，构建并打包后在干净 Windows 完成 §12.3，附实机、日志、指标、产物哈希和双平台 CI 记录。可手工完成的 OAuth 与视觉检查也保留证据。缺外部依赖记阻塞。没有证据不能标通过。

### 12.6 发布复现命令

从 Tzs 根目录在 Ubuntu 和 Windows 各跑一遍门禁。下列顺序固定，任一步退出非零就先修根因、复跑受影响用例并保留原失败记录。

```powershell
pnpm install --frozen-lockfile
pnpm run build
pnpm run typecheck
pnpm run lint
pnpm vitest run
pnpm run test:contract
pnpm run test:conformance
pnpm run test:e2e
pnpm run verify:cordis-api
pnpm run verify:persistence-format
pnpm run verify:third-party-notices
pnpm run check:identity
pnpm run check:reuse
```

Windows 发布步骤使用现有 `pnpm run build:desktop-electron` 和 `pnpm run package:win`。S22 将当前打包脚本内的 0.1.0 版本源同步为目标 0.2.0，验证安装器内版本、文件名和 SHA256SUMS 一致。记录打包工具路径来自配置或环境，按 §12.3 在干净 Windows 安装后执行实机表。

### 12.7 样本命令、证据分级及验收记录

所列为切片内核对入口，完整的施工/故障步骤见 26B–26D。每条命令保留实跑退出码、实际测试项目、跳过或缺失范围、工件版本、安全 trace 和健康结果。存在条件跳过的用例单列，受控测试、工作区浏览器、Electron 工件和干净机各自留证。

| 对应切片 | 可执行验证入口 | 必需观察及判定 |
|---|---|---|
| S13–S14 | `pnpm exec vitest run packages/client/web/tests/s13-slot-contract.spec.ts packages/client/web/tests/s13-config-forms.spec.ts apps/desktop-host/tests/web-frontend.spec.ts --maxWorkers 1`；另查平台别名和 Electron E2E | 固定基线的精确槽位计数、74+3 对账、真实 combo 3072 字节边界及下载、图与模块身份 |
| S15 | `pnpm exec vitest run packages/typert/registry/tests packages/api/gateway/tests/gateway.host.spec.ts packages/api/session-controller/tests packages/api/settings-controller/tests apps/desktop-host/tests/s10-direct-chat-fullstack.spec.ts --maxWorkers 1` 与 `pnpm run verify:cordis-api` | 全部相关 Registry/Gateway/Controller 业务正常、越权、缺服务、断连。真实 Host 入口可读写，诊断可查 |
| S16 | `pnpm exec vitest run packages/client/web/tests/s13-external-plugin-ui.spec.ts packages/agent/llm/tests/s13-list-models-merge.spec.ts --maxWorkers 1`。现有服务、代次、挂载、卸载与共享 LLM 用例见 26B | 用固定 payload 和当前 Electron 验 M1/M9/M10 与 B/E 的适用条件。分别证明 active、真实双 API 目录、角标和卸载 |
| S17 | `pnpm exec vitest run packages/platform/compat/tests/bundle-installer.spec.ts packages/platform/app-boot/tests/select-bundle.spec.ts packages/orchestration/api/tests/bundles-api.spec.ts --maxWorkers 1` | T1–T3、D-1～D-3、M1 安装全路径和 M3。锁、子进程终止、重启、重放、真实字节和健康一致 |
| S18 | `pnpm exec vitest run apps/desktop-host/tests/s13-compaction-wired.spec.ts apps/desktop-host/tests/s13-cf-direct-chat.spec.ts apps/desktop-host/tests/s13-settings-service.spec.ts --maxWorkers 1` | T4/T5/T6、M4/M5、F/G 全部适用分支。实际双入口出站与下轮、恢复和脱敏 |
| S19 | `pnpm exec vitest run mods/tzs-ponytail/tests/mode.spec.ts --maxWorkers 1`，并通过项目实际测试收集入口执行 | T8/M6、H-1/H-2，真实输出段落、隔离、台账、档位重启。文件存在不算执行 |
| S20 | `pnpm exec vitest run scripts/check-reuse-evidence.spec.ts --maxWorkers 1`、`pnpm run check:identity`、`pnpm run check:reuse` | T9/M7/M8，故意失败和修复后一绿一红，合法来源可解引用 |
| S21–S22 | S21 走原启动/选择入口与新旧 profile，S22 严格执行 §12.6、§12.3 | M2/样例 C，最终 M1–M10、五项指标、13 道门禁、归档/升级/回滚按 §12.1–12.6 |

现有 S16 审计的结论按以下口径继承。历史矩阵保留原始说法，整片出口以本表和 §12.1 复核。

| 对象 | 已有证据可支持的结论 | 完成 S16 之前必须取得的证据 |
|---|---|---|
| 工件与环境 | 两份 tgz 和内部 package.json SHA 已与 §12.0.1 归档对账。OFM 来源 lock 根版本为 2.7.3，payload 清单为 2.8.0 | 保存实际登记目录和依赖审计，不把旧锁当作可重建 2.8.0 的证明。观察 OFM 模型标签 |
| M1/T10 | 当前记录有工作区 Host+Chromium 的 WorkBuddy active，也有真实编译 JS 在受控 SlotRegistry 的 DOM 断言 | 当前桌面产物中同次取得真实会话、WorkBuddy modelSelection、登录/显示条件、active 与额度角标。仅 active 和 DOM fixture 不能替代实机 |
| M9/T12 | 独立 provider 的合成验证证明适配器接入管理路径，内置同名模型已有输出 | 固定 WorkBuddy 的真实来源，可追溯到共享 LlmService，双 API 对账。补同 provider 的独有模型加入和排序，不把目录总数变化当作必要条件或唯一证明 |
| M10 | 受控装配有 `modules` 与其余服务，Host 的 `clientModules` 可在另一 ctx 查到 | 原规格七键在同一个真实客户端 ctx 可用。跨 ctx 和不同名字的测试不覆盖 M10 |
| 挂载、缺服务、卸载与产物 | 针对性生命周期用例有通过记录。现有已核验 Electron Host SHA 仍对应 S15 | 当前产物的失败、再启用、过期报告和释放，核对实际 Host/web 哈希、trace、健康。结束后更新整片出口台账 |

上表六行的「完成 S16 之前必须取得的证据」已于 2026-12-01 全部取得并写进 `docs/acceptance/tzs-spec-19-s16-review-v1.4.txt`：工件与环境（来源与副本逐文件一致、来源只读）、M1/T10（`WB CN · 1,299`、usage `signed-in`、`creditsTotal 1299.33000027`）、M9/T12（`contestedCount 30`、`origin`/`contested` 可归因）、M10（七键同 ctx 全真）、挂载与产物（当前 5 个产物 SHA、迟到登记 2581 ms、30 秒超时与旧代 409 冲突）。表的原始说法保留作历史对照。

## 13. 任务拆分与切片出口

严格按 S13 → S22 推进。表内依赖是所需技术输入，前一切片的验收记录也是进入下一切片的前置条件。逐切片按持久化与迁移 → 输入校验 → 核心规则 → 接口 → 第三方 → 测试 → 监控 → 联调完成对应子任务。没有新增持久化层的切片在记录中注明复用的数据契约。预置复用件按实际入口和证据核验。

| 切片 | 输入与依赖 | 可执行子任务与输出 | 完成标准 |
|---|---|---|---|
| S13 槽位契约 | 固定 DSH 源快照、现有扫描器、SlotMap、ConfigForms | 生成清单与声明，核对链式调用、factory 和动态槽位。收敛平台种子和浏览器别名。复用表单组件，在受控 RPC 上校验镜像、监听和释放 | §6.3 逐名和计数对账，T7/T11、平台种子及别名测试通过。真实 RPC 在 S16 验 |
| S14 客户端引导 | S13，附录 A/A.2 的 74 包和现有 modules 代码 | 对账每包入口、资源、依赖和槽位。把简版引导接到真实 WebBootEntry 与 combo，适配现有浏览器入口。梳理缺失或重复的包级测试 | 74 包入账，无漏项。combo 路由、3072 字节边界、启动图版本及模块身份通过测试。无需假装外部插件已全栈激活 |
| S15 宿主 RPC | S14，Gateway、Remote Access、Typert 和各 Controller | 对齐描述符并挂载 Host 服务。校验注册键、角色和取消。接会话/设置 Controller 与现有写入口。为 SettingsController 装现有 `configEditor`、`profileContext` 和 SettingsForms 基础服务，沿用其 Loader 依赖。生成 API catalog 和接口用例 | 通过 Registry/Gateway/Controller 正常、越权、缺服务与断连用例，实际 Host 可读注册服务。保留 trace 和诊断 |
| S16 宿主客户端联调 | S14/S15，固定插件工件，现有本地登记入口 | 固定清单、版本和来源哈希。接七服务、加载回报代次和实际槽位。核实 WorkBuddy inject 问题并按 E9 修复。使插件注册入口与管理 API 使用同一个 LlmService，并合并模型目录 R13 | 用现有登记入口实测 M1 的激活和角标部分，M9/M10/T10/T12 与缺服务、卸载回归通过。安装入口的 M1 在 S17 复测。**2026-12-01 通过** |
| S17 安装、卸载、层叠写入 | S15/S16，已有 manager、兼容层、路由和旧 profile | 初始化版本化操作日志及迁移/恢复。做输入/权限校验、锁和补偿，接 manager、审批及三路由，保留旧入口。加 pnpm 日志、恢复计数和协议文档。落实 §8.1 的恢复判定、格式拒绝和 §4.4.1 诊断 | T1/T2/T3、M1 安装全路径、M3 通过，含 §12.0.2 D-1–D-3、失败脱敏与原权限用例 |
| S18 设置与上下文 | S17，Session v4、共享 Agent Loop、SettingsForms、ContextForge、压缩包 | 在 S15 基础服务上补齐 `tzs.plugins` 命名空间、`settings.get(ns)` 及外部 Host 可见绑定。让 Direct Chat 与 Worker 复用 S16 已接通的 LlmService。将两真实入口接相同预算、账本和压缩策略。加入 checkpoint、幂等补账、健康统计和出站请求测试。按 R4/R5 把 AME 作用域与工具结果边界接到真实路径 | T4/T5/T6、M4/M5 与黄金样例 F/G，含 F-1–F-4、G-1–G-2。真实下一轮使用 checkpoint，重启可恢复 |
| S19 ponytail | S18，会话 settings、原规则和 hook 契约 | 配置默认 full，按当前会话写 off/full 并验证输入。接四类 hook、项目台账及呈现层，记录生命周期。按 R6 固定顺序与动态项，登记 T8 的单元测试入口 | T8/M6 与样例 H 的档位、提示、重启、隔离与台账行为通过，含 H-1–H-2 |
| S20 复用与独立性 | S19，附录 E、当前 CI、身份门禁 | 实现 F1–F6 与边界校验、生成验证样例、接 CI。审计和修复盘符、测试夹具及兼容白名单，增加运维说明 | T9/M7/M8，缺证据路径确实变红，补正后变绿，身份检查零命中 |
| S21 内置 bundle | S17/S20，7 个 mod、核心能力与 echo 基线 | 生成带清单的内置包和安装器默认 profile。使用同一选择、装载、禁用及恢复入口。对比新旧用户数据，记录启动/跳过状态 | M2。禁用/重启/启用链路通过，无额外安装写入口，无用户数据丢失 |
| S22 发布 | S13–S21 验收记录、目标 Windows x64 干净机器 | 运行全部门禁、生成目标安装器和 SHA-256、跑实机与五项指标，归档恢复、审计和回滚说明 | §12.1–12.5 全通过并保留可复测证据，归档 §12.0.2 对应用例及 §4.4.1 诊断证据。0.1.0 冒烟记录可作基线 |

### 13.1 小切片的输入、输出及出口

同一大切片内按编号串行执行。除表列技术输入外，每项依赖上一项适用出口。S13–S16 复用已有证据。快照不一致或发现回归时回到相应小切片修复与复测，S17.1 为当前开放施工位置。每项预期可交付变更覆盖代码、配置、测试和证据中适用部分。技术实施步骤与排查见 [26B](26b-slices-13-to-16.md)、[26C](26c-slices-17-to-19.md)、[26D](26d-slices-20-to-22-and-quality.md) 的同编号。

| 任务 | 输入与依赖 | 输出 | 完成标准 |
|---|---|---|---|
| S13.1 | 固定 DSH 来源、附录 A/A.2、扫描器 | 逐名 inventory、动态允许值、源码 SHA | §6.3 121/98/115/132，动态 1、链式 4、factory 17，T7 通过 |
| S13.2 | S13.1、平台种子、已有 ConfigForms | 别名/模块身份与受控镜像证据 | T11 的 get/describe/whileServed、注销以及身份一致 |
| S14.1 | S13 出口、附录 A/A.2、各包 manifest | 实际构建清单及每包入口、资源和 inject 对账 | 74 个业务包及 3 个基础包准确，归属与图一致 |
| S14.2 | S14.1、模块注册、web dist | 真实 boot graph、rev、资源和 combo 边界 | 实际请求、缓存、无效资源和 UTF-8 ≤3072 字节通过 |
| S15.1 | S14 出口、Registry/Gateway/Controller | 生成描述符、服务/权限/取消装配、DOC1 | 正常、越权、缺服务和断连用例，API catalog 一致 |
| S15.2 | S15.1、Session owner、上传与工作区 | 原有读写接入和真实 Host 证据 | 冷读、分叉、队列、附件、工作区、角色、恢复和 trace 有实际证据 |
| S16.1 | S15 出口、固定版本与本地工件 | 源/锁/工件及注册路径哈希，依赖闭包与首个失败样本 | §12.0.1 固定身份，当前 Host/web/Electron 入口可追溯。依赖缺失按阻塞处理 |
| S16.2 | S16.1、生产 boot graph 与授权载体 | 同一客户端七键与实际 RPC/WS 证据 | M10 原键、同实例兼容和真实服务可调用，传输绑定正确 |
| S16.3 | S16.2、实际 Fiber/代次及回报入口 | 生命周期、超时、同代重放与卸载证据 | E6、E 样例及 §8.4 真实同代/迟到/邻项/资源释放 |
| S16.4 | S16.3、WorkBuddy/OFM 实际工件/账户 | E9 结论、T10、实际角标和 OFM 标签 | M1 本地登记、实际 modelSelection/登录/active/角标同时有证，OFM 真实标签 |
| S16.5 | S16.4、共享 LlmService、canonical/adapter 来源 | 合并、排序、失败缓存与真实 M9 | R13/T12 同 provider 补缺/去重/过滤/排序，固定插件双 API 与来源、卸载 |
| S16.6 | S16.5、当前 Electron Host/web 产物 | 整片可复测记录和当前产物 hash | §13 的 S16 出口全部有证，生成 API、健康和失败诊断已归档 |
| S17.1 | S16 出口、profile 锁、现有快照边界 | v1 操作日志、首次迁移、恢复格式门控 | D-3 未来/非法阶段拒绝 503 与零副作用，旧 profile 幂等初始化 |
| S17.2 | S17.1、既有鉴权/审批、清单和校验 | 规范输入、幂等查重、审批绑定和预检 | T1/T3 原键、修订、权限、非法包路径与隐含副作用矩阵 |
| S17.3 | S17.2、pnpm、`selectBundle/bundleRows` | 锁内变更、持久快照、终态及补偿 | T1/T2、D-1/D-2，按真实字节、次数、代次与 revision 对账 |
| S17.4 | S17.3、管理端口和旧安装入口 | Bundle GET/POST/DELETE、旧安装适配、卸载和接口文档 | T3 错误和回包/ETag，卸载恢复正确，旧入口回归 |
| S17.5 | S17.4、固定实机样本与现有健康日志 | 安装失败/回滚安全诊断，T1–T3 和实机记录 | D-1～D-3、M1 安装全路径、M3、脱敏及恢复健康 |
| S18.1 | S17 出口、SettingsForms/Controller、profile owner | `tzs.plugins` 真实业务设置和外部 Host 可见 | T6/M5，脱敏、权限、revision、镜像及释放 |
| S18.2 | S18.1、真实两个产品入口和共享 LlmService | 同预算与真实出站、有效 usage 校准与 ledger | T5，入口和真实请求对账，预算临界和隔离 |
| S18.3 | S18.2、可信 session/workspace、AME scope | 两类召回同范围、状态和证据 | F-2 的权限/预算/冲突/引用在真实请求与 ledger 中可查 |
| S18.4 | S18.3、compaction seam、Session、账本 | 真实命令、自动溢出、checkpoint 持久化和补账 | T4/T5、F-1/G-1、M4。下一轮生效、失败不损旧记录、重启补一次 |
| S18.5 | S18.4、pruner、spill-policy、授权读取 | 工具内联、外置、历史裁剪及失败回退 | F-3/F-4/G-2，真实字节/Unicode/预算、可读引用和越权拒绝 |
| S18.6 | S18.5、两个真实入口和健康板 | per-mode 安全计数、T4/T5/T6 联调记录 | M4/M5、F/G 全部适用用例和故障诊断有证 |
| S19.1 | S18 出口、附录 D、会话 settings、许可证 | 两档规则、命令、mod 与 T8 真实测试入口 | 默认、非法、重复、重启、会话隔离。测试实际执行 |
| S19.2 | S19.1、四类 hook、SystemPrompt | 规则段顺序、动态上下文、子代理隔离和释放 | H-1/H-2，实际输出 1/0/1，缓存与作用域取证 |
| S19.3 | S19.2、工作区 guard、tool presentation/panel | 当前项目台账、分页、固定呈现 | T8/M6/H，限额、删除、跨项目与空态，真实提示和 UI |
| S20.1 | S19 出口、R7、附录 E、源码选择 | 新文件选择、来源/行校验 | T9 含无 Git、坏引用和合法输入 |
| S20.2 | S20.1、现有 CI、证据语法 | F1–F6/Q2、CI 第 13 步、`TZS.md` 和生成输入 | T9/M7 实际红绿，豁免与逆流逐项验证 |
| S20.3 | S20.2、白名单、路径与工具配置 | 独立性修复、适用 Notice/运维记录 | M8、identity 零命中、无 DSH 与非固定盘符 |
| S21.1 | S20 出口、S17 选择、七 mod、echo | 内置 bundle manifest/patch/资产、依赖表 | M2：移除 tzs-base 仅 echo，加回实际完整桌面 |
| S21.2 | S21.1、新旧 profile、安装物布局 | 默认 profile 与禁用/启用恢复记录 | M2/C，真实启停、选择不重复写、保留旧用户状态 |
| S22.1 | S13–S21 出口、锁定双平台 | 13 道门禁、生成物与同快照 CI | §12.2/12.6 全通过，两平台各 ≤12 min |
| S22.2 | S22.1、Windows 工具配置、目标版本 | 安装器及校验和与构建元信息 | 产物名、内部 0.2.0、系统版本、SHA 一致，确证当前运行入口 |
| S22.3 | S22.2、干净机与旧副本、真实账户 | 八步实机、五项测量、部署/升级/恢复/回滚记录 | §12.1–12.5 全部通过，与 D/F/G/H 与 §4.4.1 的证据一并归档 |

## 14. 风险

| # | 风险 | 概率 | 影响 | 缓解 |
|---|---|---|---|---|
| X1 | bundle 客户端包迁入后首屏超 6 MB | 中 | 中 | 按现有机制延迟加载并优化首屏依赖，保留附录包范围 |
| X2 | 客户端包与 Tzs Cordis 4.0.0-rc.12 不兼容或出现第二运行时实例 | 中 | 高 | 基线已装配。先复现受影响入口，对照平台种子、真实依赖与 Fiber 生命周期再修复 |
| X3 | `pnpm add` 在 Windows 上路径含空格/中文失败 | 中 | 中 | 用 `spawn` + 参数数组，禁 `shell:true` |
| X4 | 内置 bundle 化改动启动路径，引发既有测试大面积红 | 高 | 中 | S21 排在最后，先保 `profiles/cordis.yml` 单走 |
| X5 | 复用门禁误报拖慢开发 | 中 | 低 | `// reuse-exempt:` 豁免 + 记录豁免并审查，适用文件仍需门禁通过 |
| X6 | `ui-settings-plugins` 之类清单声明阻塞装载 | 中 | 高 | 固定工件区分清单 metadata、实际 require 与运行 inject。仅在 E9 条件满足时施加 Tzs 本地映射 |
| X7 | 固定 WorkBuddy payload 存在未满足的静态依赖或导出 | 已观察 | 高 | 按工件私有闭包与本地已有锁核对。Tzs 核心仍遵从 §3.2。需变更支持范围时先修订规格 |
| X8 | 实例卸载后迟到报告、CSS、缓存或监听残留 | 中 | 高 | S16.3 分别核对真 Fiber 与各类 disposer，真实同代和异代失败应只影响目标项 |
| X9 | 旧 Electron 包掩盖当前源码行为 | 已观察 | 高 | 记录实际入口与工件哈希，在同一目标工件内复测 M1/M9/M10 及 E6 |
| X10 | 包层部分成功、profile 或运行态不一致 | 中 | 高 | S17 同锁内版本化阶段、D-1/D-2 的异常重启和 D-3 格式拒绝 |
| X11 | AME 越域或 checkpoint 补账不一致 | 中 | 高 | F/G 对真实出站、ledger、权限和重启建立对账 |
| X12 | 受控测试替代原实机条件或指标 | 已观察 | 高 | §12.7 分开记录受控、工作区、当前 Electron 和干净机结果。`active`、真实角标、七原键、模型排序各自断言 |

## 15. 与既有文档的关系

| 文档 | 关系 |
|---|---|
| `18-dsh-ecosystem-migration-spec.md` | **被本文取代**，改名 `18-...ARCHIVE.md` 留档。其 §5–§12 的装入流程、九态、异常、并发全部并入本文并强化 |
| `00-specification-v3.md` | 上位规格。本文把有关工作展开为 S13–S22，以 §13 依赖和出口为执行顺序 |
| `13-development-roadmap.md` | 早期 M0–M7 与后续里程碑表供历史追溯。本文件 M1–M10 的含义以 §12.1 功能验收为准 |
| `09-context-and-memory.md` | 本文 R4/R5、§8.3/8.5 与 F/G 是其落地验收 |
| `16-plugins-main-analysis.md` / `17-skills-main-analysis.md` | 本文 §2.2 排除项的依据 |
| `ponytail-main-文件夹文档.md` | 本文 §2.2、R6 与附录 D 限定移植 |
| [工程化实施手册](26-engineering-implementation-handbook.md) | 同步本文件的 §0.1、§12.7 和 §13.1。用 26A 看实现边界与源码复用，以 26B–26D 执行同编号小切片 |

### 15.1 六层源码参考取舍

| 参考 | 写入本文的做法 | 本地落点与验收 |
|---|---|---|
| [20 提示词工程](20-prompt-engineering-reference.md) §9 | 固定具名段落顺序及运行时动态项，比较实际提示词装配结果 | `packages/agent/system-prompt/src/index.ts` 的 `SystemPrompt`。R6、H-1–H-2 |
| [21 上下文工程](21-context-engineering-reference.md) §9 | 用预算临界和完整的下一轮上下文取证 | ContextForge、Agent Loop 与既有 checkpoint。R4、F-1、G-1 |
| [22 编排工程](22-orchestration-engineering-reference.md) §5、§9 | 以持久化阶段判定可恢复副作用。终态结果可重放，未知格式提前拒绝 | 版本化 profile 操作日志及现有目录锁。§5.8、§8.1、D-1–D-3 |
| [23 反馈工程](23-feedback-engineering-reference.md) §9 | 安全字段采集、嵌套和失败场景的脱敏回归 | 现有结构化日志、错误和 `/health`。§4.4.1、T1/T3/T4/T5 |
| [24 记忆工程](24-memory-engineering-reference.md) §9 | 召回作用域、预算、引用及版本核对 | `packages/context/ame-memory/src/inject.ts` 的选择器与 Agent Loop 的 `context-ame-bridge.ts`。R4、F-2 |
| [25 执行工程](25-execution-engineering-reference.md) §9 | 短输出字节回归、超限后的可读引用及故障回退 | `compaction-tool-result-pruner`、`spill-policy`、现有支持外置的工具及 `spill-local`。R5、F-3–F-4、G-2 |

§2.2 规定功能范围。复用优先按 R7 先核实 Tzs 现有能力与调用链。真正引入其他来源的代码时，按附录 E 核对来源、依赖方向与合规义务，并更新适用的第三方声明。

## 16. 未完成工作及证据状态

此表反映本地核对时的证据范围，状态不替代 §12 或 §13 的出口。原 U 编号保留便于追溯。U1/U2/U4/U5/U7/U8/U12/U13 中属 S16 的部分已于 2026-12-01 随 S16 通过而闭合，闭合证据见 `docs/acceptance/tzs-spec-19-s16-review-v1.4.txt`；各行标的仍是该项首次负责的切片，未因闭合而改派。

| 编号 | 当前所知 | 首次负责定位和出口 |
|---|---|---|
| U1 | WorkBuddy 5.18.2 manifest 声明了已移除的 `ui-settings-plugins`，所查编译 client 未把它作为 runtime require，导出 inject 为 slots/locale | S16.4 当前工件核对引导图、真实依赖与等价服务，记录 E9 是否适用及真实结果 |
| U2 | 受控缺服务会进入 PENDING，生命周期超时及隔离已有定向用例 | S16.3/16.6 补当前真实组合的超时、卸载、再启用证据 |
| U3 | 单主 JS 的文件体积不能代表进入可交互前的总请求 | S22.3 依 §12.5 测真实首屏并存资源清单 |
| U4 | 固定 WorkBuddy Host 存在 pi-ai 静态导入，曾复现缺包和旧兼容导出；实际锁/工件来源已知但仍需验证目标安装闭包 | S16.1 在独立 profile 复现并记录合规性，S17 审核真实安装。缺失前置标阻塞 |
| U5 | 现 staging 清单和产物图有 `ui-cordis` 入口 | S14 已有来源映射证据，S16 查实际运行依赖，保留条目身份 |
| U6 | 当前已生成并接入 Typert 描述符，S15 有 Host 取证 | 产生描述符差异时按 S15.1 对齐接口并回归，旧行数对比只留历史 |
| U7 | 受控 T10 已用实际插件 bytes 验 `conversation.input.right` 的 DOM，真浏览器探针额度角标为 0 | S16.4 在真实会话满足模型/登录/显示条件后实测 |
| U8 | 已有 `bootClient`、带图 SPA、授权传输和外部插件管理。不同运行体的服务作用域与当前产物仍需对账 | S16.2/16.3/16.6 按原七键、全生命周期和真实 Electron 验证 |
| U9 | 在 `context-ame-bridge.ts` 的既有选入链上须确认整句与关键词 fallback 均拿到可信的授权 scope | S18.3 用真实出站和 ledger 完成 F-2 |
| U10 | pruner/spill 已有独立实现，双入口的真实下轮、故障和脱敏是未完成证据 | S18.5/18.6 完成 F-3/F-4/G-2 |
| U11 | T8 待实施且应登记至真正由根测试命令收集的执行入口。§4.2 路径作为命令和报告的唯一规范路径 | S19.1 确认发现计数，H-1/H-2 实际执行 |
| U12 | 同 provider 的目录预热仍短路，排序只按 provider，M9 部分结论来自独立来源夹具 | S16.5 用 T12 同 provider、排序、释放和真实 WorkBuddy 双 API 取证 |
| U13 | 最近核查只见 S15 SHA 的 Electron Host。0.2.0 安装器证据待发布阶段 | S16.6 构建并绑定当前运行工件；S22 另执行标准干净机/双平台门禁 |

---

## 附录 A：DSH `web-app` bundle 中 `dsh-client-*` 命名的 65 包清单

> 另 9 个非 `client-` 命名但声明 `dsh.client` 的包见附录 A.2，合计 **74 个客户端包 / 215,266 行 `src`**。

> 来源：`deepseek-harness-master/packages/bundle/web-app/cordis.patch.yml`（102 行）。LOC 口径：`src/**/*.{ts,tsx}`，排除 `node_modules`/`lib`/`dist`。

| # | 目录 | 包名（去掉 `@deepseek-ai/dsh-client-`） | LOC |
|---|---|---|---|
| 1 | connection | connection | 6,319 |
| 2 | file-upload | file-upload | 1,681 |
| 3 | hmr | hmr | 900 |
| 4 | locale | locale | 2,421 |
| 5 | modules | modules | 7,958 |
| 6 | product-analytics | product-analytics | 1,250 |
| 7 | resources | resources | 991 |
| 8 | shortcuts | shortcuts | 2,756 |
| 9 | ui-account-notifications | ui-account-notifications | 2,199 |
| 10 | ui-agent-preset | ui-agent-preset | 5,817 |
| 11 | ui-agent-team | ui-agent-team | 2,061 |
| 12 | ui-approval | ui-approval | 1,388 |
| 13 | ui-attachment | ui-attachment | 2,153 |
| 14 | ui-brand-official | ui-brand-official | 1,003 |
| 15 | ui-chat | ui-chat | 38,283 |
| 16 | ui-commands | ui-commands | 4,360 |
| 17 | ui-connector-account | ui-connector-account | 1,693 |
| 18 | ui-context-menu | ui-context-menu | 1,756 |
| 19 | ui-conversation | ui-conversation | 37,687 |
| 20 | *extensions/ui-cordis* | ui-cordis | 2,581 |
| 21 | ui-deliverables | ui-deliverables | 5,403 |
| 22 | ui-entry-customization | ui-entry-customization | 534 |
| 23 | ui-file-actions | ui-file-actions | 754 |
| 24 | ui-file-drag | ui-file-drag | 589 |
| 25 | ui-goal | ui-goal | 2,084 |
| 26 | ui-input-trigger | ui-input-trigger | 4,064 |
| 27 | ui-jobs | ui-jobs | 1,992 |
| 28 | ui-layout | ui-layout | 2,923 |
| 29 | ui-message-feedback | ui-message-feedback | 2,848 |
| 30 | ui-model-selection | ui-model-selection | 3,612 |
| 31 | ui-open-in-app | ui-open-in-app | 3,719 |
| 32 | ui-permission-presets | ui-permission-presets | 2,611 |
| 33 | ui-plan | ui-plan | 1,654 |
| 34 | ui-plugin-manager | ui-plugin-manager | 14,762 |
| 35 | ui-reference | ui-reference | 2,164 |
| 36 | ui-renderer | ui-renderer | 8,216 |
| 37 | ui-schedule | ui-schedule | 19,375 |
| 38 | ui-secret-mask | ui-secret-mask | 1,508 |
| 39 | ui-session | ui-session | 1,382 |
| 40 | ui-session-panel | ui-session-panel | 2,228 |
| 41 | ui-session-status | ui-session-status | 2,252 |
| 42 | ui-settings | ui-settings | 2,262 |
| 43 | ui-settings-account | ui-settings-account | 7,646 |
| 44 | ui-settings-agent-loop | ui-settings-agent-loop | 557 |
| 45 | ui-settings-general | ui-settings-general | 4,323 |
| 46 | ui-settings-models | ui-settings-models | 14,145 |
| 47 | ui-settings-session-log | ui-settings-session-log | 362 |
| 48 | ui-settings-shell | ui-settings-shell | 719 |
| 49 | ui-settings-subagent | ui-settings-subagent | 2,241 |
| 50 | ui-settings-web-search | ui-settings-web-search | 3,198 |
| 51 | ui-shortcuts | ui-shortcuts | 2,212 |
| 52 | ui-sidebar | ui-sidebar | 3,747 |
| 53 | ui-sidebar-browser | ui-sidebar-browser | 3,168 |
| 54 | ui-sidebar-documentpreview | ui-sidebar-documentpreview | 15,445 |
| 55 | ui-sidebar-files | ui-sidebar-files | 10,009 |
| 56 | ui-sidebar-right | ui-sidebar-right | 10,467 |
| 57 | ui-sidebar-terminal | ui-sidebar-terminal | 2,278 |
| 58 | ui-skill | ui-skill | 1,522 |
| 59 | ui-subagent | ui-subagent | 4,033 |
| 60 | ui-theme | ui-theme | 5,468 |
| 61 | ui-tool | ui-tool | 12,294 |
| 62 | ui-trajectory | ui-trajectory | 17,834 |
| 63 | ui-user-questions | ui-user-questions | 5,817 |
| 64 | ui-workflow-run | ui-workflow-run | 1,955 |
| 65 | ui-workspace | ui-workspace | 17,970 |

合计 **359,603 行**（`src + tests` 口径：64 包在 `packages/client` = 357,022 + `ui-cordis` 2,581）。

> ⚠ **口径修正**：上表 LOC 含 `tests/`。若只算 `src`，65 个 `dsh-client-*` 命名包 = **163,657 行**。含 A.2 的 9 个非 `client-` 命名包则 = **215,266 行**。§4.1 D8 的工量按 `src` 计。

**不在 `web-app` bundle 的 11 包（53,702 行，`src+tests` 口径）**：`config` 76、`script-realm` 218、`script-realm-iframe` 435、`store` 698、`ui-directory-picker-browse` 3,323、`ui-directory-picker-native` 494、`ui-dockkit` 9,529、`ui-plugin-market` 3,633、`ui-primitives` 30,025、`ui-slots` 2,982、`web` 2,289。经实测这些包**都不声明 `dsh.client`**（`ui-slots`/`ui-primitives`/`ui-dockkit`/`store`/`web` 的 `package.json` 无 `dsh` 段），是纯库，由 `client-web` 的 `PLATFORM_MODULES` 直接导出——所以它们不是「被排除的插件」，而是启动器的常量表。`ui-plugin-market`、`ui-directory-picker-*`、`script-realm*`、`config` 是真可选插件，V2 再议。

### 附录 A.2：bundle 内 9 个非 `dsh-client-*` 命名、但声明了 `dsh.client` 的包

这 9 个包在 `web-app` bundle 里，且都要往浏览器送货，漏掉它们会导致对应 UI 缺服务而停在 `client_mounting`：

| 包 | 目录 | `src` LOC | 作用 |
|---|---|---|---|
| `@deepseek-ai/dsh-api-remotes` | `api/remotes` | 479 | 各域 remote 描述符聚合 |
| `@deepseek-ai/dsh-api-session-controller` | `api/session-controller` | 9,739 | 会话 RPC（客户端最依赖） |
| `@deepseek-ai/dsh-api-terminal-controller` | `api/terminal-controller` | 2,873 | 终端 RPC |
| `@deepseek-ai/dsh-api-workspace-controller` | `api/workspace-controller` | 1,973 | 工作区 RPC |
| `@deepseek-ai/dsh-api-workspace-files` | `api/workspace-files` | 1,659 | 工作区文件 RPC |
| `@deepseek-ai/dsh-api-job-controller` | `api/job-controller` | 1,005 | 任务 RPC |
| `@deepseek-ai/dsh-cordis-client-runner` | `extensions/cordis-client-runner` | 9,939 | 动态双子包（host+client）的浏览器半边 |
| `@deepseek-ai/dsh-session-log-export` | `session-query/session-log-export` | 2,023 | 会话日志导出 UI |
| `@deepseek-ai/dsh-message-quotes` | `session/message-quotes` | 216 | 消息引用 UI |

合计 **29,906 行 `src`**。另 `api/gateway`、`api/remote-access`、`typert/registry` 三个 RPC 底座在 **`bundle/base`**（不是 `web-app`），必须一并迁，否则上面 9 个包全部缺 inject。

## 附录 B：九包逐一对比矩阵

口径：`src` 行数，排除 `node_modules`/`lib`/`dist*`/`build`/`coverage`/`out`。

| 素材 | 文件 | 行数 | Tzs 已用 | 缺口 | 判定 |
|---|---|---|---|---|---|
| **DSH** `deepseek-harness-master` | 6,307 | 1,404,694 | 165 / 391 包（256,003 行 = 18%） | bundle 内 74 个客户端包、api 5 包、typert 4 包、host 若干 | **本次主移植源**。按附录 A/A.2 补客户端，按 §4.1 D9/D10 补 RPC |
| **CC** `claude-code-main` | 3,260 | 85,319 | 7 mods 全搬（easel 1,786 文件 / diff-view 846 / policy-seat 273 / telemetry 271 / agents-md 75 / compliance 22） | `sec-default` 未搬 | **已足够**。CC 引擎闭源，只有 mods 与类型。`sec-default` 是否需要待 boss 定 |
| **SA** `superagent/dsh-superagent-prototype-main` | 178 | 30,675 | 0 直接搬 | 全部 | **按规格重写，不搬**。Tzs `engine.ts` 2,468 行 vs SA 271 行，已是不同实现。硬搬会破坏单写者纪律 |
| **SA2** `dsh-superagent-v2-dev` | 2,147 | 430,915 | 0 | 全部 | **不搬**。仅参考 Watchdog Finding 契约 |
| **SIG** `sig-main` | 223 | 61,523 | 0 | 全部 | **不搬**。云端 DO 架构与桌面本地优先冲突 |
| **plugins-main** | 186 | 42,217 | 3（advisor / ralph-loop / thermos） | 11 个插件（orchestrate、pr-review-canvas、docs-canvas、continual-learning、create-plugin、pstack、dyl-stack、teaching、harness、agent-compatibility、cli-for-agent） | **待评估**。逐个走 §7 R7 四问。`orchestrate` 与 Tzs 双模式冲突，预先判定 F6 |
| **skills-main** | 3 | 185 | 27（engineering 20 + productivity 7） | `in-progress/` 8 + `misc/` 4 | **补搬 12 个**。技能是纯 markdown，按 F4 复制并注明来源即可 |
| **EGM** `elephant-goldfish-model-main` | 42 | 8,775 | 全搬（8 skills + 10 agents + 5 standards） | 无 | **已完成** |
| **sqlite-vec** | 122 | 37,628 | 0 | 全部 | **不用**。AME 走 FTS5，`00-specification-v3 §2.2` 已排除向量检索 |
| **ponytail** | 60 | 11,877 | 0 | 全部 | **按 §附录 D 移植**，仅取 46 KB 核心 |

## 附录 C：独立性清理清单

`node tools/identity/gate.mjs .` 当前 **GATE PASS 0 命中**（白名单覆盖 `feasibility-study/` 与 `tools/`）。但源码层仍有非门禁项残留：

| 类别 | 命中数 | 处置 |
|---|---|---|
| `dsh-` 字面量 | 679 | **分三档**：① JSDoc 里的上游包名引用 → 改为「上游对应包」文字，不写包名。② 错误消息里的 `dsh-session-persistence` 等 → 改 `@tzs/session-persistence`。③ 兼容层读取（`engines.dsh`、`manifest.dsh.client.external`）→ **保留**，加注释说明 |
| `@deepseek-ai` 导入/映射 | 384 | 除 `compat/module-aliases.ts`、`client/web/src/compat-aliases.ts`、`THIRD_PARTY_NOTICES.md` 三处白名单外，其余改 `@tzs/*` |
| `DSH_` 环境变量 | 85 | 全部改 `TZS_`。兼容层保留 `DSH_*` 读取作为回退 |
| `~/.dsh` 路径 | 38 | 全部改 `~/.tzs`。`importExistingPools` 的 `~/.dsh` 探测是**故意保留**的一次性迁移路径，保留并加注释 |
| `__ModuleLoader__` / `__DSH_BOOT__` | 28 | 主用 `__TZS_BOOT__`。`__ModuleLoader__` 作为第三方兼容别名保留 |
| 硬编码盘符 | 18 | 全部改环境变量 + `undefined` 默认。见 §7 R12 |
| `DeepSeek_Harness` 本机目录 | 见 R15 | 本机 DSH 安装目录与工作根只读。产品源码不得保留默认兜底路径；施工需要其中的工件时复制到隔离目录，禁止移动或原地改写。见 §7 R15 |

## 附录 D：ponytail 移植规格（两档）

### D.1 取什么

| 源文件 | 大小 | 用途 | 处置 |
|---|---|---|---|
| `skills/ponytail/SKILL.md` | 3,496 B | 规则正本 | **全文取**，去 frontmatter，去 Levels 表（只留 full） |
| `AGENTS.md` | 2,721 B | 压缩版 | **不取**（与 SKILL.md 重复） |
| `hooks/ponytail-instructions.js` | 5,565 B | 注入逻辑 | **不取**（正则过滤档位表格的逻辑随档位一起砍。只参考其 fallback 思路） |
| `hooks/ponytail-config.js` | 5,911 B | 配置读取 | **不取**（改 settings） |
| `hooks/ponytail-mode-tracker.js` | 9,912 B | 档位状态机 | **不取**（改 session settings） |
| `skills/ponytail-{review,audit,debt}/SKILL.md` | 12,329 B | 三个子命令 | **取**，改为 Tzs `/ponytail-review`、`/ponytail-audit`、`/ponytail-debt` |
| `hooks/ponytail-runtime.js` | 7,751 B | 宿主嗅探 | **不取**（Tzs 单宿主） |
| `hooks/band/*` | — | 成本面板 | **不取**（V2 再议） |
| `benchmarks/`、`assets/`、`i18n/`、15 个宿主目录、`commands/*.toml` | — | — | **不取** |

取用比例：**约 16 KB / 11.7 MB = 0.14%**。

### D.2 产出结构

```
mods/tzs-ponytail/
  .tzs-plugin/plugin.json        # userConfig: level('off'|'full', default 'full')
  hooks/hooks.json               # {"modules":["./register.ts"]}
  hooks/register.ts              # session.start / prompt.context / agent.spawn / tools.post-execute
  hooks/rules.ts                 # 规则正本（来自 SKILL.md 全文）
  hooks/debt.ts                  # shortcut: 扫描
  tests/mode.spec.ts
```

### D.3 三处必须重写

1. **档位存储**：原版写 `$CLAUDE_CONFIG_DIR/.ponytail-active` flag 文件，进程级。Tzs 改 `settings` 的 session 命名空间，`superagent` worker 不继承。
2. **结尾三行**：原版靠提示词自觉。Tzs 在呈现层（`agent-tool-presentation` + `client/panel`）渲染固定区块，模型不写也有。
3. **`shortcut:` 台账**：原版 `ponytail-debt` 是模型扫仓。Tzs 做成 `tools.post-execute` 自动收集 + UI 可读。

### D.4 必解的内部矛盾

原版阶梯第 2 级「代码库已有就用现成的」在 183 包 / 25.6 万行的 Tzs 里会逼模型翻包找复用。Tzs 版改写为：

> 复用判定以 `package.json` 的 `description` 与导出签名为准，**不以名字像为准**。跨 `packages/<域>/` 边界复用需显式说明契约一致性。找不到就按第七条做最小实现，不要为了复用而引入耦合。

## 附录 E：复用门禁规格

### E.1 检查什么

对每个**新增**的 `.ts`/`.tsx` 文件（`git diff --diff-filter=A`，Tzs 无 git 时用 mtime 窗口或 `--since` 参数）：

1. 首个非空注释块内存在 `复用形态: F<n> | 来源: <path>:<file>:<line>`：
   - `n ∈ {1,2,4,5}` 时，path 必须真实存在、该行存在 → 通过。
   - `n === 3`（别名挂载）只在 `packages/platform/compat/**` 与 `packages/client/web/src/compat-aliases.ts` 内合法，其他位置 → 失败并提示「别名不是移植，见 §7 R7 假复用第 3 条」。
2. `复用形态: F6 | 四问全否：...` 且四问各有非空理由（以 `Q1`/`Q2`/`Q3`/`Q4` 为行首） → 通过，计入「自造」台账。
3. `// reuse-exempt: <理由>`（理由 ≥ 10 字符） → 通过并计入汇总。
4. 否则 → 失败，输出：

```
check:reuse FAIL — 3 个新文件缺少复用证据
  packages/foo/src/bar.ts
    需要: "复用形态: F<n> | 来源: <path>:<file>:<line>"  或  "复用形态: F6 | 四问全否：Q1..Q4"
    参见: TZS.md §复用优先 / TZS-SPEC-19 §7 R7
```

### E.1b 形态与依赖方向的一致性检查（Q2 的唯一兜底）

`.oxlintrc.json` 实测 `plugins: []`、`categories.correctness: "off"`、ignorePatterns 含 `vendor/**`，**没有任何 import 边界 / 依赖方向规则**（grep `no-restricted|import/|boundaries|dependencies` 零命中）。因此 Q2 只能由 `check:reuse` 自带：

1. 从证据行的 `来源` 取源包路径，与本文件所在包路径比对。
2. 逆流判定（仅四条，够用且不会误伤）：`packages/util/**` 不得引用 `packages/{agent,orchestration,client,host,session}/**`。`packages/{agent,orchestration,client,host,session}/**` 不得引用 `apps/**`。`packages/**` 不得引用 `apps/**`。`packages/platform/**` 不得引用 `packages/agent/**`。
3. 命中逆流 → 失败，输出「F2 形态非法：<from> → <to> 为逆流复用，改用 F4/F5 或调整分层」。
4. 不检查运行时 `import` 语句本身（那是 `tsc`/打包器的事），只检查**证据行声明的复用关系**——这避免把门禁做成第二个 bundler。

### E.2 不检查什么

- `feasibility-study/**`、`tools/**`、`docs/**`
- `**/tests/**`、`**/*.spec.ts`
- 生成物（`lib/**`、`*.d.ts`、`docs/cordis-api/catalog.txt`）
- 单个文件 < 20 行（纯配置与再导出）

### E.3 与 identity gate 的关系

两者共用 `scripts/run-gates.ts` 的并行调度。`check:reuse` 排在 `check:identity` 之后，避免与别名白名单判定冲突。

## 附录 F：ContextForge / AME 接线缺口与验收

### F.1 现状判定（三层取证）

| 模块 | 有代码 | 接进主链路 | 有测试 | 判定 |
|---|---|---|---|---|
| CF TokenCalibrator（M7） | ✅ | 有调用与组件测试，按 T5 取证 | ✅ | 待端到端核对 |
| CF Budget Planner（M2） | ✅ | 有调用与组件测试，按 T5 取证 | ✅ | 待端到端核对 |
| CF Multi-Source Ranker（M3） | ✅ | ⚠ 仅旧 coding-agent 适配器有完整调用，桌面 Worker 路径待接 | ✅ | **半接** |
| CF Snapshot Validator（M5） | ✅ | ⚠ 仅旧 coding-agent 适配器有完整调用，桌面 Worker 路径待接 | ✅ | **半接** |
| CF Evaluation（M6） | ✅ | ⚠ 无产品调用 | ✅ | **半接** |
| CF Selection Ledger（M1） | ✅ | ❌ 主链路从未 `new SelectionLedger()` | ✅ | **断线** |
| AME store / search / consolidate / inject / tools | ✅ | ✅ `agent-loop/src/index.ts:351` | ✅ | **完成** |
| Compaction 五包 | ✅ | ❌ 产品未挂载 | ✅（但只在测试里挂） | **断线** |
| `/compact` 命令 | ✅ | 占位分支，未调用引擎 | 无真压缩验收 | 待替换 |

### F.2 补线动作

| 动作 | 位置 | 验收 |
|---|---|---|
| Direct Chat 装配 `BasicCompactionEngine` + `ToolResultPruner` | `apps/desktop-host/src/direct-chat.ts:1725-1740` | T4 |
| Direct Chat 和实际桌面 Worker 走同一 `buildContextForModel` | 共享 Agent Loop 的模型调用前，`observeAssistantUsage` 保留作调用后校准 | T5 |
| 主链路创建 `SelectionLedger` 并 `record()` | `packages/agent/agent-loop/src/agent.ts:593` 附近 | T5，`/health` 可见 ledger 行数 |
| `/compact` 由 `@tzs/command-compact` 的 `executeCompact` 通过 `ctx.compaction.compactNow` 到真实压缩引擎 | `packages/context/command-compact/src/index.ts`、Direct Chat 与共享 Agent Loop 的注册和服务装配 | T4，token 真实下降 |
| plugin-host 同步挂载 | `apps/desktop-host/src/plugin-host.ts:ensureLoader()` | T6 |

### F.3 不得做的事

- 不得把 `events.length * N` 保留为「估算」分支——直接删掉，只留真实现。
- 不得在 `CompactionEngine` 未挂载时返回成功文案（§7 R5）。
- 不得让 Direct Chat 与 SuperAgent 用两套不同的预算算法（§7 R4）。
