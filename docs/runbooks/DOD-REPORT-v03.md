# Tzs v0.3.x 最终验收报告（S22 发行候选）

## 1. 签收结论与验证边界

- **候选提交：** `35f73ec2ad429e90f747bfdb48d4c157a9a88412`（分支 `fix/v03-s22-release-blockers`，[PR #38](https://github.com/InfoScout-X/Tzs/pull/38) / [#39](https://github.com/InfoScout-X/Tzs/pull/39) 已合入；本轮十轮与签名读数的报告 PR 为 [#40](https://github.com/InfoScout-X/Tzs/pull/40)）。前序候选为 [PR #35](https://github.com/InfoScout-X/Tzs/pull/35)（报告头 `f2ce648`，发行件 `4c88437`）。候选时的合并基线 `260ecb1727677df69a3da19b66b19323292c4cbc`；合入后 `origin/main` = `ea48199`（含 PR #29），候选为其祖先。
- **安装器：** `apps/desktop/dist/Tzs-Setup-0.2.0-x64.exe`，254,704,427 字节，SHA-256 `69d958599cec010de0fc62c6f7bd82cb7b4fc0a2d5c18e9eb4f5b4b5cd2c7b20`。
- **结论：** 前序候选遗留的三项发行阻塞（打包载荷缺运行时资源、首启需手选目录、关窗驻留不成立）已修复，并在**同一安装包**上实测通过；§12.4 五项指标全部达标。S22 的两项未闭环中，**「10 轮逐次覆盖安装 + 模型选择 + 界面就绪」已补齐为 10/10**（§4.1，门槛 ≥9/10；包层、选择、界面就绪三段全成才计入，每轮绑定 `Tzs.exe` SHA-256 `2529b494…`）；WorkBuddy 首次扫码 OAuth 已于 `2026-12-04T08:37` 在隔离窗口补证（账号 0→1、重启保留、输入区数字额度角标）。**仍剩一项未闭环：Authenticode**——本机无代码签名证书、无已签对象、无时间戳链可验，属外部依赖缺失，记阻塞（§4.2、§9）。**因此该件是未签名测试候选，不是正式发行件。**
- **口径：** 按 §12.5「缺外部依赖记阻塞。没有证据不能标通过」，签名一项不标通过，逐项列于 §9；10 轮逐轮记录本轮已带原始读数闭环，不再列为未完成。
- 详细八步验收、五项指标原始读数与证据索引见 [`docs/acceptance/tzs-s22-release-v03.md`](../acceptance/tzs-s22-release-v03.md)。

## 2. 相对前序候选的改动

| 类别 | 内容 |
| --- | --- |
| 打包载荷 | `apps/desktop-host/src/index.ts` 新增 `ASSET_ROOT`/`MODS_ROOT`（包内优先、回落 checkout），四处 `CHECKOUT_ROOT` 调用点改用；`plugin-host.ts` 的 `tzs-base` 目录改为候选数组 + 存在性选择；`scripts/bundle-desktop-host.ts` 递归带入 `@tzs/taint-guard` 依赖闭包；`scripts/package-win-exe.ts` 打包 `tzs-ponytail`、`tzs-taint-guard`（排除 `tests/`）与 `tzs-base` 的 manifest + patch，并把载荷断言从 11 条扩到 16 条 |
| 首启 | 合并 PR #37：注册 `workspace/initializeDefault`，首屏延迟加载 |
| 关窗驻留 | `HostOptions.activeSessions` 接线 → `Queries`；`DirectChatService.countActiveSessions()`；`queryActiveAssignmentsCount()` 增加 `queueDepth` 兜底；关窗前保存 `contentsId`；新增 `sessions.active` 0→1→1→0 回归 |
| 携带的前序修复 | PR #35 的 NSIS 长路径修复（`1ac56d7`/`7bf001f`，未合入 main，cherry-pick 保留） |
| 保护路径 | `pnpm-lock.yaml` 与 `packages/orchestration/store/**` 相对 `origin/main` 零差异；`SCHEMA_VERSION = 11`、`OLDEST_SCHEMA = 11` 未变 |

## 3. 门禁

本机 Windows 11 10.0.22621 / Node 24.22.3 / pnpm 11.28.5（`packageManager` 声明值）。测试用 `--pool=threads --maxWorkers=1`。原始日志 `work/v03-fix-s22-evidence/gates-fix.log`。

| 命令 | 退出码 | 实测 |
| --- | ---: | --- |
| `build` | 0 | 6 gate 通过，39.8s |
| `typecheck` | 0 | 5 gate 通过，17.9s |
| `lint` | 0 | 0 warnings / 0 errors，9.3s |
| `test` | 0 | 324 文件通过 / 1 跳过（325）；4,848 例通过 / 43 跳过（4,891） |
| `test:contract` | 0 | 15 通过 |
| `test:conformance` | 0 | 14 通过 |
| `test:e2e` | 0 | 10 文件 / 36 例通过 |
| `verify:cordis-api` | 0 | 合同目录匹配 |
| `verify:persistence-format` | 0 | 格式指纹匹配 |
| `verify:third-party-notices` | 0 | 声明同步 |
| `check:identity` | 0 | 0 命中 |
| `check:reuse` | 0 | 0 新文件 |
| `build:desktop-electron` | 0 | Host、主进程、preload、Renderer、Web 全部生成 |
| `package:win` | 0 | 147s；安装器 + 便携程序 + `SHA256SUMS.txt`，哈希独立核验一致 |

**双平台 CI**（[run 47155238962](https://github.com/InfoScout-X/Tzs/actions/runs/47155238962)，head `35f73ec`）：Windows [144427343799](https://github.com/InfoScout-X/Tzs/actions/runs/47155238962/job/144427343799) 8m12s、Ubuntu [144427344757](https://github.com/InfoScout-X/Tzs/actions/runs/47155238962/job/144427344757) 8m17s，均 success，均 ≤12 分钟。

**文档轮复跑**（`2026-12-04`，本 PR 只改两份 Markdown，仍复跑受文档影响的三个）：`check:identity` exit 0（`GATE PASS — 0 命中`）、`check:reuse` exit 0（`0 个新文件`）、`verify:third-party-notices` exit 0（`THIRD_PARTY_NOTICES.md is up to date.`）。其余十道门禁仍以上表候选提交读数与上段候选 CI 为准，文档提交不重跑。

**PR #40 的 CI（docs-only，仅供参考）**：[run 47254672859](https://github.com/InfoScout-X/Tzs/actions/runs/47254672859) Windows `success`、Ubuntu `failure`；失败断言 `packages/session-query/session-paged-reader/tests/paged-reader.spec.ts:265` 的 `expected 49483776 to be less than 41943040`，与合并后 `main` 的 `ea48199` [run 47244695398](https://github.com/InfoScout-X/Tzs/actions/runs/47244695398) 同一条（`expected 49266688 to be less than 41943040`）。两 run 均只有 Ubuntu 失败、Windows 成功，属既有间歇性 RSS 预算超限，不在本 PR 改动内，不改 §12.4 结论。

前序候选 `4c88437` 的 [run 47108030604](https://github.com/InfoScout-X/Tzs/actions/runs/47108030604) 为 Ubuntu 4m42s / Windows 7m13s；本轮增加约 4 分钟来自合并 PR #37 后的客户端用例。

## 4. §12.4 五项指标

| 项 | 判据 | 实测 | 结论 |
| --- | --- | --- | --- |
| 10 次连续安装 | ≥9 成功 | **10/10**（§4.1：安装 11.4–13.7 s/轮、整轮 17.5–20.2 s） | 通过 |
| 首屏去重 JS | ≤6,000,000 字节 | 2,101,535 字节 | 通过 |
| 3 次冷启动 | 均 ≤4 秒 | 2,991 / 2,672 / 2,662 ms | 通过 |
| `/compact` 降幅 | ≥30% | 35.05%（12,288 → 7,981） | 通过 |
| 双平台门禁 | 各 ≤12 分钟 | 8m12s / 8m17s | 通过 |

安装逐次校验 8 项：退出码、`Tzs.exe` 存在、其 SHA-256 与 `SHA256SUMS.txt` 一致、应用版本 0.2.0、卸载器存在、注册表 `DisplayVersion`=0.2.0、随包 mod 存在、随包 bundle 存在——全部为真。

### 4.1 §12.5 十轮逐次安装（含模型选择与界面就绪）

在隔离工作树 `work\s22-final-acceptance`（HEAD `ca132af`，相对候选 `35f73ec` 为 docs-only）上，用同一安装器复跑 10 轮。每轮清残留进程、删上一轮安装目录与 profile、清三处 `Uninstall` 注册表键，再静默安装到独立目录；registry 固定 `https://registry.npmmirror.com/`，Node v24.22.3，win32 x64。三段判据：

- **包层**：退出码 0、`Tzs.exe` 存在且 246,302,208 字节、SHA-256 等于 `SHA256SUMS.txt` 承诺值、版本 0.2.0、卸载器、`DisplayVersion`、随包 mod、随包 bundle。
- **选择**：真实 CDP 鼠标手势解冻客户端延迟模块 → composer 模型座位出现 → 打开菜单读到 115 行与当前选中行 `workbuddy-global/hy4-preview` → 滚动入视口后点一行未选中项 → 菜单关闭 → `session/create` 新建会话 → `GET /api/v1/sessions/:id` 的 `{provider, modelId}` 与所选一致。
- **界面就绪**：composer `contenteditable="true"`、模型座位存在、`#root` 有文本。

结果：**10/10 通过**（门槛 ≥9）。安装 11.4–13.7 s/轮，整轮 17.5–20.2 s；Host 就绪 985–1,712 ms，座位就绪 259–577 ms，首屏就绪 1,740–2,343 ms。逐轮读数（包层 8 项、选择、界面就绪、四段耗时）与逐轮工件哈希见 `work/s22-final-acceptance-evidence/rounds.json` 与 `rounds.log`；表格与判据细节见 [`docs/acceptance/tzs-s22-release-v03.md`](../acceptance/tzs-s22-release-v03.md) §4.1。

**限制（观察项）**：点选后 composer 座位与 `session/projections` 的 `modelSelection.next` 仍显示旧模型，重启应用后才更新（`asOfSeq` 0→2）。选择本身已落盘，故判据取「新会话继承 provider/modelId」。

### 4.2 Authenticode、签名链与时间戳核验

`signtool`（Windows SDK 10.0.22621 x64，version `4.00 (WinBuild.160101.0800)`，**不在 PATH**）与 `Get-AuthenticodeSignature` 逐项核验，读数 `work/s22-final-acceptance-evidence/signing-verification.json`（`2026-12-04T09:08:46+08:00`，机器「神威」/ Administrator / Windows 10.0.22621 / PowerShell 7.7.0）：

| 核验项 | 读数 |
| --- | --- |
| 代码签名证书（`cert:` 递归 `-CodeSigningCert`） | `codeSigningTotal = 0` |
| `CurrentUser\My` / `LocalMachine\My` | 2 / 0（自签 GUID 证书与 `CN=localhost` 服务器身份验证证书，均非代码签名 EKU） |
| 安装器 / `Tzs.exe` 的 `Get-AuthenticodeSignature` | 均 `NotSigned`，`SignerCertificate = null` |
| `signtool verify /pa /v`（两件） | 退出码 1，`SignTool Error: No signature found.` |
| 时间戳 | `TimeStamperCertificate = null`；RFC3161 端点 HEAD 返回 404 |

签发环境（证书、签名主机、RFC3161 时间戳源）在本环境完全缺失，是**外部阻塞**：没有可签对象，因此没有「签名后产物 SHA-256」可记，只记录待签工件哈希（见 §1）。签核后须用 `signtool sign /fd sha256 /tr <RFC3161> /td sha256 /a` 重签、`signtool verify /pa /all /v` 复核，并用签名后哈希重新绑定 §4.1 的 10 轮记录——签名改字节，读数不可跨签名前后混用。

## 5. §12.3 八步验收

| 步 | 判据 | 结果 | 依据 |
| --- | --- | --- | --- |
| 1 干净机安装 | 安装成功、版本一致 | 通过 | 10/10 安装（§4.1）；应用与注册表版本 0.2.0 |
| 2 首启无 DSH、无需手选目录 | 自动建工作区并可输入提交 | 通过 | 首屏可交互 2,430 ms；自动创建 `<隔离 HOME>\Documents\deepseek-harness\default-workspace`；提交成功；重开恢复会话 |
| 3 插件带来模型标签 | 标签可见 | 通过 | `projectionState:"ready"`，DOM 渲染 `Deepseek-V4-Flash medium`；10 轮里模型座位稳定出现并可点选（§4.1）；槽位注册表为空，记为观察项 |
| 4 WorkBuddy 额度角标 | 角标可见 | 通过（首次扫码已补证） | 账号池 0→23；插件 v5.18.2 active；角标 `WB CN · 1,237 · 1 新模型`；隔离窗口首次扫码 0→1 账号、重启保留、输入区数字额度角标 |
| 5 长会话 `/compact` | token 真实下降且三标记留存 | 通过 | 18 轮、末轮 input 12,284；`compaction` 12,288→7,981（35.05%）；账本 +19 行、失败 0；三标记全命中 |
| 6 `/ponytail off` | 系统提示段消失 | 通过 | 3,089 → 239 字符，缩减 2,850，标题段清空 |
| 7 关窗驻留 / 优雅退出 | 两路径分别成立 | 通过 | 有活跃任务：6 进程剩 5、Host 存活、该轮随后 completed；空闲：退出码 0、进程全退；`proper-lockfile` 采样显示驻留时持锁、退出后释放 |
| 8 杀 Host 自愈 | 自动重启、Residual 记录 | 通过 | 重启 509 ms；`crash-events.jsonl` 记 `exit/attempt:0/restart-host` → `ready/attempt:1/hostHealthy:true`；health 前后 ok |

步骤 2 的提交轮报 `WORKBUDDY_POOL_EXHAUSTED`，因该隔离 profile 未注入账号池、未选模型；与本步判据（能输入、能提交、能恢复）无关。

## 6. 升级与回退

旧件为 `0.1.0` 安装器（164,795,574 字节，SHA-256 `A41693D79A337DB2D74DE5B0EFDEC1FFA028599C985F4708938110B17FB9DA50`，NotSigned）。

| 步骤 | 退出码 | 结果 |
| --- | ---: | --- |
| 装 0.1.0 | 0 | 版本 0.1.0；建工作区与会话 `rb-seed` |
| 覆盖装候选 0.2.0 | 0 | 版本 0.2.0；`health ok`，`rb-seed` 保留 → 升级无损 |
| 回滚装 0.1.0（保留候选状态） | 0 | **启动失败**：`Memory database schema version 2 is newer than supported version 1` |
| 回滚装 0.1.0（还原升级前状态快照） | 0 | `health ok`，`rb-seed` 保留 |

回退必须同时还原状态快照的原因：AME 记忆库 schema 在前序提交 `ccd1e77` 升到 v2（`packages/context/ame-memory/src/store.ts` 的 `AME_SCHEMA_VERSION = 2`，遇到更高版本库按设计拒绝启动），而 0.1.0 携带 v1。这是前向不兼容的有意行为，不是候选缺陷；但回退流程必须写作「安装器降级 + 状态快照还原」。

同版本覆盖安装（0.2.0 → 0.2.0 → 回退）在前序候选 `4c88437` 上演练过，三个状态库 SHA-256 前后不变。

## 7. M11–M22 黄金样例

状态沿用各分片证据与门禁结果；本轮改动不涉及 M11–M21 的行为，M22 仍以 S34 独立报告为准（PR #29 未合入本候选）。

| 项 | 样例 | 结果 | 边界 |
| --- | --- | --- | --- |
| M11 / S23 | K | 自动化通过 | `v03-host-api.e2e.spec.ts`：真实 Host 三轮修改、快照与 SHA-256、脏工作区 E16、CLI 回滚与 redo |
| M12 / S24 | L | 部分验收 | `v03-byok.e2e.spec.ts`：旧凭据迁移、落盘无明文、重启读回、严格策略拒绝；不声明每个运行器都用真实 OS 密封 |
| M13 / S25 | M | 自动化通过 | 回环服务验证四类适配器、关闭态不静默切模、首输出后不拼流、E21；不访问线上供应商 |
| M14 / S26 | N | 自动化通过 | `v03-update-recovery.e2e.spec.ts` 与启动守卫单测；非线上发布签名 |
| M15 / S27 | O | 自动化通过 | `sim.spec.ts` 100,000 步；`v03-autoloop.e2e.spec.ts` 离线子进程；未连真实租户 |
| M16 / S28 | P | 部分验收 | 20 组策略回归 + `v03-security-cua.e2e.spec.ts`；不外推为原生环境 100% 拦截保证 |
| M17 / S29 | Q | 自动化通过 | 迁移与衰减单测、Host 作用域隔离、100 条合并撤回、`wave2-views.spec.tsx`；UI 用接口替身 |
| M18 / S30 | R | 自动化通过 | `v03-maintenance.e2e.spec.ts` 导出与 E28 不落盘；`redaction-and-bundle.spec.ts` 脱敏 |
| M19 / S31 | S | 部分验收 | 受锁拒绝、身份验证失败、无写入预演、路径映射、安全区、重密封；另有双真实 Windows 用户 SID 边界通过（S31 报告）；未跨机 |
| M20 / S32 | T | 自动化通过 | Session v4 导出 5 轮离线回放，退化对比返回 E30 |
| M21 / S33 | U | 部分验收 | 模拟窗口/显示器高 DPI、密码控件与白名单拒绝、模拟 Esc 到 E31 <100 ms；未测物理 Esc 到原生 UIA 全链路 |
| M22 / S34 | V | 部分验收 | S34 独立整改：压缩归档 64 MiB 累计解码上限、RSS 峰值 15.4 MiB、最大响应 450.65 KiB、40/40 通过；PR #29 未合入本候选 |

## 8. SYS-19–SYS-32

| 项 | 状态 | 依据 |
| --- | --- | --- |
| SYS-19 | 无新增冲突 | 从 `origin/main` 建独立工作树；未改锁文件 |
| SYS-20 | 部分验收 | 加密携带与接收端重密封回归；换机迁移未复核 |
| SYS-21 | 自动化控制已落实 | 本机门禁按串行 / 单 worker 执行；不声明统一峰值 |
| SYS-22 | 自动化通过 | M13 |
| SYS-23 | 自动化通过 | M14；`dispose()` 清理启动标记 |
| SYS-24 | 自动化通过 | M15；Host 持回调锁 |
| SYS-25 | 自动化通过 | M16 无害来源夹具 |
| SYS-26 | 自动化通过 | M17 |
| SYS-27 | 自动化通过 | M18 |
| SYS-28 | 部分验收 | M21 模拟 DPI 与窗口边界；真实多屏物理标定未完成 |
| SYS-29 | 部分验收 | M22 预览脱离与包级 RSS；32 MiB 受测与 50 MiB 上限分开记录 |
| SYS-30 | 组件回归通过 | 运行相交/离屏访问守卫；非实机长会话滚动压测 |
| SYS-31 | 通过 | `check:identity` 退出 0，0 命中（文档落盘后复跑见 §3） |
| SYS-32 | 无 store 差异 | `packages/orchestration/store/**` 相对 `origin/main` 零差异；Schema 保持 11 |

## 9. 未完成项与阻塞

| 项 | 状态 | 说明 |
| --- | --- | --- |
| Authenticode | **NotSigned — S22 唯一未闭环项** | `cert:` 递归 `-CodeSigningCert` 为 0；`CurrentUser\My` 两张证书均非代码签名 EKU；两产物 `NotSigned`、无 `SignerCertificate`、无 `TimeStamperCertificate`；`signtool verify /pa /v` 退出 1；RFC3161 端点 HEAD 404。签发环境缺失属外部阻塞（§4.2）。未签名件不得覆盖生产安装，不得称正式发行件 |
| 10 轮逐次覆盖安装 + 模型选择 + 界面就绪 | 已闭环 — 10/10 | §4.1：三段全成才计入，门槛 ≥9/10 实测 10/10，逐轮绑定 `Tzs.exe` 哈希 `2529b494…`；读数 `rounds.json` / `rounds.log` |
| 模型座位点选后不即时刷新 | 观察项 | 点选后座位与 `modelSelection.next` 仍为旧模型，重启后更新（`asOfSeq` 0→2）；选择已落盘，§4.1 取新会话继承值判定 |
| WorkBuddy 首次扫码 OAuth | 已补证 | `2026-12-04T08:37` 隔离窗口实测：账号 0→1、重启保留、输入区数字额度角标（`docs/acceptance/tzs-s22-release-v03.md` §5.4） |
| 回退策略 | 已知限制 | AME schema v1 读不了 v2 库；回退必须带状态快照还原 |
| `tzs-base` 反向验证 | 未做 | 载荷存在且在候选上 `bundles.failed = 0`，但未做「删目录应报错」的反向断言 |
| `direct-chat.ts` `customSkillDirs` | 未修 | 仍用 checkout 相对路径；找不到时返回空数组、不抛，非阻塞遗留 |
| 插件 REST 路由 | 观察项 | `/plugins/dsh-connect-workbuddy/{usage,account-credits}` 返回 404；角标不依赖该路由 |
| 真实 Chromium 长滚动、真实 provider KV 影响、跨机迁移 | 未验证 | 沿用 S34 / S31 记录的限制 |

## 10. 复现入口

```powershell
node node_modules/tsx/dist/cli.mjs scripts/build.ts --scope artifacts   # 必须先跑，否则 vitest 解析不到 workspace 入口
node node_modules/tsx/dist/cli.mjs scripts/build.ts --scope typecheck
pnpm run lint; pnpm run test; pnpm run test:contract; pnpm run test:conformance
pnpm run test:e2e; pnpm run verify:cordis-api; pnpm run verify:persistence-format
pnpm run verify:third-party-notices; pnpm run check:identity; pnpm run check:reuse

$env:TZS_ELECTRON_PATH='D:\PATH\electron'; $env:TZS_MAKENSIS_PATH='D:\PATH\NSIS\makensis.exe'
Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue   # 否则 Electron 以 node 模式启动并即刻退出
pnpm run package:win
```

静默安装必须经 `Start-Process -Wait`，且 `/D=` 用反斜杠绝对路径——NSIS 会先返回父进程，直接 `spawn` 会在载荷落地前就读目录；正斜杠路径会被静默忽略并装到默认位置。
