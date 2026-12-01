# 14 · 最终可行性结论与推荐实施方案

## 1. 结论

**目标产品 Tzs 可行，推荐实施。** 以 vendor Cordis 为运行时、继承 DSH MIT 插件集为基础设施、移植 SuperAgent 编排内核为大脑、复用 DSH Electron+Host 进程模型为桌面形态，可以在约 21–28 周（单人全职当量）内得到独立、完整、可扩展、可维护的 Cordis 原生桌面 Agent，并分级兼容 DSH 插件生态。

**可行性成立的四个源码级事实**：

1. Cordis 全栈已被 DSH vendor 化且 MIT（`DSH/vendor/README.md`，上游 commit 锁定 + V6 生命周期加固）——独立产品持有这套源码即不依赖 DSH 主程序。
2. DSH 的"一切皆插件"不是口号：Agent Loop/LLM/工具/会话/沙箱/子代理/MCP/压缩全部是可替换插件，服务契约清晰（02 §1.5）。
3. SuperAgent 编排内核零 I/O、单写者、事务化，与运行时解耦良好，移植只需重写适配层（02 §2）。
4. DSH 桌面已实现"UI 不承载 Agent 逻辑"的进程模型（Electron 壳 + Node Host 子进程 + loopback webserver），可直接继承（02 §1.6）。

## 2. 推荐实施方案（一页版）

| 决策点 | 推荐 | 依据 |
|---|---|---|
| 运行时 | vendor cordis 4.1.0 基线（含 V6），自主维护修改日志 | 03 A 级 |
| 基础设施 | 继承 DSH A 级插件集，锁定 0.2.2-rc.5 契约基线 | 03/07 |
| Agent Loop | 唯一 ReactLoopAgent；外部 CLI 走 subagent provider | 12 R5 |
| 编排 | 移植 SA core+Store+Effects；worker=角色 preset 的 Session | 06 |
| Watchdog | 新实现：SIG 检测算法（补 Windows）+ SA2 Finding/干预契约 | 06 §5、12 R17 |
| 兼容 | 保留 DSH 服务契约 + 缺失服务显式降级 shim + 三级兼容判定 | 07 |
| 桌面 | Electron 44 壳 + 独立 Host；UI 关闭按任务策略驻留 | 08 |
| Context/Memory | context-forge（CF M1/2/3/5/7）与 ame-memory（S1–S9）分域；CF M4 并入 AME | 09 |
| 安全 | 七层模型；插件权限 V1=声明+审批+guard；沙箱继承 DSH 平台分派 | 10 |
| 技术栈 | Node 24 LTS / TS 6.0.x / pnpm 11.28.5 / React 18.3 / zod 4.6.6 / node:sqlite | 11 |
| 复用策略 | CC 插件层源码直接复用 + 标识改写（15）；MIT 资产保留署名；pi 系列分发前核实 | 12 R15 |

## 3. 必须满足的前提条件（不满足则降级结论）

1. **命名一致性纪律**：CC 插件层（mods/types/examples/scripts）移植时同步完成 15 的标识改写，CI 门禁 `scripts/check-tzs-identity` 必须绿灯——仓库内不得残留来源产品名、原包名、原 hook 事件名词、原 tier 取值、原拒绝文案；SIG 摘取代码已核实 watchdog/protocol 链无 pi 导入，但引入其他 connector 模块前逐一核实依赖许可证。
2. **契约基线测试先行**：M0 即建 compat baseline 快照与 conformance 套件，否则 0.2.x 漂移会持续侵蚀兼容性（12 R16）。
3. **独立性剥离验收**：DeepSeek 账号/官方市场/遥测默认端点必须在 M1 剥离并列入验收，否则"独立"不成立（12 R8）。
4. **单写者纪律**：自研编排与 SuperAgent bundle 互斥；任何新插件不得绕开 Engine 写 Ticket 域（12 R19）。
5. **Watchdog 按新实现排期**：不得以"继承"名义跳过（12 R17）。

## 4. 明确不建议的路径（研究中证伪）

- ❌ 把 SIG steward 的 Durable Object 运行时搬进桌面（R1）。
- ❌ 引入 SIG WorkerManager 作为第二套 worker 运行时再桥接（R5，任务书明令禁止的形态）。
- ❌ 把 CC 插件层原样拖进仓库不改名——标识残留会让整个复用失去意义（R15、15）。
- ❌ 手改 `mods/types/*.d.ts` 生成物——必须改生成器模板变量后重生成，否则下次生成回退（R15 残余）。
- ❌ 为"兼容 DSH"而写一个翻译所有 DSH 服务的仿真层（07 §2：保留契约才是正解）。
- ❌ 把 ContextForge/AME 当作"已有实现"排期（二者无源码，是待实现蓝图）。
- ❌ 机械地把 30 项能力拆成 30 个插件（05 §1 按生命周期合并）。

## 5. 待确认事项清单（最终汇总）

| # | 事项 | 影响 | 核实途径 |
|---|---|---|---|
| 1 | @earendil-works/pi-ai / pi-coding-agent / pi-durable / agents 许可证 | SIG 相关代码分发 | npm registry / 上游仓库 LICENSE |
| 2 | Electron 44 内嵌 Node 是否 ≥24.9 | Host 运行时选择 | electron releases；兜底 primary-runtime |
| 3 | DSH sandbox-local 的 macOS 覆盖度 | mac 沙箱策略 | `AME/_scratch/docs/subsystems__sandbox.zh.md` + DSH sandbox 源码/测试 |
| 4 | SA2 Lease/多目标编排实现程度 | V2 排期 | SA2 src 逐模块核验（本次仅确认 Watchdog 未实现） |
| 5 | zod 4.4.3→4.6.6 对 SA schema 的行为差异 | M3 搬运 | 跑 SA 自带测试集 |
| 6 | DSH 0.2.2-rc.5 之后契约变更 | 基线升级决策 | 上游 CHANGELOG + conformance diff |

## 6. 研究执行声明

- 实际读取了全部五个候选项目与 SuperAgent 原型/v2-dev 的本地源码/文档（路径见 01/02），关键模块追踪了真实调用链（Engine→Parts→Ports→Effects→Executor→DSH 服务；Host→profile→webserver；Loader→entry→fiber）。
- 未修改任何原项目源码；未开始产品实施；解压/读取均在工作区与只读访问内完成。
- 所有"已实现/规格定义/规划中"的区分均以现存源码为准（Watchdog、Lease、CF/AME 无源码等关键事实已逐一定位证据）。
- 无法确认事项已在上表显式标记，未默认放行。