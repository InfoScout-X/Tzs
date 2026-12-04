# Tzs v0.3.x · S16 真实桌面插件验收（v0.3 轮次）

- 验收组：Agent-S16（外部 DSH 插件真实桌面验收组）
- 依据：`feasibility-study/19-dsh-ecosystem-integration-and-ponytail-spec.md` §12.7、§13.1 S16.1–S16.6（重点 M1 / M9 / M10）、`feasibility-study/26b-slices-13-to-16.md`、`docs/acceptance/tzs-spec-19-s16-review-v1.4.txt`
- 工作树：`work/v03-qa-s16`，分支 `qa/v03-s16-live-plugins`
- 基线：`origin/main` = `260ecb1727677df69a3da19b66b19323292c4cbc`
- 结论：**S16.1–S16.6 六项在当前候选产物上全部复验通过**；三项观察偏差（web 产物字节差异、设置面板截图未取到、contested 计数口径变化）已记录在 §8，不构成本轮失败。

本轮与 v1.4 的差别：v1.4 的记录跑在源码构建（`electron dist-electron/main.cjs`）上，本轮主证据跑在 **S22 候选打包产物 `Tzs.exe`** 上（`work/v03-qa-s22`，HEAD `f0b299caac02cbb1deddef1a994c856b385ac4b0`），并用源码构建窗口做交叉验证。U13（"最近核查只见 S15 SHA 的 Electron Host"）因此在本轮闭合。U7（"真浏览器探针额度角标为 0"）由 §4 的真实会话角标同屏证据闭合。

## 1. 环境与产物指纹

### 1.1 运行环境

| 项 | 值 |
|---|---|
| OS | Windows x64 |
| Electron | 44.7.0（`D:\PATH\electron\electron.exe`，246,302,208 B，`--version` = `v44.7.0`） |
| Node / pnpm | v24.22.3 / 12.14.0（`pnpm-lock.yaml` SHA-256 `3297A412F3F67BAF9454CE33BBAF26131D451FD3B4D5B832D5AF76DCCAD12604`，与 `origin/main` 一致，未改动） |
| git / gh | 2.47.1.windows.1 / 2.103.3 |
| 会话隔离 | `TZS_STATE_DIR`、`DSH_HOME`、`--user-data-dir` 三处均指向 `work/v03-qa-s16/.tmp-qa/s16-live/` 下的独立目录；真实会话不落盘到用户 profile |

`DSH_HOME` 隔离有效性的代码依据：`apps/desktop/electron/main.ts:435-447` 以 `spawn(process.execPath, [...])` 拉起 Host 时传 `env: {...process.env, ELECTRON_RUN_AS_NODE:'1'}`，Host 子进程继承 `DSH_HOME`。

### 1.2 当前候选产物（window4 所用，S22）

| 文件 | 大小 | SHA-256 |
|---|---|---|
| `apps/desktop/dist/win-unpacked/Tzs.exe` | 246,302,208 B | `2529B494F4123F152BCE346051F7BD855EF95006424A561953CF17C49A3D1BA8` |
| `apps/desktop/dist/Tzs-Setup-0.2.0-x64.exe` | 255,687,675 B | `BE7DE511167BDCCB32A652049BA91C2C6079D5FEFCF7DE626658051244A46D7B` |
| `win-unpacked/resources/app/dist-electron/main.cjs` | 993,981 B | `3898DBF42C32F2AE29343DD45636DC8DF16458B66AFE8629A080BDD0C885AE2C` |
| `win-unpacked/resources/app/dist-electron/preload.cjs` | 4,710 B | `BC99E37F82C8662CCB104D6E73079839D6F9850850E783C187B0F5482349BC0D` |
| `win-unpacked/resources/primary-runtime/index.mjs` | 6,592,406 B | `B4EE20A80437DEC84BC9898C4B99E385AF65B25E6BA42CBC615BF75ABBB12ED0` |
| `win-unpacked/resources/web-dist/index.html` | 816 B | `255652AEADE213D3081FB9F5EC11335C88360BF9D0F2C8E5CDA4AF5ED994E44E` |
| `win-unpacked/resources/web-dist/assets/index-BEDmkHKi.js` | 1,676,118 B | `9523A02715959F243CF8A218020ECB3E157E80B9EE4B85563879BF1BD2346BF3` |

`apps/desktop/dist/SHA256SUMS.txt`（177 B）记录的就是前两行哈希，与实算一致。

打包内的 `main.cjs` / `preload.cjs` 与本工作树源码构建产物**逐字节相同**（`3898DBF4…C885AE2C` / `BC99E37F…349BC0D`，见 v1.4 与 §1.3），`primary-runtime/index.mjs` 亦相同，因此 window2（源码构建）与 window4（打包产物）跑的是同一份主进程代码，两者结论可互为对照。

打包后的 `main.cjs` 内仍保留四个 QA 环境钩子 `TZS_QA_CAPTURE_DIR` / `TZS_QA_PLUGIN_DIR` / `TZS_QA_PLUGIN_LATE_DIR` / `TZS_QA_VERIFY_LIFECYCLE`（`Select-String` 命中），因此探针可在候选产物上直接执行；这也是本轮能在打包产物上取到与源码构建同构证据的原因。

### 1.3 工作树自身构建产物

| 文件 | 大小 | SHA-256 | 与打包内对比 |
|---|---|---|---|
| `apps/desktop/dist-electron/main.cjs` | 993,981 B | `3898DBF42C32F2AE29343DD45636DC8DF16458B66AFE8629A080BDD0C885AE2C` | 相同 |
| `apps/desktop/dist-electron/preload.cjs` | 4,710 B | `BC99E37F82C8662CCB104D6E73079839D6F9850850E783C187B0F5482349BC0D` | 相同 |
| `apps/desktop/dist-runtime/primary-runtime/index.mjs` | 6,592,406 B | `B4EE20A80437DEC84BC9898C4B99E385AF65B25E6BA42CBC615BF75ABBB12ED0` | 相同 |
| `apps/web/dist/index.html` | 816 B | `733C064BE46A8778879DDBBE6BB2EB0FF2CF75AFB88687920EB4D09741484644` | **不同**（见 §8.1） |
| `apps/web/dist/assets/index-C4Ey7Gkj.js` | 1,675,922 B | `34F041DCF634A83D1825727BC372A6DF757428861EF34A2E0A51F3A9E0EE7367` | **不同**（见 §8.1） |
| `apps/web/dist/assets/rolldown-runtime-XKyaHtl9.js` | 726 B | `548D1DBF321E7D2AE804FCC158B588706A7C52F8CA175DE1490C6CCB4DBE55B7` | 相同 |
| `apps/web/dist/assets/vendor-zTj9VziO.js` | 578,228 B | `B2B6DE416635CB420E484301ACE7A547DF40E1DF90A54B10F3D7279BC14FE2C3` | 相同 |

## 2. S16.1 固定工件、依赖闭包与首个注册

**完成标准（§13.1）**：固定 payload 的源路径、锁版本、工件哈希与注册路径有记录；依赖闭包在隔离副本内闭合；首个失败样本可复现。

### 2.1 工件来源与版本

| 插件 | 版本 | package.json SHA-256 | 来源（只读，R15） | 隔离副本 |
|---|---|---|---|---|
| `dsh-connect-workbuddy` | **5.18.2** | `F8B0F8BEB4168BF26AFE8983897195EE9950B8614FD291F401DFA215FFC59231`（4,788 B） | `D:\DeepSeek_Harness_tools\plugins\dsh-connect-workbuddy-main\dsh-connect-workbuddy-main` | `.tmp-qa/s16-live/plugins/dsh-connect-workbuddy-main` |
| `dsh-our-free-model` | **2.8.0** | `F651733E3EDEBE71726B922C512E310E66D70FBE4BB2560846872FCAB86D1FE6`（5,208 B） | `D:\DeepSeek_Harness_tools\plugins\dsh-our-free-model-main\dsh-our-free-model-main` | `.tmp-qa/s16-live/plugins/dsh-our-free-model-main` |

两行 package.json 哈希与 §12.0.1 登记的固定工件哈希逐字符一致。OFM 的 lockfile 根版本 2.7.3 与 payload 2.8.0 的差异沿用 §12.7 表的口径（以 payload 为验收对象）。

关键载荷哈希：

| 文件 | 大小 | SHA-256 |
|---|---|---|
| WB `lib/client.js` | 778,070 B | `C1D904BFBEBF0299E2E268261A86BD32F454A304805FB52771866B1E2934BC18` |
| OFM `client.js` | 579,233 B | `3EFB7E4F93317FC89BCDB3944824AA7F35AD072C7722170C7FD3C86A8C31B09B` |
| OFM `index.js` | 121,922 B | `0F421735B2CF708427357421D53D3FE618ACC68F4494216E6A975D17D1DA6DF9` |

`D:\DeepSeek_Harness_tools` 下没有这两个插件的 `.tgz`（只有 `_dl/npm-probe-20261110/` 的 `shadcn.tgz`、`skills-cli.tgz`），因此固定工件以"目录 + package.json SHA-256"为口径，与 v1.4 相同。

### 2.2 副本完整性与依赖闭包

排除 `node_modules` 的逐文件比对（文件数 / 字节数 / 差异计数）：

| 插件 | 来源 | 副本 | only-src | only-copy | size-diff |
|---|---|---|---|---|---|
| WB | 391 文件 / 13,726,402 B | 391 / 13,726,402 | 0 | 0 | 0 |
| OFM | 2,214 文件 / 126,740,383 B | 2,214 / 126,740,383 | 0 | 0 | 0 |

副本内 junction 共 **797** 个，全部 `LinkType=Junction`，Target 落在副本自己的 `node_modules/.pnpm/<pkg>@<ver>/node_modules/<pkg>`（例如 `jsdom@29.1.1`、`react@18.3.1`、`typescript@5.9.3`、`vitest@4.1.11`），**无一条指向 `D:\DeepSeek_Harness_tools`**。→ 副本自包含，未穿透写回 R15。

依赖解析闭包（`evidence/ofm-resolve.json`）：从副本 `package.json` 用 `createRequire` 解析 5 个关键包，`realpath` 全部落在副本内（`"inside": true`）—— Cordis、Schemastery、`dsh-llm-legacy`、`zod`、`@standard-schema/spec`。脚本 `probe-resolve.mjs` 661 B `8821E9A8…B248AE`。

### 2.3 首个失败样本（可复现）

v1.4 §16 记录的首个失败样本已在本轮复现路径上修正：用 `Copy-Item -Recurse` 复制会展开 junction，导致 `plugin-host-load-failed: Cannot find package 'typebox'`（trace `c53b4624-4a17-4e15-9c73-4eb05b27e750`）。本轮改用 `robocopy /E /SJ`（正常退出码 **1**）后用 `relink.mjs`（1,149 B `24BCBAE0…E61929`）把 797 个链接重指到副本内，失败不再出现。该失败样本仍是"复制方式错误 → 依赖闭包断裂 → Host 加载失败"的可复现最小例，记录在此以免后来者重复踩坑。

### 2.4 R15 零污染快照

| 路径 | 顶层项 | 最新 mtime (UTC) |
|---|---|---|
| `D:\DeepSeek_Harness` | 23 | `debug.log` 306 B，`2026-12-03T03:35:45.7995015Z` |
| `D:\DeepSeek_Harness_tools` | 36 | 最新子项 `plugins`，`2026-12-01T12:38:19Z` |
| `D:\DeepSeek_Harness_tools\plugins` | — | `2026-12-01T12:38:20.5668788Z`（`ponytail-main`、`doubao-connect`，12-01 上午审计产物） |
| WB 源目录 | — | `2026-11-09T06:25:06.5184655Z` |
| OFM 源目录 | — | `2026-11-15T16:27:36.8891966Z` |

`D:\DeepSeek_Harness\debug.log` 只有三行 crashpad `not connected`，created `2026-12-01T10:43:19Z`、modified `2026-12-03T03:35:45.7995015Z`，属宿主自身 Electron 启动写日志，非本轮写入。收工快照（top 项数 / 文件数 / 字节数 / 最新 mtime / package.json SHA）与开工快照逐项一致。

### 2.5 真实窗口中的注册结果（window4，S22 产物）

```
id                dsh-connect-workbuddy
version           5.18.2
kind              external
hasClientUi       true
clientUrl         /modules/dsh-connect-workbuddy/client.js
sourcePath        <副本绝对路径>/dsh-connect-workbuddy-main
hostLoaded        true
routes            16 条（/usage、/account-credits、/accounts/refresh、/checkin、
                  /benefit/claim、/models/refresh、/media-models、/probe、/tps、
                  /pool、/__save、/oauth、/transfer、/cli-live、/device-profile、/device-sdk）
generation        f1428de0-104d-4170-92bb-a2d3395eef4d
final state       active
```

注册走 `POST /plugins/register-local`（`packages/orchestration/api/src/routes.ts:2183`，body `{path}`，返回 201），状态回报走 `POST /plugins/client-status`（同文件 `:2203`）。

## 3. S16.2 七项服务在同一真实客户端 ctx 可读（M10）

**完成标准（§13.1）**：同一 ctx 内七键非 `undefined`，且每个键的契约成员可按 §12.7 表核对。

window4 `qa-report.services` 原始结果：

| 服务 | present | 契约成员（实测 type） | 实际调用结果 |
|---|---|---|---|
| `configForms` | true | `get`/`describe`/`whileServed` = function，`developerTools` = object | `describe` ok → `{"status":"ready","namespaces":["tzs.plugins"]}` |
| `layout` | true | `selectPanel`/`beginNavigation`/`toggleSidebar`/`openRightbar`/`closeRightbar` = function | `read` ok → `{panel:null, keys:["hasMainPanel","navigation","panelInfo","panels"]}` |
| `pluginNavigation` | true | `openList`/`openBundle` = function | `read` ok → `["openBundle","openList"]` |
| `clientModules` | true | `read` 可用 | ok → `{rev:"398108eca42d", modules:77, plugins:77, syncing:false, failures:0}` |
| `remote` | true | `read` 可用 | ok → `{host:["home","isLoopback"]}` |
| `typert` | true | `register`/`get`/`list` = function | `list` ok → `{count:0, sample:[]}` |
| `remoteAccess` | true | `source`/`whenAccess`/`whenResourceAccess` = function | `read` ok → `{source, access, resource}` |

`present` 七键全 `true`，`allPresent: true`，`modulesAliasShared: true`（即 `modules` 别名与 `clientModules` 指向同一实例 —— M10 判定条目要求的"同一 ctx 七键"成立）。

**与 v1.4 的差异**：`configForms.describe` 的 `namespaces` 由 `[]` 变为 `["tzs.plugins"]`。这是配置事实的变化（本轮有 external 插件注册命名空间），不是服务缺失；同一 ctx 可读性不受影响。

附带的 bridge / 转发证据（同窗口）：

```
title              "Tzs 本地构建"
bodyLen            96
bridge             {protocolVersion:1, platformMark:"win32", subscribed:true,
                    subscribe/setRevision/closeWindow = function, shortcuts/shell = object}
forwarded.seen     [{keyDown F14 ctrl}, {keyDown F14 ctrl}, {keyUp F14 ctrl}]
console            QA-NATIVE KeyK ctrl revisionLength 36 / F14 ctrl revisionLength 36
```

快捷键面：`get {status:"ready", sequence:35, usingDefaults:true}` → `edit {status:"saved", sequence:36, revision:36}`，写入 `keybindings.json`：`{"schemaVersion":2,"profiles":{"desktop:windows":{"qa.probe":{"code":"KeyK","modifiers":["control"]}}}}`。`qa-bridge.json` 774 B `900277B6…DFA1E4` 与 v1.4 同哈希 —— bridge 载荷结构稳定。

## 4. S16.4 真实会话的登录态、模型选择与额度角标同屏（M1 / E9 / T10）

**完成标准（§13.1）**：真实会话中出现 `dsh-connect-workbuddy` 的输入旁读数，且实际 `modelSelection`、登录态、`active` 状态与读数四者互证；OFM 侧核对模型与渠道标签。

### 4.1 WorkBuddy 角标（window4）

```
display.trigger     "WB CN · 1,140"
display.expected    "1,140"
display.matches     true
surface             {right:["dsh-connect-workbuddy-composer-credits"], label:[null]}
gate.projectionState ready
gate.namespace      null
gate.regions        null
gate.entryIds       ["dsh-connect-workbuddy-composer-credits"]
gate.modelSelection {lastUsed:null, next:{provider:"workbuddy", model:"deepseek-v4-flash"}}
body 片段           "... WB CN · 1,140 Deepseek-V4-Flash medium ..."
```

额度接口（插件自有路由，非真浏览器探针）：

```
GET /plugins/dsh-connect-workbuddy/usage            → 200
  {status:"signed-in", creditsTotal:1140.82000042, accountName:"FA***",
   accountId:"ca78eb…", domain:"www.workbuddy.cn", region:"cn", source:"desktop",
   tokenExpiresAtMs:1798528384089, showCreditsInMainUi:true,
   creditPosition:"composer", accounts:23, newModelIds:0}
GET /plugins/dsh-connect-workbuddy/account-credits  → 200
  accounts:23, selected:{accountId:"ca78eb…", accountName:"FA***", credits:1140.82000042}
```

四者互证链：`Math.floor(1140.82000042).toLocaleString('en-US')` = `"1,140"` = `display.expected` = DOM 实测 `display.trigger` 末段；`status:"signed-in"` 证登录态；`modelSelection.next = workbuddy/deepseek-v4-flash` 与界面 `Deepseek-V4-Flash medium` 同排；插件 `final state = active` 证代次有效。**同屏已闭合**（截图 `badge.png` 中左栏 `personal-agent`、右侧 `WB CN · 1,140` 与 `Deepseek-V4-Flash medium` 三者在同一帧）。

`U7`（"真浏览器探针额度角标为 0"）由此闭合：真实会话内读数与接口数值一致，不再是 0。

### 4.2 OFM 模型与渠道标签（window4）

```
switch             ok:true, value:{selected:{provider:"qodercn", model:"auto"}}
modelSelection     qodercn/auto
hostModelSelection qodercn/auto           （两侧一致）
dom.pills          1
dom.text           "Qoder 中国版·—"
bodyStart 末尾      "Qoder 中国版 · — Auto"
```

标签由 OFM 客户端投影生成，渠道名 `Qoder 中国版` 与模型 `Auto` 在同一 pill 内呈现（截图 `ofm-badge.png`：`Qoder 中国版 · —` 与右侧 `Auto` 同排）。DOM `textContent` 无空格、截图视觉有空格，属渲染层 `gap` 表现，非文案差异。

### 4.3 历史对照

v1.4 同项读数为 `WB CN · 1,299`、`creditsTotal 1299.33000027`、`accountName FANA`、`showCreditsInMainUi true`，同一账号 `ca78eb…` 在 23 个账户中选中。本轮额度下降至 1,140.82（同一账号、同一 region），属账户侧变动，不影响验收判定。

## 5. S16.5 合并、排序、失败缓存与真实 M9（R13 / T12）

**完成标准（§13.1）**：`GET /llm/providers` 有 provider、`GET /llm/models` 有模型，且能指出每个描述符由哪一侧发布；合并顺序稳定、失败时保留上次有效目录。

window4 `qa-report.external` 原始值：

```
state                 "active"
providers             ["workbuddy","workbuddy-global","our-free-model","our-free-model-region",
                       "qoder","qodercn","trae","zcode","ollama","lm-studio"]
byProvider            {our-free-model:23, our-free-model-region:2, qoder:17, qodercn:14,
                       trae:31, workbuddy:11, workbuddy-global:19, zcode:2}
byOrigin              {canonical:119}
modelCount            119
contestedCount        30
collidedWithCanonical true
externalModels        []
addedProviders        []
addedModels           []
```

- **M9 判定**：provider 与模型均存在（10 个 provider、119 个模型），`byProvider` 把模型数归到具体 provider，`byOrigin` 归到来源（本轮全部 `canonical`）。→ 通过。
- **来源归因**：`byOrigin.canonical = 119` 表示 119 个描述符全部由 canonical 侧发布；`externalModels: []`、`addedModels: []` 表示外部插件未追加独立模型（OFM 的贡献是以 canonical id 填自己的键，即 `collidedWithCanonical: true` 的情形，与 `s13-list-models-merge.spec.ts > lets an external source share a canonical provider id and fill only its own keys` 用例口径一致）。
- **排序**：`s13-list-models-merge.spec.ts > orders the catalog by provider then model id and keeps both sides` 通过（见 §7.1）。
- **失败缓存**：`retains the last valid cached catalog when a subsequent refresh fails` 通过；`rejects late warm-up writes after the adapter route has been released` 通过。
- `ollama`、`lm-studio` 在 `providers` 中但不在 `byProvider` 中 —— 这两个 provider 本轮无模型条目（本地推理未配置），目录合并本身正常。

**与 v1.4 的差异（记录，不判失败）**：v1.4 为 8 个 provider、`contestedCount 38`（WB 30 + OFM 8）。本轮 10 个 provider、`contestedCount 30`，且 `contestedModels` 列表中没有 `our-free-model` 条目 —— 与 OFM 2.8.0 未再与 canonical 撞键一致（v1.4 那 8 条按当时的 energy 口径计入）。`byProvider` 仍含 `our-free-model:23`、`our-free-model-region:2`，合并路径未退化。详见 §8.3。

## 6. S16.3 生命周期、超时、同代重放与卸载

**完成标准（§13.1）**：禁用后路由与 bundle 同时 404、重新启用得到新代次；迟到回报与旧代回报被拒（409）；缺服务插件在 30 s 内转 `failed` 且不牵连其他插件。

### 6.1 toggle（window4，`TZS_QA_VERIFY_LIFECYCLE=1`）

```
gen1                    f1428de0-104d-4170-92bb-a2d3395eef4d
gen2                    8aa49516-500f-4493-b302-2edd7a3a81e4
genChanged              true
before                  usage 200, bundle 200, contested 30
disable                 POST /plugins/toggle {id, enabled:false} → 200
afterDisable            state "disabled", disabledHostLoaded false
                        usage 404, bundle 404, contested 0
                        ofmStateWhileDisabled "active", pillsWhileDisabled 0
enable                  POST /plugins/toggle {id, enabled:true} → 200，初始 client_mounting
afterReenable           state "active", usage 200, bundle 200, contested 30
staleReport (gen1)      409, code conflict, traceId 44fba76f-ebf7-4119-9ac4-c18328f94a56
replayReport (gen2)     200, state active
```

`ofmStateWhileDisabled: "active"` 是关键的隔离证据：禁用 WB 不牵连另一外部插件；`pillsWhileDisabled: 0` 证明 UI 投影随之撤下。

**"卸载"口径说明**：本产品没有独立的 uninstall 路由（`grep -i uninstall/remove` 只命中 `removeBundle`/`removeMcpServer`/`removeWorkspace`/`removeChannelPackAccount`）。S16.3 的"卸载"由 `toggle off` + `DesktopPluginHost.unload(id)`（`apps/desktop-host/src/plugin-host.ts:175`）承担 —— 前者撤 UI 与路由，后者撤 Host 侧记录。本轮 §6.1 的 disable 分支即该路径，故按此口径判定通过；`removeBundle`（`routes.ts:1661` → `deps.pluginBundles.removeBundle`）作用于 bundle 而非 external 插件，不在本项范围。

### 6.2 缺服务超时（window4）

```
id                 s16-missing-svc-probe
register           POST /plugins/register-local → 201
initialState       client_mounting
generation         be5bc9c4-480c-4c38-a0ed-015e9123d761
finalState         failed
elapsedMs          30088
error              "Client dependencies did not activate within 30 seconds"
bundleAfterFail    404
lateReport         409, code conflict, traceId 3d95c3f9-36c2-457f-bbc4-1ff2e19ce7a0
workbuddyStillActive true
ofmStillActive     true
```

探针插件的 `package.json`（`type: module`，`exports` 含 `./client`，`tzs.client.platform: "web"`）声明了 client 入口但故意不提供服务依赖，30 s 后转 `failed`；失败后 bundle 路由 404，迟到回报 409，两个真实插件仍 `active` —— 超时不扩散。

### 6.3 迟到登记（window4）

```
plugin       dsh-our-free-model
transitions  ["29ms:client_mounting", "1554ms:active"]
elapsedMs    1554
```

v1.4 为 2,581 ms。两者都超出 `client-status` 的即时窗口，证明 `kernel-plugins` 的 5 s 轮询在真实窗口中确实生效（若轮询失效，最终态会停在 `client_mounting`）。

## 7. 回归与命令退出码

### 7.1 源码回归（`evidence/`，window 采集之前）

| 命令 | 退出码 | 结果 |
|---|---|---|
| `pnpm exec vitest run <12 文件>` | **0** | `Test Files 12 passed (12)` / `Tests 36 passed (36)`，20.46 s（起 17:38:26） |
| `pnpm exec vitest run --config vitest.e2e.config.ts apps/desktop/tests/electron-host-smoke.e2e.spec.ts apps/desktop-host/tests/desktop-host.e2e.spec.ts --maxWorkers 1` | **0** | `Test Files 2 passed (2)` / `Tests 9 passed (9)`，63.11 s |
| `tsx scripts/gen-cordis-api.ts --check` | **0** | `gen-cordis-api: contract catalog matches` |
| `tsc`（llm 相关工程） | **0** | 输出为空 |
| `pnpm exec vitest run packages/client/web/tests/s13-external-plugin-ui.spec.ts packages/agent/llm/tests/s13-list-models-merge.spec.ts --maxWorkers 1 --reporter=verbose`（**§12.7 规定入口**，`TZS_WORKBUDDY_CLIENT_BUNDLE` 指向副本 `lib/client.js`） | **0** | 2 文件 / **13 例**通过，9.34 s（起 18:06:16） |

S16 关键用例（`evidence/spec-run.log` 摘）：

```
s16-shared-llm-catalog.host.spec.ts > S16 D5 … publishes the runtime LlmService into the plugin tree   413ms
workbench-and-workspaces.spec.ts > … registers local DSH plugin client bundle                          28ms
                                 > … serves /workspaces … serves registered /modules/*              2631ms
                                 > … rejects stale, missing, and post-terminal client-status reports
                                     with 409 over HTTP                                              2560ms
                                 > S16 E rejects stale client generations and keeps an unrelated
                                     active plugin when a mount times out                             127ms
s13-plugin-unload-and-reenable.spec.ts > S16-5 e4/e5 … disables the plugin (routes + bundle 404)
                                     and e5 re-activates it with a fresh generation                 3878ms
s13-seven-services.client.spec.ts > S16-1 M10 … exposes every service key and its contract members  8788ms
s13-seven-services.host.spec.ts  > … provides clientModules, typert and remoteAccess, and none of
                                     the Client-only four                                            211ms
plugin-client-generation.spec.ts > S16 E waits for the client fiber and reports only the
                                     current generation                                              144ms
s13-external-plugin-ui.spec.ts   > T10 … mounts dsh-connect-workbuddy and projects a credits
                                     readout into conversation.input.right                           262ms
s13-list-models-merge.spec.ts       12 例全过（含 share-a-canonical-provider-id、marks which side
                                     published each descriptor、orders by provider then model id、
                                     rejects late warm-up writes、retains last valid cached catalog）
```

`e2e-run.log` 要点：`electron-host-smoke.e2e.spec.ts` 以 `ELECTRON_RUN_AS_NODE=1` 在零 `node_modules` 的隔离目录跑 `primary-runtime/index.mjs`（37,688 ms）；`desktop-host.e2e.spec.ts` 8 例含 §8.13 握手、§11.3 单 Host 锁、错误 secret 拒启动并释放锁、非法 CLI 退出码 2。

### 7.2 真实窗口（三次主跑 + 一次失败）

| 窗口 | 产物 | 命令 | 退出码 | 备注 |
|---|---|---|---|---|
| window2 | 源码构建 `electron dist-electron/main.cjs` | 见 §7.3 | **0** | 交叉验证；`qa-report.json` `4AA5FCAE…C68241` |
| window3 | S22 `Tzs.exe`（**无** `--user-data-dir`） | 见 §7.3 | **1** | 失败：复用真实 `%APPDATA%\Tzs` 与已运行实例冲突，steps 停在 `lifecycle:start`，无 `qa-report.json` |
| window4 | S22 `Tzs.exe`（带 `--user-data-dir`） | 见 §7.3 | **0** | **主证据**，17:51:30.260 → 17:52:39.036，stdout 2 B / stderr 0 B |

window3 的失败原因排查排除了崩溃：`%APPDATA%\Tzs\crash-recovery\crash-events.jsonl` 中唯一的 `uncaught-exception`（`"processType":"Main"`）时间为 09:42:43，早于本次启动；修法是加隔离 `--user-data-dir` 并按 Path 过滤清理残留 `Tzs`/`electron` 进程。

### 7.3 window4 复现命令

```powershell
$w   = 'D:\MyProject\Test.Project\personal-agent\work\v03-qa-s16\.tmp-qa\s16-live\window4'
$plg = 'D:\MyProject\Test.Project\personal-agent\work\v03-qa-s16\.tmp-qa\s16-live\plugins'
$env:TZS_STATE_DIR           = "$w\state"
$env:TZS_QA_CAPTURE_DIR      = "$w\capture"
$env:TZS_QA_VERIFY_LIFECYCLE = '1'
$env:TZS_QA_PLUGIN_DIR       = "$plg\dsh-connect-workbuddy-main"
$env:TZS_QA_PLUGIN_LATE_DIR  = "$plg\dsh-our-free-model-main"
$env:DSH_HOME                = "$w\dshhome"
& 'D:\MyProject\Test.Project\personal-agent\work\v03-qa-s22\apps\desktop\dist\win-unpacked\Tzs.exe' "--user-data-dir=$w\userdata"
```

源码窗口（window2）需先 `$env:ELECTRON_RUN_AS_NODE = $null`，否则 `electron.exe` 按 Node 运行并报 `Cannot find module 'electron'`（`MODULE_NOT_FOUND`，requireStack 指向 `apps/desktop/dist-electron/main.cjs:1617`）。打包 `Tzs.exe` 不受该变量影响。

### 7.4 探针时间线（window4 `qa-steps.log`，UTC）

```
phase1:start          09:51:37.521
phase1:done           09:51:37.524
phase2 direct-send    09:51:37.524 → direct-waited 09:51:38.037
phase3 send-input     09:51:38.038 → waited 09:51:39.556 → done 09:51:39.557
report:bridge-written 09:51:39.558
services              09:51:39.558 – 09:51:39.559
shortcuts             09:51:39.559 – 09:51:40.772
badge:start           09:51:40.773 → badge:done 09:51:48.595
external:start        09:51:40.596（紧随 badge）→ done:active 09:51:40.604
late:start            09:51:40.604 → done:active 09:51:50.430   （1544 ms 实测 + 轮询）
ofm:start             09:51:50.430 → ofm:done:1 09:51:54.043
lifecycle:start       09:51:54.044 → toggle-done 09:52:07.154 → done 09:52:37.256
```

## 8. 观察偏差与待说明项（不构成本轮失败）

### 8.1 web 产物字节差异（需在发布说明中标注）

S22 打包内 `web-dist/index.html`（`255652AE…994E44E`，引用 `./assets/index-BEDmkHKi.js`）与本工作树 `apps/web/dist/index.html`（`733C064B…184644`，引用 `./assets/index-C4Ey7Gkj.js`）不同；对应 chunk 1,676,118 B vs 1,675,922 B，差 196 B，319 行中 26 行不同，首个差异落在 SVG `path` 的坐标数字串中段。`rolldown-runtime` 与 `vendor` 两个 chunk 两边完全相同；`main.cjs`/`preload.cjs`/`index.mjs` 三件逐字节相同。S22 worktree 自己的 `apps/web/dist/index.html` 也是 `255652AE…`（mtime 17:28:22），说明差异产生于 S22 那次打包构建，不是传输损坏。

判定：**同一源码两次构建的产物差异，未定位到具体源码或插件差异**。本轮不据此判失败（主进程产物一致、窗口行为一致），但发布说明中不得声称 web 产物逐字节可复现。

### 8.2 设置面板截图未取到

`settingsClicked: false`，`main-window.png` 与 `settings-modal.png` 同哈希 `3FBEEDB8…E887C8`（66,879 B）—— 探针按文案"设置"查找按钮，而当前 UI 只有「插件 / 自动化任务 / 更多」，未命中，因此两图相同。这不是 S16.1–S16.6 的必测项（六项判定不依赖设置面板），但截图留证清单里 `settings-modal.png` 应视为无效样本，不应作为"设置面板已打开"的证据引用。

### 8.3 contested 计数口径变化

v1.4：`contestedCount 38`（WB 30 + OFM 8），`contestedModels` 列表含 `our-free-model` 条目。
本轮：`contestedCount 30`，列表全部属 `workbuddy` / `workbuddy-global` 家族，无 OFM 条目；`byProvider` 仍含 `our-free-model:23`、`our-free-model-region:2`。
判定：与 OFM 2.8.0 未再与 canonical 撞键一致，合并路径未退化。登记为待说明，不判失败；若后续需要精确归因，应在 OFM 侧核对被移除的 8 个 energy 口径模型 id。

### 8.4 已闭合的历史遗留

| 项 | 状态 | 依据 |
|---|---|---|
| U7「真浏览器探针额度角标为 0」 | **闭合** | §4.1 真实会话读数 1,140 与接口值一致，同屏截图存在 |
| U13「0.2.0 安装器证据待发布阶段」 | **闭合** | §1.2 绑定 `Tzs.exe` 与 `Tzs-Setup-0.2.0-x64.exe` 的 SHA-256，且窗口跑在该产物上 |
| `s13-external-plugin-ui.spec.ts` 默认 bundle 依赖 R15 目录 | **闭合** | 默认读取仓内合成夹具 `packages/client/web/tests/fixtures/s16-session-readout.client.js`，无条件执行原 UI 断言，并验证停止后移除注册项和 DOM。`TZS_WORKBUDDY_CLIENT_BUNDLE` 只作为显式入口，路径不可读时带变量名、路径和底层错误失败，不回退。默认、显式真实 bundle 和错误路径证据见 §11。 |

## 9. 证据文件清单与脱敏说明

证据目录 `work/v03-qa-s16/.tmp-qa/s16-live/`（被 `.gitignore` 的 `.tmp-*` 规则忽略，**不入库**）。

| 文件 | 大小 | SHA-256 |
|---|---|---|
| `window4/capture/qa-report.json` | 15,343 B | `253EF10A0793082F12F0442C740B5ED478C7D7FED2A2DDE1FDEFE96A1D96A251` |
| `window4/capture/qa-steps.log` | 1,153 B | `95900CCD23FDC0EA5E53542CCC8063FE48C3DDAE50077F9E1F28B79463CA490C` |
| `window4/capture/qa-console.log` | 1,211 B | `A9003172BEBA848F3E6B08A4A8D8A9B74921510C197675EF3819FEDAD5765453` |
| `window4/capture/qa-keys.log` | 246 B | `7B6C2F616F358CF2712B155A97142011450F1EBD32DA0C0433BE067204735F94` |
| `window4/capture/qa-bridge.json` | 774 B | `900277B678CEB44548769000B15631089429DD3AD5286E7359E532E275DFA1E4` |
| `window4/capture/badge.png` | 66,795 B | `46C619E2E59AAEF362432B3DC9540C0CD2CF044BD9533A5F3D37AA4139D96679` |
| `window4/capture/ofm-badge.png` | 64,790 B | `4E38688A491F93B6A346C6731EEA5B2A35D5550AE1495B8FBE17BBC9036D05F2` |
| `window4/capture/main-window.png` = `settings-modal.png` | 66,879 B | `3FBEEDB8A1C8D80EC97BE55D0A9C88B41A32BA2E20AD3F33925B24D954E887C8` |
| `window4/stdout.log` | 2 B | `7EB70257593DA06F682A3DDDA54A9D260D4FC514F645237F5CA74B08F8DA61A6` |
| `window4/stderr.log` | 0 B | `E3B0C44298FC1C149AFBF4C8996FB92427AE41E4649B934CA495991B7852B855` |
| `window2/capture/qa-report.json` | 15,726 B | `4AA5FCAE72B9DEA94145EBC6DFE628C2F300C030355C26959F417DFC03C68241` |
| `evidence/spec-run.log` | 8,295 B | `84074C36DDE1A5AA0D7560D7F099FE12152FA1FCE9824D75507FD8A822D384B6` |
| `evidence/e2e-run.log` | 1,726 B | `99B24784E6632E5A54000EE3B79DAD39C3BF8AF8369160B4236C1A7D47B1AE75` |
| `evidence/cordis-api.log` | 83 B | `65831D7A3C19AE8DF09726B266DFEB6E83C87FDDFB91F88DE07EF9A3A236A8E3` |
| `evidence/tsc-llm.log` | 0 B | 同空文件哈希 |
| `evidence/source-snapshot-before.json` | 775 B | `E6C9640BA6B5B48B1640B98B58E2E3E51798802B85A4CCDCA81B8B5F7AB7FE12` |
| `evidence/ofm-resolve.json` | 1,124 B | `A550D2183EF965CA9F3BF3482BB6A36DDECF0F4E3FCD88CAB52B34305F5781CC` |
| `evidence/s16-12.7-entry.log` | 4,132 B | `D50088095A75AA866476CF9E8766E2D5FFD9A5A5D4803EB29C4E616CCD28AF97`（尾部 `EXITCODE=0`） |
| `relink.mjs` | 1,149 B | `24BCBAE03767380F320E9C84E0B8A2B04819A46753FBACC47E93966EDBE61929` |
| `probe-resolve.mjs` | 661 B | `8821E9A81F0473CD2BCBD4BD24E265EA0698E7FD676FA60B8E4883E647B248AE` |

脱敏：真实账号名与 accountId 在本文件中以 `FA***` / `ca78eb…` 形式出现；完整值只存在于本地未入库的 `qa-report.json`。截图含真实账户名与目录名，因此**不入库**，仅在本文件登记哈希；PR 描述里只引用脱敏观测值与本文件的章节锚点。

## 10. S16.6 整片可复测性与当前产物健康

| 项 | 本轮值 |
|---|---|
| `health.status` | `ok` |
| `health.checks` | store / effects / outbox（09:52:37.257Z）、watchdog（09:51:31.020Z）全部 `ok` |
| `health.bundles` | `{available:true, revision:1, total:1, active:0, selected:1, failed:1, recoveryRequired:false}` |
| `health.context` | `available/compactionReady/ledgerReady` 全 `true`，`byMode.direct` 与 `byMode.worker` 计数全 0 |
| `skillsCount` | 44 |
| `mcpPresetCount` | 142 |
| `preferences` | `{defaultMode:"direct-chat", lastActiveMode:"direct-chat", defaultPermissionPreset:"workspace-write", theme:"light", locale:"zh-Hans"}` |
| `consoleErrors` | 4 条，全为 `dynamicCordisRunner` 相关 HTTP 404 |

`bundles.failed: 1` 是 §6.2 超时探针（`s16-missing-svc-probe`）留下的失败记录，属预期；`recoveryRequired: false` 表明无需恢复动作。

`consoleErrors` 原文：

```
[cordis-client-runner] syncing inspect providers failed: Error: gateway/internal: client api:
  dynamicCordisRunner/syncInspectManifest failed: transport failure for
  /api/dynamicCordisRunner/syncInspectManifest: HTTP 404        ×2
[ui-cordis] reading the Cordis inventory failed: … HTTP 404      ×2
```

与 v1.4 的 6 条相比少了三条：Electron CSP `unsafe-eval` 警告（源码窗口有、打包后消失）、`web boot: warning: 1 entry did not activate`、`documentpreview` 的 `rolldown-runtime` 报错。剩余 4 条与打包/源码无关，属 `dynamicCordisRunner` 端点在本构建中未挂载，与 v1.4 登记一致，未新增。

产物绑定：§1.2 的哈希即生成本节数据的运行产物（window4），满足"当前产物 hash 随记录"的要求。

## 11. 本轮收尾回归与证据边界

基线 `7d5a973`，Windows / Node `v24.22.3`。S16.1–S16.6 的实机结论沿用 §4–§7；本轮只关闭 §8.4 的源码问题，不把受控用例等同于重新验收 Electron、真实账号或双 API。§8.1–§8.3 的观察偏差仍保留。

### 11.1 仓内夹具与显式入口

| 场景 | 命令 / 设置 | 退出码与结果 |
|---|---|---|
| 默认夹具，R15 路径不允许读取 | 删除 `TZS_WORKBUDDY_CLIENT_BUNDLE` 后执行 `node node_modules/vitest/vitest.mjs run packages/client/web/tests/s13-external-plugin-ui.spec.ts packages/agent/llm/tests/s13-list-models-merge.spec.ts --maxWorkers 1 --reporter=verbose`，用临时 Node 预加载守卫记录实际读取的文件并拒绝对 R15 的文件访问 | **0**，UI **2/2**、目录合并 **11/11**，0 skip。唯一 bundle 读取：`packages/client/web/tests/fixtures/s16-session-readout.client.js`，未触发 R15 拒绝。 |
| 显式真实 bundle | 同一 Vitest 入口，只运行 UI spec；`TZS_WORKBUDDY_CLIENT_BUNDLE` 指向本轮验收工作树中既有的授权副本 `.tmp-qa/s16-live/plugins/dsh-connect-workbuddy-main/lib/client.js`（778,070 B，SHA-256 `C1D904BFBEBF0299E2E268261A86BD32F454A304805FB52771866B1E2934BC18`） | **0**，**2/2**，0 skip。使用全新 jsdom/Cordis 隔离上下文，网络返回受控 503，不读取真实桌面 Profile 或账号。不是新增的登录态或 Electron 证据；原独立 Profile 的实机证据见 §7.2–§7.4。 |
| 显式无效路径 | 同一 UI spec，`TZS_WORKBUDDY_CLIENT_BUNDLE` 指向不存在的临时文件 | **1（预期）**。套件初始化失败，显示变量名、指定路径和 `ENOENT`；未执行 UI 用例，也未读夹具。 |

两种有效 bundle 都经生产模块加载器注册到真实 `SlotRegistry`：验证会话作用域、父槽锚点、非空按钮及另一提供方不渲染；停止后注册项和 DOM 一并移除。

### 11.2 Host 凭据导入与静态门禁

- 历史记录提及的 Host 兜底已由 `d51276d` 移除。当前 `apps/desktop-host/src/index.ts` 启动 `startDesktopLlmRuntime` 时不传导入目录；`apps/desktop-host/src/llm-runtime.ts:78` 的 `resolveImportPoolDirs` 无配置返回空数组。扫描只在显式凭据导入（`POST /llm/pools/import`）时进入 `importExistingPools`（同文件第 291 行），只扫描 `importPoolDirs` 或 `TZS_IMPORT_POOLS_DIRS` 提供的目录。它不参与客户端测试的 bundle 选择或桌面默认启动扫描，本轮不改 Host。清空导入变量后，用同一 Vitest 命令复跑 `apps/desktop-host/tests/llm-runtime-import-pools.host.spec.ts`，**5/5** 通过，退出 **0**。
- 改动范围 lint：UI spec 使用仓库配置，合成 JS 夹具因仓库默认忽略 `*.js`，使用临时启用 correctness 规则的 Oxlint 配置单独检查；两条 lint 均退出 **0**、0 警告、0 错误。夹具 `node --check` 退出 **0**。完整 `node tools/identity/gate.mjs .` 在不含旧 QA 外部产物的暂存源码快照中运行：退出 **0**，0 命中。保留原工作树的历史采集（直接扫描会将其第三方材料计为命中）。`pnpm run check:reuse`：退出 **0**。`pnpm-lock.yaml` 无变更。
