# TZS-S12 · Windows x64 干净安装与桌面底座验收

2026-12-03 · Windows 11 x64 (`Microsoft Windows NT 10.0.22621.0`) · Asia/Shanghai
主机 `神威`（SSD）· 用户 `Administrator` · 安装进程非提权（`admin=False`）
分支 `qa/v03-s12-clean-install` · 基线 `260ecb1727677df69a3da19b66b19323292c4cbc`（= `origin/main`）
工作树 `D:\MyProject\Test.Project\personal-agent\work\v03-qa-s12`
证据目录 `D:\MyProject\Test.Project\personal-agent\work\v03-qa-s12-evidence`

| 依据 | SHA-256 |
| --- | --- |
| `feasibility-study/00-specification-v3.md` §12–§13（13 项门禁、S12 定义） | `229020ECECEE0F8CBF34A16CA38463DBD8B84F81F7EFEED6EF58AC86FFA1870F` |
| `feasibility-study/19-dsh-ecosystem-integration-and-ponytail-spec.md` §12.3 | `F626F4C777F85FCD7BB178F00C776928F6B7F13A0E7ECBEFE30A116D5EEDD6D4` |
| `docs/runbooks/DOD-REPORT.md` §3 S22.2/S22.3 | `1CF18F2E8101D485922BC511D61A0EEF9B13BF16E2B80A4EFC0C54F32729328B` |
| `feasibility-study/handbook/06-SLICES-S20-TO-S22.md` | `FFDBB63BE314F95E5B6DB7F42A8E0FFD958DA3AE4467AE4A56AAB88F13849080` |

## 结论

**S12 不予签收，转 `Blocked`。** 安装面（静默安装、路径、快捷方式、注册表 `DisplayVersion`、应用内版本一致性）在候选产物上全部实测通过；但**干净首启不可提交**：桌面壳没有注册 `workspace.initializeDefault`，前端取默认工作区必然 404，首屏不渲染 composer，用户无法发出第一条消息。这是 §12.3 第 2 条的硬失败，且修复点在 `apps/desktop-host/src/session-rpc.ts`，属 S22 的产物范围，S12 只登记、不改码。

另有两项指标不达标/不达标风险与四项环境缺口，见 §6、§7。

## 1. 候选产物与血缘

| 项 | 值 |
| --- | --- |
| 候选安装器 | `work\v03-qa-s22\apps\desktop\dist\Tzs-Setup-0.2.0-x64.exe` |
| 安装器字节 / SHA-256 | `255687675` / `BE7DE511167BDCCB32A652049BA91C2C6079D5FEFCF7DE626658051244A46D7B` |
| 同目录 `SHA256SUMS.txt` 首行 | 与上值一致（第二行 `win-unpacked/Tzs.exe` = `2529b494…`） |
| S22 worktree HEAD | `f0b299caac02cbb1deddef1a994c856b385ac4b0` |
| 安装后 `Tzs.exe` SHA-256 | `2529B494F4123F152BCE346051F7BD855EF95006424A561953CF17C49A3D1BA8`（246302208 B） |
| 便携版 `win-unpacked\Tzs.exe` SHA-256 | 同上（便携与安装同构建，仅容器不同） |

安装器与 S12 基线提交不同源：安装器由 S22 的 `f0b299c` 构建，本分支基线为 `260ecb1`。血缘按产物哈希固定，不按提交固定。

`Tzs.exe` 的 `FileVersion`/`ProductVersion` 均为 `44.7.0`、`Product=Electron`（未打产品版本资源）；产品版本只存在于 `resources\app\package.json`。`Get-AuthenticodeSignature` = **`NotSigned`**。

## 2. 静默安装实测

命令（非提权）：

```
Start-Process "…\Tzs-Setup-0.2.0-x64.exe" -ArgumentList '/S' -PassThru -Wait
```

| 检查项 | 实测 |
| --- | --- |
| 退出码 / 耗时 | `0` / `18506 ms` |
| 安装路径 | `C:\Users\Administrator\AppData\Local\Programs\Tzs`（`exists=True`） |
| 关键载荷 | `Tzs.exe` 246302208 B、`Uninstall Tzs.exe` 77280 B、`resources\app\package.json` 129 B、`resources\primary-runtime\index.mjs` 6592406 B、`resources\web-dist\index.html` 816 B、`resources\THIRD_PARTY_NOTICES.md` 14987 B、`resources\icon.ico` 37023 B |
| 应用内版本 | `resources\app\package.json` → `{"name":"tzs-desktop","productName":"Tzs","version":"0.2.0","private":true,"main":"dist-electron/main.cjs"}` |
| 注册表 | `HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall\Tzs`：`DisplayName=Tzs`、`DisplayVersion=0.2.0`、`Publisher=Tzs Contributors`、`InstallLocation=…\Programs\Tzs`、`DisplayIcon=…\resources\icon.ico`、`UninstallString="…\Uninstall Tzs.exe"`、`NoModify=1`、`NoRepair=1` |
| 注册表作用域 | `HKLM` 与 `HKLM\WOW6432Node` 同名键 **均不存在** → 按用户安装，全程无需提权 |
| 快捷方式 | 桌面 `Tzs.lnk`、开始菜单 `Programs\Tzs\Tzs.lnk`、`Programs\Tzs\Uninstall Tzs.lnk`，`TargetPath` 均指向安装位，`WorkingDirectory=…\Programs\Tzs` |

安装前显式清理过上一轮遗留：停进程、删 `HKCU` 卸载键、删三条 lnk、删安装目录，因此这是一次**冷装**，不是覆盖安装。安装后注册表与应用内版本一致（同为 `0.2.0`），与文件名一致。

**与任务名的偏差**：本切片按 v0.3.x 立项，但候选产物全线声明 `0.2.0`。该事实已由 `docs/runbooks/DOD-REPORT-v03.md` 登记为不签收理由之一，S12 不重复判定，仅确认本次实装与之一致。

## 3. 干净首启与首屏可提交性

用安装好的 `Tzs.exe` 启动，`--user-data-dir` 与 `TZS_HOME`/`TZS_AGENTS_HOME`/`TZS_STATE_DIR` 全部重定向到证据目录内的隔离 profile（`USERPROFILE`/`HOME` 同步覆盖）。通过 CDP 直连真实 `BrowserWindow` 取证。

### 3.1 无工作区时（`run-10`，冷装后首次启动）

| 观测 | 值 |
| --- | --- |
| 窗口 | `title="Tzs 本地构建"`，`url=http://127.0.0.1:<port>/tickets` |
| 引导图 | `boot={rev:"f8113a7aba35", release:{version:"0.2.0", commit:"desktop-win"}, entries:77, batches:3}` |
| 正文长度 | `bodyLen=70` |
| composer | **不存在**（`textarea`/`contenteditable` 均查不到） |
| 首屏文本 | `Tzs / 新会话 / 插件 / 自动化任务 / 更多 / 工作区 / 暂无会话 / 记忆 / 更多 / 探索未至之境 / 预览版 / 选择工作区 / 选择一个工作区开始` |
| 会话 | 0 条 |

### 3.2 根因（Host 侧，`run-16` 直连 RPC）

用 typert 信封 + `Authorization: Bearer` 直接打 Host：

| 请求 | 结果 |
| --- | --- |
| `workspace/initializeDefault` | **404** `{"code":"not-found","message":"no route for /api/workspace/initializeDefault"}` |
| `workspace/list` | 404 `no route for /api/workspace/list` |
| `workspace/create` | 200 但 `gateway/arguments-invalid`（该 verb 已挂载，参数形态不符） |
| `workspace/follow` | 200 但 `gateway/signature-invalid`（stream 需走 stream carrier，说明已挂载） |

渲染层同时记录 `GET /api/workspace/initializeDefault` 404（共 15 条 console error，另含 `dynamicCordisRunner/syncInspectManifest`、`dynamicCordisRunner/inventory`、`/api/web/listProviders`、`/api/agentPresets/list`、`/api/permissionPresets/catalog` 各 404）。

代码侧闭环：

- `apps/desktop-host/src/session-rpc.ts:217-227` 只把 `['create', 'follow']` 两个 descriptor 推进 `invocations`，注释本身写明 `follow` 是"without it the page never restores or creates a Session"，但 `initializeDefault` 从未注册；`:243-246` 以此注册 `@tzs/desktop-host` 的 typert scope。
- `packages/api/workspace-controller/src/index.ts:103-108` 的 `@Remote('initializeDefault')` 因此永远无法从桌面壳到达。
- `packages/client/ui-workspace/src/client/navigation.ts:495-513`：`workspaces.items.length === 0 && sessions.ids.length === 0` 时调 `initializeDefaultWorkspace`，`catch` 分支 `notify({kind:'defaultWorkspaceFailed'})` 并 `return undefined`；拿不到 workspaceId 就不连工作区，composer 不渲染。

同一机制解释了上一轮观测到的"无法创建默认工作区"红条：红条是该 `notify` 的呈现，但它在 `run-07`/`run-10` 并不出现（时序差异），而 composer 缺失稳定复现——**红条不是判据，无 composer 才是**。

### 3.3 有工作区时（`run-11`，经 Host RPC `workspace/create` 播种）

| 检查项 | 实测 |
| --- | --- |
| composer | 存在（`tag=DIV`），占位文案 `描述你想要构建的内容, / 调用指令, @ 文件或对话`，右侧 `Hy4 preview medium` + 发送箭头 |
| 首屏正文 | `bodyLen=128`，左栏出现 `s12-workspace` |
| 提交 | 注入 `S12 first-launch submit probe` + Enter → `bodyLen=310`，正文出现消息气泡与回复区 → **提交链路通** |
| 回合结果 | `处理失败 / 已注入上下文 / 本轮运行失败 No usable account available in workbuddy-global account pool / WORKBUDDY_POOL_EXHAUSTED` → **模型侧无可用凭据，属外部阻塞，不是壳缺陷** |
| 会话写入 | `state\sessions\direct-sessions.json`：`sessionId=dc-e0d70e8a-0ff2-452b-baeb-9d5497a0b83e`、`title="S12 first-launch submit probe"`、`workspaceDir=…\home\Documents\s12-workspace`、`provider=workbuddy-global`、`modelId=hy4-preview`、`permissionPreset=workspace-write`、`maxSteps=100`、`messageCount=1`、`nextSeq=8`、`events[]` 含 `turn-state(streaming_llm)` 与 `step-started(step=1,maxSteps=100)` |
| 检查点 | `state\sessions\dc-e0d70e8a-…\checkpoints\turns\1.json` 332 B |
| 关闭后重开 | 重启应用 → 会话列表 2 条（原 probe `turnState` 由 `error` 归为 `idle`，另新建 `dc-24d2198d-…` 空会话）→ 点侧栏该会话 → 正文与错误态完整恢复（`hasProbe=true, hasTurnError=true`） |

### 3.4 退出与锁释放（两个 phase 各一次）

| 观测 | `run-10` A / B | `run-11` A / B |
| --- | --- | --- |
| 关闭方式 | `taskkill /PID`（不带 `/F`，等价点标题栏 X） | 同 |
| 退出码 | `0` / `0` | `0` / `0` |
| 残留 `Tzs.exe` | `none` / `none` | `none` / `none` |
| 锁 | `locks after exit []` | 探针报 `.segments\sessions.sqlite.session-locks` 下 1–2 个条目 |

关于锁需要说清：`sessions.sqlite.session-locks\` 下的每个条目是**空目录**（64 位 hex 命名，`items=0`），全 `state` 树递归搜 `*.lock*` **0 命中**，`orchestrator.lock.lock` 不存在。即退出后没有任何持有的锁文件，只有每会话的锁目录骨架。**S12 判定锁已释放。**

关闭到进程退出约 1.4 s（`run-07` 计时 `09:55:09.837 → 09:55:11.252`）。

### 3.5 §12.3 八条逐项

| # | 条款 | 状态 | 依据 |
| --- | --- | --- | --- |
| 1 | 干净机装 `Tzs-Setup-0.2.0-x64.exe` | **通过** | §2，退出码 0，非提权，冷装 |
| 2 | 首启无 DSH 安装、无 `~/.dsh` → 正常启动 | **失败** | 进程能起、窗口能出，但 `$env:USERPROFILE\.dsh` 在本机**已存在**，无法证明无 DSH 依赖；且无工作区时 composer 不渲染，首屏不可提交（§3.1/§3.2） |
| 3 | 装入 `dsh-our-free-model` → 客户端出现模型标签 | 未覆盖 | 无插件安装实测；`/api/v1/llm/models` 同时返回 `workbuddy` 与 `our-free-model` 两族（S22 `electron-host-smoke` 断言），仅证明注册表存在 |
| 4 | 装入 `dsh-connect-workbuddy` → 扫码 OAuth → 额度角标 | 未覆盖 | 无 OAuth 实机走查；且 `WORKBUDDY_POOL_EXHAUSTED` 表明本机无可用账号 |
| 5 | 长会话 `/compact` → token 真实下降 | 未覆盖 | 需要可用模型凭据，被 #4 阻塞 |
| 6 | `/ponytail off` → 系统提示变化 | 未覆盖 | 同上 |
| 7 | 关闭窗口（有活跃 assignment → 驻留托盘；无 → 优雅退出） | 部分 | "无活跃 assignment → 优雅退出"通过（§3.4）；"活跃 assignment 驻留托盘"未实测，`run-11` 关闭时回合已 `idle` |
| 8 | 杀 Host → Shell 自动重启，残留记 Residual | 转自动化 | `apps/desktop/tests/host-supervisor-recovery.e2e.spec.ts` 2 例在 S22 `e2e-rerun.log` 中通过（44815 ms）；本次未在安装版上重跑 |

## 4. 视觉 QA

全部 1602×1020，取自真实 `BrowserWindow`（`Page.captureScreenshot`），未使用离屏渲染。

| 文件 | 证据目录 | 字节 | SHA-256 |
| --- | --- | --- | --- |
| `01-main-window.png` | `run-10\capture` | 41382 | `262BB488C88D9F01D1C277A318D1DE87DFE6A1842DADB65DB173803E16DC89E6` |
| `02-settings.png` | `run-10\capture` | 78248 | `884C56A186551024F6C3F6EC60935045F5C167C186C09275A0119DF165882717` |
| `05-relaunch.png` | `run-10\capture` | 41379 | `62E06BA08C84E979A4DFB6D8E0BFD0FA83CB0D3B0A9AD241C1D5E827C7F2DEEE` |
| `01-main-window.png` | `run-11\capture` | 46817 | `FFC07F295F3D5F9B0B7694FBC37B0CBB4DF9ED0EBF3A9476BF43ADAD4F36BB33` |
| `02-settings.png` | `run-11\capture` | 79352 | `4D1D14E05850690D882C760A55C9674594EC5D50A94F1E73DE2B9CE55251054E` |
| `03-composer-filled.png` | `run-11\capture` | 44054 | `66D27A156604BDEB1DC0DE586759240D9DC72103DF2108154A4CA6A76BCA29E6` |
| `04-after-submit.png` | `run-11\capture` | 52479 | `8A344DD2ED4C02A2346EF7EC9C599A33BA2B505B29D6204234D1BD5FED43BE47` |
| `05-relaunch.png` | `run-11\capture` | 47948 | `3D89A2A7771AC78220EABBE01071CE94CBFE1F1EBEA0F321C12D5F01158C674F` |
| `06-reopened.png` | `run-11\capture` | 52474 | `2B00430BFC550465B2B54B70EFA1BD04AF016665ACF33A68B1F0FDD46BF110C0` |

要点：

- `run-10` 的 `01` 与 `05` 字节相同，`run-11` 的 `06` 复现 `04` 的会话正文与错误态 → 空态与恢复态都是确定的。
- 设置页入口是 **Ctrl+,**，不在任何按钮上（左栏只有 `插件`/`自动化任务`/`更多`/`记忆`）。`run-10`/`run-11` 的 `02-settings.png` 是真实设置页：标题 `设置`、左导航 `通用设置`/`模型`/`插件管理`/`Agent 预设`、右上 `打开配置文件` + 关闭；内容为权限（显示 `不可用` + 404 提示）、语言 `中文`、外观 `浅色/深色/跟随系统`（跟随系统选中）、字号 `14 px`、工作步骤展示 `标准`、收起时机 `回答结束后`、收起后回复 `全部回复`。
- 设置页"权限"行显示 `gateway/internal: client api: permissionPresets/catalog failed: transport failure for /api/permissionPresets/catalog: HTTP 404` — 与 §3.2 的 404 家族同源，属同一类"桌面壳未挂载该 verb"的缺口，不单独定级。

## 5. 三项指标（`docs/runbooks/DOD-REPORT.md` §3 指标表）

| 指标 | 阈值 | 实测 | 判定 |
| --- | --- | --- | --- |
| Cold startup（SSD，3 次） | ≤ 4.000 s | 安装版 `1990 / 1870 / 1823 ms`；便携版 `2084 / 2026 / 1972 ms` | **通过** |
| Deduplicated first-screen JavaScript | ≤ 6,000,000 B | `13,246,359 B`（6 个脚本，服务端无 `content-encoding`） | **不达标**（超 2.2 倍） |
| Consecutive plugin installations | ≥ 9/10 | 未实测 | 未覆盖 |

冷启动口径：从 `spawn` 到首屏出现 `textarea` 或可编辑 `contenteditable` 元素（即 composer 就绪，可提交），同 profile 连跑 3 次，每次前 `taskkill /IM Tzs.exe /T /F` 清残留并静默 2 s。测量用单条持久 CDP socket 轮询；早期版本每 100 ms 重连，测的是探针自身延迟（曾得 4477/4666 ms 的假劣化），已废弃。

首屏 JS 明细（`Network.getResponseBody` 解码后字节，经独立 HTTP 复取校验）：

| 字节 | 资源 |
| --- | --- |
| 10879743 | `/plugins/??@tzs/client-connection/…`（77 模块合并，`rev=155554bc553f`） |
| 1676118 | `/assets/index-BEDmkHKi.js` |
| 578228 | `/assets/vendor-zTj9VziO.js` |
| 57339 | `/plugins/??@tzs/client-modules/client.js&rev=340d7d0d1548` |
| 54205 | `/plugins/??@tzs/api-remote-access/…,@tzs/typert-registry/…&rev=f0bf9ce76870` |
| 726 | `/assets/rolldown-runtime-XKyaHtl9.js` |

超阈值主要来自 10.88 MB 的合并 plugins 请求。服务端未启用 gzip/brotli（`content-encoding: null`），因此按传输字节算同样不达标。该指标属 S22 的产物范围，S12 只提供可复核数字。

## 6. 13 项门禁在本分支的可执行边界

本分支 worktree 是**未构建源码树**：`packages/*/lib` 计数为 0，`vendor/cosmogit/lib`、`apps/web/dist`、`apps/desktop/dist-runtime` 均不存在。因此 13 门禁无法在此 worktree 全量复跑（跑 `build` 会改写 `pnpm-lock.yaml` 之外的产物并需长时占用，且属 S22 产物职责）。

实际跑到的 4 项（`gates-s12.log`）：

| 门禁 | 退出码 | 说明 |
| --- | --- | --- |
| `check:identity` | **0** | `GATE PASS — 0 命中`，14794 ms |
| `verify:third-party-notices` | **0** | `THIRD_PARTY_NOTICES.md is up to date.`，1308 ms |
| `verify:persistence-format` | 1 | `ERR_MODULE_NOT_FOUND`：`packages/orchestration/contracts/node_modules/@tzs/orchestration-store/lib/index.js` 缺失（未 build） |
| `verify:cordis-api` | 1 | `gen-cordis-api: vendor/cosmogit/lib/types is missing; build the vendor packages first`（`scripts/gen-cordis-api.ts:119`） |

两项失败都是"源码树未构建"，不是门禁内容失败。全量门禁的权威记录在 S22：`work\v03-qa-s22-evidence\gates.log` 显示 `build/typecheck/lint/vitest/test:contract/test:conformance/verify:cordis-api/verify:persistence-format/verify:third-party-notices/check:identity/check:reuse` 均 `exit=0`；`test:e2e` 首跑 `exit=1`（2 个 `host-supervisor-recovery` 例超时），随后 `e2e-rerun.log` 全绿：`Test Files 10 passed (10)`、`Tests 35 passed (35)`、`Duration 45.43s`。S12 不重复跑，按上述记录引用。

## 7. 阻塞与缺口登记

| # | 项 | 性质 | 归属 |
| --- | --- | --- | --- |
| B1 | 干净首启无 composer，`workspace/initializeDefault` 未在桌面壳注册 | **签收阻塞** | S22：`apps/desktop-host/src/session-rpc.ts:221` 的 `['create','follow']` 需含 `initializeDefault`，并补一条覆盖首启自建工作区的用例 |
| B2 | 首屏 JS 13,246,359 B > 6,000,000 B | 指标不达标 | S22：合并 plugins 请求体积 |
| B3 | 本机 `%USERPROFILE%\.dsh` 已存在 | 环境缺口，§12.3 第 2 条无法证明 | 需真正的干净 Windows 快照 |
| B4 | 无可用 workbuddy 账号（`WORKBUDDY_POOL_EXHAUSTED`） | 外部凭据缺口，§12.3 #4/#5/#6 无法走查 | S22 / 运维 |
| B5 | 安装器与应用内版本均声明 `0.2.0`、`NotSigned` | 已由 `DOD-REPORT-v03.md` 登记 | S22 |
| B6 | 连续插件安装 ≥9/10 未实测 | 未覆盖 | S12 下一轮或 S22 |

已安装壳层原先不在自动化覆盖内：`apps/desktop/tests/electron-host-smoke.e2e.spec.ts` 只覆盖 `primary-runtime/index.mjs` 的 `ELECTRON_RUN_AS_NODE` 形态，不启动 `BrowserWindow`，因此"窗口能不能开、引导图拿不拿得到、关得掉不掉"这一类回归跑不出来。

本轮在同一文件补了一条**按环境变量启用**的已安装壳用例 `Installed shell opens a real window`：`TZS_INSTALLED_EXE` 指向真实 `Tzs.exe` 时才执行，否则 `it.skip`，不改变 CI 时长与既有断言。用例做的事——起真窗口（隔离 `--user-data-dir`、`TZS_HOME`、`USERPROFILE`）→ 等 CDP page target → 读 `globalThis.__TZS_BOOT__` 断言 `rev`/`release.version`/`entries.length > 0` → `taskkill /PID`（不带 `/F`，等价点 X）→ 断言退出码 `0`。

实跑结果（`installed-shell-e2e.log`）：`✓ renders the boot graph served by its own Host and closes on WM_CLOSE 3100ms`，`Tests 1 passed | 1 skipped`，`exit=0`，跑完 `Tzs.exe` 残留 0。默认（不设变量）为 `2 skipped`、`exit=0`。

补测时踩到一个真实陷阱，已写进用例注释：同文件第一个用例把 `ELECTRON_RUN_AS_NODE=1` 写进 `process.env`，若被继承，`Tzs.exe` 会以 Node 模式启动并把 `--user-data-dir`/`--remote-debugging-port` 当非法参数拒绝（`bad option`，exit 9，无窗口）。因此新用例用 `shellEnv()` 剔除该变量。

## 8. 复现命令

```
# 静默安装（非提权）
pwsh work\v03-qa-s12-evidence\install-candidate.ps1 `
  -Installer work\v03-qa-s22\apps\desktop\dist\Tzs-Setup-0.2.0-x64.exe `
  -LogPath  work\v03-qa-s12-evidence\install-candidate.log

# 无工作区首启 / 播种后首启 + 提交 + 关闭重开
node work\v03-qa-s12-evidence\drive-installed.mjs work\v03-qa-s12-evidence\run-10
node work\v03-qa-s12-evidence\drive-installed.mjs work\v03-qa-s12-evidence\run-11 --seed

# 冷启动 3 次（安装版；便携版加 TZS_PROGRAM_ROOT）
node work\v03-qa-s12-evidence\measure-coldstart.mjs work\v03-qa-s12-evidence\run-15 3
$env:TZS_PROGRAM_ROOT='…\v03-qa-s22\apps\desktop\dist\win-unpacked'
node work\v03-qa-s12-evidence\measure-coldstart.mjs work\v03-qa-s12-evidence\run-17 3

# 首屏 JS 体积
node work\v03-qa-s12-evidence\measure-firstscreen-js.mjs work\v03-qa-s12-evidence\run-15
node work\v03-qa-s12-evidence\verify-firstscreen-js.mjs  work\v03-qa-s12-evidence\run-15

# 首启 404 家族（直连 Host RPC）
node work\v03-qa-s12-evidence\probe-clean-firstboot.mjs work\v03-qa-s12-evidence\run-16

# 已安装壳冒烟（默认跳过；需真实安装位）
$env:TZS_INSTALLED_EXE="$env:LOCALAPPDATA\Programs\Tzs\Tzs.exe"
node_modules\.bin\vitest run --config vitest.e2e.config.ts `
  apps/desktop/tests/electron-host-smoke.e2e.spec.ts -t "Installed shell"
Remove-Item Env:\TZS_INSTALLED_EXE
```

`TZS_INSTALLED_EXE` 未设或路径不存在时该用例 `skip`，不影响原有断言。

## 9. 证据索引

顶层日志（`work\v03-qa-s12-evidence\`）：

| 文件 | 字节 | SHA-256 |
| --- | --- | --- |
| `install-candidate.log` | 3745 | `B789F088167921F62E944410DF6406F7616336FF2891DD36F8575DA9B5696965` |
| `gates-s12.log` | 2583 | `FE57174DF6802CD87448BC3CF0DF041C25DDDB627B2034F7F758CC68423A2D0A` |
| `run-10\drive.json` | 4499 | `A1DD2A61DDA36505004C378E4E332754165EF042E59D741C78B8BBB9DB1A78A1` |
| `run-10\drive.log` | 4529 | `48D7AE0EC72B2A8537D132C78CE09E9F68A166FA90AD77B69F46BBE01FD2F878` |
| `run-11\drive.json` | 6451 | `1ABA86C58177E32650B1F5435A895596A0E89E6A4C9823797F852AF92302725F` |
| `run-11\drive.log` | 6699 | `4C6A5309ACBD747B856BC04F1BD3AA18781464E33925BB53A5D2293E42794961` |
| `run-15\coldstart.json` | 613 | `7BFCC74BB1F075382994C0EF5E8E19B4F9B1C1AA49949D4C4C2AB3C0EF48082C` |
| `run-17\coldstart.json` | 654 | `29910513560564595904FB62ABBA82DA5EDA03503E195C000ACFDD00D8B5F072` |
| `run-15\firstscreen-js.json` | 4003 | `E47E83256537038213FFC4C536CFF62CCDA12732A49C629088A2F57589597CD4` |
| `run-15\firstscreen-js-verify.json` | 3865 | `B99E6FF1E66C49038D1365E929C7833D2D3F9578A951DB5270B7B6601D64BA41` |
| `run-16\clean-firstboot.json` | 5034 | `31C91DF715133D5EB5D67991A0B58FDD50E510FD3E588AC2BCD9E87AC6E2971A` |
| `installed-shell-e2e.log` | 662 | `B7DD17669F4AFB43DA207B10F25455ED38DEA481B1D3AF0D9E98C3759851F9A9` |

脚本同目录：`install-candidate.ps1`、`drive-installed.mjs`、`measure-coldstart.mjs`、`measure-firstscreen-js.mjs`、`verify-firstscreen-js.mjs`、`probe-clean-firstboot.mjs`、`host-workspace-probe.mjs`、`probe-rpc-mounting.mjs`；已废弃：`run-installed-qa.ps1`（依赖应用内 `TZS_QA_CAPTURE_DIR`，其收尾会 `app.quit()` 抽走窗口）、`probe-default-directory.{ts,mts}`、`probe-init.mjs`、`probe-rpc-envelope.mjs`、`inspect-bundle.mjs`。

## 10. 交接 S22 的原始结果

1. 安装器 `BE7DE511…` 在 `10.0.22621` 上静默安装退出码 `0`、`18506 ms`、非提权、`HKCU` 单键、三条快捷方式、`DisplayVersion=0.2.0`、载荷 7 项齐全、`NotSigned`。
2. 首启空态与 seeded 态各两次退出码 `0`，无残留进程，无持有锁；关闭到退出约 1.4 s。
3. 冷启动安装版 `1990/1870/1823 ms`、便携版 `2084/2026/1972 ms`，均 ≤4.000 s。
4. 首屏 JS `13,246,359 B`，6 个脚本，无压缩。
5. 阻塞 B1 的直连证据：`/api/workspace/initializeDefault` → 404 `no route`，其余 `create`/`follow` 已挂载。
6. 截图 9 张与运行日志全部按候选 SHA `BE7DE511…` 归档在上述路径，可直接复用，无需重跑。
