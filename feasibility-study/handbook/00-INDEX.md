# Tzs 项目工程化开发实施与技术指导手册 · 总目录与执行总控

> **手册位置**：`Tzs/feasibility-study/handbook/`（8 卷体系，合法处于 `tools/identity/gate.mjs` 与 `check:reuse` 豁免作用域内）
> **最高执行依据**：
> 1. 主施工规格：[TZS-SPEC-19 v1.4](../19-dsh-ecosystem-integration-and-ponytail-spec.md)（SHA-256: `F626F4C777F85FCD7BB178F00C776928F6B7F13A0E7ECBEFE30A116D5EEDD6D4`）
> 2. 上位全量规格：[00-specification-v3.md](../00-specification-v3.md)（v3.0）及 [00-specification.md](../00-specification.md)（v2.0）
> 3. 当前已核验进度：`S1–S12`（v3.0 底座）及 `S13–S16`（19 号规格基线）已通过，见 [tzs-spec-19-slices.txt](../../docs/acceptance/tzs-spec-19-slices.txt) 与 [tzs-spec-19-s16-review-v1.4.txt](../../docs/acceptance/tzs-spec-19-s16-review-v1.4.txt)。
> 4. **当前第一开放施工起点**：**`S17.1`（版本化 profile 操作日志与恢复入口）**。严格沿 `S13 → S14 → S15 → S16 → S17 → S18 → S19 → S20 → S21 → S22` 串行推进，严禁跳步或擅改原规格要求。

---

## 1. 全套手册卷宗导航（8 卷）

| 卷号 | 文件 | 核心定位 | 主要读者与使用时机 |
|---|---|---|---|
| **总控** | [00-INDEX.md](./00-INDEX.md) | 总目录、20 项交付映射、统一编号体系、AI Agent 开工 SOP | 任何新接手的 AI Coding Agent 必读第一份文件 |
| **卷一** | [01-PROJECT-AND-SPEC-BASELINE.md](./01-PROJECT-AND-SPEC-BASELINE.md) | 现有项目深度调查（目录/技术栈/模块/数据流/债务）、原规格全量映射、差距分析与 7 项独立规格评审建议 | 施工前摸清“已有何物、缺何物、红门禁在哪、哪些不可重写” |
| **卷二** | [02-UPSTREAM-SOURCE-RESEARCH.md](./02-UPSTREAM-SOURCE-RESEARCH.md) | 14 个上游参考源码目录逐一深研（架构/关键类函数/复用 7 项结论/AGPL-3.0 与版权红线） | 需要参考/移植上游实现或写 F1–F6 复用证据时查阅 |
| **卷三** | [03-ARCHITECTURE-AND-CODE-ORG.md](./03-ARCHITECTURE-AND-CODE-ORG.md) | 总体技术架构落地、8 大技术选型依据、工程目录与核心代码骨架（D1/Settings/CF+AME/Mod Bridge/Reuse Gate/tzs-base） | 编码前核对接口签名、生命周期、依赖方向与状态权威 |
| **卷四** | [04-SLICES-S13-TO-S17.md](./04-SLICES-S13-TO-S17.md) | `S13–S16` 基线复测与回归手册 + **`S17.1–S17.5` 完整可执行实施步骤** | 执行 `S17` 或回归 `S13–S16` 时逐行照做 |
| **卷五** | [05-SLICES-S18-TO-S19.md](./05-SLICES-S18-TO-S19.md) | **`S18.1–S18.6` 运行设置与真实上下文 + `S19.1–S19.3` ponytail 与台账**完整可执行步骤 | 执行 `S18` / `S19` 时逐行照做 |
| **卷六** | [06-SLICES-S20-TO-S22.md](./06-SLICES-S20-TO-S22.md) | 前置红门禁清障指南（`PRE-01`–`PRE-05`）+ **`S20.1–S22.3` 治理/内置 Bundle/发布与实机**完整步骤 | 执行 `S20` / `S21` / `S22` 发布时逐行照做 |
| **卷七** | [07-RISKS-QA-OPS-AND-QUALITY.md](./07-RISKS-QA-OPS-AND-QUALITY.md) | `SYS-01..SYS-18` 跨领域问题预判攻坚、`TSG-01..TSG-12` 排查手册、系统集成/全面测试/回归/升级恢复/质量控制/最终验收 | 遇到异常报错、跨模块集成、升级回退或最终签收时必查 |

---

## 2. 20 项最终交付内容 → 手册章节全映射表

| # | 要求交付项 | 对应所在卷与章节 |
|---|---|---|
| 1 | 项目现状与基础分析 | [卷一 §1](./01-PROJECT-AND-SPEC-BASELINE.md#1-现有项目全面调查) |
| 2 | 参考源码研究与复用方案 | [卷二 §1–§15](./02-UPSTREAM-SOURCE-RESEARCH.md) |
| 3 | 原规格说明书需求映射 | [卷一 §2](./01-PROJECT-AND-SPEC-BASELINE.md#2-原规格说明书完整映射) |
| 4 | 现有项目与目标状态差距分析 | [卷一 §3–§4](./01-PROJECT-AND-SPEC-BASELINE.md#3-现有实现与目标状态差距分析) |
| 5 | 总体技术架构落地方案 | [卷三 §1](./03-ARCHITECTURE-AND-CODE-ORG.md#1-总体技术架构落地) |
| 6 | 技术选型及决策依据 | [卷三 §2](./03-ARCHITECTURE-AND-CODE-ORG.md#2-关键技术选型与-8-维度决策依据) |
| 7 | 工程目录与代码组织方案 | [卷三 §3](./03-ARCHITECTURE-AND-CODE-ORG.md#3-工程目录与代码组织方案) |
| 8 | 模块级详细实现方案 | [卷三 §4](./03-ARCHITECTURE-AND-CODE-ORG.md#4-s17s22-关键模块详细实现方案与代码骨架) |
| 9 | 大切片与小切片完整拆解 | [总控 §3](./00-INDEX.md#3-统一编号体系与切片依赖总图) & 卷四–卷六 |
| 10 | 每个小切片的具体实施步骤 | [卷四](./04-SLICES-S13-TO-S17.md)、[卷五](./05-SLICES-S18-TO-S19.md)、[卷六](./06-SLICES-S20-TO-S22.md) 各小切片第 3 节 |
| 11 | 每个小切片的技术难点与解决方案 | 卷四、卷五、卷六 各小切片第 4 节 |
| 12 | 每个小切片的测试与验收标准 | 卷四、卷五、卷六 各小切片第 5–6 节 |
| 13 | 全项目潜在问题与风险清单 | [卷七 §1](./07-RISKS-QA-OPS-AND-QUALITY.md#1-系统性问题预判与跨领域技术攻坚清单sys-01sys-18) |
| 14 | 疑难问题排查手册 | [卷七 §2](./07-RISKS-QA-OPS-AND-QUALITY.md#2-疑难问题排查手册tsg-01tsg-12) |
| 15 | 系统集成方案 | [卷七 §3](./07-RISKS-QA-OPS-AND-QUALITY.md#3-系统集成方案) |
| 16 | 全面测试方案 | [卷七 §4](./07-RISKS-QA-OPS-AND-QUALITY.md#4-全面测试方案) |
| 17 | 回归测试方案 | [卷七 §5](./07-RISKS-QA-OPS-AND-QUALITY.md#5-回归测试方案) |
| 18 | 部署、升级、迁移及恢复方案 | [卷七 §6](./07-RISKS-QA-OPS-AND-QUALITY.md#6-部署升级迁移与恢复方案) |
| 19 | 开发过程质量控制机制 | [卷七 §7](./07-RISKS-QA-OPS-AND-QUALITY.md#7-开发过程质量控制机制) |
| 20 | 最终项目验收流程 | [卷七 §8](./07-RISKS-QA-OPS-AND-QUALITY.md#8-最终项目验收流程与交付签收单) |

---

## 3. 统一编号体系与切片依赖总图

### 3.1 统一编号字典
- **产品目标**：`G1`（生态完整）、`G2`（一切皆插件）、`G3`（优先复用）、`G4`（上下文真实生效）、`G5`（写码规范内建）、`G6`（独立无 DSH/盘符绑定）。
- **纳入范围**：`N1`–`N10`（见 `TZS-SPEC-19 §2.1`）。
- **业务铁律**：`R1`–`R15`（见 `TZS-SPEC-19 §7`）。
- **代码交付**：`D1`–`D15`；**测试交付**：`T1`–`T12`；**文档交付**：`DOC1`–`DOC4`。
- **功能验收**：`M1`–`M10`；**黄金样例**：`A`–`J` 及专项用例 `D-1..D-3`、`F-1..F-4`、`G-1..G-2`、`H-1..H-2`。
- **异常与并发**：`E1`–`E15`、`C1`–`C10`、`X1`–`X12`。
- **本手册扩展编号**：
  - `PRE-01`–`PRE-05`：当前全仓实测标红的 5 项前置技术债务与门禁失败。
  - `SPEC-GAP-01`–`SPEC-GAP-07`：原规格未覆盖或存在冲突的独立评审建议项（**非原规格条文**）。
  - `SYS-01`–`SYS-18`：覆盖 18 个检查维度的系统性工程风险与跨领域技术攻坚。
  - `TSG-01`–`TSG-12`：高频故障现象与根因排查卡。

### 3.2 大切片与 34 个小切片顺序依赖图

```text
[已验收基线]
  S13 (S13.1 → S13.2) 槽位契约与 ConfigForms
   └─▶ S14 (S14.1 → S14.2) 客户端引导图与 3KB combo
        └─▶ S15 (S15.1 → S15.2) 宿主 Typert RPC 与 Direct Chat 读写
             └─▶ S16 (S16.1 → S16.2 → S16.3 → S16.4 → S16.5 → S16.6) 真实桌面联调 [2026-12-01 PASS]
                  │
[当前开放施工链]     ▼
                  S17 (S17.1 → S17.2 → S17.3 → S17.4 → S17.5) 安装、卸载、事务日志与三路由
                   └─▶ S18 (S18.1 → S18.2 → S18.3 → S18.4 → S18.5 → S18.6) 运行设置、CF/AME 与真压缩
                        └─▶ S19 (S19.1 → S19.2 → S19.3) ponytail 两档、Hook 桥接与 shortcut 台账
                             └─▶ S20 (S20.1 → S20.2 → S20.3) check:reuse 门禁 + 独立性清理 + PRE 清障
                                  └─▶ S21 (S21.1 → S21.2) tzs-base 内置 Bundle 与默认 Profile
                                       └─▶ S22 (S22.1 → S22.2 → S22.3) 双平台 13 门禁 + 0.2.0 安装器 + 干净机实测
```

---

## 4. AI Coding Agent 开工标准 SOP（必读）

> **适用对象**：未参与前期规划、直接接手执行开发的 AI Coding Agent。

### 4.1 开工前强制动作（每次开启新会话必做）
1. **核对当前工作目录**：所有命令从 `d:\MyProject\Test.Project\personal-agent\Tzs` 执行。
2. **确认当前环境基线**：
   - Node `>= 24.9.0`（本机实测 `v24.22.3`）；
   - Windows 16 GiB RAM 下构建必须使用 `--serial`，测试必须使用 `--pool=threads --maxWorkers=2`（或单文件验证 `--maxWorkers 1`），Vite 必须设 `RAYON_NUM_THREADS=1`、`TOKIO_WORKER_THREADS=1`；
   - `pnpm` 版本差异注意：本机全局为 `12.14.0`，仓库 `packageManager` 锁为 `pnpm@11.28.5`。日常开发可使用当前环境，但 **S22.1 发布复现必须用 `11.28.5` 对齐验证**。
3. **强制遵守 R15（本机 DSH 目录只读铁律）**：
   - `D:\DeepSeek_Harness` 与 `D:\DeepSeek_Harness_tools` **禁止任何移动、重命名、删除、覆盖或原地写入**。
   - **Windows 复制插件工件唯一合法方式**（S16.6 实测教训）：
     - ❌ **禁止** `Copy-Item -Recurse`（会展开 pnpm junction 导致 `node_modules\.pnpm\node_modules` 链接丢失，加载报错 `Cannot find package 'typebox'`）。
     - ✅ **必须**使用 `robocopy <源目录> <隔离副本目录> /E /SJ`（注意：`robocopy` 成功完成常见退出码为 `1` 或 `0..7`，`>=8` 才是失败），随后运行重指脚本把副本内指向源前缀的 ReparsePoint/junction 全部改指向副本内部（见 [卷四 S16 归档操作规范](./04-SLICES-S13-TO-S17.md#s161-固定工件并复现真实桌面断点)），并在证据行同时记录来源路径、副本路径及开工前后顶层清单/mtime。
   - 测试完成后必须清理 `.tmp-qa/` 中的临时副本，否则 `node tools/identity/gate.mjs .` 会扫描 `.tmp-qa/` 导致上千条误报（见 `PRE-04`）。

### 4.2 单切片执行闭环（严格 6 步）
1. **读（Read）**：在卷四–卷六定位当前小切片，读完第 1–2 节的所有“开发前调查”源码文件与原规格对应条款。
2. **定契约（Test-First）**：先按第 5 节写好测试文件与黄金样例夹具（或扩充既有 `.spec.ts`），确认未修改生产代码前测试能准确复现缺失行为（红灯）。
3. **写代码（Implement）**：严格按第 3 节的 10 要素步骤实施；**凡新建 ≥20 行的 `.ts`/`.tsx` 源文件，必须在文件首块注释写明 `复用形态: F<n> | 来源: ...`（或 F6 四问全否）**，为 `S20` 复用门禁做好准备（避免后期大规模补写）。
4. **局部验证（Verify）**：运行本切片第 5 节的全部单测、边界、异常与回归命令；检查无编译报错、无新增 lint error、无异常日志与敏感凭据泄露。
5. **归档证据（Evidence）**：在 `docs/acceptance/` 下按以下最小字段模板追加记录：
   ```text
   切片/用例: <Sxx.x / T? / Case>
   规格依据: TZS-SPEC-19 v1.4 §x.x (SHA: F626F4C7...)
   源码/工件快照: <核心文件或工件 SHA-256>
   原失败与根因: <命令 + 退出码 + 源码定位>
   变更摘要: <改动文件路径>
   验证命令与结果: <完整命令 + 退出码 + 通过/跳过数 + 关键断言值>
   Trace / 健康 / 脱敏: <traceId + /health 字段 + 脱敏验证结论>
   下一可执行切片: <Sxx.y>
   ```
6. **门禁守恒**：未满足第 6 节“小切片交付标准”的**任何一条**，绝对禁止进入下一小切片。
