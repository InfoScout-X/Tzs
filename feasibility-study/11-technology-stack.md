# 11 · 技术栈、依赖与版本建议

## 1. 候选项目版本矩阵（源码核实）

| 项 | DSH 0.2.2-rc.5 | SuperAgent 原型 | SA2 v2-dev | SIG | CC mods |
|---|---|---|---|---|---|
| Node | ≥24.9.0 | ^22.19.0 \|\| ≥24.0.0 | 同原型系 | ≥22.18.0 | 18+（README 徽章，仅安装说明） |
| TypeScript | ^6.0.3 | 6.0.3 | 6.0.3 系 | 7.0.2 | —（types 声明随二进制） |
| 包管理 | pnpm@11.28.5 | pnpm@11.7.0 | — | pnpm@10.33.0 | — |
| Cordis | vendor 4.1.0（上游 4.0.0-rc.12 + V6 加固） | peer >=4.0.5-alpha.1 <5 | 同 | 无 | 无 |
| schemastery | vendor 3.18.0→发布 3.19 系 | 3.19.0 | — | 无 | 无 |
| zod | 4.6.6（root devDep） | 4.4.3 | — | protocol 用 zod（版本随 workspace） | 无 |
| SQLite | session-persistence-sqlite 包 | **node:sqlite 内置**（`SA/src/app/store.ts:2` DatabaseSync） | 同 | DO SQLite（云）/本地 store | — |
| UI | React ~18.3 | React 18.3.1 | 同 | steward 自有 Web | — |
| 桌面 | Electron ^44.7.0 + electron-builder ^26.17.0 | 寄生 DSH | 同 | 无 | 无 |
| 构建 | tsdown ^0.22.2 + tsc 项目引用 | tsdown 0.22.14 | 同 | esbuild 0.28.2（connector） | — |
| 测试 | vitest ^4.1.11（多 lane） | vitest 4.1.8 | 同 | vitest 4.1.12 | claude plugin test（改名为 `tzs plugin test`） |

## 2. 统一技术栈建议（新产品基线）

| 项 | 建议 | 理由 |
|---|---|---|
| Node | **24 LTS（≥24.9）** | DSH 硬门槛；node:sqlite 稳定；SIG/SA 代码向下兼容 24 无碍 |
| TypeScript | **6.0.x（锁 DSH 基线）** | DSH/SA 全量 6.0.3；SIG 的 7.0.2 代码摘取时按 6.0 语法降级校验（watchdog/protocol 无 7 专属特性，风险低） |
| 包管理 | **pnpm 11.28.5（corepack 锁定）** | 与 DSH workspace 协议（workspace:~）一致；SIG 摘取包脱离其 workspace 后独立声明 |
| Cordis | **vendor 4.1.0 基线（含 V6 加固）** | 不追上游 rc；自主维护修改日志（继承 vendor/README.md 模式） |
| SQLite | **node:sqlite（编排 Store）+ DSH session-persistence-sqlite/jsonl（会话）** | 零原生依赖；SA 已验证 |
| zod | **4.x 单版本（建议 4.6.6 对齐 DSH）** | SA 4.4.3 与 SIG protocol 的 zod schema 向 4.6 兼容迁移成本低；避免双版本 |
| UI | **React 18.3 + DSH client slot 契约** | 兼容 DSH 插件 UI；不追 19（DSH 基线 18） |
| 桌面 | **Electron 44.x + electron-builder 26.x** | 继承 DSH 打包/签名/更新资产 |
| 构建 | **tsdown + tsc 项目引用（host/client 双 tsconfig）** | 继承 DSH 构建拓扑（tsconfig.host/client） |
| 测试 | **vitest 4.x，多 lane（unit/contract/snapshot/e2e）** | 继承 DSH 质量门模式，裁剪 verify-* 到新产品需要的 ~15 个 |
| Lint | oxlint（DSH 基线） | 快、与 DSH 规则一致 |
| YAML | yaml ^2.9（Include 方言单副本） | vendor V2 已处理版本对齐 |

## 3. 关键依赖许可证状态

| 依赖 | 许可证 | 状态 |
|---|---|---|
| cordis 九包 / cosmokit / schemastery | MIT（上游 LICENSE 保留） | ✅ 已核实（vendor/README.md + 各目录 LICENSE） |
| DSH 全部 packages | MIT | ✅（根 LICENSE + verify-dsh-package-licenses 脚本） |
| SuperAgent | MIT | ✅（package.json） |
| SIG 根/connector/protocol | MIT | ✅ |
| SIG 依赖：@earendil-works/pi-ai、pi-coding-agent、pi-durable、agents | — | ⚠️ **待确认**（本地无 LICENSE 全文；connector 将 pi 系列打包进 dist，分发前必须核实；steward 的 agents/pi-durable 若不摘代码则不影响） |
| CC 插件层（mods / types / examples / scripts） | 直接复用 + 标识改写 | 工程资产成熟度高（hook 骨架、seating、DLP、契约测试、类型生成器）；改写表见 15，CI 门禁 `scripts/check-tzs-identity` |
| Electron / electron-builder / React / zod / vitest / tsdown / yaml / ws / undici / proper-lockfile | MIT / Apache-2.0 / BSD 系 | ✅ 常规宽松许可（分发时随 THIRD_PARTY_NOTICES 生成，继承 DSH gen-third-party-notices 模式） |
| node:sqlite | Node 内置（SQLite public domain） | ✅ |

## 4. 版本治理规则

1. **契约基线锁定**：DSH 服务契约以 0.2.2-rc.5 快照为准（07）；升级是显式决策 + 一致性套件全绿。
2. **vendor 更新流程**：继承 vendor/README.md 的"上游 commit + 修改日志 + 不重编号"纪律。
3. **单版本策略**：zod/yaml/React 全仓库单副本（pnpm overrides）；DSH 已有 ERR_REQUIRE_ESM_RACE_CONDITION 教训（vendor V10）。
4. **engines 声明**：Tzs 自有插件 `engines.tzs` + 兼容层读 `engines.dsh`；两者预检独立。
5. **Node 24.9 门槛的 Windows 注意**：node:sqlite 在 24 系稳定，但 Electron 44 内嵌 Node 版本需与 Host 要求核对（ELECTRON_RUN_AS_NODE 跑的是 Electron 的 Node）——**发布前验证 Electron 44 内嵌 Node ≥24.9**，否则 Host 改用独立 Node 运行时（DSH primary-runtime 机制本就支持，`prepare:primary-runtime`）。