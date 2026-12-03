# Tzs v0.3.x 最终验收报告（Wave 3 / W3B）

## 1. 签收结论与验证边界

- **验证基线：** `c60b8a1d5bc27db6d3b6847f0db876c308b8c28f`（`origin/main`，已包含 [W3A #27](https://github.com/InfoScout-X/Tzs/pull/27)）。W3B 从这一提交创建 `feat/v03-w3b-release-gate`。
- **主分支 CI：** [Ubuntu](https://github.com/InfoScout-X/Tzs/actions/runs/47059432071/job/144090895027) 与 [Windows](https://github.com/InfoScout-X/Tzs/actions/runs/47059432071/job/144090895460) 均通过；GitHub Actions 用时分别为 4 分 03 秒和 7 分 41 秒。该记录属于 W3A 已合入的基线，不等同于本 W3B PR 的 CI。
- **W3B 结论：** 指定静态门禁、分层回归、上游 MIT 版权登记和 18 条 W3A E2E 均通过；Windows Electron 和 NSIS 已产出可核验的未签名测试件。**暂不直接签收为正式 v0.3.x 发行件**：安装器仍声明 0.2.0、无 Authenticode 签名，且本机干净全仓构建未在无复用条件下复现（干净全仓构建以基线双平台 CI 为准）。
- **证据：** [原始命令与退出码记录](../acceptance/tzs-spec-34-v03-wave-3.txt)。下表区分通过的仓内自动化门禁、环境有限的回归证据与尚未执行的生产验收。自动化绿灯不等于签名发行或真实用户环境验收。

## 2. 构建、合规与分层测试门禁

本地为 Windows + Node `24.22.3` + pnpm `11.28.5`。测试使用 `--pool=threads --maxWorkers=1`。

| 命令 / 核验 | 退出码 | 实测结果 |
| --- | ---: | --- |
| `pnpm install --frozen-lockfile --offline` | 0 | 安装 698 个包，未下载新包；未写锁文件。 |
| `pnpm run build`（含本机替代重试） | 1 | 本机 Host 引用构建的 Node 进程以 `0xC0000005` 退出，无 TypeScript 诊断；同提交主分支双平台 CI 的干净构建通过。 |
| `pnpm run lint` | 0 | 0 warnings / 0 errors。 |
| `node tools/identity/gate.mjs .` | 0 | 0 命中。 |
| `pnpm run check:reuse` | 0 | 0 新文件进入源代码复用检查；输出 PASS。 |
| `pnpm run verify:cordis-api` | 0 | 合同目录匹配。 |
| `pnpm run verify:persistence-format` | 0 | 补齐生成产物后复跑，格式指纹匹配；首次因缺生成产物退出 1。 |
| `pnpm run verify:third-party-notices` | 0 | 已登记全部上游 MIT 借鉴版权行并同步生成 `THIRD_PARTY_NOTICES.md`，校验通过。 |
| `pnpm run build:desktop-electron` | 0 | 首次缺生成产物退出 1；补齐同源忽略产物后复跑，Host、主进程、preload、Renderer 与 Web 均生成。存在构建工具警告，不同于 lint 结果。 |
| `pnpm run package:win` | 0 | 实际生成 NSIS 安装器、便携程序和 `SHA256SUMS.txt`，校验双文件。 |
| `pnpm run test:contract --pool=threads --maxWorkers=1` | 0 | 15 通过，0 跳过。 |
| `pnpm run test:conformance --pool=threads --maxWorkers=1` | 0 | 14 通过，0 跳过；存在缺失输入夹具的预期警告。 |
| W3A E2E：`node --max-old-space-size=2048 node_modules/vitest/vitest.mjs run --config vitest.e2e.config.ts`，选取六个 `v03-*.e2e.spec.ts` 并加上述单 worker 参数 | 0 | 六个文件 18 通过，0 跳过。 |
| 定向已有回归：安装器脚本、启动守卫、窗口急停、AutoLoop 模拟 | 0 | 四个文件 41 通过，0 跳过；模拟包含 100,000 步。 |
| W3B 文档落盘后的 identity 与 reuse 复核 | 见原始证据 | 与上面初跑结果分开记录。 |

**本地构建证据边界：** 主分支和 W3A 最终提交的已提交源码字节无差异；为绕过这台 Windows 机器的 Node 异常，复用了 314 个同源的、未跟踪的 `lib/` 目录作为依赖，再在 W3B 工作树实际运行 Electron 构建。该结果不是 W3B 干净全仓构建成功的证据。

`SYS-32` 对比 Wave 0 首个合并的第一父提交 `82cdd5045866742c94aa142bef28ff1efabec198` 与验证基线：`git diff --exit-code 82cdd5045866742c94aa142bef28ff1efabec198 c60b8a1d5bc27db6d3b6847f0db876c308b8c28f -- packages/orchestration/store/` 退出 0，无差异；基线中的 `SCHEMA_VERSION` 仍为 11。发布分支本身再核对 `pnpm-lock.yaml` 与 store 目录，结果见原始证据。

### 第三方声明与授权核查

- `scripts/gen-third-party-notices.ts` 已新增 **Upstream source adaptations** 区块并重新生成 `THIRD_PARTY_NOTICES.md`，`pnpm run verify:third-party-notices`（exit 0）与 `scripts/gen-third-party-notices.spec.ts`（4/4 PASS）均通过。
- **AutoLoop MIT 借鉴：** 已在 `packages/orchestration/autoloop-kernel/LICENSE` 落盘完整 MIT 许可并保留上游版权行 `Copyright (c) 2026 数字生命卡兹克`，同时已自动生成收录至 `THIRD_PARTY_NOTICES.md` 的 `agent-autoloop` 小节。
- **会话图谱与分页 MIT 借鉴：** 只读比对了 `dsh-synapse-main/LICENSE`（版权行 `Copyright (c) 2026`），`packages/session-query/session-paged-reader/LICENSE` 与 `packages/bundle/session-map/LICENSE` 全文一致，且已自动生成收录至 `THIRD_PARTY_NOTICES.md` 的 `dsh-synapse` 小节。
- 对生成声明、锁文件、包清单及 `LICENSE` 文件的标记检查未发现 AGPL。此结论限于记录的扫描范围，不表示已经逐行审计全部上游或传递依赖的源代码。

## 3. Windows x64 NSIS 产物

- **运行工具链：** Electron `44.7.0`；本机 NSIS `D:\PATH\NSIS\makensis.exe`。
- **产物目录：** W3B 工作树 `D:\MyProject\Test.Project\personal-agent\work\v03-w3b`，下表使用该工作树的相对路径。自行计算的两个 SHA-256 与 `apps/desktop/dist/SHA256SUMS.txt` 一致。
- **发布限制：** 安装器采用当前仓库的 0.2.0 版本配置，不是 0.3.x 安装器；两件产物的 Authenticode 均为 `NotSigned`。本次未运行安装器，未验证签名、安装体验或干净主机升级。

| 产物 | 字节数 | SHA-256 | Authenticode |
| --- | ---: | --- | --- |
| `apps/desktop/dist/Tzs-Setup-0.2.0-x64.exe` | 255696562 | `c4545bcfaa833eb49e969c73fc2c9e800dfa21a48c3b1e428cadc59bff2ccbc5` | NotSigned |
| `apps/desktop/dist/win-unpacked/Tzs.exe` | 246302208 | `2529b494f4123f152bce346051f7bd855ef95006424a561953cf17c49a3d1ba8` | NotSigned |

## 4. M11–M22 黄金样例签收表

**自动化通过**指手册的核心验收链路已由列出的仓内用例验证。**部分验收**指列出的行为已验证，但至少一项原生环境、实体测量或跨账户要求没有独立证据。表中补充单测、组件回归取证于前述基线 CI；W3B 本地测试次数另列于门禁表。本表为 **7 项自动化通过、5 项部分验收**，不能替代缺项的发行签收。

| 项 | 样例 | 结果 | 已验证与未验证 |
| --- | --- | --- | --- |
| M11 / S23 | K | 自动化通过 | `v03-host-api.e2e.spec.ts`：真实 Host 三轮修改 20 个文件，快照与 SHA-256，脏工作区 E16，CLI 强制回滚与 redo。 |
| M12 / S24 | L | 部分验收 | `v03-byok.e2e.spec.ts`：可用后端下验证旧凭据迁移、落盘无明文和重启读回；不可用时验证严格策略拒绝与显式降级。通过结果不代表每个运行器都使用了真实 OS 密封。 |
| M13 / S25 | M | 自动化通过 | `v03-byok.e2e.spec.ts` 与路由器测试：回环服务验证四类适配器、关闭态不静默切模、开启态首输出前切换、首输出后不拼流和 E21。不访问线上供应商，也不将回环时延作为其服务承诺。 |
| M14 / S26 | N | 自动化通过 | `v03-update-recovery.e2e.spec.ts` 与启动守卫单测：本地签名夹具篡改拒装、连续两次异常退出回到健康槽位、正常退出不增加失败次数。不是线上发布签名或已安装应用升降级实机演练。 |
| M15 / S27 | O | 自动化通过 | `sim.spec.ts` 的 100,000 步仿真；`v03-autoloop.e2e.spec.ts` 离线子进程验证发卡、回调应答、更新与第九跳 E24；Host API 覆盖 CLI 只读查询不抢监听锁。未连接真实租户。 |
| M16 / S28 | P | 部分验收 | 基线包含既有 20 组策略回归；`v03-security-cua.e2e.spec.ts` 通过惰性来源标记验证四类外部数据的 E26、审批、普通工作区放行以及受控桌面拒绝。不外推为真实外部输入或原生环境的无条件 100% 拦截保证。 |
| M17 / S29 | Q | 自动化通过 | 迁移与衰减单测、Host 作用域隔离和 100 条合并撤回，以及 `wave2-views.spec.tsx` 前端组件回归。UI 组件用例使用接口替身，不是实际桌面用户操作。 |
| M18 / S30 | R | 自动化通过 | `v03-maintenance.e2e.spec.ts` 使用虚构数据验证导出和 E28 不落盘；诊断包脱敏用例见 `redaction-and-bundle.spec.ts`。不使用真实密钥。 |
| M19 / S31 | S | 部分验收 | CLI 验证受锁拒绝、身份验证失败、无写入预演、路径映射、安全区及可用时重密封；备份模块覆盖 WAL 在线导出、故障时字节级回滚和模拟接收端重密封。未在两个真实 Windows 用户或两台机器间进行迁移。 |
| M20 / S32 | T | 自动化通过 | `v03-maintenance.e2e.spec.ts` 从 Session v4 导出 5 轮并离线回放，退化对比返回 E30。 |
| M21 / S33 | U | 部分验收 | 使用模拟窗口和显示器验证高 DPI 坐标、密码控件 / 白名单拒绝与模拟 Esc 到 E31 小于 100 ms；另验证真实 Host 子进程的 kill 路由。没有测物理 Esc 到原生 Windows UIA 的全链路时延或实际密码窗体。 |
| M22 / S34 | V | 部分验收 | 真实 Host 索引与 128 KiB 正文分页、游标不漏项及 E32；包测试测量 32 MiB 有界索引的 RSS，并拒绝 50 MiB 解码档案。组件覆盖占位访问守卫与分支对比。没有把拒绝 50 MiB 的结果算作该大小归档的成功分页，也没有独立记录完整桌面 RSS。 |

## 5. SYS-19–SYS-32 闭环

| 项 | 状态 | 证据与边界 |
| --- | --- | --- |
| SYS-19 | W3B 无新增冲突风险 | 从已验证 SHA 创建独立工作树；W3B 未改锁文件。历史 Wave 的合法依赖登记不是 W3B 修改。 |
| SYS-20 | 部分验收 | M19 的加密携带与接收端重密封回归；真实换机 / 换账户尚待复核。 |
| SYS-21 | 自动化控制已落实 | W3B 本地构建与测试按原始证据的串行 / 单 worker 参数执行；不声明一般的 16 GiB 峰值。 |
| SYS-22 | 自动化通过 | M13；关闭态不静默切模，开启态已输出后不拼流。 |
| SYS-23 | 自动化通过 | M14；`dispose()` 清理本次启动标记，下一次启动未被误计。 |
| SYS-24 | 自动化通过 | M15；Host 持有回调锁，CLI 状态查询不抢占。 |
| SYS-25 | 自动化通过 | M16 中使用无害来源夹具验证工作区正常通行与外部输入审批行为。 |
| SYS-26 | 自动化通过 | M17；近期访问与固定条目受保护，合并可撤回。 |
| SYS-27 | 自动化通过 | M18；遗漏检测触发 E28，不输出拒绝的归档。 |
| SYS-28 | 部分验收 | M21 的模拟 DPI 与窗口边界测试已覆盖；未完成真实多屏物理标定。 |
| SYS-29 | 部分验收 | M22 的预览脱离与包级 RSS 断言；32 MiB 受测数据与 50 MiB 拒绝上限分开记录。 |
| SYS-30 | 组件回归通过 | 前端运行相交 / 离屏访问守卫、保留占位，以及分支视图；不是实机长会话的完整滚动压测。 |
| SYS-31 | 初跑通过 | identity 门禁退出 0，0 命中；文档落盘后结果单列于证据。 |
| SYS-32 | 无 store 差异 | Wave 0 前与 W3A 合入基线的整目录差异为空，Schema 保持 11；W3B 保护路径另行复核。 |

## 6. W3B 最小修补

- **P2 / Electron IPC：** `apps/desktop/electron/main.ts` 的 `CUA_ACTIVITY_CHANNEL` 复用已有的可信发送端检查，只接受 Shell 的可信同源主 frame 与布尔参数；不改变原有开关语义或窗口白名单。构建与验证见门禁记录。
- **第三方 MIT 声明闭环：** 新增 `packages/orchestration/autoloop-kernel/LICENSE` 保留上游具名版权行 `Copyright (c) 2026 数字生命卡兹克`，并更新 `scripts/gen-third-party-notices.ts` 将 `agent-autoloop` 与 `dsh-synapse` 完整 MIT 声明生成至 `THIRD_PARTY_NOTICES.md`。

## 7. 剩余限制与后续建议

- 在干净 Windows x64 环境完成物理多屏 UIA、真实 Esc 端到端时延、真实用户跨设备凭据迁移、已安装版本升级与回滚，再签对应未关闭的实机项目。
- 针对实际浏览器 / Electron 会话补充大归档性能数据与内存测量。记录成功输入大小与拒绝上限，避免混用。
- 发行前核对安装器版本、Authenticode 与校验和；没有签名证书时不得把未签名文件描述为正式发行件。未签名测试件不得覆盖生产安装。
- W3B 不发布、不安装、不合并。任何后续签收以对应环境的原始证据为准。
