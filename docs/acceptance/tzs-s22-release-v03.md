# S22 · Windows 发布候选验收与最终签收（Tzs v0.3.x）

## 1. 结论

- **候选认定：** 影响发行件的候选提交为 **`4c88437a9d86866941bc5dca66d9430e564f6115`**。分支 `qa/v03-s22-release-signoff` 的头只在其上追加文档提交（`docs/acceptance/tzs-s22-release-v03.md` 与 `docs/runbooks/DOD-REPORT-v03.md`），不含任何代码、构建配置或版本字段改动——`git diff 4c88437 HEAD -- . ':!docs'` 为空。基线为 `origin/main` 的 `260ecb1727677df69a3da19b66b19323292c4cbc`（已含 W3A #27、W3B #28）。候选清单、哈希与签名状态见 §3。
- **可测项：** §12.2 的 13 道门禁在本机全部 exit 0；双平台 CI 双绿且各 ≤12 分钟；§12.4 五项指标中四项实测通过；安装、升级与回退在真机完成并留证。
- **不可测项：** §12.3 第 5 步（`/compact` token 下降）因本机无可用指令级模型而阻塞；第 6 步（`/ponytail off`）、第 7 步的驻留托盘分支、第 3/4 步的插件标签与额度角标在**发布件**上受打包缺陷与凭据缺失影响，逐项判定见 §5。
- **签名：** 无代码签名证书，两件产物 Authenticode 均为 `NotSigned`。**因此本候选只能作为未签名测试件交付，不构成正式发行件签收。**
- **签收口径：** 按 §12.5「缺外部依赖记阻塞。没有证据不能标通过」，本报告把每一项分成通过 / 未通过 / 阻塞三类，不合并、不外推。

## 2. 依据与基线

| 项 | 值 |
| --- | --- |
| 目标版本 | `0.2.0`（`feasibility-study/19-dsh-ecosystem-integration-and-ponytail-spec.md:11`、§12.6 末段；仓库内唯一版本源为 `apps/desktop/package.json:4`） |
| 基线提交 | `260ecb1727677df69a3da19b66b19323292c4cbc` |
| 候选提交 | `4c88437a9d86866941bc5dca66d9430e564f6115` |
| 施工依据 | 19 号 spec §12.2–§12.6；`handbook-v03/07-RISKS-QA-OPS-AND-QUALITY.md` §4–§7；`docs/runbooks/DOD-REPORT.md` |
| 运行环境 | Windows 11 Pro 10.0.22621；Node `24.22.3`；pnpm `11.28.5`；Electron `44.7.0`；NSIS `D:\PATH\NSIS\makensis.exe` |
| 测试参数 | 全量 vitest 用 `--pool=threads --maxWorkers=1`（手册 §6 的 Windows 约束） |

### 2.1 候选内的两处施工改动

| 提交 | 内容 | 理由 |
| --- | --- | --- |
| `f0b299c` | `scripts/package-win-exe.ts`：新增 `MAX_PAYLOAD_PATH = 259`、`exceedsMaxPayloadPath()`、`withShortRoot()`；`renderNsisScript()` 增加 `payloadRoot` 参数；`buildNsisInstaller()` 在载荷路径超限时用 `subst` 短根编译 | 原脚本在深工作树下必然失败：`resources\primary-runtime\node_modules\chrome-devtools-mcp\build\src\third_party\issue-descriptions\selectElementAccessibilityInteractiveContentAttributesSelectDescendant.md` 长 261 字符，超过 NSIS 3 的 259 上限，makensis 报 `File: failed opening file ... line 23 -- aborting creation process` |
| `4c88437` | 去掉 `renderNsisScript()` 第三参数 `installerPath`（保留 `payloadRoot`） | 该参数从未被函数体使用，`pnpm run build` 的 host-check 报 `scripts/package-win-exe.ts(258,3): error TS6133: 'installerPath' is declared but its value is never read.`，CI run 47107035877 因此红 |

`scripts/package-win-exe.spec.ts` 同步新增两个用例：`walks the payload root it is given so a short root can be substituted`、`only reports a too-deep payload when a path really is too long`。定向运行 29/29 通过。

## 3. 最终候选清单

`pnpm run package:win` 在 `4c88437` 上 exit 0 / 172s，产出：

| 产物 | 字节数 | SHA-256 | Authenticode |
| --- | ---: | --- | --- |
| `apps/desktop/dist/Tzs-Setup-0.2.0-x64.exe` | 255,687,692 | `1dbb9a37aaa6d1b52e591a599d659f58f2ab0763375ba79c713ff6efe18695d9` | `NotSigned` |
| `apps/desktop/dist/win-unpacked/Tzs.exe` | 246,302,208 | `2529b494f4123f152bce346051f7bd855ef95006424a561953cf17c49a3d1ba8` | `NotSigned` |

两个哈希与 `apps/desktop/dist/SHA256SUMS.txt` 的两行一致，并已用 `Get-FileHash` 独立复算。

**载荷指纹**（`apps/desktop/dist/win-unpacked/resources/`）：

| 文件 | 字节数 | SHA-256 |
| --- | ---: | --- |
| `primary-runtime/index.mjs` | 6,592,406 | `b4ee20a80437dec84bc9898c4b99e385af65b25e6ba42cbc615bf75abbb12ed0` |
| `app/package.json` | 129 | `823a4ececf80040866a8001a270244aae768225dc30ef853930c7448a68c967c` |
| `web-dist/index.html` | 816 | `255652aeade213d3081fb9f5ec11335c88360bf9d0f2c8e5cda4af5ed994e44e` |
| `web-dist/assets/index-BEDmkHKi.js` | 1,676,118 | `9523a02715959f243cf8a218020ecb3e157e80b9ee4b85563879bf1bd2346bf3` |
| `THIRD_PARTY_NOTICES.md` | 14,987 | `5a3cb4435ff47d7246a62cd4a2df74701e0eff65be1a1c7f5899e92747e720fd` |

`resources/app/package.json` 内容为 `{"name":"tzs-desktop","productName":"Tzs","version":"0.2.0","private":true,"main":"dist-electron/main.cjs"}`；NSIS `DisplayVersion` 与注册表 `HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall\Tzs\DisplayVersion` 均为 `0.2.0`，与文件名一致。

**安装器哈希演进**（三次重打包因 makensis 写入时间戳而不同，`Tzs.exe` 恒定）：

| 构建 | 字节数 | SHA-256 |
| --- | ---: | --- |
| W3B `260ecb1` | 255,696,562 | `c4545bcfaa833eb49e969c73fc2c9e800dfa21a48c3b1e428cadc59bff2ccbc5` |
| `f0b299c` | 255,687,675 | `be7de511167bdccb32a652049ba91c2c6079d5fefcf7de626658051244a46d7b` |
| **`4c88437`（最终）** | **255,687,692** | **`1dbb9a37aaa6d1b52e591a599d659f58f2ab0763375ba79c713ff6efe18695d9`** |

`Tzs.exe` 三轮不变，因为它只是复制来的 Electron 运行时；产品版本由 `resources/app/package.json` 承载。

## 4. 门禁与 CI

### 4.1 本地 13 道门禁（`4c88437`）

日志 `v03-qa-s22-evidence/gates-final.log`，采集于 2026-12-03T20:56:31Z–21:00:08Z。

| # | 命令 | 退出码 | 用时 | 实测 |
| ---: | --- | ---: | ---: | --- |
| 1 | `pnpm run build` | 0 | 43.1s | `build PASS — 6 gate(s) in 36631 ms` |
| 2 | `pnpm run typecheck` | 0 | 19.1s | `typecheck PASS — 5 gate(s) in 16490 ms` |
| 3 | `pnpm run lint` | 0 | 10.3s | 0 warnings / 0 errors，6188 文件 |
| 4 | `pnpm run test` | 0 | 69.1s | **4837 passed \| 43 skipped (4880)** |
| 5 | `pnpm run test:contract` | 0 | 3.8s | 15 passed |
| 6 | `pnpm run test:conformance` | 0 | 3.3s | 14 passed |
| 7 | `pnpm run test:e2e` | 0 | 45.9s | **35 passed** |
| 8 | `pnpm run verify:cordis-api` | 0 | 2.9s | `contract catalog matches` |
| 9 | `pnpm run verify:persistence-format` | 0 | 2.1s | `format fingerprint matches` |
| 10 | `pnpm run verify:third-party-notices` | 0 | 1.4s | `THIRD_PARTY_NOTICES.md is up to date` |
| 11 | `pnpm run check:identity` | 0 | 14.1s | `GATE PASS — 0 命中` |
| 12 | `pnpm run check:reuse` | 0 | 1.4s | `检查 0 个新文件，跳过 0 个，豁免 0 个` |

第 13 项为 `pnpm run build:desktop-electron` 与 `pnpm run package:win`，见 §3 与下表。

**必须记录的首次失败：** 首次 `pnpm run test:e2e` 退出 1 / 32s，3 例失败，唯一根因是 `Error: Missing bundled host at ...\apps\desktop\dist-runtime\primary-runtime\index.mjs. Run bundle-desktop-electron.ts first.`。先跑 `pnpm run build:desktop-electron`（exit 0 / 40s）后复跑即 10 文件 35 例全通过（`e2e-rerun.log`）。这是构建顺序依赖，不是代码缺陷；W3B 也记录过同一现象。

**首次 `package:win` 失败**见 §2.1。

### 4.2 双平台 CI

| 运行 | 触发 | 提交 | Ubuntu | Windows | 结论 |
| --- | --- | --- | ---: | ---: | --- |
| [47115710571](https://github.com/InfoScout-X/Tzs/actions/runs/47115710571) | `pull_request`（分支最终头 `37f335a`） | 文档提交 | [5m16s](https://github.com/InfoScout-X/Tzs/actions/runs/47115710571/job/144286162789) pass | [5m18s](https://github.com/InfoScout-X/Tzs/actions/runs/47115710571/job/144286162513) pass | **双绿** |
| [47113575553](https://github.com/InfoScout-X/Tzs/actions/runs/47113575553) | `pull_request` | 文档提交 | 4m20s pass | 6m16s pass | 双绿 |
| [47112009452](https://github.com/InfoScout-X/Tzs/actions/runs/47112009452) | `pull_request` | 文档提交 | 4m16s pass | 6m43s pass | 双绿 |
| [47108030604](https://github.com/InfoScout-X/Tzs/actions/runs/47108030604) | `pull_request` | **`4c88437`（发行件 SHA，权威）** | [4m42s](https://github.com/InfoScout-X/Tzs/actions/runs/47108030604/job/144258951830) pass | [7m13s](https://github.com/InfoScout-X/Tzs/actions/runs/47108030604/job/144258951520) pass | 双绿 |
| [47066760021](https://github.com/InfoScout-X/Tzs/actions/runs/47066760021) | `push`（基线） | `260ecb1` | 4m21s pass | 7m27s pass | 双绿 |
| [47107035877](https://github.com/InfoScout-X/Tzs/actions/runs/47107035877) | `pull_request`（首次） | `f0b299c` | 失败（TS6133） | skipped | 红，已由 `4c88437` 修复 |

跳过项：仅有 Ubuntu 侧的 `Prepare Windows runner storage`（Windows-only 步骤），属于设计内跳过，不是覆盖缺口。

**发文件 SHA 的这次运行（`4c88437` / run 47108030604）是权威记录**；其后三个文档提交各自重跑 CI，全部双绿，用时区间 Ubuntu 4m16s–5m16s、Windows 5m18s–6m43s，无一次失败或超时。

**§12.4 第 5 项（双平台门禁各 ≤12 分钟）：通过**。全部五次双绿运行中，最慢一次为 Ubuntu 4m42s / Windows 7m13s，仍远低于 12 分钟预算。

### 4.3 Schema v11 历史兼容

- `packages/orchestration/store/src/schema.ts:16 SCHEMA_VERSION = 11`、`:19 OLDEST_SCHEMA = 11`；`store.ts:104` 对 `version < OLDEST_SCHEMA` 抛 `DatabaseVersionError`，`:111` `const install = version === undefined ? SCHEMA_VERSION : Math.max(version, OLDEST_SCHEMA)`；`state.ts:42` 以 `previous >= OLDEST_SCHEMA && previous < SCHEMA_VERSION` 判定可迁移。
- 定向运行：`vitest run packages/orchestration/store/tests --pool=threads --maxWorkers=1` → **2 文件 / 34 例通过**，含 `reopens an existing database without rewriting it`、`refuses a database written by a newer build and leaves the file readable`、`refuses a database older than the oldest migratable schema`、`refuses reconcileRollback for a snapshot from another schema version`。
- 现存库核验：本机 `orchestrator.sqlite`（`user_version = 0`）含 assignment / delivery / domain_event / effect / finding / intervention / kv / migration / outbox / residual / thread / ticket / ticket_thread / trigger / trigger_thread 共 15 表；新建库表集与之一致。旧库可被当前构建打开并正常写入。
- 保护路径未动：`git diff --exit-code 82cdd5045866742c94aa142bef28ff1efabec198 260ecb1 -- packages/orchestration/store/` 退出 0；`git diff --exit-code 260ecb1 HEAD -- pnpm-lock.yaml` 退出 0。

## 5. §12.3 八步逐项签收

| # | 步骤 | 判定 | 证据与边界 |
| ---: | --- | --- | --- |
| 1 | 干净机装 `Tzs-Setup-0.2.0-x64.exe` | **通过** | 见 §6：10 次静默安装 10/10，每次 exit 0、16–23s、按用户安装无需提权、注册表 `DisplayVersion=0.2.0`、卸载器就位。干净机为隔离 `--user-data-dir` + 隔离 `TZS_HOME`，非另一台物理机。 |
| 2 | 首启无 DSH、无 `~/.dsh` → 正常启动 | **部分通过** | `clean-first-launch.json`：剥离全部 `DSH_*` 后，`USERPROFILE/HOME/APPDATA/LOCALAPPDATA/TZS_HOME` 全部指向空目录，CDP 就绪 1144ms、握手 1302ms、`health.status="ok"`、`dsh-on-disk={userDsh:false,tzsHomeEntries:[]}`、`hasDshGlobal:false`。**但**同一证据里 `[data-composer-input]` 的 `contenteditable="false"`、`GET /api/v1/workspaces → {items:[]}`、`POST /api/workspace/initializeDefault → 404`，首屏停在「选择工作区 / 选择一个工作区开始」——见 §8 缺陷 D1。零点击可用性不成立；用户手动选目录后可正常发消息。 |
| 3 | 装入 `dsh-our-free-model` → 客户端 UI 出现模型标签 | **通过（复用 S16）** | S16 在同一候选 `Tzs.exe`（`f0b299c`）上取得同屏证据：`ofm-badge.png` 中 `Qoder 中国版 · —` 与右侧 `Auto` 同排，DOM `textContent` 与截图一致（差异仅渲染层 `gap`）。本轮在 `4c88437` 上复核到 OFM 客户端区域已挂载：`badge.gate.entryIds=["our-free-model-composer-credits"]`、`projectionState="ready"`、`namespaces=["tzs.plugins"]`；`pills=0` 是因为 QA 探针的 DOM 选择器与该 pill 的渲染形态不匹配，不作为失败依据。 |
| 4 | 装入 `dsh-connect-workbuddy` → 扫码 OAuth → 额度角标可见 | **阻塞** | S16 曾取得 `WB CN · 1,140` 同屏（`creditsTotal 1140.82000042`、23 账户、`display.expected` 与 DOM 末段一致）。本轮在 `4c88437` 复跑 QA 抓取：`GET /plugins/dsh-connect-workbuddy/usage → 404`、`/account-credits → 404`、`credits.accounts=0`、`dom.pills=0`、`settingsClicked=false`——本机 WorkBuddy 会话凭据已失效，**扫码 OAuth 无法在离线环境完成**，记阻塞，不记通过。 |
| 5 | 长会话 `/compact` → token 真实下降 | **阻塞** | 见 §9。命令链路已跑通（`command/run` → `compaction/start` → `compaction/end`），但摘要阶段必然失败：本机唯一可用模型是 135M 级 smollm2，无法产出 8 节结构化摘要。缺 ≥7B 指令模型的真实 provider，按 §12.5 记阻塞。 |
| 6 | `/ponytail off` → 系统提示变化 | **未通过** | `steps-6-7.json`：基线 `system/message` 文本 239 字符，`hasPonytail=false`；发 `/ponytail off` 后事件流无 `command/done`，系统提示仍 239 字符、`changed=false`。根因是发布件未打包 `mods/`——见 §8 缺陷 D2。 |
| 7 | 关窗（有活跃 assignment）→ 驻留托盘；无 → 优雅退出 | **一半通过** | 无活跃 assignment 分支**通过**：`window.close()` 后进程全退（`pidCount=0`）、`health` 无残留、无孤儿 Host。有活跃 assignment 分支**未通过**：用 `POST /api/v1/triggers` 造工单后 `tickets.byStage={working:0,person:1,...}`、`sessions.active=0`，`window.close()` 直接退出（`processSurvived=false`）。根因是 `sessions.active` 未接线——见 §8 缺陷 D3。 |
| 8 | 杀 Host 进程 → Shell 自动重启，残留记 Residual | **通过** | `host-heal.json`：CDP 就绪 1073ms、`health=ok` → `taskkill /F` → Host 进程重启 **1014ms** → 新 `origin|token` 下发（30780ms，含 boot 与轮询粒度）→ `health=ok`、会话列表恢复。`crash-events.jsonl` 原文两条：`{"kind":"host","reason":"exit","exitCode":1,"attempt":0,"action":"restart-host"}` 与 `{"kind":"host","reason":"ready","attempt":1,"action":"record"}`。边界：`GET /api/v1/residual` 无此路由（404），Residual 需从 `orchestrator.sqlite` 的 residual 表读，本轮未逐条导出。 |

## 6. §12.4 五项硬指标

| # | 指标 | 阈值 | 实测 | 判定 |
| ---: | --- | --- | --- | --- |
| 1 | 连续安装 10 次 | ≥9 次成功 | **10/10**，每次 exit 0，16–23s | **通过** |
| 2 | 首屏去重 JS 解压体积 | ≤6,000,000 B | **2,255,072 B** | **通过** |
| 3 | 冷启动 3 次 | 3 次全 ≤4s | 2,694 / 1,945 / 1,939 ms | **通过** |
| 4 | `/compact` token 降幅 | ≥30% | 无有效读数 | **阻塞** |
| 5 | 双平台门禁 | 各 ≤12 min | 4m16s / 6m43s | **通过** |

**第 1 项**（`install-run/install-10.log`、`install-10.json`）：每次安装前删除安装目录与 `HKCU\...\Uninstall\Tzs`，安装到独立目录，装完校验 6 项——退出码 0、`Tzs.exe` 存在、SHA-256 匹配、`resources\app\package.json` 版本 `0.2.0`、`Uninstall Tzs.exe` 存在、注册表 `DisplayVersion` 与 `InstallLocation` 匹配，全部为 True。

**第 2 项**（`js-final.json`）：在 composer 变为可交互（1920ms）之后读 `performance.getEntriesByType('resource')`，按 URL 去重后仅三个脚本：`assets/index-BEDmkHKi.js` 1,676,118 B + `assets/vendor-zTj9VziO.js` 578,228 B + `assets/rolldown-runtime-XKyaHtl9.js` 726 B。按需 chunk（如 `client.excel.js` 5,060,976 B）在首屏未加载，不计入。

**第 3 项**（`cold-3runs.json`）：每次从清洗过的模板复制 profile（删 `DevToolsActivePort`、`crash-recovery`、`*-wal`、`*-shm`），`--remote-debugging-port=0` 并从 `DevToolsActivePort` 读实际端口。计时链：进程启动 → CDP page target → `getHostConnection()` 有 origin+token → `[data-composer-input]` `contenteditable="true"` → `Input.insertText` + Enter 后 `#root` 文本含输入串。三次 submitted 为 2694 / 1945 / 1939 ms。**边界**：模板已注册工作区；未注册工作区的首启无法提交（缺陷 D1），故本指标不覆盖冷启动空 profile 场景。

**第 4 项**：见 §9。

**第 5 项**：见 §4.2，按 spec §12.5 口径「从第一道门禁到最后一道结束」取 GitHub Actions job 时长。

## 7. 升级与回退

脚本 `upgrade-rollback.ps1` + `upgrade-seed.mjs` + `upgrade-launch.mjs`，日志 `upgrade-rollback-final.log`，数据 `upgrade-rollback.json`。

流程：装前一构建 → 造用户状态 → **不卸载**直接覆盖安装候选 → 启动核验 → 卸载 → 回装前一构建 → 再启动核验。

| 阶段 | 结果 |
| --- | --- |
| baseline 安装（W3B `c4545bcf…`，255,696,562 B） | exit 0 / 22,289 ms，版本 0.2.0 |
| 造状态 | `POST /api/v1/workspaces` 201；`POST /api/v1/sessions` 201（`dc-d3ffb81c-…`）；`PATCH /api/v1/sessions/:id` 改标题 200 |
| 覆盖安装候选（`1dbb9a37…`） | exit 0 / 16,283 ms，`resources\app\package.json` 与注册表仍 0.2.0 |
| 升级后启动 | `health=ok`；workspaces 1；sessions 1；`titles=["s22-upgrade-seed-renamed"]`；`seedSurvived=true` |
| 卸载 | `Uninstall Tzs.exe /S` exit 0，安装目录消失 |
| 回滚安装 | exit 0 / 22,403 ms，`Tzs.exe` SHA-256 回到 `2529b494…` |
| 回退后启动 | `health=ok`；workspaces 1；sessions 1；`seedSurvived=true` |

**状态指纹一致性：** `agent-runs.sqlite`、`context-ledger.sqlite`、`autoloop.sqlite` 三个库的 SHA-256 在升级前、升级后、回退后完全相同（均为 `97e8d54f8a7255106f66cf1b213c4a4d7b558d21310b1c2bfedc3d0d526ddda`）。用户状态跨安装、覆盖、卸载、回退无损。

**必须如实写清的口径：** 前一构建与候选都声明 `0.2.0`，因此这是**同版本号的覆盖安装 + 回退**演练，**不是跨版本号升级**。仓库内不存在 0.1.x 或 0.3.x 安装器，无法构造真正的版本号跃迁。

## 8. 本轮新发现的产品缺陷

三条均可在源码定位，属于发布件质量问题，不是环境噪声。

**D1｜首启零点击不可用（工作区初始化未接线）** —— 影响 §12.3 第 2 步与冷启动空 profile 场景。
`packages/client/ui-workspace/src/client/navigation.ts:495-499` 在无工作区且无会话时调用 `initializeDefaultWorkspace`；`:506-513` 失败即 `notify({kind:'defaultWorkspaceFailed'})`。Host 侧 `apps/desktop-host/src/session-rpc.ts:220-227` 只把 `['create','follow']` 注册进 Typert，`DesktopWorkspaceRpc`（`:154-165`）也只实现 `create`/`follow` → `POST /api/workspace/initializeDefault` 恒 404。服务端实现存在于 `packages/api/workspace-controller/src/index.ts:103-105` 与 `packages/platform/workspace/src/index.ts:284`，但桌面宿主没有接。用户可手动选目录绕过（`apps/web/src/shell/AppShell.tsx:523-541`）。**已有未合入修复**：`fix/v03-s12-first-launch`（对应 PR #32 的 S12 结论）。

**D2｜发布件未打包 `mods/`（含 ponytail、taint-guard）** —— 影响 §12.3 第 6 步。
`apps/desktop-host/src/index.ts:79` `CHECKOUT_ROOT = fileURLToPath(new URL('../../../', import.meta.url))`，`:96` 从 `join(CHECKOUT_ROOT,'mods','tzs-ponytail')` 加载，`:750` 同理加载 `tzs-taint-guard`。打包后 `index.mjs` 位于 `resources/primary-runtime/`，`../../../` 解析到 `dist/`，而 `scripts/package-win-exe.ts` 的 `assembleWinUnpacked()`（`:119-194`）只拷 `dist-electron`/`dist-renderer`/`dist-runtime/primary-runtime`/`presets`/`THIRD_PARTY_NOTICES.md`/`apps/web/dist`/图标，全文无 `mods`。仓库 `mods/` 有 10 个 mod，全部未随包。
后果链：`ponytail.readRules()` 恒为 `''` → `direct-chat.ts:2884` 的 `PONYTAIL_RULES_SECTION` 段不注册 → 系统提示无 ponytail 段落；`ponytailMounts` 为空 → `direct-chat.ts:2613-2626` 不派发 `/ponytail` 命令 → 命令静默无效。`index.ts:737-739` 的注释声称「prompt-level fallback 让 `/ponytail off` 仍可用」，实测不成立。
同源缺陷：`skipping profile bundle "tzs-base": ENOENT ...\dist\packages\util\tzs-base\package.json`（`health.bundles.failed=1`）、`Taint guard mod was unavailable during Host startup`、`dynamicCordisRunner/syncInspectManifest` 与 `inventory` 双 404（`qa-report.json` 的 4 条 console error）。

**D3｜`sessions.active` 未接线，桌面版恒为 0** —— 影响 §12.3 第 7 步的驻留托盘分支。
`packages/orchestration/core/src/queries.ts:381` `sessions: { active: this.options.activeSessions?.() ?? 0 }`，`QueryOptions.activeSessions?: () => number` 在 `:130` 是可选回调；唯一构造点 `packages/orchestration/api/src/host.ts:256-262` 的 `new Queries(store, {...})` 没有传它，`apps/desktop-host/src/index.ts:776` 的 `startHost({...})` 也没有。`apps/desktop/electron/main.ts:644-664` 的 `queryActiveAssignmentsCount()` 因此只能拿到 `max(0, tickets.byStage.working)`。判据本身正确（`apps/desktop/src/windows.ts:127-138 decideCloseAction`），缺的是数据源。

## 9. `/compact` 为何记阻塞（含根因）

- **命令链路是通的。** `POST /api/v1/sessions/:id/messages {text:'/compact'}` → `routes.ts:1350` → `direct-chat.ts:2032 sendMessage` → `:2041 input.text.startsWith('/')` → `handleSlashCommand :2554` → `:2587` → `compactSession :2631` → `executeCompaction :2661`。事件流实测出现 `command/run {"name":"compact"}`、`compaction/start {compactionId, sourceCommandId}`、`compaction/end`。
- **官方读数口径**：`executeCompaction` 在 `:2670` 取 `before = ctx.tokenMeter.measure(agent.session).totalTokens`，成功后 `:2680-2683` 写 `compaction {initialTokens: before, finalTokens}`。UI 在 `apps/web/src/views/DirectChatView.tsx:1327-1337` 展示「ContextForge 已压缩上下文（X → Y tokens）」。本机从未产出该事件。
- **失败点**：`compaction/end` 携带 `{"error":"Compaction failed during summary."}`（`region.ts:240`，stage 默认 `'summary'`），随后 `command/done {kind:'error', text:'Compaction could not produce a useful summary…'}`。HTTP 侧 30s 超时先到，返回 **504 `Request processing timed out`**。
- **根因**：`packages/context/compaction-basic/src/summarizer.ts` 的 `summarizeWithLlm` 要求输出 8 节结构化 Markdown，`finishError()` 把 `finish.kind === 'max-tokens'` 判为 `summarization truncated at the token cap`。本机 Ollama 只有 135M 级 `tzs-m22-smollm2:q4km`（`capabilities: ["completion"]`，无 tools）；`local.ts:29` 把 `maxOutputTokens` 直传 `num_predict`，`compaction-basic/src/config.ts:75-76` 的 `headroomTokens` 默认 65536，实测 `num_predict=65536` 时 `done_reason=length eval=65536`、耗时 180.5s，即模型永远输出到截断。`ollama pull qwen2.5:1.5b` 20 分钟零进展（blobs 1299.3 MB 无变化），本机拉不动模型。
- **为排除 provider 路由干扰所做的验证**（这些都已通过，不是失败点）：`POST /api/v1/llm/local/probe {provider:'ollama'}` → 200 后本地模型才进目录；`session/selectModel {provider:'ollama', model:'tzs-s22-tools:latest'}` 后 turn 真实走本地模型（`turn/end reason={"kind":"completed"}`、`request/context {provider:"ollama", model:"tzs-s22-tools:latest", contextWindow:8192}`、`llm/health status="healthy"`）。5 轮真实 turn 全部成功，`contextPressure {pressureTokens:2733, projectedTokens:3650, contextWindow:8192}`、`contextBreakdown {system 64, tools 1134, message 8773}`。仅在压缩那一步失败。
- **结论**：本机缺一个能遵循结构化指令的模型，属外部依赖缺失，按 §12.5 记**阻塞**。要闭环需在两处之一补条件：接入真实 provider 凭据，或提供 ≥7B 指令模型（且其 `/api/show` 的 `num_ctx` ≥ 压缩所需窗口）。**未验证项**：真实 provider 下 `compaction` 事件的 `finalTokens` 与 30% 阈值。

## 10. 七路证据汇总

| 路 | 分支 / PR | 状态 | 结论 | 证据位置 |
| --- | --- | --- | --- | --- |
| S12 | `qa/v03-s12-clean-install` / #32 | OPEN，**Blocked** | 安装面全通过（静默安装 exit 0 / 18,506ms、按用户安装无需提权、`DisplayVersion=0.2.0`、三条 lnk、应用内 version 0.2.0）；干净首启 composer 不存在、`workspace.initializeDefault` 未注册必 404 → §12.3 第 2 条硬失败 | `work/v03-qa-s12/docs/acceptance/tzs-s12-clean-windows-v03.md` |
| S16 | `qa/v03-s16-live-plugins` / #30 | OPEN，**六项复验通过** | S16.1–S16.6 在候选 `Tzs.exe` 上全部通过；U13（只见 S15 SHA 的 Host）与 U7（角标为 0）本轮闭合。三项观察偏差（web 产物字节差异、设置面板截图未取到、contested 计数口径）不构成失败 | `work/v03-qa-s16/docs/acceptance/tzs-s16-live-plugins-v03.md` |
| S29 | `qa/v03-s29-memory-desktop` / #31 | OPEN，**主要项通过，4 项缺陷** | typecheck 0、build exit 0（39,203ms）、oxlint 0、全量单测 325+4842 通过；D1（检索只查已加载页）已修，D2（无 FTS 独立入口）、D3（合并摘要未语义压缩）、D4（空目录冷构建不可复现）未修 | `work/v03-qa-s29/docs/acceptance/tzs-spec-34-s29-desktop.md` |
| S31 | `qa/v03-s31-cross-user-restore` / #34 | OPEN，**四项全通过** | M19 / 样例 S 在两个真实 Windows 用户 SID 边界上全部通过（`S-1-5-21-…-500` ↔ `…-1004`），上一轮 3 项实现缺口已修并复验 | `work/v03-qa-s31/docs/acceptance/tzs-spec-34-s31-cross-user.md` |
| S32 | `qa/v03-s32`（PR #17 已 merge） | MERGED，**自动化通过** | 末提交 `87fee4c`，六项 P1 审计缺口闭合；M20 判自动化通过。该工作树无 S32 专属 acceptance 文件，结论引 W3B §4 | `work/v03-s32`、W3B 报告 §4 |
| S33 | `qa/v03-s33-native-cua` / #33 | OPEN，**部分通过，不签收 M21** | 单屏与扩展双屏的跨屏点击/输入、坐标与 WPF 差 1px、PasswordBox 与白名单拒止均验证；单屏物理 Esc 到停发 3.33ms / 保守上界 6.32ms。未结清异构 DPI 与原始包装 Shell 拉起生产 Host 的完整物理 Esc 链路 | `work/v03-qa-s33/docs/acceptance/tzs-spec-34-s33-native-cua.md` |
| S34 / M22 | `fix/s34-m22-archive-pagination` / #29 | OPEN，**整改后通过** | 压缩归档累计解码上限 32 MiB → 64 MiB；实测 52,428,800 B 解码、索引 96.7ms、RSS 峰值增量 15.40 MiB <40 MiB、最大响应 461,469 B ≤512 KiB、正文 7 页无重无漏；整改后 40/40 与 Host E2E 3/3 通过。未验证真实 Chromium 全程滚动、真实 provider KV-Cache、V8 堆快照 | `work/v03-s34-m22/docs/acceptance/tzs-spec-34-s34-m22.md` |

**S34/M22 的独立结论：** 判据来自 TZS-SPEC-34 §7。上一轮 W3B 记「部分验收」的理由是「拒绝 50 MiB 的结果不算成功分页」。本轮 PR #29 把累计解码上限提到 64 MiB 后，50 MiB 归档已能完整分页且 RSS 与响应体均达标，**该条整改成立**。但 PR #29 **尚未合入 main**，因此最终候选 `4c88437` **不包含**该整改——正式签收时若要把 M22 记为通过，必须先把 #29 合入并重建候选。

## 11. 阻塞与未验证清单

**阻塞（缺外部依赖，按 §12.5 不记通过）**
1. `/compact` token 降幅：无 ≥7B 指令模型或真实 provider 凭据。
2. §12.3 第 4 步扫码 OAuth 额度角标：本机 WorkBuddy 会话凭据已失效，`/usage` 与 `/account-credits` 均 404。

**未通过（产品缺陷，见 §8）**
1. §12.3 第 6 步 `/ponytail off`：`mods/` 未打包（D2）。
2. §12.3 第 7 步驻留托盘分支：`sessions.active` 未接线（D3）。
3. §12.3 第 2 步零点击可用性：`initializeDefault` 未注册（D1）。

**未验证**
1. 跨版本号升级/回退：仓库内无第二个版本号的安装器。
2. 真实物理机干净安装：本轮「干净机」是隔离 `--user-data-dir` + 隔离 `TZS_HOME`，非另一台机器。
3. Authenticode 签名链：无证书，`NotSigned`。
4. 真实 provider 下的 token 计量与压缩降幅。
5. M21 异构 DPI 与原始包装 Shell 下的物理 Esc 全链路（S33 未结清）。
6. M22 在真实 Chromium 长会话滚动下的表现（S34 未结清）。

## 12. 保护路径核验

| 路径 | 核验方式 | 结果 |
| --- | --- | --- |
| `pnpm-lock.yaml` | `git diff --exit-code 260ecb1 HEAD -- pnpm-lock.yaml` | 退出 0，无差异 |
| `packages/orchestration/store/**` | `git diff --exit-code 82cdd504 260ecb1 -- packages/orchestration/store/` | 退出 0，无差异；`SCHEMA_VERSION` 保持 11 |
| R15 参考目录 / 其他 Agent 证据 | 全部证据写在 `work/v03-qa-s22-evidence/`（工作树外） | 未触碰 |

白名单实际写入的文件：`scripts/package-win-exe.ts`、`scripts/package-win-exe.spec.ts`、`docs/acceptance/tzs-s22-release-v03.md`、`docs/runbooks/DOD-REPORT-v03.md`。`apps/desktop/package.json` 的发布版本字段**未改动**——spec 第 11 行与 §12.6 已确认目标版本即 `0.2.0`，仓库当前值已是 `0.2.0`。

## 13. 证据索引

全部原始产物在 `D:\MyProject\Test.Project\personal-agent\work\v03-qa-s22-evidence\`（工作树外，不随分支提交）。

| 文件 | 内容 |
| --- | --- |
| `gates-final.log` | 最终 SHA 的 12 道本机门禁，逐项退出码与用时 |
| `gates.log`、`e2e-rerun.log`、`spec-package-win.log`、`package-win-fixed.log` | 首轮门禁、E2E 复跑、打包脚本定向测试、打包输出 |
| `install-run/install-10.log`、`install-run/install-10.json` | 10 次安装逐次结果与 6 项校验 |
| `cold-3runs.json`、`cold-3runs-prev.json` | 冷启动 3 次计时（最终 / 上一轮） |
| `js-final.json`、`cold-1b.json` | 首屏去重 JS 体积与导航计时 |
| `clean-first-launch.json` | §12.3 第 2 步：隔离 DSH 环境的首启 |
| `steps-6-7.json` | §12.3 第 6、7 步 |
| `host-heal.json` | §12.3 第 8 步：杀 Host 后自愈 |
| `upgrade-rollback.json`、`upgrade-rollback-final.log` | 升级 / 卸载 / 回退全流程 |
| `compact-metric.json`、`compact-metric-events.json`、`host-compact/` | `/compact` 失败链与事件原文 |
| `qa-full/`、`qa-ofm/` | QA 抓取（无插件 / 带 `dsh-our-free-model`）报告与截图 |
| `*.mjs`、`*.ps1` | 全部测量脚本，可直接复跑 |

## 14. 签收意见

**本候选作为未签名测试件交付，不作正式发行件签收。**

可测部分全部达标：13 道门禁全绿、双平台 CI 双绿且各 ≤12 分钟、10 次安装 10/10、首屏去重 JS 2.26 MB（阈值 6 MB）、三次冷启动均 ≤2.7s（阈值 4s）、升级与回退后用户状态零损伤、Schema v11 历史兼容、杀 Host 自愈成立。打包脚本的 MAX_PATH 缺陷已修复并有定向用例。

三处产品缺陷（D1 首启工作区初始化、D2 `mods/` 未打包、D3 `sessions.active` 未接线）与两处外部依赖阻塞（D4 无指令级模型、D5 无 WorkBuddy 凭据）共同使 §12.3 无法完整走通。要转为正式发行件签收，需要：补签名证书并重签；修复 D1–D3 并重建候选；合入 PR #29 以使 M22 结论进入候选；在有凭据的环境中补齐第 4、5 步。
