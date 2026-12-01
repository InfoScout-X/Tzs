# 26D S20–S22 治理、集成、发布与故障排查

[实施手册目录](26-engineering-implementation-handbook.md) · [规格 19 v1.4](19-dsh-ecosystem-integration-and-ponytail-spec.md) · [S13–S16](26b-slices-13-to-16.md) · [S17–S19](26c-slices-17-to-19.md)

S19 出口通过后按规格 §13.1 执行本章。发布的门禁、实机步骤及硬指标按 §12.1–12.6，执行记录按 §12.7。问题表中的可能性和处置顺序用于现场排查。

## S20 复用优先和独立性

### S20.1 增量文件盘点与来源解析

- **输入与调查**。S19 出口、规格 R7/R8、附录 E。读 `scripts/run-gates.ts`、`tools/identity/gate.mjs`、仓库 Git 状态和本地来源目录。当前检查的 Tzs 无可用 Git 顶层。
- **实施**。新增 D14 `scripts/check-reuse-evidence.ts`。以规格的新文件 Git 选择或无 Git 时显式 mtime/--since，取新增 .ts/.tsx。应用附录 E 目录、生成物和 <20 行排除。解析首个非空注释块，规范化来源路径并检查真实行。支持规格的包路径、版本和来源行写法，门禁只读文件证据。
- **验证与交付**。T9 覆盖新旧文件、固定 mtime、CRLF/LF、来源不存在、行越界、无 Git 与合法来源。输出失败路径和原因，归档 fixture。

### S20.2 F1–F6、Q2 边界与 CI 门禁

- **输入与调查**。S20.1，读 R7、E.1/E.1b 和 `.github/workflows/ci.yml` 现有 12 步，核对来源与目标包的目录边界。
- **实施**。识别 F1 外部依赖、F2 工作区、F3 别名、F4 抄写适配、F5 规格重写和 F6 自造。F3 只允许附录路径。F1/F2/F4/F5 核查真实来源，F6 四问各有非空理由，`reuse-exempt` 理由 ≥10 字。仅检查声明所适用的四条逆流，不扫描真实 import 作第二打包器。注册 `check:reuse`、接 CI 第 13 步、更新 `TZS.md` 规范。F4 记回跟声明及适用版权。
- **验证与交付**。`pnpm exec vitest run scripts/check-reuse-evidence.spec.ts --maxWorkers 1`。故意缺证据、错误 F3、四条逆流、F6 缺一问、豁免边界，查看定位及非零退出。补合法证据后 `pnpm run check:reuse` 通过，保存 CI 红→绿和 DOC3 输入差异。

### S20.3 清理独立性和打包工具发现

- **输入与调查**。S20.2、R10/R12/R15、附录 C，读兼容白名单、测试 fixture、路径解析和 `scripts/package-win-exe.ts`。现脚本的 `TZS_ELECTRON_DIST`、`TZS_MAKENSIS` 有本机盘符兜底，环境名与 R12 不完全一致。
- **实施**。从 `check:identity` 逐条归因，清理生产路径和 DSH home 探测，兼容入口在原白名单内按精确匹配保留。先查打包脚本调用方，再按 R12 读取规范环境变量。需要兼容时在打包入口回读旧变量，验证规范配置优先。预检检查 Electron 分发目录和 NSIS 可执行文件，工具均缺失时给出配置提示。覆盖路径移动、空环境和优先级。`apps/desktop-host/src/llm-runtime.ts` 的 `importExistingPools` 对 `D:\DeepSeek_Harness_tools` 的兜底按 R15 收敛为显式配置项：默认不扫该目录，配置后只读扫描账号 JSON，不写入、不移动、不删除来源文件。
- **验证与交付**。`pnpm run check:identity` 零命中，路径扫描仅命中规格许可处。`grep -r 'DeepSeek_Harness' packages apps scripts` 在产品源码零命中。无 DSH 的隔离环境和不同路径核对启动，并验证来源目录在扫描前后文件清单与 mtime 不变。保存 M7/M8/T9、白名单依据和运维输入说明。

## S21 内置 bundle 与默认 profile

### S21.1 组装 tzs-base 清单

- **输入与调查**。S17、S20 出口。读 `profiles/cordis.yml` echo、`official-bundles` 默认选择、profile 解析、七 mod 和 S19 ponytail。确认核心 Host/client 与可拆装行的依赖。
- **实施**。按 §5.1–5.5、R1 生成内置工件，含 manifest、声明 patch、真实 Host/client 入口和依赖资产。复用既有选择与装配。独立 echo 段留在最小装配中，确认条目和大小符合 §9。
- **验证与交付**。同一临时 profile 移除 `tzs-base`，只保留预定 echo 和可用启动。加回后恢复实际完整桌面，查真实加载及跳过行。保存 manifest、资产和运行状态。

### S21.2 默认装配、禁用重启与旧数据

- **输入与调查**。S21.1，读 `initProfile/loadProfileDirectory/composeEntries` 和安装器布局。收集空 profile 与已有选择、停用和权限的代表旧副本。
- **实施**。默认安装器 profile 通过同一入口引用内置包。旧 profile 按 §5.8 幂等初始化，保留原选择、顺序与用户 override。内置禁用或移除只取消选择并释放。重启后按实际配置恢复，不生成另一写入入口。
- **验证与交付**。对新旧 profile 各走启用→禁用→重启→启用，核对原配置、用户设置、工作区、会话和 S17 删除内置约束。归档 M2 与 C 的覆盖样本、echo、实际状态和默认配置。

## S22 发布与实机

### S22.1 冻结源码与执行 13 道门禁

- **输入与调查**。S13–S21 已通过台账，复核 §12.5，准备 Windows x64 SSD 与 Ubuntu/Windows CI runner、固定工件与测试账号。冻结同一源码、锁和工具链。
- **实施**。核对 DOC1–DOC4，用既有生成器更新 Cordis API、适用的持久格式和第三方版权，保留 18 号归档。严格按顺序分别跑两平台。遇到失败，保存可复现输入，归属原切片并按原判据复测。门禁前后各记一次本机 DSH 目录（`D:\DeepSeek_Harness`、`D:\DeepSeek_Harness_tools`）顶层清单与 mtime，作为 R15 未污染证据。

```sh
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

- **验证与交付**。逐门保留退出码、跳过理由和总耗时。两平台全绿且各 ≤12 分钟，按 §12.6 原命令验收。

### S22.2 生成并验证 0.2.0 Windows 安装器

- **输入与调查**。S22.1，核对 `scripts/package-win-exe.ts#APP_VERSION`、NSIS 与 Electron 配置、`bundle-desktop-electron.ts` 产物。
- **实施**。同步版本源至 0.2.0，按配置/环境定位工具。执行 `pnpm run build:desktop-electron` 和 `pnpm run package:win`。收集 installer、`SHA256SUMS`、安装内容哈希。确认启动的 Host、renderer、web dist 均来自当前快照。
- **验证与交付**。 `Tzs-Setup-0.2.0-x64.exe` 文件名、内部版本、系统卸载项版本与 SHA 一致。标记 0.1.0 只供升级/回退试验。

### S22.3 干净机、升级回退与五项实测

- **输入与调查**。S22.2，准备干净机器和旧版隔离 profile 快照，固定工件及批准的测试账号。对照 §12.3、§4.4.1、§12.0.2。
- **实施**。干净机安装、无 DSH 首启，按原顺序查 OFM 标签、WorkBuddy 扫码和额度、长会话压缩、ponytail off、活跃 Assignment 托盘/空闲退出、杀 Host 后 Shell 重启及 Residual。另在副本试 0.1.0→0.2.0，检查旧 profile 幂等初始化和会话/工作区可读。回退前留待恢复日志和快照、停 Host，使用支持该格式的版本或经核实恢复流程。遇未来格式按 D-3 保留原字节并拒绝写。实机用的两款固定工件按 R15 从隔离副本取；本机 DSH 目录（若存在）在整轮前后清单与 mtime 不变，尤其不得把 `backup/`、`baselines/`、`state/` 当安装源或回退源直接操作。
- **验证与交付**。实机截图和诊断关联工件 SHA、case、trace、健康。缺环境/账号/工件标阻塞。完成 M1–M10 与下表，归档部署、回滚、升级、恢复和操作说明。

依照 §12.3 的八步顺序建立实机记录。下表给出每一步查证的入口和失败后的归属，判定直接引用规格。

| 实机步骤 | 证据与失败归属 |
|---|---|
| 1 安装 | 记录安装器校验和、用户可见版本及实际安装位置。安装中断或版本漂移回查 S22.2 |
| 2 独立首启 | 在无 DSH 软件与 home 数据的测试机中启动，记录 Host 握手、图及首条输入状态。异常区分 S20.3 路径依赖、S21.2 默认 profile 与 S22.2 工件 |
| 3 OFM 标签 | 登记固定 OFM 包，记录工件身份和 UI 模型标签。标签缺失按 S16.4 从实际客户端条目、槽位及模型投影追查 |
| 4 WorkBuddy | 固定包、完成扫码并选 WorkBuddy 模型，在同一会话记录代次、活动状态及截图。按 S16.3–S16.5 分别追挂载、角标、目录来源 |
| 5 上下文压缩 | 构造 F-1 长会话，沿真实入口执行 `/compact` 并发下一轮，留请求前后 token、checkpoint、ledger 和 trace。失败回查 S18.4–S18.6 |
| 6 档位 | 同会话采集实际 `full → off` 的具名提示段落和实际装配。缺差异查 S19 会话设置和 hook 顺序 |
| 7 窗口关闭 | 用两个隔离状态分别检查活跃 Assignment 驻留托盘及无活跃 Assignment 优雅退出。核对 Engine 状态、窗口事件与进程退出 |
| 8 Host 恢复 | 在隔离实机终止测试 Host，记录 Shell 重启、进程代次、会话/编排恢复及适用 Residual。未恢复时定位进程监管、接管和恢复分支，留原故障 trace |

升级和回退在旧 profile 的独立副本上执行。先用旧版记录可见会话、工作区、插件选择和权限，停止 Host 并保存日志和配置的基准 SHA。换用目标版本后检查首次迁移和二次重启的差异，再演练从支持格式的旧工件和对应备份恢复。回退前先停止新 Host，保留仍在途的操作记录。若目标读取器识别出未来格式，验 D-3 并换用匹配的可读副本。完成后按真实入口复核旧版读写与配置状态，保留升级和回退各自的工件、配置和 trace。

| 原指标 | 测量方法和证据 |
|---|---|
| 连续安装 ≥9/10 | 恢复相同干净 profile 和空依赖，固定 registry 与版本连跑 10 次，包层、选择、所需 UI 同时就绪才计成功。 |
| 首屏 JS ≤6,000,000 B | 无缓存首次打开，统计可交互前去重 JS 响应解压字节，含 chunk、combo 与插件，保留请求清单。 |
| 冷启动 ≤4 s | SSD 固定环境跑 3 次，从进程启动到 Host 握手且首条可提交，3 次都达标，留硬件和时间点。 |
| 压缩降幅 ≥30% | 固定模型/计量、同会话，比较真实压缩前请求和压缩后等价下一轮，用未舍入的 (initial−final)/initial 判定，留 checkpoint 与 ledger。 |
| 双平台门禁 ≤12 min | 同一源码、锁及锁定 runner，从第一道开始到第十三道结束分别计时，留两平台结果。 |

## 4. 规格歧义与变更评审

本节列出施工建议和待核项。遇到阻塞，以涉及条款、源码/工件、复现、影响和建议提交评审，保留原需求与决定。当前小切片中可继续独立的调查和验证。出口需要原判据证据或正式修订。

| 编号/严重性 | 来源、触发和影响 | 推荐处置、复核、规格处理 |
|---|---|---|
| R-A 高/已观察 | R14/M10 要求同一个客户端 ctx 提供 `clientModules`，现客户端测试用 `modules`。 | S16.2 同实例发布规格键，复验旧键、身份和实际调用，补同一 ctx 取证。 |
| R-B 高/已观察 | R13 已写明 warm-up 对同名 canonical provider 短路，当前排序只看 provider。 | S16.5 以模型键补缺并稳定排序，测同 provider、反序、卸载和迟到刷新，再用固定 WorkBuddy 对账两条真实 API。 |
| R-C 高/可能阻塞 | §3.2 记录 WorkBuddy 5.18.2 清单标注 pi-ai optional，实际 Host 静态引用。单独解包曾报依赖及兼容导出缺失。 | S16.1 固定真实依赖和解析链，核对插件私有工件能否闭合。若受支持工件需要规格未许可的部署依赖，提交依赖/工件修订并标阻塞。 |
| R-D 中/已观察 | R12 环境名与现打包脚本有差异。T8 的旧文档路径差异已在 v1.3 归并。 | S20.3 按 R12 查工具发现和兼容优先级，S19.1 验 T8 由测试项目实际收集。分别保留执行证据。 |
| R-E 高/条件待备 | §12 的角标依赖真实会话、模型投影和登录。空页面的 active 只证明激活。 | S16.4 同次取 UI、模型投影、登录确认与 active。条件不具备记未验证，受控 DOM 证据仅覆盖其测试项。 |
| R-F 中/已观察 | R15 要求本机 DSH 目录只读。`apps/desktop-host/src/llm-runtime.ts` 的 `importExistingPools` 仍把 `D:\DeepSeek_Harness_tools` 作为默认兜底扫描，属产品源码硬编码。 | S20.3 按 R15 收敛为显式配置：默认不扫，配置后只读扫描账号 JSON。验证扫描前后来源目录清单与 mtime 不变，并跑 `grep -r 'DeepSeek_Harness' packages apps scripts` 零命中。 |

## 5. 集成风险与排查手册

“必须”按原契约修复或标明阻塞。“建议”在所属切片内评估成本。“暂缓”遵循规格排除项。

| 问题/类别/可能与严重度 | 表现、根源与影响 | 实施与验证 |
|---|---|---|
| I-1 产物漂移 · 必须 · 已观察/高 | 页面落旧 AppShell 或安装内还是旧 Host。各产物分别构建，旧入口会污染结论。 | 对比入口、启动图、时间及哈希，按依赖重打。复跑实际浏览器和 Electron，取资源和当前代次。 |
| I-2 客户端竞态 · 必须 · 高/高 | 缺服务、迟到报告、重挂重复回调或 CSS 残留。Fiber、模块、generation 生命周期不同。 | 查真实内核状态和代次，注入断连/超时，分别核对路由、CSS、监听、loadCache，其他插件持续 active。 |
| I-3 授权边界 · 必须 · 中/高 | RPC 失败、重连、作用域出站不符或诊断包含敏感字段。 | 查同源、目标 origin、角色、ownerKind、描述符和日志投影。用合成数据作拒绝、重连和脱敏回归，存安全字段。 |
| I-4 安装中途故障 · 必须 · 高/高 | pnpm 首次写后退出，客户端失去响应，多文件写无同一事务。 | 查阶段、子进程退出、锁、快照 SHA、revision。D-1～D-3 验终态原结果与补偿，保存 Residual。 |
| I-5 预算与账本漂移 · 必须 · 高/高 | UI 已报压缩成功，下一轮未消费 checkpoint，或两模式预算不同。 | 追最终 provider 出站、checkpoint/ledger 同 ID、重启后序列。跑临界、坏摘要、权限与外置失败。 |
| I-6 构建性能与诊断 · 建议 · 中/中 | Windows Node 子进程曾非零且无诊断，门禁时长波动。 | 保留原退出码和资源情况。串行构建用于定位，发布仍跑 §12.6 原命令与阈值。 |
| I-7 外部引擎/向量/遥测 · 暂缓 · 中/高 | 第二存储、全局 tracer 或调度增加依赖规模和生命周期风险。 | 保留源码对照，按 §2.2 排除，仅在现有端口补验证。 |

## 6. 测试、交接与发布判定

1. **单元和边界**。固定时钟、版本、内容大小和输入，覆盖生成协议、状态迁移、计量及 §9.1 的空值、0/null、非法数、跨日和闰年。
2. **接口和集成**。真实 Host/客户端、共享 Cordis 实例、HTTP/WS、正常和越权、缺服务、超时、重连。受控夹具只替换规格允许的外部 I/O。
3. **恢复和回归**。在旧版副本和独立目录施加故障，观察落盘、停进程、重启续跑、卸载。关联改动回归旧 REST/RPC、Session v4、SQLite v11、队列、附件、模型和旧设置。
4. **交接和完成**。交付清单包括 M1–M10、T1–T12、D/F/G/H 专项、13 门禁、双平台、八步实机、五项指标、哈希及适用健康/trace。按 §12.7 绑定证据来源。只有 §12.1–12.5 全部有通过证据才标完成。缺条件注明阻塞对象和最早受影响切片。
