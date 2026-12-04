# Tzs Windows 发行候选与 S22 最终签收（v0.3.x）

本文记录 Agent-S22 在修复三项发行阻塞后的候选验收结果。签收对象是**下列候选提交产出的同一个安装包**，不是分支最新提交的任意重建。

## 1. 候选标识与签收结论

| 项 | 值 |
| --- | --- |
| 候选提交 | `35f73ec2ad429e90f747bfdb48d4c157a9a88412` |
| 分支 | `fix/v03-s22-release-blockers`（头为 docs-only 提交，`git diff 35f73ec HEAD -- . ':!docs'` 为空） |
| 本 PR | [#38](https://github.com/InfoScout-X/Tzs/pull/38) |
| 前序候选 | [#35](https://github.com/InfoScout-X/Tzs/pull/35)（报告头 `f2ce648`，发行件 `4c88437`） |
| 合并基线 | `260ecb1727677df69a3da19b66b19323292c4cbc`（`origin/main`） |
| 安装器 | `apps/desktop/dist/Tzs-Setup-0.2.0-x64.exe`，254,704,427 字节 |
| 安装器 SHA-256 | `69d958599cec010de0fc62c6f7bd82cb7b4fc0a2d5c18e9eb4f5b4b5cd2c7b20` |
| 便携程序 | `apps/desktop/dist/win-unpacked/Tzs.exe`，246,302,208 字节，SHA-256 `2529b494f4123f152bce346051f7bd855ef95006424a561953cf17c49a3d1ba8` |
| Authenticode | 两个产物均 `NotSigned` |
| 应用版本 | `resources/app/package.json` = `0.2.0`；NSIS `DisplayVersion` = `0.2.0`；文件名 `Tzs-Setup-0.2.0-x64.exe` |

**结论：可作为未签名的 Windows 测试候选进入下一步，不构成正式发行件。** 三项阻塞已修复并在同一安装包上实测通过。S22 仍有**两项未闭环，逐项列于 §8**：Authenticode 签名，以及「10 轮逐次覆盖安装 + 模型选择 + 界面就绪」的逐轮记录（§4 的 10/10 只是安装器与载荷校验，不是这一项的记录）。WorkBuddy 首次扫码 OAuth 已于 `2026-12-04T08:37` 在隔离窗口补齐证据，见 §5.4 与 `<evidence>/fix-workbuddy-oauth-verification.json`。按 §12.5「缺外部依赖记阻塞，没有证据不能标通过」，仍缺的两项不标通过；发行状态保持 **0.2.0 测试候选**。

分支在 `260ecb1` 之上携带：
- `1ac56d7` / `7bf001f`：PR #35 已验证的 NSIS 长路径修复（未合入 main，cherry-pick 保留）。
- `652a27d`：合并 PR #37（`fix/v03-s12-first-launch`，首启 `initializeDefault` 与首屏 JS 延迟加载）。
- `35f73ec`：本轮三项修复本体。

`pnpm-lock.yaml`、`packages/orchestration/store/**` 相对 `origin/main` 零差异；`packages/orchestration/store/src/schema.ts` 仍 `SCHEMA_VERSION = 11`、`OLDEST_SCHEMA = 11`。

## 2. 三项阻塞的修复

### 2.1 打包载荷缺运行时资源

原因：`apps/desktop-host/src/index.ts` 用 `CHECKOUT_ROOT = new URL('../../../', import.meta.url)` 定位 `mods/`、`presets/`，打包后该相对路径解到 `dist/` 而不是 `resources/`；`apps/desktop-host/src/plugin-host.ts` 用同样的写法定位 `packages/util/tzs-base`；`scripts/package-win-exe.ts` 的载荷组装从未拷贝 `mods/`。后果是 `/ponytail` 命令不注册、系统提示不含规则段、`tzs-base` bundle 被跳过、`tzs-taint-guard` 不可用。

修复：
- `index.ts` 新增 `ASSET_ROOT`（优先 `resources/`，回落 checkout 根）与 `MODS_ROOT`（优先包内 `mods/`，回落 checkout），四处调用点改用它。
- `plugin-host.ts` 的 bundle 目录改为候选数组 + `existsSync(package.json)` 选择，包内布局命中 `resources/primary-runtime/packages/util/tzs-base`。
- `scripts/bundle-desktop-host.ts` 增加 `copyRuntimePackage('@tzs/taint-guard', …)`，把该包与其 `@tzs/contracts`/`@tzs/error`/`@tzs/outbound-guard` 依赖带进 `primary-runtime/node_modules`，使 mod 的 `import '@tzs/taint-guard'` 在安装态可解析。
- `scripts/package-win-exe.ts` 新增 `SHIPPED_MODS = ['tzs-ponytail','tzs-taint-guard']`，拷到 `resources/primary-runtime/mods/<id>`（排除 `tests/`），并把 `tzs-base` 的 `package.json` 与 `cordis.patch.yml` 拷到 `resources/primary-runtime/packages/util/tzs-base/`；`requiredPackageFiles` 增加对应 5 条断言。

选择 `primary-runtime/mods/` 而非 `resources/mods/` 的理由：`mods/tzs-taint-guard/hooks/register.ts` 值导入 `@tzs/taint-guard`，该包只存在于 `primary-runtime/node_modules`，Node 从 mod 目录向上查找正好命中。

载荷实测（`resources/` 共 21,524 文件 / 361.2 MiB）：

| 路径 | 结果 |
| --- | --- |
| `primary-runtime/mods/tzs-ponytail/hooks/{register.ts,rules.ts,hooks.json,mode.ts,debt.ts}` + `.tzs-plugin/plugin.json` + `README.md` | 存在 |
| `primary-runtime/mods/tzs-ponytail/tests/**` | 未打包（按发布清单排除） |
| `primary-runtime/mods/tzs-taint-guard/{package.json,hooks/register.ts,hooks/hooks.json,.tzs-plugin/plugin.json}` | 存在 |
| `primary-runtime/node_modules/@tzs/taint-guard/lib/index.js` 及 `@tzs/{contracts,error,outbound-guard}` | 存在 |
| `primary-runtime/packages/util/tzs-base/{package.json,cordis.patch.yml}` | 存在 |
| `resources/mods/`（错误的旧路径） | 不存在 |

`tsz-base` 只需 manifest 与 patch 文件：`packages/platform/app-boot/src/profile.ts` 与 `packages/platform/compat/src/bundle-installer.ts` 在安装态只读这两个文件，不 import bundle 的 `main`。

### 2.2 首启需要手选目录

复用 PR #37 的 `workspace/initializeDefault` 注册与首屏延迟加载。实测见 §5.2。

### 2.3 关窗驻留不成立

原因：`GET /api/v1/state` 的 `sessions.active` 恒为 0（`Queries` 的 `activeSessions` 回调从未被传入），`decideCloseAction` 因此永远走 `shutdown`。

修复（取自 `fix/v03-s22-active-session-residency` 的未提交 diff）：
- `packages/orchestration/api/src/host.ts`：`HostOptions.activeSessions?: () => number`，传进 `Queries`。
- `apps/desktop-host/src/direct-chat.ts`：`countActiveSessions()`（`session.running || followupQueue.length > 0`）。
- `apps/desktop-host/src/index.ts`：`startHost` 注入该回调。
- `apps/desktop/electron/main.ts`：`queryActiveAssignmentsCount()` 增加 `queueDepth` 兜底；关窗前保存 `contentsId` 再在 `closed` 里删除活动表项。
- `apps/desktop-host/tests/s10-direct-chat-fullstack.spec.ts`：新增 `sessions.active` 0→1→1→0 的序列断言。
- `apps/desktop-host/tests/s19-ponytail-load.spec.ts` 与 `scripts/package-win-exe.spec.ts` 一并保持通过（打包 spec 29 → 34 例）。

## 3. 门禁（候选提交本机全跑）

`pnpm run build` 系列按 `scripts/build.ts` 的 artifacts → check 顺序执行；测试用 `--pool=threads --maxWorkers=1`。原始日志 `<evidence>/gates-fix.log`。

| 门禁 | 退出码 | 用时 | 结果 |
| --- | ---: | ---: | --- |
| `build` | 0 | 39.8s | 6 gate 通过 |
| `typecheck` | 0 | 17.9s | 5 gate 通过 |
| `lint` | 0 | 9.3s | 0 warnings / 0 errors |
| `test` | 0 | 73.6s | 324 文件通过 / 1 跳过（325）；4,848 例通过 / 43 跳过（4,891） |
| `test:contract` | 0 | 2.2s | 15 通过 |
| `test:conformance` | 0 | 2.3s | 14 通过 |
| `test:e2e` | 0 | 60.7s | 10 文件 / 36 例通过 |
| `verify:cordis-api` | 0 | 2.1s | 合同目录匹配 |
| `verify:persistence-format` | 0 | 1.3s | 格式指纹匹配 |
| `verify:third-party-notices` | 0 | 0.5s | 声明同步 |
| `check:identity` | 0 | 14.0s | 0 命中 |
| `check:reuse` | 0 | 0.9s | 0 新文件 |

`build:desktop-electron` 与 `package:win` 各跑一次，`package:win` 退出 0、用时 147 秒，产出安装器、便携程序与 `SHA256SUMS.txt`（两行哈希与 `Get-FileHash` 独立核验一致）。

**双平台 CI**（[run 47155238962](https://github.com/InfoScout-X/Tzs/actions/runs/47155238962)，head `35f73ec`）：

| Job | 结论 | 区间 | 用时 |
| --- | --- | --- | ---: |
| Windows `gates (windows-latest, 24)` [144427343799](https://github.com/InfoScout-X/Tzs/actions/runs/47155238962/job/144427343799) | success | 16:49:52 → 16:58:04 | 8m12s |
| Ubuntu `gates (ubuntu-latest, 24)` [144427344757](https://github.com/InfoScout-X/Tzs/actions/runs/47155238962/job/144427344757) | success | 16:49:52 → 16:58:09 | 8m17s |

两项均 ≤12 分钟，满足 §12.4 第 5 项。前序候选 `4c88437` 的 [run 47108030604](https://github.com/InfoScout-X/Tzs/actions/runs/47108030604) 为 4m42s / 7m13s；本轮用时更长是因为合并 PR #37 后客户端用例增加。

**CI 只锚定候选提交。** 本分支此后的 docs-only 提交会各自触发一次 PR CI，但那不影响发行件；签收以候选提交 `35f73ec` 与其安装包 SHA-256 为准，之后不再重述文档提交的 CI 读数（避免每次改文档都要改数字）。

## 4. §12.4 五项指标（同一安装包）

原始数据 `<evidence>/fix-metrics.json`。

| 项 | 判据 | 实测 | 结论 |
| --- | --- | --- | --- |
| 连续安装 | 10 次 ≥9 成功 | 10/10，每次 21.1–23.1 秒 | 通过 |
| 首屏去重 JS | ≤6,000,000 字节 | 2,101,535 字节（`index-oIH46BSF.js` 1,522,581 + `vendor-zTj9VziO.js` 578,228 + `rolldown-runtime-XKyaHtl9.js` 726） | 通过 |
| 冷启动 | 3 次均 ≤4 秒 | 2,991 / 2,672 / 2,662 ms（CDP 就绪 1,343/1,130/1,126） | 通过 |
| `/compact` 降幅 | ≥30% | 35.05%（12,288 → 7,981 tokens） | 通过 |
| 双平台门禁 | 各 ≤12 分钟 | 8m12s / 8m17s | 通过 |

10 次安装逐次校验 8 项：退出码、`Tzs.exe` 存在、其 SHA-256 与 `SHA256SUMS.txt` 一致、应用版本 0.2.0、卸载器存在、注册表 `DisplayVersion`=0.2.0、随包 mod 存在、随包 bundle 存在。全部为真。

冷启动计量链：进程启动 → CDP page target → `window.tzsShell.getHostConnection()` 有 origin+token → `[data-composer-input]` 可编辑 → 点「发送消息」后 `#root` 文本含所输内容。首屏 JS 在 composer 可交互后再读 `performance.getEntriesByType('resource')`，按 name 去重累加 `decodedBodySize`。

## 5. §12.3 八步验收（同一安装包）

### 5.1 步骤 1 — 干净机安装

见 §4 的 10 次连续安装。安装到独立目录时退出码 0，`resources/app/package.json` 与注册表 `DisplayVersion` 均为 0.2.0。

### 5.2 步骤 2 — 首启无 DSH、无需手选目录

隔离 `USERPROFILE`/`HOME`/`APPDATA`/`LOCALAPPDATA` 到临时根，剥离全部 `DSH_*`/`TZS_*` 后安装启动（`<evidence>/fix-first-launch.json`）：

- Host 就绪 1,587 ms，首屏可交互 2,430 ms，composer `contenteditable="true"`。
- **未手选目录**即自动创建 `<隔离 HOME>\Documents\deepseek-harness\default-workspace` 并选中（`workspaceCount:1`、`autoSelectedWorkspace:true`）。
- 点「发送消息」（命中 `发送消息` 按钮）提交成功，会话 `dc-0d81a01c-8c99-4a76-88bf-abb025077bdb`，标题「首启验收：请回复 OK。」。
- 重开后侧栏出现该会话行，点开中栏含「首启验收：请回复 OK。」（`hasFirstMessage:true`，`<evidence>/fix-first-launch-open.json`）。该轮回复报 `WORKBUDDY_POOL_EXHAUSTED`，因为此 profile 未注入账号池、也未选择模型——与本步（能否输入、提交、恢复）无关。

### 5.3 步骤 3 — 插件带来模型标签

应用内置 QA 抓取（`TZS_QA_CAPTURE_DIR`）跑通，`projectionState:"ready"`、`modelSelection.next = {provider:'workbuddy', model:'deepseek-v4-flash'}`，首屏 DOM 末尾渲染出 `Deepseek-V4-Flash medium`；客户端模块 77 个、77 个插件、0 失败（`<evidence>/qa-wb-capture/qa-report.json`）。

**观察项：** `badge.surface` 的 composer 槽位注册表为空（`right:[]`、`label:[]`），标签由会话客户端自身渲染。不影响「标签可见」，但说明槽位扩展点未被使用。

### 5.4 步骤 4 — WorkBuddy 额度角标与 OAuth

已授权账号池经官方导入路径注入：`TZS_IMPORT_POOLS_DIRS` 指向 23 条凭据的暂存目录，`POST /api/v1/llm/pools/import` 返回 `{"importedWorkBuddy":23,"importedChannelPack":0}`，`GET /api/v1/llm/pools` 的 `workbuddy` 从 0 变 23 条可用（`<evidence>/fix-wb-import.json`）。插件 `dsh-connect-workbuddy` v5.18.2 注册成功（`state:"active"`），首屏出现 `WB CN · 1,237 · 1 新模型` 角标（`<evidence>/fix-step-4.json`）——**凭据读数与角标已验证**。

**首次扫码 OAuth（已补证）：** 在候选 `35f73ec` 产出的同一安装包上，于隔离 profile 的干净窗口（未注入账号池）完成一次真实扫码授权（`<evidence>/fix-workbuddy-oauth-verification.json`，`recordedAt 2026-12-04T08:37:09+08:00`）：

| 观测量 | 值 |
| --- | --- |
| 插件 / 区域 | `dsh-connect-workbuddy@5.18.2` / `cn` |
| 扫码前账号数 | `accountsBeforeOAuth: 0` |
| 授权请求 | `oauthHttp: 200`，`oauthSucceeded: true` |
| 重启后账号数 | `accountsAfterReopen: 1` |
| 重启后额度请求 | `usageHttpAfterReopen: 200` |
| 输入区角标 | `composerBadgePresent: true` |
| 数字额度角标 | `numericCreditsDisplayed: true` |

即：账号列表 0 → 1、重启后账号保留、输入区显示数字额度角标，三项判据均成立。该证据补的是 §5.4 原「未实测」项，不改变本节前段关于导入路径与 23 条池的读数。

**观察项：** 插件自身 REST 路由 `GET /plugins/dsh-connect-workbuddy/{usage,account-credits}` 返回 404（Host 未接该前缀），角标数据来自插件客户端请求，不依赖该路由。

### 5.5 步骤 5 — 长会话 `/compact` 降幅

真实 WorkBuddy（`workbuddy` / `deepseek-v4-flash`，账号池 23 条）上建 18 轮长会话，每轮带填充文本与一个标记；末轮 `usage.inputTokens = 12,284`（`<evidence>/fix-f1-long.json`）：

| 读数 | 值 |
| --- | --- |
| `/compact` HTTP | 202，`Compacted 36 history items (~4923 tokens).` |
| `compaction` 事件 | `initialTokens 12,288` → `finalTokens 7,981` |
| 降幅 | **35.05%**（未舍入 `(12288-7981)/12288`） |
| 账本 | `ledgerRows` 8 → 27（+19）；`compactionSucceeded` 0 → 1；`compactionFailed` 0 |
| 下一轮三标记留存 | 全部命中：`S22-MARK-ALPHA-7391`、`S22-MARK-BRAVO-4162`、`S22-MARK-CHARLIE-8807` |

读数取自 `GET /api/v1/sessions/:id` 的 `compaction` 事件（`executeCompaction` 写入 `{initialTokens, finalTokens}`），账本取自 `GET /api/v1/health` 的 `context.byMode.direct`。

**计量口径教训：** 会话太小时 `/compact` 降幅不达 30%（6 轮小会话实测仅 12,768→12,590，2,752 tokens 量级下为 2.97%），必须先撑到 ~12k inputTokens 才有意义。`session/events` RPC 走持久化 journal，不含 `compaction` 类型，读不到该事件。

### 5.6 步骤 6 — `/ponytail off` 后系统提示段消失

同一安装包，模型路由到本地 Ollama（`POST /api/v1/llm/local/probe` 后 `selectModel`）：

| 阶段 | 系统提示长度 | 含 ponytail 段 |
| --- | ---: | --- |
| 基线 | 3,089 字符（含 `# Ponytail`、`## Before you write`、`## The smallest complete change`、`## 复用判定`） | 是 |
| `/ponytail off` 后 | 239 字符 | 否 |

`/ponytail off` 返回 202 `ponytail: off — the rules are off for this session.`，缩减 2,850 字符，两轮开头均为 `You are an AI agent powered by Tzs.`（`<evidence>/fix-steps-6-7.json`）。修复前该系统提示恒为 239 字符、命令不注册。

### 5.7 步骤 7 — 关窗驻留与优雅退出

两条路径分两次独立启动，避免单实例锁互相吞并：

| 路径 | 观测 | 结论 |
| --- | --- | --- |
| 有活跃任务（`sessions.active=1`）关窗 | 6 个进程剩 5 个（渲染进程退出，主进程与 Host 存活）；窗口已消失而 `hostHealth:"ok"`；随后该轮 `{"kind":"completed"}` | 驻留托盘成立 |
| 空闲关窗 | 关闭指令送达后退出码 0；进程全部退出；`<state>/orchestrator.lock.lock` 标记消失 | 优雅退出成立 |

锁的判据单独用 `proper-lockfile` 采样，不靠试开 `orchestrator.sqlite`：驻留时 `checkSync(<state>/orchestrator.lock)` 为 `true` 且 `orchestrator.lock.lock` 在（`markerPresent:true`、`held:true`），空闲关窗退出 0 后两者同转为 false（`markerPresent:false`、`held:false`，`exitCode:0`、`pidsAfter:""`），见 `<evidence>/fix-lock-check.json`。标记路径由 `packages/orchestration/store/src/lock.ts` 的 `LOCK_FILE='orchestrator.lock'` 与 `lockDirectory()` 决定，`state.ts` 的 `openStateDirectory()` 在 open 时持锁、close 时 unlock。

证据 `<evidence>/fix-steps-6-7.json`（两条关窗路径与 `/ponytail off`）与 `<evidence>/fix-lock-check.json`（锁的两点采样）。

### 5.8 步骤 8 — 杀 Host 自愈

杀掉 Host 后 `restartedMs=509`，连接重新签发约 31 秒（轮询间隔所致），`health` 前后均 `ok`；`crash-recovery/crash-events.jsonl` 记录 `{reason:"exit", exitCode:1, attempt:0, action:"restart-host"}` → `{reason:"ready", attempt:1, hostHealthy:true}`（`<evidence>/fix-metrics.json` 的 `heal`）。

## 6. 升级与回退

真实跨版本演练，旧件为本机 `0.1.0` 安装器（164,795,574 字节，SHA-256 `A41693D79A337DB2D74DE5B0EFDEC1FFA028599C985F4708938110B17FB9DA50`）。证据 `<evidence>/fix-rollback-drill.json`。

| 步骤 | 退出码 | 结果 |
| --- | ---: | --- |
| 装 0.1.0 | 0 | 版本 0.1.0；经 API 建工作区与会话 `rb-seed` |
| 0.1.0 启动 | — | `health ok`，工作区 1，会话 1（`rb-seed`） |
| 覆盖装候选 0.2.0 | 0 | 应用版本与注册表均 0.2.0；升级后 `health ok`，`rb-seed` 仍在 |
| 回滚装 0.1.0（保留候选写入的状态） | 0 | **启动失败**：Host stderr `startup failed: Memory database schema version 2 is newer than supported version 1` |
| 回滚装 0.1.0（恢复升级前状态快照） | 0 | `health ok`，`rb-seed` 仍在 |

**结论：** 升级无损；回退必须同时恢复升级前的状态副本。原因是 `0.1.0` 携带 AME 记忆库 schema v1，遇到候选（`ccd1e77` 起）写入的 v2 库时按设计拒绝启动（`packages/context/ame-memory/src/store.ts` 的版本守卫）。这是前向不兼容的有意行为，不是候选缺陷，但回退流程必须写成「安装器降级 + 状态快照还原」，只降安装器会得到无法启动的实例。

同版本覆盖安装另见前序报告（`4c88437` 时演练过 0.2.0 → 0.2.0 → 回退，三库哈希不变）。

## 7. 七路证据汇总

| 来源 | 结论 | 与本候选的关系 |
| --- | --- | --- |
| S12 `tzs-s12-clean-windows-v03.md` | 安装面全通过；干净首启 composer 缺失，判 Blocked | 首启缺陷已由 PR #37 修复，本候选 §5.2 复验通过 |
| S16 `tzs-s16-live-plugins-v03.md` | 六项复验通过 | 插件链在本候选 §5.3/§5.4 复验 |
| S29 `tzs-spec-34-s29-desktop.md` | 桌面记忆链路通过；D1 已修，D2–D4 未修 | 未阻塞发行 |
| S31 `tzs-spec-34-s31-cross-user.md` | 双真实用户 SID 边界四项通过 | 独立 |
| S32 | 自动化通过（PR #17 已合入） | 独立 |
| S33 `tzs-spec-34-s33-native-cua.md` | 部分通过，异构 DPI 与物理 Esc 未结清 | 与本候选的 `contentsId` 修复同源（S33 活动表）；不改变其未结清项 |
| S34/M22 `tzs-spec-34-s34-m22.md` | 整改后 40/40 通过、RSS 15.4 MiB、响应 450.65 KiB | PR #29 仍 OPEN，未入本候选 |

M11–M22 与 SYS-19–SYS-32 的逐项状态见 `docs/runbooks/DOD-REPORT-v03.md` §4–§5。

## 8. 未完成项与阻塞

| 项 | 状态 | 原因与后续 |
| --- | --- | --- |
| Authenticode 签名 | **NotSigned（S22 未闭环 1/2）** | 本机 `Cert:\{CurrentUser,LocalMachine}\My` 的 CodeSigningCert 为 0，`signtool` 不存在。按未签名测试候选处理，不得称正式发行件 |
| 10 轮逐次覆盖安装 + 选择 + 界面就绪 | **未记录（S22 未闭环 2/2）** | §4 的 10/10 是**安装器与载荷校验**（退出码、`Tzs.exe` 与哈希、版本、卸载器、`DisplayVersion`、随包 mod/bundle），不是「每轮覆盖安装后选模型、界面就绪」的逐轮记录。10 轮覆盖安装本身已跑，缺的是逐轮的选择与界面就绪读数 |
| WorkBuddy 首次扫码 OAuth | 已补证 | `2026-12-04T08:37` 隔离窗口实测：账号 0→1、重启保留、输入区数字额度角标（§5.4、`<evidence>/fix-workbuddy-oauth-verification.json`） |
| 跨版本升级的版本号差异 | 已演练 | 旧件为 0.1.0、候选为 0.2.0，属真实跨版本；但两者同为「0.2.0 之前」的产品线，未覆盖 0.3.x 语义 |
| 回退仅降安装器 | **已知限制** | AME schema v1 无法读 v2 库；回退必须同时还原状态快照（§6） |
| `tzs-base` bundle 加载 | 已修，未单独断言 | 载荷存在且在候选上 `bundles.failed = 0`，但未做「删除该目录后应报错」的反向验证 |
| `direct-chat.ts` 的 `customSkillDirs` | 未修 | 仍用 checkout 相对路径；找不到时返回空数组、不抛，属非阻塞遗留 |
| 插件 REST 路由 404 | 观察项 | `/plugins/...` 前缀未被 Host REST 分发接收；角标不受影响 |
| 真实 Chromium 长滚动、真实 provider KV 影响、跨机迁移 | 未验证 | 沿用 S34/S31 记录的限制 |

**发行状态：** 保持 `0.2.0` 测试候选（未签名）。上表前两项闭环、并由操作者签核签名证书与 10 轮逐轮记录后，才可进入正式发行评审。

## 9. 证据索引

证据根目录 `<evidence>` = `D:\MyProject\Test.Project\personal-agent\work\v03-fix-s22-evidence`。

| 文件 | 内容 |
| --- | --- |
| `gates-fix.log` | 12 道门禁的退出码与用时 |
| `fix-metrics.json` | 10 次安装、3 次冷启动、首屏 JS、Host 自愈 |
| `fix-first-launch.json` / `fix-first-launch-open.json` | 首启安装、自动工作区、提交、重开恢复 |
| `fix-steps-6-7.json` / `fix-lock-check.json` | `/ponytail off` 提示对比、两条关窗路径、状态锁两点采样 |
| `fix-f1-long.json` | 18 轮长会话、`compaction` 12,288→7,981、账本与标记留存 |
| `fix-wb-import.json` / `fix-wb-models.json` / `fix-step-4.json` | 账号池 0→23、模型目录、插件与角标 |
| `fix-workbuddy-oauth-verification.json` | 首次扫码 OAuth：账号 0→1、重启保留、输入区数字额度角标 |
| `fix-rollback-drill.json` | 0.1.0 → 0.2.0 → 回退（保留状态 / 还原快照） |
| `qa-wb-capture/qa-report.json` | 应用内置 QA 抓取（模型标签、服务、快捷键） |
| `lib.mjs` 等脚本 | 可复跑的 CDP + Host API 驱动 |

## 10. 复现命令

```powershell
# 门禁（须先跑 artifacts，否则 vitest 解析不到 workspace 入口）
node node_modules/tsx/dist/cli.mjs scripts/build.ts --scope artifacts
node node_modules/tsx/dist/cli.mjs scripts/build.ts --scope typecheck
pnpm run lint; pnpm run test; pnpm run test:contract; pnpm run test:conformance
pnpm run test:e2e; pnpm run verify:cordis-api; pnpm run verify:persistence-format
pnpm run verify:third-party-notices; pnpm run check:identity; pnpm run check:reuse

# 打包（必须清掉 ELECTRON_RUN_AS_NODE，否则 Electron 以 node 模式启动）
$env:TZS_ELECTRON_PATH='D:\PATH\electron'; $env:TZS_MAKENSIS_PATH='D:\PATH\NSIS\makensis.exe'
Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
pnpm run package:win
```

静默安装必须经 `Start-Process -Wait` 且 `/D=` 用反斜杠绝对路径：NSIS 会先返回父进程，直接 `spawn` 会在载荷落地前就去看目录。
