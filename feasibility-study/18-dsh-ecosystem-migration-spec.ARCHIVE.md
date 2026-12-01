# 18 — Tzs 完整移植 DSH 生态 + 缺陷修复 · 规格说明书

- 文档编号：TZS-SPEC-18
- 版本：1.0
- 日期：2026-11-28
- 状态：待实施（Draft → Review）
- 上游依据：`00-specification-v3.md`（v3.0 主规格）、`13-development-roadmap.md`（M0–M7）、`14-final-feasibility-report.md`
- 本文定位：**不替代** `00-specification-v3.md`，只覆盖它之后新暴露的一块——「外部 DSH 插件生态的真实装入」与「已实测的七个阻断缺陷」。凡本文与 v3 冲突，以本文为准；本文未提的，仍按 v3 执行。

---

## 0. 结论先行

三句话：

1. **Tzs 有「读」层叠，没有「写」层叠，也没有「装」这个动作。** `packages/platform/app-boot` 十二个文件把 DSH 的 profile 层叠（bundle patches → profile patch → home patch → overlays → telemetry patch）与 `installation-first` 解析逐行移植完毕，函数名与 DSH 同名同序；但 `writeProfileManifest`（`profile.ts:253`）与 `initProfile`（`:156`）在全仓**零调用者**（只被 `app-boot/src/index.ts:53` re-export 出去），`selectBundle` 这个 DSH 概念在 Tzs 里根本不存在——bundles 数组至今没有写入路径。同时 `packages/platform/compat` 与 `apps/desktop-host` 全域没有任何 `pnpm add` 子进程、没有 `RESTORED_FILES` 快照、没有 `failedAt:'spec-host'` 预检、没有 before/after 依赖差判 `ambiguous-install`：`PluginInstaller` 是审批桩，不落盘不装包。所以「装入」的三层里，**包层与层叠层的写侧全是从零新增**。至于 `profiles/*/package.json` 里从来没有那两个上游插件，直接原因是 `apps/desktop-host/src/llm-runtime.ts` 用 `await ctx.plugin(createWorkBuddyPlugin(...))` 把它们**硬编码成内置模块**替代掉了。
2. **装不进去的原因有三层，一层比一层深。** 表层是 `pnpm` 严格布局下模块别名找不到传递依赖（`Cannot find package '@tzs/util-values'`）；中层是 `DesktopPluginHost` 起了**第二个 Cordis Context 与第二个 LlmService**，且 `availableServices` 里没有 `settings`——插件 `inject = ['llm','settings']` 会永久 PENDING；深层是客户端根本没有那批槽位与服务（`configForms` / `layout` / `pluginNavigation` / `plugins.bundle.config` / `conversation.input.right` / `shell.quota-notice` 均零命中）。
3. **账号池没加载不是路径写错，是格式不认识。** `importExistingPools()` 的候选根已经包含 `~/.dsh`，但它只认四种形状，没有一种匹配 `workbuddy-vault/cn/<id>.json` 的 `{version, accountId, refreshedAtMs, auth, account}` 嵌套，也不认 `channel-pack/state.json` 的索引结构。

---

## 1. 目标

### 1.1 主目标

| 编号 | 目标 | 判定方式 |
|---|---|---|
| G1 | **完整移植 DSH 生态装入模型**：包层（`dsh.bundle.patch`）→ 层叠层（`dsh.profile.bundles`）→ 运行层（patch `insert` + `dsh.client` 被扫进 `window.__TZS_BOOT__`）三处齐全，少一处即视为半装 | 装入 `dsh-connect-workbuddy@5.18.2` 与 `dsh-our-free-model@2.8.0` **不改源码**即可运行 |
| G2 | **外部插件成为 LLM 供应商的第一等公民**：桌面宿主不再抢注 provider，`/llm/providers`、`/llm/models`、Direct Chat、WorkerRuntime 看到的供应商集合完全一致 | 卸载内置硬编码后功能不退化 |
| G3 | **本机账号池零迁移可用**：`~/.dsh/workbuddy-vault/{cn,global}` 与 `~/.dsh/channel-pack/state.json` 能被原生读取，不产生写回、不破坏原目录 | 23 CN + 2 Global + 15 Channel-Pack 账号全部出现在 `/llm/pools` |
| G4 | **客户端槽位对齐真实插件**：插件 `lib/client.js` 声明的槽位在 Tzs 里能被注册、被渲染、被 `inject` 注入 | 四张截图对应的 UI 元素全部出现 |
| G5 | **门禁不退化**：13 项强制门禁 + `check:identity` 0 命中 + 离线 NSIS 包可装机 | CI 全绿，`Tzs-Setup-*-x64.exe` 静默安装后界面核验通过 |

### 1.2 成功的样子（一句话）

打开 Tzs → 插件面板里 `DSH Connect WorkBuddy` 与 `Our Free Model` 是两张**外部插件卡片**（不是内置开关）→ 点开有各自的配置页 → 模型选择器里按 Provider 分组、可搜索 → 对话输入框右上角有 `WB CN · 1,150 · 1 新模型` 胶囊 → 积分角标显示促销倍率 → 全部数据来自 `~/.dsh` 里已有的账号。

---

## 2. 范围

### 2.1 纳入范围（八条）

| # | 范围 | 归属切片 |
|---|---|---|
| N1 | 宿主模块别名解析层：让外部插件解析全量 `@tzs/*`，不受 pnpm 隔离限制 | S13 |
| N2 | `DesktopPluginHost` 与桌面宿主**共用**一份 Cordis Context 与一份 `LlmService`；补齐 `settings` 等服务 | S13 |
| N3 | `@tzs/llm` 的 `registerAdapter` → `listProviders` / `listModels` / `resolveModel` 双向打通 | S13 |
| N4 | `llm-runtime.ts` 去硬编码，改为「底层包保留、默认不抢注」 | S14 |
| N5 | profile 层：把两个上游包写成真正的 bundle（`tzs.bundle.patch` + `tzs.profile.bundles`） | S14 |
| N6 | 本机插件与账号池自动发现：扫 `~/.dsh/profiles/*/package.json` 的 `link:` + 补 `workbuddy-vault` / `channel-pack/state.json` 格式 | S15 |
| N7 | 客户端槽位与服务：`configForms`、`layout`、`pluginNavigation`、`inject()` props、十个槽位名、可搜索分组模型选择器 | S16 |
| N8 | 全链路集成测试（真实两个插件 + 全部账号 + 全槽位）+ 门禁重跑 + 离线包重验 | S17 / S18 |

### 2.2 不纳入范围（显式排除）

- **不改上游插件一行源码。** `dsh-connect-workbuddy` 与 `dsh-our-free-model` 保持 `node_modules` 里原样；一切适配在 Tzs 侧完成。违反此条即失去「生态兼容」的意义。
- 不做 DeepSeek 账号体系、官方市场、遥测默认端点（继承 v3 §2.2）。
- 不做进程级不可信插件硬沙箱（v3 §2.2 已定：权限声明 + 安装审批 + Guard/Intercept）。
- 不改 `vendor/` 九包。
- 不做向量检索 / Embedding（v3 §2.2）。
- 不重写 `SettingsModal.tsx` 的整体布局，只补槽位与服务（重写在 S16 之外的后续里程碑）。
- 不引入新的 npm 运行时依赖。若确需，须在评审时单独列出并说明为什么现有依赖不够。

### 2.3 与「接入计划」三条的映射

| boss 原话 | 本文落点 |
|---|---|
| 1. 完整移植 dsh 的生态 | §5.1 三层装入契约 + §8.1 装入流程 + S13/S14 |
| 2. 将已发现的问题修复 | §0 七缺陷 + §10 异常表 + S13–S16 |
| 3. 参考逻辑（装入逻辑 + plugin_manager） | §7 业务规则 R1–R9、§8.3 状态机、§13 回滚语义 |

---

## 3. 假设与依赖

### 3.1 环境基线（实测）

| 项 | 值 | 来源 |
|---|---|---|
| OS | Windows 10/11 x64，16 GiB RAM | v3 §3.2 |
| Node | 24.22.3（`D:\PATH\node\node.exe`），`engines >= 24.9.0` | 根 `package.json` |
| pnpm | 11.28.5（`packageManager` 锁定） | 根 `package.json` |
| TypeScript | 6.0.x | 根 devDeps |
| Electron | 44.7.0 | 规格 §3 |
| 构建 | `pnpm exec tsx scripts/build.ts --serial`（16 GiB 下必须 serial） | v3 §3.2 |
| 测试 | `pnpm vitest run --pool=threads --maxWorkers=2` | v3 §3.2 |

### 3.2 上游插件版本锁定

| 插件 | 版本 | 路径 | 关键声明 |
|---|---|---|---|
| `dsh-connect-workbuddy` | 5.18.2 (MIT, Copyright (c) 2026 LaoDing) | `D:/DeepSeek_Harness_tools/plugins/dsh-connect-workbuddy-main/dsh-connect-workbuddy-main` | `dsh.bundle.patch: "./cordis.patch.yml"`；`dsh.client.inject: ["@deepseek-ai/dsh-client-ui-settings","-ui-slots","-ui-settings-plugins","-locale"]`，`platform: "web"`；`exports["./client"]: "./lib/client.js"` |
| `dsh-our-free-model` | 2.8.0 (MIT) | `D:/DeepSeek_Harness_tools/plugins/dsh-our-free-model-main/dsh-our-free-model-main` | `dsh.bundle.patch: "./cordis.patch.yml"`；`dsh.client.inject: ["@deepseek-ai/dsh-client-ui-slots","-locale"]`；`exports["./client"]: "./client.js"`（根目录，非 `lib/`） |

两者的 `peerDependencies` 对 `@deepseek-ai/*` 的要求统一是 `>=0.1.7-rc.1 <0.3.0-0`——**这条 range 必须能被 `0.2.2-rc.5` 满足**，`packages/platform/compat/src/preflight.ts` 的 `DSH_BASELINE_VERSION` 就是靠它判兼容。

### 3.3 DSH 契约基线

`0.2.2-rc.5`（v3 已锁 A 级契约）。本次需要额外遵守的三条 DSH 原文契约：

1. `resolveBundleDir` 的 installation-first：注释原文 *"The installation-first order is the contract that `@deepseek-ai/dsh-base` (and every other in-box bundle) always comes from the same installation as the running dsh, never from a profile-local copy."* → Tzs 版 `packages/platform/app-boot/src/profile.ts:320` 同构。
2. `composeEntries` 必须与 boot include 是同一次 `applyEntryPatches` 调用，否则 flag 推导与 config dump 看到的树不一致。
3. 遥测开关「宁可误关不可误开」：任意非空值（含 `'0'`/`'false'`）都算禁用。

### 3.4 可复用的既有事实（省掉的工作量）

| 事实 | 代码锚点 | 结论 |
|---|---|---|
| profile 层叠已完整移植 | `packages/platform/app-boot/src/profile.ts`（`bundlePatchFiles:51` / `bundlePatchPaths:66` / `ProfileLayer:71` / `Profile:83` / `SkippedBundle:99` / `reportSkippedBundles:111` / `resolveBundleDir:320` / `loadProfileDirectory:348` / `loadProfile:398` / `composeEntries:420`）、`profile-context.ts`（`readProfilePatches`，顺序 bundle → profile → home → overlays → telemetry） | **不重写**，直接复用 |
| 内层同名子目录穿透已实现 | `packages/platform/compat/src/host-loader.ts:254` `resolveSingleNestedPluginDir` | **不实现**，只需验证 |
| Config schema 初始化已实现 | `host-loader.ts:471` `resolveInitialPluginConfig(configSchema, baseExplicit)` | 缺的是**持久化来源**，不是初始化本身 |
| `settings` 服务完整 | `packages/platform/settings/src/index.ts:223` `SettingsForms`，`configure/get writable/documentPath/prepareDocument/describe/update/replace/mutate`，`SettingsConflictError`(`code='SETTINGS_CONFLICT'`) | **只缺挂载** |
| 客户端 `inject()` 已实现 | `packages/client/web/src/index.ts` `TzsSlotService.inject(_slotName, factory)` | 只缺**调用方与 props 传递** |
| `tzs./dsh.` 双读回退 | `packages/platform/app-boot/src/index.ts:397` `manifest.tzs?.profile?.bundles ?? manifest.dsh?.profile?.bundles ?? []`；`:29-34` `pkg.tzs ?? pkg.dsh` | 外部 DSH 插件的 `dsh` 字段**已经能读** |
| 九态加载状态机已实现 | `packages/platform/compat/src/host-loader.ts:26-38` `EXTERNAL_PLUGIN_STATES` | 状态枚举不新增，只补转移 |
| 装入审批与幂等已实现 | `packages/platform/compat/src/installer.ts:207` `PluginInstaller.install()` 六步（幂等 → 已装冲突 → 并发冲突 → 权限解析 → 兼容预检 422 → 审批门） | **是审批桩**：不跑 pnpm、不落盘、不写 bundles |

### 3.4b 明确为零实现的部分（本次必须从零写）

| 缺口 | 证据 |
|---|---|
| 包层安装（pnpm 子进程 + `RESTORED_FILES` 快照 + `spec-host` 预检 + before/after 依赖差） | `packages/platform/compat/src/**` 与 `apps/desktop-host/src/**` 全域 grep `pnpm\|spawn(\|execFile` 仅命中 `module-aliases.ts:283`（`pnpm-workspace.yaml` 存在性判断）与 `direct-chat.ts:938`（PTY 起 shell） |
| 层叠层写入（`selectBundle` / `bundleRows` / `publishAndReload`） | `grep writeProfileManifest\|initProfile(\|selectBundle` 只命中 `profile.ts:156`、`:253` 定义与 `app-boot/src/index.ts:53` re-export；无任何调用者 |
| 插件目录自动发现（`~/.dsh/profiles/*/package.json` 的 `link:`、`D:\DeepSeek_Harness_tools\plugins`） | `apps/desktop-host/src/workbench.ts:105` `discoverExternalPlugins` 只扫 `<stateDir>/plugins` 与 `getLocalPluginPaths()` |
| 账号池两新形状（`workbuddy-vault` 嵌套、`channel-pack/state.json` 索引） | `apps/desktop-host/src/llm-runtime.ts` `importExistingPools` 四类识别都不匹配 |
| 客户端十个槽位 + `configForms`/`layout`/`pluginNavigation` 三服务 | `grep configForms\|pluginNavigation\|whileServed` 全仓零命中；`apps/web` 只注册 `sidebar.brand.*` 与 `conversation.hero.brand.mark` 四处 |

### 3.5 假设（每条附证伪影响）

| # | 假设 | 若证伪 |
|---|---|---|
| A1 | 两个上游插件的 `lib/` 产物是已构建好的（`dsh-connect-workbuddy` 有 `lib/`，`our-free-model` 有根 `client.js`），无需在装机环境跑 `tsdown` | 必须在 Tzs 侧提供构建前置步骤，或要求用户在插件目录跑 `pnpm build` |
| A2 | 两个插件只通过 `ctx.llm.registerAdapter` 与 `ctx.settings` 两个外部服务工作，不直接摸 `ctx.loader` | `plugin-host.ts` 那段 `hostCtx.reflect.accessor('loader', { get: () => undefined })` 的兜底不够，需补更多 accessor |
| A3 | 插件的客户端 bundle 只依赖 `PLATFORM_MODULES` 里的模块（react / react-dom / cordis / zod / react-virtual / client-store / ui-slots / ui-primitives / ui-dockkit）+ 四个 `dsh.client.inject` | 需要扩充 `PLATFORM_MODULES` 或提供 shim |
| A4 | `~/.dsh/workbuddy-vault/{cn,global}/*.json` 与 `channel-pack/state.json` 在插件运行期间不会被写出（只读消费） | Tzs 侧读取必须加只读保护与 mtime 校验，且明确「写入者仍是插件」 |
| A5 | `0.2.2-rc.5` 能 satisfies 两个插件的 peer range | 需在 `preflight.ts` 增加豁免表 `readProfileVersionExemptions` |
| A6 | 22 天内完成的 183 包代码可被增量扩展，不需要回归重构 | 若某个包接口不稳，先冻结该包再改 |
| A7 | 用户机器上只有一个 DSH 安装（`~/.dsh`），不存在多份冲突 | 需按 profile 名隔离读取 |
| A8 | 外部插件的 `dsh.client.inject` 里列的包在 Tzs 里都能用 `@deepseek-ai/* → @tzs/*` 映射到 | 需补 `module-aliases.ts` 映射表（当前 177 条） |

### 3.6 待确认（实施前必须给出结论）

| # | 问题 | 影响 |
|---|---|---|
| U1 | `@earendil-works/pi-ai`（`dsh-connect-workbuddy` 的可选 peer）在 Tzs 里要不要提供？ | 不提供则 `dsh-llm-pi-ai` 的路径走不通，WorkBuddy 只能走 `native` 通道 |
| U2 | `@deepseek-ai/dsh-client-ui-renderer` 在插件 peer 里存在，但 Tzs 的 `PLATFORM_MODULES` 里没有对应项 | 客户端 bundle 可能 `require('@deepseek-ai/dsh-client-ui-renderer')` 失败 |
| U3 | `@deepseek-ai/dsh-client-ui-settings-plugins` 对应 Tzs 的哪个包（`plugins.bundle.config` / `plugins.row.config` 的宿主） | 决定 S16 是新建包还是扩 `client/panel` |
| U4 | `shell.quota-notice` 的语义：workbuddy 明确说「这条链的语义是接管整个界面，不是加装饰」，遂一律拒收 | Tzs 侧必须**照抄这个语义**，否则插件行为与 DSH 下不一致 |
| U5 | `settings` 文档落盘位置：DSH 是 `settings.yaml`（有 `LEGACY_SECTION_ENTRIES` 迁移），Tzs 用哪个文件 | 决定 §5.6 |
| U6 | 插件 `postinstall`/`prepare` 脚本是否在 Tzs 装机路径上执行 | 影响离线包安全边界 |

---

## 4. 交付物

### 4.1 代码交付物

| 编号 | 路径 | 类型 | 说明 | 验收 |
|---|---|---|---|---|
| D1 | `packages/platform/compat/src/module-aliases.ts` | 改 | anchor 采集增加 `packages/*/*/package.json` 绝对路径直注册；`registerPkgJson` 优先级改为 `packages/` > `node_modules/@tzs` | `Cannot find package '@tzs/util-values'` 消失 |
| D2 | `apps/desktop-host/src/plugin-host.ts` | 改 | 接受**外部注入**的 Cordis Context 与 `LlmService`；`await hostCtx.plugin(SettingsForms)`；`availableServices` 扩到 12 项 | `/llm/providers` 数量 = 插件注册数 + 内置数 |
| D3 | `packages/agent/llm/src/registry.ts` | 改 | `listModels(filter)` 合并 `this.adapters`；`listProviders()` 保持现有合并逻辑 | 外部 provider 的模型出现在 `/llm/models` |
| D4 | `apps/desktop-host/src/llm-runtime.ts` | 改 | 删除 `ctx.plugin(createWorkBuddyPlugin(...))` / `createOurFreeModelPlugin(...)` 的默认抢注；保留 pool/vault 实例供「导入」路径使用 | 启动日志不再出现内置 provider 注册 |
| D5 | `apps/desktop-host/src/index.ts` | 改 | 把 `pluginHost` 接到 `llmRuntime.ctx` / `llmRuntime.llm`；启动顺序改为 llm → pluginHost → bootstrap | Host 启动无循环依赖 |
| D6 | `apps/desktop-host/src/workbench.ts` | 改 | `discoverExternalPlugins()` 增加 `~/.dsh/profiles/*/package.json` 的 `link:` 扫描与 `D:\DeepSeek_Harness_tools\plugins`（可配置） | 插件面板自动出现两张外部卡片 |
| D7 | `apps/desktop-host/src/account-import.ts`（新） | 新 | `workbuddy-vault/{cn,global}` 与 `channel-pack/state.json` 的**只读**解析器 | 23 + 2 + 15 账号进池 |
| D8 | `packages/client/web/src/index.ts` | 改 | 新增 `configForms`、`layout`、`pluginNavigation` 三个服务；`PLATFORM_MODULES` 增加所需模块 | 插件 `client.js` 的 `require` 全部成功 |
| D9 | `apps/web/src/views/PluginsView.tsx` | 改 | 渲染 `plugins.bundle.config` / `plugins.row.config`（KEYED，`entryKey: pluginId`） | 截图 1 复现 |
| D10 | `apps/web/src/views/SettingsModal.tsx` | 改 | `settings.section` 传 `inject()` props；新增 `settings.onboarding` | 截图 2 复现 |
| D11 | `apps/web/src/views/DirectChatView.tsx` | 改 | `useProjection('modelSelection')` + `conversation.input.right` + `conversation.input.model.label` + `conversation.composer.dock`；模型 `<select>` 换可搜索分组弹窗 | 截图 3 / 4 复现 |
| D12 | `apps/web/src/shell/AppShell.tsx` | 改 | 挂 `sidebar.panellist`、`main`、`shell.quota-notice` | 侧栏与主区可被插件占用 |
| D13 | `profiles/desktop/package.json`（新） | 新 | `tzs.profile.bundles: ["dsh-connect-workbuddy","dsh-our-free-model"]` | `tzs --profile desktop` 起得来 |
| D14 | `profiles/desktop/cordis.patch.yml`（新） | 新 | 空补丁层模板（注释说明它是「每层之后的那一层」） | 加载无报错 |
| D15 | `packages/platform/compat/src/installer.ts` → 拆成 `installer.ts`（审批桩，保留）+ `bundle-installer.ts`（新，真装包） | 改+新 | 包层与层叠层写侧全部**从零新增**：`pnpm add` 子进程、`RESTORED_FILES` 快照/还原、git 连通性预检 `failedAt:'spec-host'`、before/after 依赖差判 `ambiguous-install`、`selectBundle`（`writeProfileManifest` 的首个调用者）、`bundleRows`、`publishAndReload`、结果四态（见 §8.1） | 装入/卸载/回滚三态可测；`grep selectBundle` 从 0 命中变为有实现+有调用 |
| D16 | `packages/platform/app-boot/src/profile.ts` | 改 | 新增 `export function selectBundle(dir: string, packageName: string, selected: boolean): ProfileManifest`（唯一写入口，内部只调 `writeProfileManifest`）与 `export function bundleRows(packageDir: string, entryId: string): EntryOptions[]` | 与 DSH `plugin_manager` 的 `selectBundle`（`index.ts:1270-1291`）/`bundleRows`（`:1293-1298`）语义对齐 |

### 4.2 测试交付物

| 编号 | 路径 | 覆盖 |
|---|---|---|
| T1 | `packages/platform/compat/tests/module-aliases-transitive.spec.ts` | 外部插件目录下的传递依赖解析 |
| T2 | `apps/desktop-host/tests/s13-shared-llm-context.spec.ts` | 单 Context / 单 LlmService / settings 挂载 |
| T3 | `apps/desktop-host/tests/s14-bundle-install.spec.ts` | 三层装入 + 半装检测 + 回滚 + `selectBundle` 读改写基线校验 |
| T3b | `packages/platform/app-boot/tests/select-bundle.spec.ts` | `selectBundle`/`bundleRows` 纯函数性：重复选同一项幂等、取消选中移除且保序、并发两次写回只一次生效 |
| T4 | `apps/desktop-host/tests/s15-real-account-pools.spec.ts` | 真机 `~/.dsh` 目录（脱敏 fixture）23+2+15 |
| T5 | `apps/web/tests/s16-plugin-slots.spec.tsx` | 十个槽位 + `inject()` props + 分组搜索选择器 |
| T6 | `packages/client/web/tests/s16-config-forms.spec.ts` | `configForms.get(ns)` / `whileServed` 生命周期 |
| T7 | `apps/desktop-host/tests/s17-full-stack-dual-plugin.e2e.spec.ts` | 端到端：两个真实插件 + 全槽位 + 全账号 |

### 4.3 文档交付物

| 编号 | 路径 | 内容 |
|---|---|---|
| DOC1 | `docs/runbooks/EXTERNAL-PLUGINS.md` | 装入/卸载/排障；三层清单；错误码表 |
| DOC2 | `docs/plugin-compat-matrix.md` | 已实测插件 × 所需服务 × 所需槽位 × 状态 |
| DOC3 | `docs/runbooks/OPERATIONS.md` | 增补 §8.14「外部插件加载失败诊断」 |
| DOC4 | `THIRD_PARTY_NOTICES.md` | 重新生成（两个上游插件的 MIT 声明进表） |

---

## 5. 数据契约

### 5.1 三层装入契约（唯一权威）

装入一件事必须同时落三处，少任一处即半装：

#### 5.1.1 包层 —— 包根 `package.json`

```jsonc
{
  "name": "dsh-connect-workbuddy",
  "version": "5.18.2",
  "dsh": {                                  // Tzs 侧同时接受 "tzs"
    "bundle": { "patch": "./cordis.patch.yml" },   // string 或 string[]
    "client": {
      "inject": ["@deepseek-ai/dsh-client-ui-settings", "..."],
      "platform": "web"
    }
  },
  "exports": {
    ".":        { "types": "./lib/index.d.ts", "default": "./lib/index.js" },
    "./client": "./lib/client.js",
    "./cordis.patch.yml": "./cordis.patch.yml",
    "./package.json": "./package.json"
  }
}
```

约束：
- `bundle.patch` 必填；非 string / 非 string[] → 抛 `tzs.bundle.patch must be a file path or a list of file paths`（照抄 DSH 文案，只改名）。
- 没有 `bundle` 字段 → 该包只是普通依赖，**不构成一层**。
- `client` 段缺省 = 纯 Host 插件（无浏览器半身）。

#### 5.1.2 层叠层 —— profile 清单

`$TZS_HOME/profiles/<name>/package.json`：

```jsonc
{
  "name": "tzs-profile-desktop",
  "private": true,
  "dependencies": {
    "dsh-connect-workbuddy": "link:D:/DeepSeek_Harness_tools/plugins/dsh-connect-workbuddy-main/dsh-connect-workbuddy-main",
    "dsh-our-free-model":    "link:D:/DeepSeek_Harness_tools/plugins/dsh-our-free-model-main/dsh-our-free-model-main"
  },
  "tzs": { "profile": { "bundles": ["dsh-connect-workbuddy", "dsh-our-free-model"] } }
}
```

约束：
- `bundles` 是**有序数组**，顺序即层叠顺序。
- **唯一写入点**：`writeProfileManifest`（`profile.ts:253`）。任何其他地方 append 都视为违规。
- ★**写入路径当前不存在**：`writeProfileManifest` / `initProfile` 全仓零调用者（`grep` 只命中定义处与 `app-boot/src/index.ts:53` 的 re-export），`selectBundle` 无任何实现。本次交付必须新增 `selectBundle(name, selected): Promise<void>` 作为唯一写入口，内部只调 `writeProfileManifest`，并保留「读一次 → 改 bundles → 写回」的乐观并发校验（读到的 manifest 与写回的基线不一致 → `SETTINGS_CONFLICT` 语义重试一次）。
- 数组里某项解析失败 → 记入 `SkippedBundle {packageName, reason}` 并**跳过**，不改 manifest，不阻塞其余层。

#### 5.1.3 运行层 —— patch 行 + 客户端半身

```yaml
# dsh-connect-workbuddy/cordis.patch.yml（上游原文，不改）
- insert:
    - id: dsh-connect-workbuddy
      name: dsh-connect-workbuddy
```

约束：
- `insert` 让 Loader 挂 Host 半身。
- 浏览器半身由 `package.json.dsh.client` 声明，由 `@tzs/client-web` 扫进 `window.__TZS_BOOT__`；**只认 `name` 为裸包名的那一行**，子路径行不携带半身。
- 同 `id` 的后层整块替换前层 `config`（不是深合并）→ 每层覆盖时必须重述自己所有键。

### 5.2 层叠顺序（唯一实现）

```
1. 每个 bundle 的 patch（按 bundles 数组顺序 flatten）
2. profile 自己的 cordis.patch.yml
3. $TZS_HOME/cordis.patch.yml（home patch）
4. 命令行 --patch overlay（可多次，按出现顺序）
5. telemetry patch（合成结果推导）
```

合成用 `composeEntries(layers)`，与 boot include 是**同一次** `applyEntryPatches` 调用。`readProfilePatches` 位于 `packages/platform/app-boot/src/profile-context.ts`，已按此序实现。

### 5.3 插件清单解析优先级

```
Host 入口:  exports["./dsh"] → exports["."] → pkg.main → HOST_ENTRY_FALLBACKS
Client 入口: exports["./client"] → CLIENT_ENTRY_FALLBACKS
```

产出：

```ts
interface ResolvedPluginEntrypoints {
  id: string            // sanitizePluginId(name) || basename(dir)
  name: string
  version: string       // 缺省 '0.0.0'
  description: string   // 缺省 'External DSH-compatible plugin'
  rootDir: string
  hostEntryPath?: string
  clientEntryPath?: string
  manifest: unknown
}
```

`resolveSingleNestedPluginDir` 已处理「外层目录再套一层同名目录」。

### 5.4 账号池数据契约（只读）

#### 5.4.1 WorkBuddy vault

路径：`~/.dsh/workbuddy-vault/cn/<accountId>.json`（23 个）、`~/.dsh/workbuddy-vault/global/<accountId>.json`（2 个）

```jsonc
{
  "version": 1,
  "accountId": "<string>",
  "refreshedAtMs": 1700000000000,
  "auth": { /* accessToken, refreshToken, uid, ... */ },
  "account": { /* domain, nickname, ... */ }
}
```

Tzs 解析规则（新增）：
- 目录层级 `cn` → `region:'cn'`；`global` → `region:'global'`。
- 字段映射：`auth.accessToken` / `auth.refreshToken` / `auth.uid`；`account.domain ?? 'codebuddy.cn'`。
- `region` 判定以**目录名**为准，不以 `domain` 为准（目录名是宿主写下的意图）。
- **只读**：打开后不写回、不 chmod、不 rename。读取前记 `mtime`，读完校验未变。

#### 5.4.2 Channel-Pack state

路径：`~/.dsh/channel-pack/state.json`（15 个账号：qoder 1 / qodercn 1 / trae 9 / zcode 1 / workbuddy 1）

解析规则（新增）：按 `provider` 分组，`accountId` 为键；`credential` 取 `data` 子树；不识别的 provider 跳过并计入 `unknownProviders[]`。

#### 5.4.3 附属文件

`permanent-locks.json`（永久锁）、`dead-models.json`（30 天 TTL）——**只在存在时只读合并**，不创建。

### 5.5 插件注册表持久化（Tzs settings）

| Setting key | 类型 | 语义 |
|---|---|---|
| `SETTING_LOCAL_PLUGINS` | `string[]` | 用户手动登记的外部插件根目录（绝对路径） |
| `SETTING_PLUGIN_ENABLED` | `Record<string, boolean>` | 每个插件 id 的启用开关 |
| `SETTING_PLUGIN_BUNDLES`（新） | `string[]` | 已写进 profile 的 bundle 名，供 UI 区分「已装 bundle」与「仅登记目录」 |
| `SETTING_USER_PREFERENCES` | `UserPreferencesView` | 已有 |
| `SETTING_MCP_SERVERS` | `McpServerConfigView[]` | 已有 |

### 5.6 settings 文档

- 落盘：`$TZS_HOME/state/settings.yml`（`SettingsForms.documentPath`）。
- 命名空间 `ns` = 插件包名或插件自报的命名空间；每 ns 一条记录 `{raw, revision, ns, autoGenerate}`。
- 并发写：`update/replace/mutate` 带 `expectedRevision`；不匹配抛 `SettingsConflictError {code:'SETTINGS_CONFLICT', expected, actual}`。
- 事件：写成功 emit `'settings/document-updated'` `(ns, revision)`。
- 敏感字段：`role('secret')` 的值经 `redact.ts` 脱敏后才出 `/api/v1`。

### 5.7 插件生命周期状态（九态，枚举已存在）

```ts
'discovered' | 'preflight_checking' | 'pending_approval' | 'host_loading'
| 'client_mounting' | 'active' | 'unloading' | 'disabled' | 'failed'
```

对外视图 `PluginSummaryView` 字段：`id / name / version / description / kind('builtin'|'external') / enabled / hasClientUi / clientUrl / sourcePath / state / hasHostEntry / hostLoaded / routes? / lastError?`。

---

## 6. 接口契约

### 6.1 Host HTTP（已存在，不改语义）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/v1/plugins` | `workbench.listPlugins()` |
| POST | `/api/v1/plugins/{id}/toggle` | body `{enabled}` |
| POST | `/api/v1/plugins/register` | body `{path}`，成功 201 |
| POST | `/api/v1/plugins/{id}/client-status` | body `{id, ok, error?}` |
| GET | `/api/v1/llm/providers` | `{items: LlmProviderSummary[]}` |
| GET | `/api/v1/llm/models` | 支持 `{provider?, query?}` filter |
| GET | `/api/v1/llm/pools` | 池状态 |
| POST | `/api/v1/llm/pools/probe` | 刷新 |
| POST | `/api/v1/llm/pools/import` | 导入本机池 |
| GET/PUT | `/api/v1/llm/defaults` | 默认模型 |
| POST | `/api/v1/llm/workbuddy/oauth/start` / GET `/{state}` | 扫码 |
| POST | `/api/v1/llm/channel-pack/accounts`；DELETE `/{provider}/{accountId}` | 账号增删 |
| GET | `/api/v1/skills` / `/api/v1/mcp` / `/api/v1/preferences` | 已有 |

### 6.2 新增接口

| 方法 | 路径 | 请求 | 响应 | 用途 |
|---|---|---|---|---|
| GET | `/api/v1/plugins/bundles` | — | `{items: BundleRow[]}` | profile 里已装的 bundle 行（`bundleRows(name)` 的等价物） |
| POST | `/api/v1/plugins/bundles` | `{spec: string}` | `201 {bundle: BundleRow, application: 'applied'\|'restart-required', restartReason?}` | 装入一个 bundle（三层一起落） |
| DELETE | `/api/v1/plugins/bundles/{name}` | — | `{removed: true, restartRequired: boolean}` | 卸载（先 `remove` 再 `selectBundle(name,false)`） |
| PUT | `/api/v1/plugins/{id}/config` | `{config: object}` | `{ok: true}` | 直接改运行中插件 config（`updateLiveConfig`） |
| GET | `/api/v1/settings/{ns}` | — | `SettingsNamespaceView` | 插件配置表单读 |
| PUT | `/api/v1/settings/{ns}` | `{section, expectedRevision?}` | `304`/`{revision}`/`409` | 表单写 |

`BundleRow` 字段（照抄 `bundleRows` 语义）：`{name, version, patchPaths: string[], entryIds: string[], enabled: boolean}`。

**★ 这三个路由背后没有任何现成实现**（`selectBundle`/`bundleRows`/`install_bundle` 在 Tzs 均零命中，见 §3.4b）。`GET /plugins/bundles` 目前只能靠直接读 profile manifest 拼出来；`POST`/`DELETE` 必须等 D15+D16 落地。在 D15/D16 完成前，这两个写路由应显式返回 `503 plugin-host-load-failed` 或 `501`，**不得**返回 `applied`——否则会造出「bundles 里有名、node_modules 里没有包」的假 active。

### 6.3 Cordis 服务契约

#### 6.3.1 `ctx.settings`（`SettingsForms`）

```ts
configure(presentation: {auto?: boolean}, owner?: Fiber): () => void
get writable(): boolean
get documentPath(): string
prepareDocument(): Promise<string>
describe(options?: SettingsDescribeOptions): SettingsDescriptor[]
update(ns: string, patch: object, expectedRevision?: number): Promise<void>
replace(ns: string, section: object, expectedRevision?: number): Promise<void>
mutate(ns: string, ops: readonly SettingsPathOp[], expectedRevision?: number): Promise<void>
```

`SettingsDescriptor = SettingsNamespaceView {autoGenerate, ns, schema, value, base?, user?, applies:'live', secrets, revision}`。

**硬要求**：`DesktopPluginHost` 必须在 `availableServices` 里列出 `'settings'`，且 `hostCtx.plugin(SettingsForms)` 必须在 `ExternalPluginHostLoader` 构造**之前** `await` 完成。否则 `inject = ['llm','settings']` 的插件永久 `PENDING`。

#### 6.3.2 `ctx.llm`（`LlmService`）

```ts
registerProvider(adapter: LlmProviderAdapter): () => void          // canonical，内部自动桥接 adapter
registerAdapter(providers: string[], adapter: LlmAdapter): AdapterRegistrationHandle  // DSH 兼容
listProviders(): Array<LlmProviderAdapter & LlmProviderInfo>       // 合并（已实现）
listModels(arg?: string | ListModelsFilter): ...                    // ★ 必须合并 adapters
resolveModel(...): ...
```

`AdapterRegistrationHandle = { dispose(): void, replace(next: string[]): void }`。

**硬要求**：`listModels(filter)` 的 filter 分支必须与 `listProviders()` 同源——先遍历 `this.adapters`，再补 `this.registry` 的漏项。顺序：adapters 优先（与 `listProviders` 一致）。

#### 6.3.3 `ctx.webServer`（`PluginWebServerService`）

```ts
register(route: PluginWebRoute): () => void
listRoutes(): readonly PluginWebRoute[]
match(pathname: string): PluginWebRoute | undefined
handleHttp(req: IncomingMessage, res: ServerResponse): Promise<boolean>
```

`PluginWebRoute.auth: 'anonymous' | 'required' | 'deny' | ((req) => ...)`。**默认走 Bearer**；`'anonymous'` 必须显式声明且经安装审批可见。

### 6.4 客户端槽位契约

槽位声明点（`SlotMap`）当前是空锚点，本次需补齐以下十个：

| 槽位名 | 种类 | 关键 props | 来源（插件实测） |
|---|---|---|---|
| `plugins.bundle.config` | keyed（`entryKey: pluginId`） | `{plugin, client, locale}` | workbuddy `lib/client.js` |
| `plugins.row.config` | keyed（`entryKey: pluginId`） | `{plugin, client}` | workbuddy |
| `settings.section` | list | `{client, locale}` + **`inject()` 产物** | 已渲染，缺 props |
| `settings.onboarding` | single | `{client, locale}` | 新增 |
| `conversation.input.right` | list | `{sessionId, model}` | workbuddy（模型选择器前） |
| `conversation.input.model.label` | chain | `{model}` | workbuddy（倍率/促销角标） |
| `conversation.composer.dock` | list | `{sessionId}` | workbuddy + our-free-model |
| `sidebar.panellist` | list | `{client}` | workbuddy |
| `main` | single | `{client}` | 通用 |
| `shell.quota-notice` | **chain（可整体接管）** | `{text}` | workbuddy 声明但**主动拒收** |

`shell.quota-notice` 的语义必须照抄上游判定：**它是「接管整条句子」，不是「加装饰」**。Tzs 实现若把它当装饰性 chain 处理，会让插件的拒收逻辑失效。

服务契约（新建）：

```ts
interface ConfigFormsService {
  get(ns: string): ConfigFormSnapshot | undefined
  whileServed(ns: string, fn: (snapshot) => void): () => void
}

interface LayoutService {
  register(region: 'sidebar' | 'main' | 'dock', entry: LayoutEntry): () => void
  list(region): readonly LayoutEntry[]
  subscribe(region, fn): () => void
}

interface PluginNavigationService {
  register(item: {id, label, icon?, order, route}): () => void
  list(): readonly NavItem[]
  subscribe(fn): () => void
}
```

### 6.5 客户端平台模块表

`PLATFORM_MODULES` 现状（11 项）+ 新增（暂定，待 U2/U3 定稿）：

```
react, react/jsx-runtime, react-dom, react-dom/client,
@tzs/cordis, zod, @tanstack/react-virtual,
@tzs/client-store, @tzs/client-ui-slots, @tzs/client-ui-primitives, @tzs/client-ui-dockkit,
+ @tzs/settings（类型/表单原语）
+ @tzs/client-panel（若 `plugins.*` 槽位落在 panel）
+ @tzs/client-ui-renderer（若 U2 结论为需要）
```

外部插件的 `require('@deepseek-ai/dsh-client-ui-settings')` 经 `installDshModuleAliasHook` 重写为 `@tzs/settings` 后，必须能在 `__ModuleLoader__` 里命中。

### 6.6 错误信封与错误码

```json
{ "error": { "code": "...", "message": "...", "traceId": "...", "details": {} } }
```

本次新增/沿用的 code：

| code | HTTP | 触发 |
|---|---|---|
| `plugin-not-found` | 404 | 插件 id 未登记 |
| `plugin-not-bundle` | 422 | 包没有 `tzs.bundle` / `dsh.bundle` |
| `plugin-incompatible-version` | 422 | peer/engines 不满足基线 |
| `plugin-host-load-failed` | 422 | Host 半身 import 或 `fiber` FAILED |
| `plugin-ambiguous-install` | 409 | before/after 依赖差为空或不止一个 |
| `plugin-spec-host-unreachable` | 502 | git/registry spec 连通性预检失败（`failedAt:'spec-host'`） |
| `plugin-already-installed` | 409 | 同名已装（HMR 下） |
| `settings-conflict` | 409 | `expectedRevision` 不匹配 |
| `approval-timeout` | 408 | 批准超时（v3 已有） |
| `invalid-params` | 400 | 参数错误（已有） |

---

## 7. 业务规则

| # | 规则 | 理由 / 锚点 |
|---|---|---|
| R1 | **三层缺一不可**。装入操作要么三层全落，要么回滚到装入前状态；不允许「包进了但没进 bundles」这种中间态长期存在 | 半装状态在 DSH 里是最常见故障源 |
| R2 | **层叠顺序唯一**：bundle → profile → home → overlays → telemetry。合成必须与 boot include 同一次 `applyEntryPatches` | DSH `composeEntries` 注释 |
| R3 | **installation-first**：`@tzs/base` 这类自带 bundle 永远取运行中的 Tzs 安装，绝不取 profile 副本 | DSH `resolveBundleDir` 契约 |
| R4 | **同 id 后层整块替换 config**，不深合并。每层覆盖行须重述自己所有键 | patch 语义 |
| R5 | **外部插件不得被硬编码取代**。桌面宿主默认不注册任何 provider；内置包只作为「导入口」与单测存在 | 本次核心目标 G2 |
| R6 | **账号池只读**。Tzs 读取 `~/.dsh` 的池文件时不写回、不改权限、不 rename；写入者永远是插件 | 避免与 DSH 争抢同一份凭据 |
| R7 | **权限门优先于加载**：`requiresInstallApproval(parsedPerms) && approved !== true` → `pending_approval`，不 import | `host-loader.ts` 权限门 |
| R8 | **客户端槽位降级不影响 Host**：任一槽位渲染抛错只显示 `Plugin section crashed: {message}`，不卸载插件 | `PluginSlotBoundary` 先例 |
| R9 | **命名身份零残留**：`check:identity` 必须 0 命中；新增代码不得引入 `dsh-` / `@deepseek-ai/` 字面量（映射表与 notices 例外） | v3 §2.3 |
| R10 | **双模式不互写**：`direct-chat` 与 `superagent` 各自的状态域不交叉（v3 §7 继承） | v3 |
| R11 | **插件配置只有一个家园**：`plugins.bundle.config` / `plugins.row.config` 是插件的配置面；Settings 只保留全局项。内置 pools 表单不得与插件表单并存 | workbuddy client 注释原文 |
| R12 | **失败可见**：任何插件加载失败必须同时出现在 `GET /plugins` 的 `state:'failed'` + `lastError` 与 Host stderr | 可诊断性 |

---

## 8. 流程和状态

### 8.1 装入流程（对齐 `plugin_manager.install_bundle`）

标注：`已实现` = Tzs 里现成；`★新增` = 本次必须从零写。Tzs 现状是 1/3/8 已有、2/4/5/6/7 全空。

```
1. 校验 spec                                              已实现（validatePluginSpec）
   1.1 空 spec 或 "-" 开头 → 拒绝
   1.2 HMR 开启且同名已装 → already-installed（提示先 remove）
2. 快照 RESTORED_FILES = [package.json, pnpm-lock.yaml]    ★新增
3. 解析 spec                                              已实现（PluginInstaller.resolver）
   3.1 registry / 绝对路径 / tarball / git
   3.2 git 源先在 pnpm 启动前做连通性预检                  ★新增
       失败 → failedAt:'spec-host'，pnpm 一次都不跑
4. pnpm add <spec>（在 profile 目录里跑子进程）            ★新增
   4.1 输出流式写 .plugin-manager/logs/operation-<ts>/pnpm.log
   4.2 换源前先还原 RESTORED_FILES
5. 成功后重读 manifest                                     ★新增
   5.1 before/after 依赖差 → 确定「真被装的是哪个包」
       空 或 不止一个 → ambiguous-install
   5.2 无 bundle 字段 → not-bundle
   5.3 兼容性不过 → incompatible-version
   5.4 patch 文件读不出 → failed（计入 skipped）
6. selectBundle(name, true)                                ★新增（含 writeProfileManifest 首次调用）
   6.1 追加进 tzs.profile.bundles
   6.2 writeProfileManifest  ← 唯一写入点（此前零调用者）
   6.3 bundleRows(name) 现场算出该层产生哪些 entry 行
7. publishAndReload（有 HMR → 热应用；无 → restart-required）  ★新增
8. 返回结果语义                                            已实现（ApiError 信封）
   applied | restart-required(+restartReason:'no-hmr') | overridden | cancelled
```

**失败回滚**：只还 `package.json` + `pnpm-lock.yaml`；已下载的 `node_modules` 残留**不动**（下次装入会复用）。

**为什么第 4 步必须真跑 pnpm**：`link:` 依赖可以省掉 pnpm，但 registry/tarball/git 三种源绕不过去；而 DSH 的 `ambiguous-install` 判定正是靠 before/after 依赖差，这个判定只有在真装了包之后才有意义。所以不能把「装入」降级成「只写 bundles 数组」——那会得到「bundles 里有名、node_modules 里没有包」的假 active。

### 8.2 卸载流程

```
1. pluginHost.unload(id) → 状态 unloading → dispose fiber → 摘路由 → 状态 disabled
2. selectBundle(name, false) → 从 bundles 数组移除 → writeProfileManifest
3. （可选）remove_bundle：pnpm remove + 还原 RESTORED_FILES
4. 清理 SETTING_PLUGIN_ENABLED[id]
```

### 8.3 插件加载状态机

| 从 | 事件 | 到 | 副作用 |
|---|---|---|---|
| — | 发现目录 | `discovered` | 出现在 `/plugins` |
| `discovered` | 同 id 已有 fiber | `unloading` → `preflight_checking` | 先 dispose |
| `discovered` | 开始校验 | `preflight_checking` | `assertCompatible(...)` |
| `preflight_checking` | 不兼容 | `failed` | `lastError` 写入，throw |
| `preflight_checking` | 需审批且未批 | `pending_approval` | 不 import |
| `preflight_checking` | 通过，无 hostEntry | `client_mounting` | 只装浏览器半身 |
| `preflight_checking` | 通过，有 hostEntry | `host_loading` | `installDshModuleAliasHook`（只一次）→ import → `resolveInitialPluginConfig` → `ctx.plugin` → `await fiber` |
| `host_loading` | fiber FAILED | `failed` | `fiber.dispose()`，throw |
| `host_loading` | 成功 | `client_mounting` \| `active` | 等 15ms 收 `addRoutes`，diff 出 `addedRoutes` |
| `client_mounting` | 客户端报 ok | `active` | — |
| `client_mounting` | 客户端报 fail | `failed` | `SETTING_PLUGIN_ENABLED[id]=false` |
| `active` | 用户关闭 | `unloading` → `disabled` | — |
| 任意 | 进程退出 | — | `dispose()` 逆序释放 |

### 8.4 账号池导入流程

```
1. 环境探测：home / APPDATA / LOCALAPPDATA / 可配置插件根
2. 只读扫描（递归 ≤3 层，跳过 node_modules 与 .git）
3. 形状识别（按序，命中即止）
   3.1 直接 credential 或 {provider, data:{accessToken,...,refreshToken,uid}}
   3.2 {accounts:[...]} 且 format 缺省 → workbuddy CN 池
   3.3 {format:'channel-pack/backup'} → channel-pack 备份
   3.4 {provider, accountId, data:{...}} → 单账号
   ★3.5 workbuddy-vault/{cn,global}/<id>.json  {version, accountId, refreshedAtMs, auth, account}
   ★3.6 channel-pack/state.json（索引结构）
4. 去重：以 accountId 为键；已存在则保留宿主侧版本（不覆盖）
5. 只读合并永久锁 / dead-models
6. 输出 ImportReport {imported, skipped, unknownProviders[], unreadable[]}
```

### 8.5 客户端槽位挂载流程

```
1. /plugins 返回 hasClientUi + clientUrl
2. ExternalClientPluginManager.sync()
   → 对不再需要的 handle.dispose()
   → 新的注入 <script async data-tzs-plugin-script=url>
   → 对比 __ModuleLoader__.loadedIds() before/after 找新 id
   → loader.require(moduleId) → ctx.plugin(exported)
3. 插件在 activate 里 ctx.slots.register({name, order, inject?}, Component)
4. TzsSlotService 按 order 升序排序，返回 disposer 挂 ctx.effect
5. 宿主渲染：SettingsModal 订阅 'settings.section'；PluginsView 订阅 'plugins.*'；DirectChatView 用 useProjection('modelSelection')
6. 客户端回报 POST /plugins/{id}/client-status
```

### 8.6 启动自动发现流程

```
Host 启动
├─ startDesktopLlmRuntime(stateDir)           # 只建 Context + LlmService + settings，不注册 provider
├─ createDesktopPluginHost({ctx: llmRuntime.ctx, llm: llmRuntime.llm})
│   └─ ensureLoader(): await plugin(所有基础服务，含 SettingsForms)
├─ createDesktopWorkbench({..., pluginHost})
├─ workbench.bootstrapEnabledExternalPlugins()
│   └─ discoverExternalPlugins()
│       ├─ <stateDir>/plugins/*              （一层子目录）
│       ├─ SETTING_LOCAL_PLUGINS[]           （用户登记）
│       ├─ ~/.dsh/profiles/*/package.json    （link: 依赖）★新增
│       └─ PLUGIN_SEARCH_ROOTS（可配置，默认含 D:\DeepSeek_Harness_tools\plugins）★新增
└─ startHost(...) 绑 loopback
```

### 8.7 失败回滚流程

| 失败点 | 回滚动作 | 用户可见 |
|---|---|---|
| 装入 pnpm 阶段 | 还原 `package.json` + `pnpm-lock.yaml` | `restart-required` + 错误码 |
| `selectBundle` 后加载失败 | `selectBundle(name,false)` + `writeProfileManifest` | `state:'failed'` + `lastError` |
| Host 半身 import 失败 | `fiber?.dispose()` | 同上 |
| 客户端槽位渲染崩 | `PluginSlotBoundary` 兜住 | `Plugin section crashed: ...` |
| 客户端脚本 404 | 记 `errors[]`，`SETTING_PLUGIN_ENABLED[id]=false` | 面板显示失败一行 |

---

## 9. 边界

| 项 | 值 | 说明 |
|---|---|---|
| 插件根目录扫描深度 | 1 层子目录（`pluginsRootDir`）；嵌套包穿透 1 层 | 不递归无限深 |
| `~/.dsh` 递归深度 | ≤ 3（`collectJsonFiles(dir, depth)`） | 跳过 `node_modules` / `.git` |
| anchor 向上爬升 | ≤ 8 层 | `buildTzsPackageAnchorMap` |
| profile 名 | `[a-z0-9-]+`，目录 `$TZS_HOME/profiles/<name>` | — |
| bundles 数组长度 | 无硬上限，> 20 层需 warning | 层数越多启动越慢 |
| patch 文件大小 | 单文件 ≤ 1 MiB | 超出拒绝并报 `invalid-params` |
| 单个插件 `client.js` | ≤ 5 MiB | 超出拒绝 |
| 客户端脚本加载超时 | 10 s（超时按失败处理并禁用） | — |
| 槽位条目数 | 单槽位 ≤ 64 | 防止渲染雪崩 |
| settings ns 数 | ≤ 256 | — |
| 账号池账号数 | 无上限，UI 分页 20/页 | — |
| 账号池文件大小 | 单文件 ≤ 4 MiB | — |
| 导入报告 detail | 最多列 50 条，其余只给计数 | — |
| HTTP body | JSON ≤ 1 MiB；附件 ≤ 50 MiB | v3 §6 |
| Host 启动超时 | 30 s | v3 §8.13 |
| Host 重启次数 | ≤ 3（指数退避） | v3 §8.13 |
| 关停硬杀 | 10 s | v3 §8.13 |
| 插件 webServer 等待 | 15 ms（嵌套 `ctx.inject` 挂路由窗口） | `host-loader.ts` |
| 并发加载 | 串行（一个接一个 `await`） | 避免 module 别名 hook 竞争 |

---

## 10. 异常

| # | 触发 | 探测点 | 对外表现 | 恢复 |
|---|---|---|---|---|
| E1 | `Cannot find package '@tzs/util-values'` | `host-loader.ts` import 阶段 | `state:'failed'`，`lastError` 含原句 | S13 修 D1；临时手段：在插件目录建 `.tzs-module-fallback` 投影 |
| E2 | 插件永久 `PENDING` | `await fiber` 永不 resolve（需超时） | 启动挂起 | 加 30 s 超时 + `failed`；根因通常是缺 `inject` 服务（`settings`） |
| E3 | `an adapter for provider "x" is already registered` | `prepareRoutes` | `DUPLICATE_ADAPTER` | 说明内置抢注未拆干净（S14） |
| E4 | `/llm/models` 少模型 | 对比 `/llm/providers` | 供应商有、模型空 | S13 修 `listModels` |
| E5 | 账号池 0 条 | `/llm/pools` | 池空 | S15 补格式（§5.4） |
| E6 | 插件卡片不出现 | `/plugins` 列表 | 只有内置项 | `discoverExternalPlugins` 未扫到目录（S15） |
| E7 | 卡片出现但无配置页 | 点开空白 | 槽位未实现 | S16 |
| E8 | 模型选择器只有原生的 `<select>` | UI | 无分组无搜索 | S16 |
| E9 | 胶囊/角标不显示 | 输入框右上 | 槽位未挂 | S16 |
| E10 | `settings-conflict` 409 | 表单保存 | 提示重新加载 | 前端重新 `GET /settings/{ns}` 取新 revision |
| E11 | 插件 patch YAML 解析失败 | `loadOverlayPatches` | 该 bundle 进 `skippedBundles` | 打印 `tzs: skipping profile bundle "x": <reason>` |
| E12 | 插件 `engines.tzs`/`engines.dsh` 不满足 | `assertCompatible` | `plugin-incompatible-version` | 升级插件或加豁免 |
| E13 | 插件 webServer 路由冲突 | `PluginWebServerService.match` | 后注册者不生效 | 报 `invalid-params`，列出冲突路径 |
| E14 | 插件客户端 bundle 引用未提供的平台模块 | `__ModuleLoader__.require` | 脚本报错，槽位不出现 | 扩 `PLATFORM_MODULES`（§6.5） |
| E15 | 卸载后残留 fiber | `unload` 后 `getStatus` 仍 `active` | 重复加载报 `DUPLICATE_ADAPTER` | `dispose` 必须 await |

---

## 11. 并发

| # | 场景 | 规则 |
|---|---|---|
| C1 | 单写者 | 所有 profile 写入走 `writeProfileManifest`；所有 settings 写入走 `SettingsForms`。禁止旁路 |
| C2 | module 别名 hook | 每个 `ExternalPluginHostLoader` 实例只装一次（`this.disposeAliasHook`）；`installDshModuleAliasHook` 幂等 |
| C3 | import 缓存击穿 | 每次 import 带 `?tzs_gen=${++importGen}`，保证换版本后重新求值 |
| C4 | 槽位注册顺序 | 按 `order` 升序；同 order 按注册先后；`subscribe` 通知必须在条目数组更新**之后** |
| C5 | 账号池轮转 | 换号由插件内部 `QueueRotation`/`ModelSerialGate` 负责；Tzs 侧只读，不参与调度 |
| C6 | 热重载 | `publishAndReload` 期间新请求走旧树；15 ms 窗口内不并发加载第二个插件 |
| C7 | settings 并发写 | `expectedRevision` 乐观锁；冲突返回 409，不重试、不静默覆盖 |
| C8 | 两个插件同时注册 provider | 允许，provider id 不同即可；id 相同 → `DUPLICATE_ADAPTER`，后到者失败并保留先到者 |
| C9 | Host 崩溃重启 | 重启 ≤3 次；每次重启前 `unload` 全部外部插件，避免双份 fiber |
| C10 | 客户端 `sync` 并发 | `ExternalClientPluginManager` 内部串行化；`disposeAll()` 在窗口卸载时调用一次 |

---

## 12. 验收标准

### 12.1 黄金样例扩展（承接 v3 的 A–L）

| 编号 | 样例 | 通过条件 |
|---|---|---|
| M1 | **装入真实性** | 两个上游插件以 bundle 身份进入 `tzs.profile.bundles`；`/plugins` 显示 `kind:'external'` + `sourcePath` 指向 `D:/DeepSeek_Harness_tools/plugins/...`；`node_modules` 内文件未被修改（mtime 与哈希不变） |
| M2 | **服务完整性** | 插件 `inject:['llm','settings']` 在 30 s 内从 `PENDING` 进入 `active`；`GET /settings/{ns}` 能读到插件 schema 的 `SettingsNamespaceView` |
| M3 | **供应商一致性** | `/llm/providers` 与 `/llm/models` 的 provider 集合完全一致；WorkBuddy CN 11 + Global 19 + OFM 四通道的模型全部可见；Direct Chat 与 WorkerRuntime 都能解析到 |
| M4 | **账号池零迁移** | `/llm/pools` 显示 CN 23 / Global 2 / Channel-Pack 15（qoder 1、qodercn 1、trae 9、zcode 1、workbuddy 1）；`~/.dsh` 下文件哈希与 mtime 全不变 |
| M5 | **槽位齐活** | 四个截图对应元素全部出现：插件面板两张卡片可展开配置（截图 1）、Our Free Model 设置分区（截图 2）、输入框右侧 `WB CN · 1,150 · 1 新模型` 胶囊（截图 3）、促销角标与倍率（截图 4）；模型选择器按 Provider 分组 + 有 `搜索模型...` 输入 |
| M6 | **降级不炸** | 故意让一个槽位渲染抛错 → 只有该区块显示 `Plugin section crashed: ...`，插件仍 `active`，其他功能正常 |

### 12.2 门禁（13 项 + 本次新增 2 项）

沿用 v3 §12：

```
1  pnpm install --frozen-lockfile
2  pnpm run build
3  pnpm run typecheck
4  pnpm run lint
5  pnpm vitest run
6  pnpm run test:contract
7  pnpm run test:conformance
8  pnpm run test:e2e
9  pnpm run verify:cordis-api
10 pnpm run verify:persistence-format
11 pnpm run verify:third-party-notices
12 pnpm run check:identity            # 必须 0 命中
13 pnpm run package:win              # 产出 Tzs-Setup-*-x64.exe
```

新增：

```
14 node scripts/generate-tzs-plugin-dts.mjs --check   # plugin API 声明与实现同步
15 pnpm run test:plugin-compat                        # 新增脚本：T1–T7 合集
```

### 12.3 实机核验清单

1. 清空 `~/.tzs`（保留 `~/.dsh`）→ 启动 → 插件面板两张外卡（M1/M6）
2. 点 WorkBuddy 卡片 → 看到 CN/Global 分区、扫码按钮、模型倍率表（截图 1/2）
3. 点 Our Free Model 卡片 → 看到四通道配置与账号列表（截图 2）
4. 新建 Direct Chat → 模型选择器分组 + 搜索 + 胶囊（截图 3）
5. 切到 SuperAgent → 同一批 provider 可用，头两个 worker 能拿到 OFM 模型
6. 关闭 Tzs → 重启 → 所有状态仍在（settings 落盘、bundles 仍在）
7. 卸载 WorkBuddy bundle → 面板消失、`/llm/providers` 少 2 项、其余正常
8. 静默安装 `Tzs-Setup-*-x64.exe` → 干净机重复 1–5

### 12.4 硬指标（不达标即失败）

- 插件 `node_modules` 目录内**零文件修改**（哈希 & mtime 比对）
- `~/.dsh` 目录内**零文件修改**
- `check:identity` 0 命中
- 插件加载失败时**必须**有 `lastError`，不允许静默
- 单 Context：`llmRuntime.ctx === pluginHost.hostContext`（断言）
- 单 LlmService：`llmRuntime.llm === pluginHost.llm`（断言）

---

## 13. 任务拆分

六个垂直切片，每个可独立验收；S16 可与 S14/S15 并行。合计 **18–23 工作日**（S14 因包层与层叠层写侧均为零实现，由 3–4 上调为 5–6）。

### S13 — 宿主兼容层与统一 LlmService（3–4 天）

| 项 | 内容 |
|---|---|
| 改动 | D1 `module-aliases.ts`；D2 `plugin-host.ts`；D3 `llm/registry.ts`；D5 `index.ts` 接线 |
| 关键实现 | ① `buildTzsPackageAnchorMap` 直注册 `packages/*/*/package.json` 与 `vendor/*/package.json`，`registerPkgJson` 优先级 `packages/` > `node_modules/@tzs`；② `DesktopPluginHost` 构造参数改成 `{ctx, llm}`，内部不再 `new Context()` / `new LlmService()`；③ `await hostCtx.plugin(SettingsForms)`；④ `availableServices` 扩为 `['commands','agents','tools','llm','webServer','settings','sessions','sessionProjections','systemPrompt','tokenMeter','credentials','storage']`（按实际能提供者裁剪）；⑤ `listModels(filter)` 合并 adapters |
| 验收 | T1 + T2 绿；`/llm/providers` 与 `/llm/models` 集合一致；插件 `inject` 不再 PENDING |
| 依赖 | 无（起点） |
| 风险 | `packages/` 直注册会让 anchor map 变大（183 项），启动多 ~10 ms——可接受；若 `node_modules/@tzs` 里有旧软链遮蔽，需先清理 `node_modules` |

### S14 — 去硬编码 + 真 bundle 装入（5–6 天，原估 3–4 天）

| 项 | 内容 |
|---|---|
| 改动 | D4 `llm-runtime.ts`；D13 `profiles/desktop/*`；D15 `installer.ts`（含新增 `bundle-installer.ts`） |
| 关键实现 | ① `llm-runtime` 只保留 `Context` + `LlmService` + `CredentialVault` 骨架，删除两个 `ctx.plugin(...)` 抢注（包与单测保留）；② 新建 `profiles/desktop/package.json` 与空 `cordis.patch.yml`；③ **包层从零实现**：`pnpm add` 子进程（`execFile` + 流式日志）、`RESTORED_FILES` 快照与还原、git 源连通性预检 → `failedAt:'spec-host'`、before/after 依赖差 → `ambiguous-install`/`not-bundle`/`incompatible-version`；④ **层叠层从零实现**：`selectBundle(name, selected)` 为 bundles 数组**首个**写入点（内部只调 `writeProfileManifest`，读—改—写带基线校验）、`bundleRows(name)` 现场推 entry 行、`publishAndReload` 决定 `applied` / `restart-required(+restartReason:'no-hmr')`；⑤ 结果四态 `applied` / `restart-required` / `overridden` / `cancelled` |
| 验收 | T3 绿；M1 + M6 通过；两个插件 `active`；卸载后 provider 少 2 项；`writeProfileManifest` 从零调用者变为唯一写入点且被 T3 覆盖 |
| 依赖 | S13（需要共享 Context） |
| 风险 | ① `pnpm` 在装机路径上是外部进程，Windows 下 `execFile` 必须显式 `.cmd`/`.exe` 分流，否则 ENOENT；② 若插件在 `activate` 里做了内置 provider 假设（例如直接读 `ctx.llm.listModels()`），去硬编码后会先空后满——需要在 bootstrap 顺序上保证「插件先于 UI 查询」；③ `link:` 源可以跳过 pnpm，但 registry/tarball/git 不能，两条路径必须在同一状态机里收口 |

### S15 — 自动发现与账号池格式（2–3 天）

| 项 | 内容 |
|---|---|
| 改动 | D6 `workbench.ts`；D7 `account-import.ts`（新） |
| 关键实现 | ① `discoverExternalPlugins` 增加 `~/.dsh/profiles/*/package.json` 的 `link:` 解析与 `PLUGIN_SEARCH_ROOTS`；② 新 `account-import.ts` 实现 §5.4 两条新形状（`workbuddy-vault/{cn,global}` 目录判 region、`channel-pack/state.json` 索引结构）；③ 全程只读 + mtime 校验 + `ImportReport` |
| 验收 | T4 绿；M4 通过（23/2/15）；`~/.dsh` 哈希不变 |
| 依赖 | S13（settings 服务用于持久化 `SETTING_PLUGIN_BUNDLES`） |
| 风险 | `workbuddy-vault` 的 `auth` 子树字段名可能与 `CredentialVault` 期望不同——先写一个 `toCredential()` 归一化函数，不猜字段 |

### S16 — 客户端槽位、服务与可搜索模型选择器（5–6 天，可与 S14/S15 并行）

| 项 | 内容 |
|---|---|
| 改动 | D8 `client/web/src/index.ts`；D9 `PluginsView.tsx`；D10 `SettingsModal.tsx`；D11 `DirectChatView.tsx`；D12 `AppShell.tsx` |
| 关键实现 | ① 三个新服务 `configForms` / `layout` / `pluginNavigation`；② `SlotMap` 补十个槽位声明，`settings.section` 传 `inject()` 产物；③ `PluginsView` 渲染 KEYED 槽位（`entryKey: pluginId`）；④ `DirectChatView` 用 `useProjection('modelSelection')` + 分组搜索弹窗替换四处原生 `<select>`；⑤ `AppShell` 挂 `sidebar.panellist` / `main` / `shell.quota-notice`（chain 语义照抄：可整体接管） |
| 验收 | T5 + T6 绿；M5 通过（四张截图逐元素核对） |
| 依赖 | D8 与 S13 的 `PLATFORM_MODULES` 结论（U2/U3 必须先定） |
| 风险 | `shell.quota-notice` 若实现成装饰性 chain，workbuddy 的「一律拒收」逻辑会失效——必须先读上游 `client.js` 里那段注释再写 |

### S17 — 集成测试与门禁重跑（2 天）

| 项 | 内容 |
|---|---|
| 改动 | T7 + `package.json` 加 `test:plugin-compat` 脚本 + `ci.yml` 加两步 |
| 内容 | 端到端：两个真实插件 → 全账号 → 全槽位 → 卸载 → 重装；15 项门禁全绿；`package:win` 产出新包 |
| 验收 | §12.2 全绿 + §12.3 八步全过 |
| 依赖 | S13–S16 全部完成 |

### S18 — 文档与第三方声明（1 天）

| 项 | 内容 |
|---|---|
| 改动 | DOC1–DOC4 |
| 内容 | 装入/卸载/排障 runbook；兼容矩阵；`OPERATIONS.md` §8.14；重新生成 `THIRD_PARTY_NOTICES.md`（含两个插件的 MIT 与 Copyright (c) 2026 LaoDing） |
| 验收 | `verify:third-party-notices` 绿 |

**总量**：约 16–20 个工作日（单人，含返工余量）。

---

## 14. 风险台账

| # | 风险 | 概率 | 影响 | 缓解 |
|---|---|---|---|---|
| X1 | 上游插件的 `client.js` 依赖 `@deepseek-ai/dsh-client-ui-renderer` 等 Tzs 没有的包 | 中 | 槽位全不出现 | U2/U3 先定；否则补 shim 包 |
| X2 | 插件在 `activate` 里假设 DSH 的 `app-boot` 内部行为（例如读 `ctx.profileContext`） | 中 | `host_loading` 失败 | `availableServices` 补 `profileContext`；失败的用 `shim.ts` 降级 |
| X3 | `pnpm` 严格布局下 `link:` 依赖的 `node_modules` 解析仍不通 | 中 | 装不上 | 退路：`removeLinkProjections` + `LINK_PROJECTION_DIR` 投影（DSH 已有此机制） |
| X4 | 账号池字段与 `CredentialVault` 期望不一致 | 高 | 账号进不去 | 先写归一化层 + fixture 测试，不猜 |
| X5 | 十个槽位全实现工期超出 | 中 | S16 延期 | 允许分两批：先 `plugins.*` + `settings.onboarding`，再 `conversation.*` + `shell.quota-notice` |
| X6 | 去硬编码后单测大面积红 | 高 | 阻塞 S14 | S13 就先把测试的 provider 装配改成可注入 |
| X7 | `check:identity` 因新增文档/注释里的 `dsh-` 字面量命中 | 高 | 门禁红 | 文档里用 `dsh-` 的地方必须写成反引号代码片段（gate 只认特定模式）；实施前先跑一次 gate 看基线 |

---

## 15. 与既有文档的关系

| 文档 | 关系 |
|---|---|
| `00-specification.md`（v1，58 KB） | 历史规格，被 v3 取代 |
| `00-specification-v3.md`（v3.0） | 主规格；本文是它的**追加卷**，只覆盖外部插件生态与七缺陷 |
| `13-development-roadmap.md`（M0–M7） | 本文工作落在 M4（兼容层+插件管理）与 M6（Sources 扩展+面板）之间，实际执行顺序按 §13 的 S13–S18 |
| `14-final-feasibility-report.md` | 技术选型依据；本文的 U1–U6 是它「待确认 6 项」的延续 |
| `docs/PROJECT-OVERVIEW.md` | **已过期**（只列 38 工作区成员，实际 183 包）；实施完成后需重写 |
| `docs/runbooks/DOD-REPORT.md` | DoD 六条仍有效；本文新增 M1–M6 应并入其 §12.4 |
| `18-…`（本文） | — |

---

## 16. 未验证项（诚实声明）

1. **未在真机跑过装入**。本文的装入流程是对 `plugin_manager.install_bundle`（`index.ts:968-1113`）与 `loadProfileDirectory`（`profile.ts:678`）的**源码级复述**，Tzs 侧实现后需实测。
2. **已确认 Tzs 侧包层与层叠层写侧为零实现**（不再是「未验证」）：`compat/` 与 `desktop-host/` 无 `pnpm add` 调用，`writeProfileManifest`/`initProfile` 零调用者，`selectBundle` 不存在。S14 因此上调为 5–6 天，且第 2/4/5/6/7 步全为新增。
3. **未验证 `configForms` 的 `.whileServed()` 具体签名**。上游 `client.js` 里只有调用点，没有类型声明；S16 需要以「先跑通一个最小 whileServed」为准，再定类型。
4. **未逐行读 `dsh-our-free-model` 的 `client.js`**。它的槽位集合是从 `dsh.client.inject` 与 `package.json` 推断的，可能少于实际。
5. **未验证 `@earendil-works/pi-ai` 是否必须**（U1）。若必须，WorkBuddy 的 `dsh-llm-pi-ai` 通道在 Tzs 里不可用，只能走 `native`。
6. **未审计两个插件的 `postinstall` 脚本**（U6）。离线包装机路径若触发 `prepare`，会执行 `npm run build`。
7. **`listModels` 调用点未全量扫描**。改动 D3 后可能有其他调用点依赖「只返回 canonical」的旧行为，需在 S13 里 grep 全量 `listModels(` 再改。
8. **`@tzs/util-values` 的真实目录是 `packages/util/values`（manifest name `@tzs/util-values`），而 `packages/util/util-values` 不存在**。`scanPackagesTree` 是扫目录再读 `name` 的，所以能找到；但 `Tzs/node_modules/@tzs` 只有 25 个软链且不含 `util-values`——S13 的「`packages/` 优先」修复不能只靠改优先级，还要确认 `registerPkgJson` 的先到先得不会让 `node_modules/@tzs` 的旧条目先占位。

---

*本文档由代码级取证写成，所有行号与字段名来自实际文件。凡标 ★ 的为本次新增能力；凡标「已实现」的不得重写。*
