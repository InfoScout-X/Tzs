# Tzs v0.3.x 最终验收报告（Wave 3 / S22 最终签收）

## 1. 结论与验证边界

- **最终候选：** 影响发行件的提交为 `4c88437a9d86866941bc5dca66d9430e564f6115`；分支 `qa/v03-s22-release-signoff` 的头只在其上追加 `docs/` 提交（本报告与验收报告），`git diff 4c88437 <head> -- . ':!docs'` 为空，发行件字节未变。基线 `260ecb1727677df69a3da19b66b19323292c4cbc`（`origin/main`，已含 [W3A #27](https://github.com/InfoScout-X/Tzs/pull/27) 与 [W3B #28](https://github.com/InfoScout-X/Tzs/pull/28)）。
- **候选 CI：** 发行件 SHA `4c88437` 对应的 [run 47108030604](https://github.com/InfoScout-X/Tzs/actions/runs/47108030604) 双绿，Ubuntu [4 分 42 秒](https://github.com/InfoScout-X/Tzs/actions/runs/47108030604/job/144258951830)、Windows [7 分 13 秒](https://github.com/InfoScout-X/Tzs/actions/runs/47108030604/job/144258951520)，各 ≤12 分钟。其后提交只改 `docs/`，发行件字节未变，各自的双平台运行也逐次核验为 pass。
- **S22 结论：** 13 道门禁本机全绿（exit 0）；安装、升级、回退、冷启动、首屏体积、杀 Host 自愈均实测通过。**本候选只能作为未签名测试件交付，不作正式发行件签收**：无代码签名证书（两件产物 `NotSigned`），且 §12.3 八步中三步因三处产品缺陷未通过、两步因外部依赖缺失记阻塞。
- **与前版差异：** W3B（`c60b8a1`）当时的结论是「暂不签收」，理由是安装器声明 0.2.0、未签名、本机干净构建未复现。本轮把「本机干净全仓构建」补上了（`pnpm run build` exit 0 / 43.1s），并新增了安装后全套实机证据；剩余未签收理由已收敛为签名缺失 + 三处产品缺陷 + 两处外部依赖。
- **详细逐项签收表、证据索引与缺陷定位见** [`docs/acceptance/tzs-s22-release-v03.md`](../acceptance/tzs-s22-release-v03.md)。

## 2. 构建、合规与分层测试门禁

本地为 Windows 11 Pro 10.0.22621 + Node `24.22.3` + pnpm `11.28.5`。测试使用 `--pool=threads --maxWorkers=1`。日志 `v03-qa-s22-evidence/gates-final.log`。

| 命令 / 核验 | 退出码 | 用时 | 实测结果 |
| --- | ---: | ---: | --- |
| `pnpm run build` | 0 | 43.1s | `build PASS — 6 gate(s) in 36631 ms`（host-typert / host-references / client-references / client-program / host-program / host-check） |
| `pnpm run typecheck` | 0 | 19.1s | `typecheck PASS — 5 gate(s) in 16490 ms` |
| `pnpm run lint` | 0 | 10.3s | 0 warnings / 0 errors，6188 文件 |
| `pnpm run test` | 0 | 69.1s | **4837 passed \| 43 skipped (4880)** |
| `pnpm run test:contract` | 0 | 3.8s | 15 passed，0 跳过 |
| `pnpm run test:conformance` | 0 | 3.3s | 14 passed，0 跳过 |
| `pnpm run test:e2e` | 0 | 45.9s | **35 passed**，10 文件（首跑 exit 1，见下） |
| `pnpm run verify:cordis-api` | 0 | 2.9s | `contract catalog matches` |
| `pnpm run verify:persistence-format` | 0 | 2.1s | `format fingerprint matches` |
| `pnpm run verify:third-party-notices` | 0 | 1.4s | `THIRD_PARTY_NOTICES.md is up to date` |
| `pnpm run check:identity` | 0 | 14.1s | `GATE PASS — 0 命中` |
| `pnpm run check:reuse` | 0 | 1.4s | `检查 0 个新文件，跳过 0 个，豁免 0 个` |
| `pnpm run build:desktop-electron` | 0 | 40s | Host / 主进程 / preload / Renderer / Web 全部生成 |
| `pnpm run package:win` | 0 | 172s | 安装器 + 便携程序 + `SHA256SUMS.txt` |

**两处必须记录的首次失败**

1. **`test:e2e` 首跑 exit 1 / 32s**，3 例失败，唯一根因 `Error: Missing bundled host at ...\apps\desktop\dist-runtime\primary-runtime\index.mjs. Run bundle-desktop-electron.ts first.`。先跑 `build:desktop-electron` 后复跑即全通过。构建顺序依赖，不是代码缺陷。
2. **`package:win` 首跑 exit 1 / 70s**，makensis 报 `File: failed opening file "...\resources\primary-runtime\node_modules\chrome-devtools-mcp\build\src\third_party\issue-descriptions\selectElementAccessibilityInteractiveContentAttributesSelectDescendant.md"` 与 `Error in script "tzs-installer.nsi" on line 23 -- aborting creation process`。该路径长 261 字符，超过 NSIS 3 的 259 上限。已在 `scripts/package-win-exe.ts` 修复（`subst` 短根编译 + `exceedsMaxPayloadPath` 守卫），并补两个定向用例（29/29 通过）。

修复过程中一度引入 `TS6133: 'installerPath' is declared but its value is never read`，使 [run 47107035877](https://github.com/InfoScout-X/Tzs/actions/runs/47107035877) 的 Ubuntu job 红、Windows job skipped；`4c88437` 去掉该死参数后双平台恢复绿。

### 2.1 保护路径与 Schema v11

- `git diff --exit-code 82cdd5045866742c94aa142bef28ff1efabec198 260ecb1 -- packages/orchestration/store/` → 退出 0，无差异。
- `git diff --exit-code 260ecb1 HEAD -- pnpm-lock.yaml` → 退出 0，无差异。
- `SCHEMA_VERSION = 11`、`OLDEST_SCHEMA = 11`（`packages/orchestration/store/src/schema.ts:16,19`）；`store.ts:104` 拒绝低于 `OLDEST_SCHEMA` 的库，`store.ts:111` 以 `Math.max(version, OLDEST_SCHEMA)` 决定安装；`state.ts:42` 以 `previous >= OLDEST_SCHEMA && previous < SCHEMA_VERSION` 判可迁移。
- 定向回归 `vitest run packages/orchestration/store/tests --pool=threads --maxWorkers=1` → **2 文件 / 34 例通过**，含 `reopens an existing database without rewriting it`、`refuses a database written by a newer build and leaves the file readable`、`refuses a database older than the oldest migratable schema`、`refuses reconcileRollback for a snapshot from another schema version`。
- 现存库核验：本机 `orchestrator.sqlite`（`user_version = 0`）含 15 张表（assignment / delivery / domain_event / effect / finding / intervention / kv / migration / outbox / residual / thread / ticket / ticket_thread / trigger / trigger_thread），新建库表集一致；旧库被当前构建正常打开并写入。

### 2.2 第三方声明与授权核查

- `pnpm run verify:third-party-notices` exit 0；`THIRD_PARTY_NOTICES.md` 14,987 B，SHA-256 `5a3cb4435ff47d7246a62cd4a2df74701e0eff65be1a1c7f5899e92747e720fd`，已随包进入 `resources/`。
- AutoLoop MIT 借鉴：`packages/orchestration/autoloop-kernel/LICENSE` 保留上游版权行 `Copyright (c) 2026 数字生命卡兹克`，已生成 `agent-autoloop` 小节。
- 会话图谱与分页 MIT 借鉴：`packages/session-query/session-paged-reader/LICENSE` 与 `packages/bundle/session-map/LICENSE` 收录于 `dsh-synapse` 小节。
- 对生成声明、锁文件、包清单及 `LICENSE` 的标记检查未发现 AGPL。结论限于记录的扫描范围，不表示逐行审计全部上游与传递依赖。

## 3. Windows x64 NSIS 产物

工具链：Electron `44.7.0`；NSIS `D:\PATH\NSIS\makensis.exe`。产物目录 `D:\MyProject\Test.Project\personal-agent\work\v03-qa-s22`。两个哈希与 `apps/desktop/dist/SHA256SUMS.txt` 一致，并已用 `Get-FileHash` 独立复算。

| 产物 | 字节数 | SHA-256 | Authenticode |
| --- | ---: | --- | --- |
| `apps/desktop/dist/Tzs-Setup-0.2.0-x64.exe` | 255687692 | `1dbb9a37aaa6d1b52e591a599d659f58f2ab0763375ba79c713ff6efe18695d9` | NotSigned |
| `apps/desktop/dist/win-unpacked/Tzs.exe` | 246302208 | `2529b494f4123f152bce346051f7bd855ef95006424a561953cf17c49a3d1ba8` | NotSigned |

**版本一致性：** 安装器文件名 `Tzs-Setup-0.2.0-x64.exe`、`resources/app/package.json` 的 `version`、NSIS `DisplayVersion`、注册表 `HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall\Tzs\DisplayVersion` 四者均为 `0.2.0`。目标版本由 spec 第 11 行与 §12.6 末段确认为 `0.2.0`，仓库内唯一版本源 `apps/desktop/package.json` 无需改动。

**载荷指纹**（`win-unpacked/resources/`）：`primary-runtime/index.mjs` 6,592,406 B `b4ee20a8…12ed0`；`app/package.json` 129 B `823a4ece…967c`；`web-dist/index.html` 816 B `255652ae…4e44e`；`web-dist/assets/index-BEDmkHKi.js` 1,676,118 B `9523a027…6bf3`；`THIRD_PARTY_NOTICES.md` 14,987 B `5a3cb443…20fd`。

**发布限制：** 两件产物 `NotSigned`。未签名测试件不得覆盖生产安装，不得描述为正式发行件。

## 4. §12.4 五项硬指标

| # | 指标 | 阈值 | 实测 | 判定 |
| ---: | --- | --- | --- | --- |
| 1 | 连续安装 10 次 | ≥9 成功 | **10/10**，每次 exit 0，16–23s | 通过 |
| 2 | 首屏去重 JS 解压体积 | ≤6,000,000 B | **2,255,072 B** | 通过 |
| 3 | 冷启动 3 次 | 3 次全 ≤4s | 2694 / 1945 / 1939 ms | 通过 |
| 4 | `/compact` token 降幅 | ≥30% | 无有效读数 | 阻塞 |
| 5 | 双平台门禁 | 各 ≤12 min | 最慢 4m42s / 7m13s | 通过 |

**第 1 项**：每次安装前删安装目录与注册表键，装完校验 6 项（退出码 / `Tzs.exe` 存在 / SHA-256 匹配 / `resources\app\package.json` 版本 / 卸载器存在 / 注册表 `DisplayVersion` 与 `InstallLocation`），全部 True。

**第 2 项**：composer 可交互（1920ms）后读 `performance.getEntriesByType('resource')`，按 URL 去重后仅 3 个脚本——`index-BEDmkHKi.js` 1,676,118 B + `vendor-zTj9VziO.js` 578,228 B + `rolldown-runtime-XKyaHtl9.js` 726 B。按需 chunk（如 `client.excel.js` 5,060,976 B）首屏未加载，不计入。

**第 3 项**：模板 profile 清洗（删 `DevToolsActivePort`、`crash-recovery`、`*-wal`、`*-shm`）后复制，`--remote-debugging-port=0` 并从 `DevToolsActivePort` 读端口。计时链到「`Input.insertText` + Enter 后 `#root` 含输入串」。边界：模板已注册工作区；空 profile 首启无法提交（缺陷 D1），本指标不覆盖该场景。

**第 4 项**：见 §7.2。

**第 5 项**：按 spec §12.5「从第一道门禁到最后一道结束」取 Actions job 时长。

## 5. §12.3 八步实机验收

| # | 步骤 | 判定 | 摘要 |
| ---: | --- | --- | --- |
| 1 | 干净机装安装器 | 通过 | 10/10 静默安装，按用户安装无需提权。干净机为隔离 `--user-data-dir` + 隔离 `TZS_HOME`，非另一台物理机 |
| 2 | 首启无 DSH、无 `~/.dsh` | 部分通过 | 剥离全部 `DSH_*` 后 `userDsh:false`、`tzsHomeEntries:[]`、`health=ok`、CDP 1144ms；但 composer `contenteditable="false"`、`initializeDefault` 404 → 零点击不可用（D1） |
| 3 | 装 `dsh-our-free-model` → 模型标签 | 通过（复用 S16） | S16 在候选 `Tzs.exe` 上取 `Qoder 中国版 · —` 与 `Auto` 同屏；本轮复核 `entryIds`、`projectionState:"ready"`、`namespaces` 均就位 |
| 4 | 装 `dsh-connect-workbuddy` → 扫码 → 额度角标 | 阻塞 | S16 曾取 `WB CN · 1,140` 同屏；本轮 `/usage` 与 `/account-credits` 均 404、`accounts=0`，本机凭据失效，离线无法扫码 |
| 5 | 长会话 `/compact` → token 下降 | 阻塞 | 命令链通，摘要阶段必失败；本机仅 135M 级模型 |
| 6 | `/ponytail off` → 系统提示变化 | 未通过 | 基线提示 239 字符、`hasPonytail=false`；命令无 `command/done`；`mods/` 未打包（D2） |
| 7 | 关窗驻留托盘 / 优雅退出 | 一半通过 | 无活跃 assignment → 优雅退出通过（进程全退、无孤儿 Host）；有活跃 assignment → 未驻留托盘（D3） |
| 8 | 杀 Host → 自愈、残留记 Residual | 通过 | Host 重启 1014ms，`health=ok`，会话恢复；`crash-events.jsonl` 记 `restart-host` → `ready` |

## 6. 升级与回退

装前一构建（W3B `c4545bcf…`，255,696,562 B）→ 造用户状态（工作区 + 会话 + 改标题）→ **不卸载**覆盖安装候选 → 启动核验 → 卸载 → 回装前一构建 → 再启动核验。

| 阶段 | 结果 |
| --- | --- |
| baseline 安装 | exit 0 / 22,289 ms |
| 覆盖安装候选 | exit 0 / 16,283 ms |
| 升级后启动 | `health=ok`、workspaces 1、sessions 1、`titles=["s22-upgrade-seed-renamed"]`、`seedSurvived=true` |
| 卸载 | exit 0，安装目录消失 |
| 回滚安装 | exit 0 / 22,403 ms，`Tzs.exe` 回到 `2529b494…` |
| 回退后启动 | `health=ok`、workspaces 1、sessions 1、`seedSurvived=true` |

`agent-runs.sqlite` / `context-ledger.sqlite` / `autoloop.sqlite` 三库 SHA-256 在升级前、升级后、回退后完全一致（均 `97e8d54f8a7255106f66cf1b213c4a4d7b558d21310b1c2bfedc3d0d526ddda`）。

**口径：** 前一构建与候选都声明 `0.2.0`，这是**同版本号覆盖安装 + 回退**演练，**不是跨版本号升级**。仓库内无第二个版本号的安装器。

## 7. 未通过项与阻塞项的根因

### 7.1 三处产品缺陷

- **D1｜首启零点击不可用。** `packages/client/ui-workspace/src/client/navigation.ts:495-513` 在无工作区时调 `initializeDefault`；Host 侧 `apps/desktop-host/src/session-rpc.ts:220-227` 只注册 `['create','follow']`，`DesktopWorkspaceRpc`（`:154-165`）也只实现两者 → `POST /api/workspace/initializeDefault` 恒 404。服务端实现存在于 `packages/api/workspace-controller/src/index.ts:103-105` 与 `packages/platform/workspace/src/index.ts:284`，桌面宿主未接。未合入修复在 `fix/v03-s12-first-launch`（[PR #32](https://github.com/InfoScout-X/Tzs/pull/32)）。
- **D2｜发布件未打包 `mods/`。** `apps/desktop-host/src/index.ts:79` 的 `CHECKOUT_ROOT = fileURLToPath(new URL('../../../', import.meta.url))` 加 `:96` 的 `join(CHECKOUT_ROOT,'mods','tzs-ponytail')`，打包后解析到 `dist/`，而 `scripts/package-win-exe.ts` 的 `assembleWinUnpacked()`（`:119-194`）从不拷 `mods`。仓库 10 个 mod 全部未随包。后果：ponytail 规则段不注册（系统提示无 ponytail 段落）、`/ponytail` 命令静默无效、taint-guard 不可用、`tzs-base` profile bundle 缺失（`health.bundles.failed=1`）、`dynamicCordisRunner` 两条路由 404。`index.ts:737-739` 注释声称「prompt-level fallback 让 `/ponytail off` 仍可用」，实测不成立。
- **D3｜`sessions.active` 未接线。** `packages/orchestration/core/src/queries.ts:381` 依赖可选回调 `activeSessions`（`:130`），但 `packages/orchestration/api/src/host.ts:256-262` 与 `apps/desktop-host/src/index.ts:776` 都没传 → 桌面版恒为 0。`apps/desktop/electron/main.ts:644-664 queryActiveAssignmentsCount()` 因此只可能靠 `tickets.byStage.working`。判据本身正确（`apps/desktop/src/windows.ts:127-138 decideCloseAction`），缺的是数据源。该目录不在本轮白名单内，最小修法已留作候选补丁 `work/v03-qa-s22-evidence/d3-active-sessions-draft.patch`，交由后续负责该目录的组落地并重建候选。

### 7.2 `/compact` 阻塞的根因

命令链已验通：`POST /api/v1/sessions/:id/messages {text:'/compact'}` → `routes.ts:1350` → `direct-chat.ts:2032` → `:2041` → `handleSlashCommand :2554` → `:2587` → `compactSession :2631` → `executeCompaction :2661`。事件流出现 `command/run` → `compaction/start` → `compaction/end {"error":"Compaction failed during summary."}`，HTTP 侧 30s 超时先到返回 504。

官方读数口径为 `compaction` 事件的 `{initialTokens, finalTokens}`（`direct-chat.ts:2670,2680-2683`；UI 见 `apps/web/src/views/DirectChatView.tsx:1327-1337`），本机从未产出该事件。

失败点在摘要：`packages/context/compaction-basic/src/summarizer.ts` 要求输出 8 节结构化 Markdown，`finishError()` 把 `finish.kind === 'max-tokens'` 判为截断。本机 Ollama 只有 135M 级 `tzs-m22-smollm2:q4km`（`capabilities:["completion"]`，无 tools）；`packages/agent/llm-providers/src/local.ts:29` 把 `maxOutputTokens` 直传 `num_predict`，`compaction-basic/src/config.ts:75-76` 的 `headroomTokens` 默认 65536，实测 `num_predict=65536` 时 `done_reason=length eval=65536`、耗时 180.5s。`ollama pull qwen2.5:1.5b` 20 分钟零进展。

已排除的干扰项（这些均已通过）：`POST /api/v1/llm/local/probe {provider:'ollama'}` 后本地模型才进目录；`session/selectModel {provider:'ollama', model:'tzs-s22-tools:latest'}` 后 turn 真实走本地模型（`turn/end reason={"kind":"completed"}`、`contextWindow:8192`、`llm/health status="healthy"`）；5 轮真实 turn 全部成功，`contextPressure {pressureTokens:2733, projectedTokens:3650}`、`contextBreakdown {system 64, tools 1134, message 8773}`。

**结论：** 缺一个能遵循结构化指令的模型属外部依赖缺失，按 §12.5 记阻塞。

## 8. M11–M22 黄金样例签收表

**自动化通过**指核心验收链路已由列出的仓内用例验证。**部分验收**指列出的行为已验证，但至少一项原生环境、实体测量或跨账户要求没有独立证据。本表为 **8 项自动化通过、3 项部分验收、1 项阻塞**，不能替代缺项的发行签收。

| 项 | 样例 | 结果 | 已验证与未验证 |
| --- | --- | --- | --- |
| M11 / S23 | K | 自动化通过 | `v03-host-api.e2e.spec.ts`：真实 Host 三轮修改 20 个文件，快照与 SHA-256，脏工作区 E16，CLI 强制回滚与 redo。 |
| M12 / S24 | L | 部分验收 | `v03-byok.e2e.spec.ts`：旧凭据迁移、落盘无明文、重启读回；不可用时严格拒绝与显式降级。不代表每个运行器都用了真实 OS 密封。 |
| M13 / S25 | M | 自动化通过 | `v03-byok.e2e.spec.ts` 与路由器测试：回环服务验证四类适配器、关闭态不静默切模、首输出前切换、首输出后不拼流与 E21。不访问线上供应商。 |
| M14 / S26 | N | 自动化通过 | `v03-update-recovery.e2e.spec.ts` 与启动守卫单测：本地签名夹具篡改拒装、连续两次异常退出回健康槽位、正常退出不增失败计数。不是线上发布签名升降级演练。 |
| M15 / S27 | O | 自动化通过 | `sim.spec.ts` 100,000 步仿真；`v03-autoloop.e2e.spec.ts` 离线子进程验证发卡、回调、更新与第九跳 E24。未连真实租户。 |
| M16 / S28 | P | 部分验收 | 既有 20 组策略回归 + `v03-security-cua.e2e.spec.ts` 四类外部数据 E26、审批、普通工作区放行、受控桌面拒绝。不外推为原生环境无条件 100% 拦截。 |
| M17 / S29 | Q | 自动化通过 | 迁移与衰减单测、Host 作用域隔离、100 条合并撤回、`wave2-views.spec.tsx` 组件回归；S29 补做 Electron→Host→SQLite 实机链。UI 用例使用接口替身。 |
| M18 / S30 | R | 自动化通过 | `v03-maintenance.e2e.spec.ts` 虚构数据导出与 E28 不落盘；`redaction-and-bundle.spec.ts` 诊断包脱敏。不使用真实密钥。 |
| M19 / S31 | S | **自动化通过**（本轮升级） | S31 在两个真实 Windows 用户 SID 边界上完成迁移、受锁拒绝、身份验证失败、无写入预演、路径映射、安全区与重密封，四项样例全通过；上一轮 3 项实现缺口已修并复验。 |
| M20 / S32 | T | 自动化通过 | `v03-maintenance.e2e.spec.ts` 从 Session v4 导出 5 轮并离线回放，退化对比返回 E30。S32 六项 P1 审计缺口由 `87fee4c` 闭合。 |
| M21 / S33 | U | 部分验收 | S33 在 Win11 22621、DPI 120 下单屏与扩展双屏验证跨屏点击/输入、坐标与 WPF 差 1px、PasswordBox 与白名单拒止、物理 Esc 到停发 3.33ms（保守上界 6.32ms）。未结清异构 DPI 与原始包装 Shell 拉起生产 Host 的完整物理 Esc 链路。 |
| M22 / S34 | V | **阻塞（待合入）** | PR #29 把压缩归档累计解码上限从 32 MiB 提到 64 MiB 后，50 MiB 归档实测可完整分页：解码 52,428,800 B、索引 96.7ms、RSS 峰值增量 15.40 MiB（<40 MiB）、最大响应 461,469 B（≤512 KiB）、正文 7 页无重无漏，整改后 40/40 与 Host E2E 3/3 通过。**但 PR #29 尚未合入 main，最终候选 `4c88437` 不含该整改**，故本候选上 M22 仍为阻塞。未验证真实 Chromium 全程滚动、真实 provider KV-Cache 干扰、V8 堆快照。 |

## 9. SYS-19–SYS-32 闭环

| 项 | 状态 | 证据与边界 |
| --- | --- | --- |
| SYS-19 | 无新增冲突风险 | 从已验证 SHA 建独立工作树；未改锁文件（`git diff --exit-code` 退出 0）。 |
| SYS-20 | 自动化通过（本轮升级） | S31 两个真实 Windows 用户的加密携带与接收端重密封已完成实机复核。 |
| SYS-21 | 自动化控制已落实 | 全量测试按 `--pool=threads --maxWorkers=1` 执行；不声明一般 16 GiB 峰值。 |
| SYS-22 | 自动化通过 | M13；关闭态不静默切模，已输出后不拼流。 |
| SYS-23 | 自动化通过 | M14；`dispose()` 清理本次启动标记。 |
| SYS-24 | 自动化通过 | M15；Host 持回调锁，CLI 查询不抢监听。 |
| SYS-25 | 自动化通过 | M16；无害来源夹具验证工作区通行与外部输入审批。 |
| SYS-26 | 自动化通过 | M17；近期访问与固定条目受保护，合并可撤回。 |
| SYS-27 | 自动化通过 | M18；遗漏检测触发 E28，不输出被拒归档。 |
| SYS-28 | 部分验收 | S33 完成真实双屏物理标定与跨屏点击，异构 DPI 未结清。 |
| SYS-29 | 部分验收 | M22 整改已在 PR #29 上验证（50 MiB 成功分页、RSS 与响应体达标），但未合入候选；真实 Chromium 全程滚动未测。 |
| SYS-30 | 组件回归通过 | 前端运行相交 / 离屏访问守卫、保留占位、分支视图；不是实机长会话完整滚动压测。 |
| SYS-31 | 通过 | identity 门禁在最终 SHA 上退出 0、0 命中（含本报告落盘后复跑）。 |
| SYS-32 | 无 store 差异 | 整目录差异为空，Schema 保持 11；`pnpm-lock.yaml` 无差异。 |

## 10. 本轮最小修补

- **P3 / NSIS MAX_PATH：** `scripts/package-win-exe.ts` 新增 `MAX_PAYLOAD_PATH = 259`、`exceedsMaxPayloadPath()`、`withShortRoot()`（用空闲盘符 `subst` 到工作树根，`try/finally` 解绑），`renderNsisScript()` 接受 `payloadRoot`，`buildNsisInstaller()` 在载荷路径超限时走短根编译。不复制 ~240 MiB 载荷，安装器输出路径不变。补两个定向用例，29/29 通过。
- **P4 / 死参数：** 去掉 `renderNsisScript()` 从未使用的 `installerPath` 参数，修复 CI 的 `TS6133`。
- **W3B 遗留（已合入基线）：** `CUA_ACTIVITY_CHANNEL` 复用可信发送端检查；AutoLoop 与 dsh-synapse 的 MIT 声明闭环。

## 11. 剩余限制与后续建议

- **发行前必须补齐：** 代码签名证书与 Authenticode 签名，重签后重算全部 SHA-256 并重建候选；未签名测试件不得覆盖生产安装、不得描述为正式发行件。
- **必须修复的三处缺陷：** D1（`session-rpc.ts` 注册 `initializeDefault`，或合入 `fix/v03-s12-first-launch`）、D2（`assembleWinUnpacked()` 增加 `mods/` 与 `packages/util/tzs-base` 拷贝，并补一条打包产物断言用例）、D3（`startHost()` 传入 `activeSessions` 回调）。三者都直接影响 §12.3 的通过面，修好后需重建候选并复跑本报告 §4、§5。
- **M22 闭环：** 先合入 [PR #29](https://github.com/InfoScout-X/Tzs/pull/29)，再重建候选，把 M22 从阻塞改为结论项。
- **仍需在真实环境补测：** `/compact` token 降幅（需真实 provider 凭据或 ≥7B 指令模型）；`dsh-connect-workbuddy` 扫码 OAuth 与额度角标（需有效会话凭据）；跨版本号升级与回退（需第二个版本号的安装器）；真实物理机干净安装；M21 异构 DPI 与原始包装 Shell 下的物理 Esc 全链路。
- 完整逐项签收表、证据索引与复跑脚本见 [`docs/acceptance/tzs-s22-release-v03.md`](../acceptance/tzs-s22-release-v03.md)。全部原始证据在 `work/v03-qa-s22-evidence/`（工作树外）。
