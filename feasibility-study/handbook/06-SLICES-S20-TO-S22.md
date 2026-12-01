# 卷六 · 大切片与小切片可执行手册（S20 治理 + S21 内置 Bundle + S22 发布与实机）

> 所属手册：[总目录](./00-INDEX.md) · 前置切片：[卷五 S18–S19](./05-SLICES-S18-TO-S19.md) · 主规格：[TZS-SPEC-19 v1.4](../19-dsh-ecosystem-integration-and-ponytail-spec.md)

---

## 前置红门禁清障指南（`PRE-01`–`PRE-05` 精确收口落点）

> **纪律**：不破坏 `S13 → S22` 开发顺序。以下 5 项在调查中实测标红的门禁问题，按规格职责分别挂靠在 **`S20.3`**（独立性/依赖清理）与 **`S22.1`**（全量 13 门禁冻结收口）解决，严禁通过删除测试或屏蔽 lint 规则绕过。

| 编号 | 红灯根因（实测） | 收口落点 | 具体根治动作 |
|---|---|---|---|
| `PRE-01` | `packages/document/office-kit`（§2.2 已排除）依赖 MPL-2.0 `@tzs/libreoffice-kit`，导致 `verify:third-party-notices` 与 `pnpm test` 失败 | `S20.3` / `S22.1` | 经规格评审确认移除已排除的 `packages/document/office-kit` 出 workspace 打包/依赖树（或移除该非宽松运行时依赖），并运行 `pnpm run gen:third-party-notices` 重生成 `THIRD_PARTY_NOTICES.md` |
| `PRE-02` | `packages/typert/generator/tests/fixtures/type-model/tsconfig.base.json:9-10` 含 `"noEmit": true` 与 TS6 废弃 `"baseUrl": "."`，被 `packages/{write,client,host}/tsconfig.json` 继承致 `lint` 报 4 errors（3 条 `Option 'baseUrl' has been removed` + 1 条 `client/tsconfig.json:9` 引用 `host` 禁止 `noEmit`） | `S22.1` | 移除 `tsconfig.base.json` 的 `baseUrl`（同步调整 `paths` 为相对路径）并在 `packages/host/tsconfig.json` 单独覆盖 `"noEmit": false`；按真实告警逐条清理 199 条过期 `oxlint-disable` 注释降至 0 error |
| `PRE-03` | `typecheck` / `build` 报 13 条 TS 错误（5 个过期测试文件：`s10-direct-chat-fullstack` 3 条、`continuation` 1 条、`remote-access` 6 条、`session-cold` 2 条、`session-skills` 1 条） | `S22.1` | 修复 `s10-direct-chat-fullstack.spec.ts`（3 条：`new Uint8Array(buf)` + 条件属性）、`continuation.host.spec.ts`（1 条：对齐共享类型出口）、`remote-access.host.spec.ts`（6 条）与 `session-cold.host.spec.ts`（2 条：更新过期的 mock 形状至当前 DTO）、`session-skills.host.spec.ts`（1 条：改为 `@tzs/tool-skill` / `@tzs/skill-filesystem`） |
| `PRE-04` | `check:identity` 2,604 处命中 + 漏检项（`client-locale` 8 语种 `brand.localBuild` 含 `zh.ts:34`、`DSH_CLIENT_*` 构建注入端 + 7 消费文件 + 10 份 README 联动、`llm-runtime.ts:227` 硬编码路径） | `S20.3` | 见下节 `S20.3` 逐项清零与联动改造 |
| `PRE-05` | `documentpreview` missing `client.rolldown-runtime.js`、`dynamicCordisRunner` 404、`pnpm 12.14.0` 偏差 | `S21.2` / `S22.1` | `S21` 打包清查 `rolldown-runtime` external/combo 注入；`S22.1` 切回 `pnpm@11.28.5` 跑终验 |

---

## Part A · S20 复用优先和独立性（`S20.1`–`S20.3`）

---

### 小切片 S20.1：增量文件盘点与来源解析

#### 1. 基本信息
- **所属阶段 / 大切片**：施工阶段三 / `S20 复用优先和独立性`
- **编号与名称**：`S20.1` `check:reuse` 增量文件盘点与来源行解析器
- **开发目标**：创建 `D14 scripts/check-reuse-evidence.ts` 的文件发现层与证据语法/来源行真实性解析器，解决无 `.git` 目录时的增量盘点问题，完成 `T9` 基础用例（`§7 R7`, `附录 E`）。
- **解决的问题**：当前工作区无 `.git` 目录，`git diff --diff-filter=A` 会直接报错退出；需要同时支持有 Git 环境与无 Git 环境（`--since <ISO>` / mtime 窗口 / `--files`）稳定识别新增 `.ts`/`.tsx` 文件并校验来源行可解引用。
- **前置依赖**：`S19.3` 全部交付标准通过。
- **涉及模块**：`scripts/check-reuse-evidence.ts`、`scripts/check-reuse-evidence.spec.ts`（`T9`）、`scripts/run-gates.ts`。

#### 2. 开发前调查
1. 阅读 `TZS-SPEC-19 §7 R7 & 附录 E`：核对排除清单（`feasibility-study/**`、`tools/**`、`docs/**`、`**/tests/**`、`**/*.spec.ts(x)`、`lib/**`、`*.d.ts`、非空行 `< 20` 行）和证据语法。
2. 阅读 `scripts/run-gates.ts` 与 `tools/identity/gate.mjs`：了解门禁 CLI 约定、退出码及路径规范化习惯。

#### 3. 具体实施步骤
- **Step 1：实现增量文件盘点器**
  1. 新建 `scripts/check-reuse-evidence.ts`（文件头注明 `// 复用形态: F2 | 来源: tools/identity/gate.mjs:120`）。
  2. 支持三模式文件选择：`--files <path...>`（显式指定，测试及手动精准校验首选） → 有 `.git` 时自动跑 `git diff --cached --name-only --diff-filter=A` 合并 `git ls-files --others --exclude-standard` → 无 `.git` 时读取 `--since <ISO-UTC>`（或默认读取最近增量清单/mtime 窗口）扫描 `.ts`/`.tsx`。
  3. 严格应用附录 E.2 排除规则，并按“剥离空行与纯注释行或物理行数 `< 20`”规则（与 CRLF/LF 无关）过滤纯再导出小文件。
- **Step 2：实现首个非空注释块解析与来源真实性校验**
  1. 提取文件顶部首个非空注释块（跳过 shebang `#!/...`、允许单行 `//` 连续块或 `/* ... */` 块注释）；
  2. 解析三类合法声明：
     - `复用形态: F([1-5]) \| 来源: ([^:\s]+):([^:\s]+):(\d+)(?:-(\d+))?`
     - `复用形态: F6 \| 四问全否：...`（验证同块内含 `Q1`、`Q2`、`Q3`、`Q4` 四条非空说明）
     - `// reuse-exempt:\s*(.+)`（理由 trim 后长度 `>= 10`）
  3. 对 `F1/F2/F4/F5`：把 `<pkgPath>:<relFile>` 拼接并解析（支持本仓包路径以及配置允许的外部参考根目录），验证文件真实存在且物理总行数 `>= startLine`（以及 `endLine <= totalLines`）；来源不存在或行号越界立即标红并打印精确修复提示。

#### 4. 技术难点与解决方案
- **难点 1（Windows CRLF vs LF 与 BOM 导致首块注释提取或行号偏移）**：
  - *解决方案*：读文件后先剥除 UTF-8 BOM `\uFEFF`，统一用 `.split(/\r?\n/u)` 计行。

#### 5. 测试与验证
- **测试文件**：`scripts/check-reuse-evidence.spec.ts`（`T9` 增量与解析部分）
- **必测用例**：有 Git 模拟与无 Git（`--since` / mtime 夹具）；`< 20` 行自动跳过；CRLF 与 LF 一致；来源文件不存在→exit 1；来源行号越界→exit 1；合法 `F2` / `F4` / `F6` / `reuse-exempt` 均→exit 0。
- **执行命令**：`pnpm exec vitest run scripts/check-reuse-evidence.spec.ts --maxWorkers 1`

#### 6. 小切片交付标准
- `D14` 文件盘点与来源行解析落地；
- `T9` 盘点与来源行部分全绿。

---

### 小切片 S20.2：F1–F6、Q2 边界与 CI 门禁

#### 1. 基本信息
- **所属阶段 / 大切片**：施工阶段三 / `S20 复用优先和独立性`
- **编号与名称**：`S20.2` F1–F6 形态、Q2 逆流检查、CI 第 13 步与 `TZS.md` 规范
- **开发目标**：在 `D14` 补全 F3 白名单限制、Q2 四条逆流规则校验与 F6 四问完整性检查；在 `package.json` 注册 `check:reuse`；将 `pnpm run check:reuse` 接入 `.github/workflows/ci.yml` 第 13 步；创建根目录 `TZS.md` 规范文件；完成 `T9` 与 `M7` 验收。
- **解决的问题**：`.oxlintrc.json` 没有任何 import 依赖方向限制（附录 E.1b），必须通过 `check:reuse` 堵住反向耦合，并把复用规范写入仓库入口文档。
- **前置依赖**：`S20.1` 全部交付标准通过。
- **涉及模块**：`scripts/check-reuse-evidence.ts`、`scripts/check-reuse-evidence.spec.ts`、`package.json`、`.github/workflows/ci.yml`、`TZS.md`。

#### 2. 开发前调查
1. 阅读 `.github/workflows/ci.yml:33-44` 与 `package.json:10-25`：核对 12 步门禁精确顺序与命名。
2. 阅读 `TZS-SPEC-19 附录 E.1b & E.3`：核对 4 条逆流规则与 `check:identity` 协同关系。

#### 3. 具体实施步骤
- **Step 1：在 `check-reuse-evidence.ts` 实现 F3 白名单与 Q2 四条逆流拦截**
  1. **F3 白名单检查**：若形态为 `F3`，校验当前文件路径必须匹配 `packages/platform/compat/**` 或 `packages/client/web/src/compat-aliases.ts`；否则失败输出 `"别名不是移植，见 §7 R7 假复用第 3 条"`；
  2. **Q2 逆流检查（仅针对声明的 `F2` 来源路径，不做全仓 AST import 打包器）**：
     - 规则 1：当前在 `packages/util/**` ↛ 来源在 `packages/{agent,orchestration,client,host,session}/**`；
     - 规则 2：当前在 `packages/{agent,orchestration,client,host,session}/**` ↛ 来源在 `apps/**`；
     - 规则 3：当前在 `packages/**` ↛ 来源在 `apps/**`；
     - 规则 4：当前在 `packages/platform/**` ↛ 来源在 `packages/agent/**`；
     - 命中任一逆流直接失败并输出 `"F2 形态非法：<from> → <to> 为逆流复用，改用 F4/F5 或调整分层"`。
  3. 汇总输出 `reuse-exempt` 清单供审查，不隐藏豁免条目。
- **Step 2：接入 `package.json`、CI 第 13 步与创建 `TZS.md`**
  1. 在 `package.json` `"scripts"` 增加 `"check:reuse": "tsx scripts/check-reuse-evidence.ts"`；
  2. 在 `.github/workflows/ci.yml` 第 44 行 `pnpm run check:identity` 之后追加 `- run: pnpm run check:reuse`（严格排在 `check:identity` 之后）；
  3. 在根目录 `Tzs/TZS.md` 写入“复用优先”与“单切片施工/R15 只读”工程规范段落，供所有进入仓库的 Agent 第一时间阅读。

#### 4. 技术难点与解决方案
- **难点 1（`S17–S19` 新增的源文件若当时未写规范头，开启门禁后会大片报错）**：
  - *解决方案*：按照本手册 `00-INDEX` §4.2 第 3 条，在编写 `S17–S19` 每个新文件时已强制提前写好 `复用形态: ...` 首行注释；在 `S20.2` 启用门禁后先跑全量扫描，一次性核实零遗漏。

#### 5. 测试与验证
- **测试文件**：`scripts/check-reuse-evidence.spec.ts`（`T9`, `M7`）
- **必测用例**：
  1. 缺证据行 ≥20 行新文件 → `FAIL` 且错误文本同时含 `F1–F6` 与 `Q1–Q4`；
  2. 在非 compat 路径写 `F3` → `FAIL`；
  3. 4 条逆流每条各 1 例（`util→agent`、`agent→apps`、`packages→apps`、`platform→agent`）→ 全部 `FAIL`；
  4. `F6` 缺 Q3 理由 → `FAIL`；`reuse-exempt` 不足 10 字符 → `FAIL`；
  5. 补齐合法证据后重跑 → `PASS`（`M7` 完整红→绿记录）。
- **执行命令**：
  ```powershell
  pnpm exec vitest run scripts/check-reuse-evidence.spec.ts --maxWorkers 1
  pnpm run check:reuse
  ```

#### 6. 小切片交付标准
- `T9` 与 `M7` 全绿，红→绿对比归档；
- `package.json`、`ci.yml`（13 步）与 `TZS.md` 就位；
- `pnpm run check:reuse` 退出码 `0`。

---

### 小切片 S20.3：清理独立性和打包工具发现

#### 1. 基本信息
- **所属阶段 / 大切片**：施工阶段三 / `S20 复用优先和独立性`
- **编号与名称**：`S20.3` 独立性彻底清理、R12/R15 收敛与 `check:identity` 归零
- **开发目标**：清除所有非白名单 DSH/CC 命名与硬编码盘符残留；将 `apps/desktop-host/src/llm-runtime.ts:227` 对 `D:\DeepSeek_Harness_tools` 的默认兜底扫描收敛为显式配置（R15）；将 `scripts/package-win-exe.ts` 改为遵循 R12 的 `TZS_ELECTRON_PATH`/`TZS_MAKENSIS_PATH` 且移除 `D:\PATH\` 硬编码；同步收口 `PRE-01`（`office-kit` MPL-2.0）与 `PRE-04`，达成 `M8` 零命中。
- **解决的问题**：当前 `check:identity` 实测命中 2,604 处（含未清理的 `.tmp-qa`、根目录 9 个临时 `_slot*.mjs`、48 个 `scripts/.probe*`、18 个 `*.dsh-bak*` 与 `client/web/src/index.ts:358,375`），同时存在门禁漏检的 `client-locale` 8 语种 `brand.localBuild`（含 `zh.ts:34`）、`DSH_CLIENT_*` 构建期注入/多端消费联动链路、硬编码 `D:\` 盘符以及违反 R15 的源码兜底路径。
- **前置依赖**：`S20.2` 全部交付标准通过。
- **涉及模块**：`packages/client/locale/src/locales/*.ts`（8 语种）、`packages/client/web/src/index.ts`、`packages/client/tsdown.client.ts` 与 `DSH_CLIENT_*` 7 个消费文件（`SidebarRoot.tsx`、`CurrentVersionRow.tsx`、`ui-settings-account/src/client/{index,client-metadata}.ts`、`ui-brand-official/src/client/index.ts`、`AppFrame.tsx`、`packages/client/modules/src/index.ts`）及 5 组 README（10 文件）、`apps/desktop-host/src/llm-runtime.ts`、`scripts/package-win-exe.ts`、`scripts/bundle-desktop-host.ts`、根目录临时脚本、`packages/document/office-kit/`（经评审移除）。

#### 2. 开发前调查
1. 运行 `node tools/identity/gate.mjs .` 并导出完整命中列表，区分“临时工作区垃圾”与“产品源码违规”。
2. 全仓正则搜索 `D:\\|C:\\|DSH_CLIENT_|DeepSeek_Harness|dsh-`（排除 `feasibility-study/`、`tools/`、`compat/` 白名单与 `tests/`）：列出全部待清清单。
3. 阅读 `apps/desktop-host/src/llm-runtime.ts:218-250`（`importExistingPools`）与 `scripts/package-win-exe.ts:36-53`（`ensureLocalToolchain`）。
4. 核对 `scripts/package-win-exe.ts` 的全部调用方（`package.json`、`scripts/`、文档、测试），确认环境变量兼容性。

#### 3. 具体实施步骤
- **Step 1：清理临时垃圾与命中白名单外命名（`PRE-04`）**
  1. 清理根目录 **9 个**临时探针 `_slot*.mjs`（`_slot-ast-count.mjs`、`_slot-by-package.mjs`、`_slot-canonical.mjs`、`_slot-delta.mjs`、`_slot-factory.mjs`、`_slot-match.mjs`、`_slot-reconcile.mjs`、`_slot-variants.mjs`、`_slotmap-ast.mjs`，其中 6 个命中 identity 门禁）、`scripts/.probe*`（48 个临时探针）、源码树残留 18 个 `*.dsh-bak*` 备份文件以及 `.tmp-qa/` 遗留临时副本（**清理前确认不含真实用户数据，不动 `D:\DeepSeek_Harness*`**）；
  2. 修改 `packages/client/locale/src/locales/` 全部 **8 份语种文件**的 `'brand.localBuild'`（`zh.ts:34` `'DSH 本地构建'` → `'Tzs 本地构建'`、`en.ts:36` `'DSH Local Build'` → `'Tzs Local Build'`，以及 `de.ts:37`、`es.ts:37`、`fr.ts:37`、`ja.ts:37`、`pt.ts:37`、`ru.ts:37` 同步把 `DSH` 替换为 `Tzs`），并重编 `client-locale` 产物；
  3. 清理 `packages/client/web/src/index.ts:358,375` 的裸 `__DSH_BOOT__` 写入：主引导对象统一使用 `window.__TZS_BOOT__`，仅在 `packages/client/web/src/compat-aliases.ts` 保留兼容别名；
  4. **联动改造 `DSH_CLIENT_*` 构建期注入与多端消费链路（严禁只改单一消费端）**，并检查清理 `scripts/bundle-desktop-host.ts:152` 注释：
     - **构建期注入端**：`packages/client/tsdown.client.ts:97`（`CLIENT_BUILD_ENV_PREFIXES = ['TZS_CLIENT_', 'DSH_CLIENT_']`）负责在客户端打包期将变量内联写入产物；注入端已兼容 `TZS_CLIENT_`，改消费端或收缩旧前缀时必须同步检查注入端与外部构建传参；
     - **6 个客户端消费文件**：`packages/client/ui-sidebar/src/client/SidebarRoot.tsx:43,45,48`（`VERSION`/`COMMIT_HASH`/`GIT_DIRTY`）、`packages/client/ui-settings-general/src/client/CurrentVersionRow.tsx:11`、`packages/client/ui-settings-account/src/client/index.ts:65,193`、`packages/client/ui-settings-account/src/client/client-metadata.ts:17`（含错误提示文本）、`packages/client/ui-brand-official/src/client/index.ts:21`（`BUILD_PROFILE`）、`packages/client/ui-layout/src/client/AppFrame.tsx:261`（`TITLE`）；
     - **1 个 Node 侧消费文件 + 单测**：`packages/client/modules/src/index.ts:698`（`DSH_CLIENT_COMMIT_HASH`）及单测 `packages/client/modules/tests/node-half.client.spec.ts:369`；
     - **5 组中英文 README（10 个文件）**：`packages/client/product-analytics/README(.zh).md`、`packages/client/ui-brand-official/README(.zh).md`、`packages/client/ui-settings-general/README(.zh).md`、`packages/client/ui-sidebar/README(.zh).md`、`packages/host/product-telemetry-otel/README(.zh).md`；
     - **推荐执行顺序**：① 先确认 `tsdown.client.ts:97` 与发布构建脚本同时传入 `TZS_CLIENT_*`；② 将上述 7 个消费文件统一改为优先读取 `TZS_CLIENT_*`（按需短周期回退 `DSH_CLIENT_*` 或一次性切换），同步更新 `client-metadata.ts:17` 报错文案与 `node-half.client.spec.ts:369`；③ 同步更新上述 10 份 README；④ 确认无任何外部构建调用方依赖 `DSH_CLIENT_*` 后，再从 `tsdown.client.ts:97` 收敛 `CLIENT_BUILD_ENV_PREFIXES`。
- **Step 2：收敛 `llm-runtime.ts` 的 R15 违规兜底扫描（`R-F`）**
  1. 修改 `apps/desktop-host/src/llm-runtime.ts:218-235`（`importExistingPools`）：
     - 从 `candidateBases` 中**彻底删除 `'D:\\DeepSeek_Harness_tools'` 硬编码字符串**和 `~/.dsh` 默认探测（按需仅读取显式配置参数或环境变量 `TZS_IMPORT_POOLS_DIRS`）；
     - 默认不主动扫描第三方目录；当用户显式传入或配置该环境变量时，仅以只读方式扫描账号 JSON（**严格不写、不移、不删来源文件**）。
- **Step 3：改造 `scripts/package-win-exe.ts` 遵循 R12（`SPEC-GAP-04`）**
  1. 移除 `'D:\\PATH\\electron'` 与 `'D:\\PATH\\NSIS\\makensis.exe'` 硬编码默认值；
  2. 按优先顺序读取：`TZS_ELECTRON_PATH` → 回读旧兼容 `TZS_ELECTRON_DIST` → 默认 `undefined`；`TZS_MAKENSIS_PATH` → 回读旧兼容 `TZS_MAKENSIS` → 默认 `undefined`；
  3. 当环境变量均未设置或目录中缺 `electron.exe` / `makensis.exe` 时，`ensureLocalToolchain()` 抛出清晰可操作的中文/英文配置指导错误。
- **Step 4：清理已排除的 `office-kit` MPL-2.0 依赖（`PRE-01` / `SPEC-GAP-03`）**
  1. 按 §2.2 排除清单与评审决议，移出 `packages/document/office-kit` 对 MPL-2.0 `@tzs/libreoffice-kit` 的默认 workspace 依赖链，运行 `pnpm run gen:third-party-notices` 并确认 `pnpm run verify:third-party-notices` 退出 `0`。

#### 4. 技术难点与解决方案
- **难点 1（移除 `packages/client/web/src/index.ts` 的 `__DSH_BOOT__` 影响外部插件）**：外部老 DSH 插件 client.js 可能直接读取 `window.__DSH_BOOT__` 或 `window.__ModuleLoader__`。
  - *解决方案*：主入口 `web/src/index.ts` 只写 `window.__TZS_BOOT__`；在白名单文件 `packages/client/web/src/compat-aliases.ts` 建立单向别名只读引用（`__DSH_BOOT__` 代理到 `__TZS_BOOT__`），并通过 `T7`/S16 回归用例验证外部插件仍正常运行。

#### 5. 测试与验证
- **执行命令**：
  ```powershell
  pnpm run check:identity
  pnpm run verify:third-party-notices
  ```
  并用搜索验证：
  - `packages/`、`apps/`、`scripts/`（排除 `tests/` 与白名单）中 **`D:\` / `C:\` 绝对路径命中数 === 0**；
  - `packages/`、`apps/`、`scripts/`（排除测试 fixture 与白名单）中 **`DeepSeek_Harness` 命中数 === 0**；
  - 无任何环境变量条件下调 `ensureLocalToolchain()` 精确抛出缺失 `TZS_ELECTRON_PATH` / `TZS_MAKENSIS_PATH` 提示，传入临时环境变量后正常识别；
  - `importExistingPools` 在传入只读隔离目录前后的顶层目录清单与 mtime 完全一致；
  - 复跑 `pnpm exec vitest run apps/desktop-host/tests/s16-shared-llm-catalog.host.spec.ts --maxWorkers 1`。

#### 6. 小切片交付标准
- `pnpm run check:identity` 退出 `0`（**0 命中**）；
- `pnpm run verify:third-party-notices` 退出 `0`；
- `M8` 独立性全部指标通过并归档；
- 具备进入 `S21.1` 的条件。

---

## Part B · S21 内置 Bundle 与默认 Profile（`S21.1`–`S21.2`）

---

### 小切片 S21.1：组装 `tzs-base` 清单

#### 1. 基本信息
- **所属阶段 / 大切片**：施工阶段三 / `S21 内置 bundle 与默认 profile`
- **编号与名称**：`S21.1` 组装 `tzs-base` 内置 bundle 清单与 `cordis.patch.yml`
- **开发目标**：按 `TZS-SPEC-19 §5.1–5.5 & R1` 构建内置 `tzs-base` bundle（包含 `package.json`、`tzs.bundle.patch`、`cordis.patch.yml`、桌面核心 Host/Client 入口、7 个既有治理 `mods` 与 `mods/tzs-ponytail`），同时保持 `profiles/cordis.yml` 仅含 `@tzs/echo` 的最小独立启动态，实现“移除/禁用 `tzs-base` 只剩 `echo`，加回恢复完整桌面”（`M2`, `G2`）。
- **解决的问题**：目前内置桌面能力硬编码散落在 `desktop-host` 与 `workbench.ts` 中，未以统一 bundle 契约表达（`G2` “一切皆插件”尚未闭环）。
- **前置依赖**：`S20.3` 全部交付标准通过（`S17` 写锁事务 + `S20` 门禁均已就绪）。
- **涉及模块**：`packages/util/tzs-base/`（或 `packages/bundle/tzs-base/`，须符合工作区命名）、`packages/util/official-bundles/`、`apps/desktop-host/src/workbench.ts`、`profiles/cordis.yml`。

#### 2. 开发前调查
1. 阅读 `profiles/cordis.yml`（仅 `@tzs/echo`）与 `packages/util/official-bundles/src/bundles.ts`（`DEFAULT_PROFILE_BUNDLES = ['@tzs/base']`）。
2. 阅读 `apps/desktop-host/src/workbench.ts:51-81`（`BUILTIN_PLUGINS`）及 `plugin-host.ts:303-368`（所有内置核心服务挂载列表）。
3. 核查 S16 实机日志遗留：`@tzs/client-ui-sidebar-documentpreview: require("./client.rolldown-runtime.js") missed the module table` 与 `dynamicCordisRunner` 404（`PRE-05`）。

#### 3. 具体实施步骤
- **Step 1：定义 `tzs-base` bundle 包结构**
  1. 在 `packages/util/tzs-base/`（需写文件头 `复用形态: F2`）创建 `package.json`：声明 `"tzs": { "bundle": { "patch": "./cordis.patch.yml" } }` 及精确 `@tzs/*` 依赖；
  2. 编写 `cordis.patch.yml`：使用 `- insert:` 声明桌面内置核心插件行（对应 `workbench.ts` 的能力组、7 个既有 `mods/tzs-*` + `mods/tzs-ponytail`、`ModHookBridge` 以及客户端 74+3 完整装配图，**严格不包含独立 `@tzs/echo` 行——`@tzs/echo` 保留在底层的 `profiles/cordis.yml`**）；
  3. 同步核查并修正 `packages/client/ui-sidebar-documentpreview` 的产物打包表，确保 `client.rolldown-runtime.js` 被正确声明或内联，消除 S16 已知 `missed the module table` 噪音。
- **Step 2：对接 `workbench.ts` 与 `BundleInstaller` 投影**
  1. 在 `workbench.ts` 与 `BundleInstaller#listBundles` 中将 `tzs-base` 的 `source` 标记为 `'builtin'`、`selected: true`（当存在于 profile `bundles` 数组时）；
  2. 验证 `tzs-base` 的体积、patch 文件数（≤8）、客户端模块数（≤200）符合 §9 边界。

#### 4. 技术难点与解决方案
- **难点 1（内置 bundle 化改动启动顺序，导致现有 `profiles/cordis.yml` 单跑测试变红 `X4`）**：
  - *解决方案*：`profiles/cordis.yml` 本身保持原样只写 `@tzs/echo`；`tzs-base` 通过 `tzs.profile.bundles: ['tzs-base']` 叠加挂载，因此所有不依赖桌面全栈的底层单测与 `tzs --config profiles/cordis.yml` 保持 100% 独立不红。

#### 5. 测试与验证
- **执行命令**：
  1. `pnpm exec tsx apps/cli/src/bin.ts --config profiles/cordis.yml` → 退出 `0`（仅 `echo` 正常启动）；
  2. 新建临时隔离 profile，测试加入 `tzs-base` → 完整桌面服务与客户端模块激活、`GET /api/v1/plugins/bundles` 显示 `source: 'builtin', selected: true, active: true`；
  3. 在同一临时 profile 移除/禁用 `tzs-base` → 只剩 `echo` 启动、无报错无缺失服务阻塞；再加回 → 完整桌面恢复（`M2`）。

#### 6. 小切片交付标准
- `tzs-base` 清单、patch、依赖表全部就绪且无 `PRE-05` `rolldown-runtime` 缺失报错；
- `M2` 最小启动态与完整桌面切换实测通过。

---

### 小切片 S21.2：默认装配、禁用重启与旧数据

#### 1. 基本信息
- **所属阶段 / 大切片**：施工阶段三 / `S21 内置 bundle 与默认 profile`
- **编号与名称**：`S21.2` 默认安装器 Profile 装配、启停重启闭环与旧用户数据兼容
- **开发目标**：让安装器/首启默认 profile 通过 `initProfile(dir, ['tzs-base'])` 统一入口引用 `tzs-base`；验证旧用户 profile（含已有自选包、自定义 `disabled: true` 与权限配置）的幂等初始化、禁用/重启/启用闭环，以及“配置覆盖（`overridden`）”、“`DELETE /plugins/bundles/tzs-base` 不删盘只取消选择”规则，完成样例 `C` 与 `M2` 完整出口。
- **解决的问题**：确保产品化默认装配不会覆盖老用户自定义配置，且禁用内置能力后重启不会“幽灵复活”。
- **前置依赖**：`S21.1` 全部交付标准通过。
- **涉及模块**：`apps/desktop-host/src/{index,plugin-host}.ts`、`packages/platform/app-boot/src/profile.ts`、`packages/platform/compat/src/bundle-installer.ts`。

#### 2. 开发前调查
1. 阅读 `apps/desktop-host/src/plugin-host.ts:272-274`（当前 `initProfile(dir, [])` 空数组初始化）与 `packages/platform/app-boot/src/profile.ts:156-173`。
2. 收集两类对照夹具：① 全新空状态目录；② 含旧选择顺序、自定义 `cordis.patch.yml` 覆盖（如 `disabled: true`）、既有用户会话与工作区数据的旧 profile 副本。

#### 3. 具体实施步骤
- **Step 1：统一默认 profile 入口**
  1. 更新 `desktop-host` 默认 profile 初始化传参（当全新初始化 desktop profile 且无历史选择时写入 `DEFAULT_PROFILE_BUNDLES` 即 `['tzs-base']`；若 `package.json` 已存在则**绝不重写用户的 `bundles` 数组与 `cordis.patch.yml`**）。
- **Step 2：验证内置 `tzs-base` 禁用/卸载/覆盖与重启恢复**
  1. 验证 `DELETE /api/v1/plugins/bundles/tzs-base` 或 `cordis.patch.yml` 中 `disabled: true` 后：仅取消选择并卸载 Fiber、记入 `skippedBundles`（`E11`），**不删除安装包内置文件**；
  2. 重启 Host 后：保持禁用态不自动恢复启用，原用户设置/工作区/会话 100% 完好；
  3. 重新启用（`POST /api/v1/plugins/bundles` `{ name: 'tzs-base' }`）→ 完整桌面恢复；
  4. 构造样例 `C`（revision 7，bundle A 与 bundle B 先后定义同 ID 入口，B 覆盖 A）→ 确认后叠加的 B 生效且返回 `status: 'overridden'`。

#### 4. 技术难点与解决方案
- **难点 1（老用户的 `desktop` profile 在 S16 时被 `initProfile(dir, [])` 写成空 `bundles: []`，升级后是否会缺少 `tzs-base`？）**：
  - *解决方案*：明确区分“新创建的空白 profile（无 `operations.json` 且从未选过任何 bundle）”与“用户显式删除过 `tzs-base` 的旧 profile”——仅当 `operations.json` 为初次初始化且原 `bundles` 从未有用户写操作记录（或由明确迁移旗标控制）时才注入默认 `['tzs-base']`；一旦用户禁用或卸载过，记录留存 `operations.json` / 清单，重启永不强行恢复。

#### 5. 测试与验证
- **执行命令**：扩展并运行 `apps/desktop-host/tests/workbench-and-workspaces.spec.ts` 与 `packages/platform/app-boot/tests/select-bundle.spec.ts`：
  - 跑通新旧两类 profile 的“启用 → 禁用/DELETE → 重启 → 重新启用”闭环；
  - 跑通样例 `C` 覆盖链（`bundle A → bundle B`、`revision 7`）。

#### 6. 小切片交付标准
- 样例 `C` 与 `M2` 全绿；
- 新旧 profile 均无数据丢失、无重复写入、无越权删文件；
- 具备进入 `S22.1` 发布阶段的完整条件。

---

## Part C · S22 发布与实机（`S22.1`–`S22.3`）

---

### 小切片 S22.1：冻结源码与执行 13 道门禁

#### 1. 基本信息
- **所属阶段 / 大切片**：施工阶段四 / `S22 发布与实机`
- **编号与名称**：`S22.1` 冻结源码、收尾前置债务（`PRE-02/03`）并双平台通过全部 13 道门禁
- **开发目标**：彻底清理残余 `PRE-02`（4 个 lint fixture error 与过期 disable 警告）与 `PRE-03`（13 条测试文件 TS 类型错误）；重生成并核验 `DOC1–DOC4`；在固定 `pnpm@11.28.5` 基线下于 **Ubuntu 与 Windows** 双平台按 §12.6 严格顺序执行全套 13 道门禁，且单平台总耗时均 `≤ 12 min`。
- **解决的问题**：消除开发过程中累积的测试类型漂移与工具链版本差异，获得可信的双平台零错误、零警告发布基线。
- **前置依赖**：`S13–S21` 全部切片验收记录齐全。
- **涉及模块**：全仓门禁链、`docs/cordis-api/catalog.txt`、`docs/persistence/format.txt`、`THIRD_PARTY_NOTICES.md`、`feasibility-study/18-dsh-ecosystem-migration-spec.ARCHIVE.md`。

#### 2. 开发前调查
1. 逐条核对 `PRE-02` 4 条 lint error 与 `PRE-03` 13 条 TS error 对应的具体文件行号。
2. 核实 `DOC1–DOC4` 是否已同步最新版本。
3. **开工前记录 R15 基线快照**：抓取 `D:\DeepSeek_Harness` 与 `D:\DeepSeek_Harness_tools` 顶层目录清单与 mtime。

#### 3. 具体实施步骤
- **Step 1：根因修复 `PRE-02` 与 `PRE-03`（严禁删测试或绕过类型检查）**
  1. 修复 `packages/typert/generator/tests/fixtures/type-model/tsconfig.base.json:9-10` 与 `packages/host/tsconfig.json`：3 个子配置（`write`/`client`/`host`）本身均未直接写 `baseUrl`/`noEmit`，而是继承自父级 `tsconfig.base.json`；应从 `tsconfig.base.json` 移除 TS6 废弃的 `"baseUrl": "."`（同步将 `paths` 改为相对根写法），并在 `packages/host/tsconfig.json` 单独覆盖 `"noEmit": false`（保留其余无需 emit 项目的继承或按引用规则调整），消除 3 条 `Option 'baseUrl' has been removed` 与 1 条 `Referenced project '.../packages/host' may not disable emit`（`client/tsconfig.json:9`）；再按实际告警清理 199 条过期 `oxlint-disable` 注释，使 `pnpm run lint` 达到 **0 errors, 0 warnings**；
  2. 修复 5 个测试文件的 13 条 TS 错误（`npx tsc -b tsconfig.host.json` 实测）：
     - `apps/desktop-host/tests/s10-direct-chat-fullstack.spec.ts`（3 条）：`:638` 用 `new Uint8Array(buf)` 适配 `BodyInit`（TS2769）；`:870-871` 用条件展开满足 `exactOptionalPropertyTypes`（TS2379 ×2）；
     - `packages/api/session-controller/tests/continuation.host.spec.ts`（1 条）：`:11` 改引共享契约或补 tsconfig references（TS6307）；
     - `packages/api/session-controller/tests/remote-access.host.spec.ts`（6 条：`:203,204,220,227,228,256`）与 `packages/api/session-controller/tests/session-cold.host.spec.ts`（2 条：`:624,633`）：按当前真实接口 DTO 补齐 mock 字段（禁止 `as any`）；
     - `packages/api/session-controller/tests/session-skills.host.spec.ts`（1 条）：`:8` 将已拆分包导入 `@tzs/skill` 修正为现真实包 `@tzs/tool-skill` / `@tzs/skill-filesystem`（TS2307）。
- **Step 2：同步与校验 `DOC1–DOC4`**
  1. `pnpm exec tsx scripts/gen-cordis-api.ts` → 生成 `docs/cordis-api/catalog.txt`；
  2. 确认未改 SQLite Schema v11，`pnpm run verify:persistence-format` 通过；
  3. 确认 `THIRD_PARTY_NOTICES.md` 已包含 74+ 新增客户端包与 ponytail MIT 许可；
  4. 确认 `18-dsh-ecosystem-migration-spec.ARCHIVE.md` 归档完整。
- **Step 3：切至 `pnpm@11.28.5` 冻结源码并严格顺序执行 13 道门禁（Ubuntu + Windows）**
  ```powershell
  # 严格按此顺序执行，并记录每一步耗时与总耗时（必须 <= 12 min）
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
- **Step 4：记录 R15 门禁后基线快照**，核对与开工前完全一致。

#### 4. 技术难点与解决方案
- **难点 1（Windows 16 GiB RAM 下 `build` 与 `vitest run` 触发子进程内存崩溃或超 12 min）**：
  - *解决方案*：`build` / `typecheck` 通过 `scripts/build.ts` 的 `--serial` 稳定运行；测试设 `--pool=threads --maxWorkers=2`；若门禁时间逼近 12 分钟，测量并行度与缓存热身以优化真实瓶颈（不可跳过任何门禁步）。

#### 5. 测试与验证
- 13 条命令在 Ubuntu 与 Windows 全部退出码 **`0`**，无任何 skipped/relaxed 断言；双平台全流程总耗时均 `<= 12 min`；R15 前后快照一致。

#### 6. 小切片交付标准
- 13 道门禁双平台全绿记录（含退出码、用例统计、耗时）；
- 源码彻底冻结（进入 `S22.2` 不再修改业务逻辑）。

---

### 小切片 S22.2：生成并验证 0.2.0 Windows 安装器

#### 1. 基本信息
- **所属阶段 / 大切片**：施工阶段四 / `S22 发布与实机`
- **编号与名称**：`S22.2` 同步版本源并生成验证 `Tzs-Setup-0.2.0-x64.exe`
- **开发目标**：将 `scripts/package-win-exe.ts#APP_VERSION` 及相关安装器版本源从 `0.1.0` 同步至 `0.2.0`；使用配置好的 `TZS_ELECTRON_PATH` 与 `TZS_MAKENSIS_PATH` 构建并打包生成 `apps/desktop/dist/Tzs-Setup-0.2.0-x64.exe` 与 `SHA256SUMS.txt`；验证全部内部产物均源自当前冻结快照。
- **解决的问题**：当前 `package-win-exe.ts:36` 仍写死 `0.1.0`，若不对齐会导致安装包文件名、系统“应用与功能”版本及内部元数据冲突。
- **前置依赖**：`S22.1` 全部门禁通过。
- **涉及模块**：`scripts/package-win-exe.ts`、`apps/desktop/package.json`、`apps/desktop/dist/`。

#### 2. 开发前调查
1. 检查 `scripts/package-win-exe.ts`、`scripts/bundle-desktop-electron.ts` 与 `apps/desktop/package.json` 中版本号来源。

#### 3. 具体实施步骤
- **Step 1**：将 `package-win-exe.ts` 的 `APP_VERSION` 改为读取 `apps/desktop/package.json` 或统一为 `'0.2.0'`。
- **Step 2**：设置环境变量 `$env:TZS_ELECTRON_PATH` 与 `$env:TZS_MAKENSIS_PATH`（不写进仓库源码）。
- **Step 3**：依次执行 `pnpm run build:desktop-electron` 与 `pnpm run package:win`，记录生成物 `Tzs-Setup-0.2.0-x64.exe`、`win-unpacked/Tzs.exe` 与 `SHA256SUMS.txt` 全量 SHA-256。
- **Step 4**：在无 `node_modules` 的隔离目录验证解压出的 `primary-runtime/index.mjs`、`dist-electron/main.cjs`、`web-dist` 与 `S22.1` 冻结快照一致。

#### 4. 技术难点与解决方案
- **难点 1（`resources/presets/` 未打入安装器导致实机 `skillsCount === 0`）**：核查 `package-win-exe.ts:113-120` 与 `workbench.ts:195-200` 路径拼接关系，确保打包后的 `Tzs.exe` 运行时能正确定位 `resources/presets/skills` 与 `resources/presets/mcp/catalog.json`。

#### 5. 测试与验证
- 核对文件存在性：`apps/desktop/dist/Tzs-Setup-0.2.0-x64.exe`；
- 校验 `SHA256SUMS.txt` 与实际 `Get-FileHash` 完全匹配；
- 验证安装包内部 `resources/app/package.json` 版本为 `0.2.0`。

#### 6. 小切片交付标准
- `0.2.0` 安装器与校验和产出并完成产物血缘追溯；
- 保留旧版 `0.1.0` 安装包作 `S22.3` 升级与回退对照样本。

---

### 小切片 S22.3：干净机、升级回退与五项实测

#### 1. 基本信息
- **所属阶段 / 大切片**：施工阶段四 / `S22 发布与实机`
- **编号与名称**：`S22.3` 干净 Windows x64 实机 8 步验收、升级回退演练与 5 项硬指标测量
- **开发目标**：在干净 Windows x64 SSD 环境（无 DSH 安装、无 `~/.dsh`）运行 `Tzs-Setup-0.2.0-x64.exe`，完成 §12.3 全部 8 步实机操作、0.1.0→0.2.0 升级与回退演练，以及 §12.4–12.5 全部 5 项硬指标原始测量并归档完整证据链，正式签收交付。
- **解决的问题**：杜绝“开发机环境残留掩盖真实安装故障”与“估算数据冒充实机指标”。
- **前置依赖**：`S22.2` 安装器构建与校验通过。
- **涉及对象**：干净 Windows x64 SSD 测试环境、隔离 `dsh-connect-workbuddy@5.18.2` 与 `dsh-our-free-model@2.8.0` 工件副本、测试账号、`0.1.0` 旧副本。

#### 2. 开发前调查
1. 核对 `docs/runbooks/{OPERATIONS,ROLLBACK,DOD-REPORT}.md` 及 `scripts/{db-backup,db-rollback}.ts`。
2. 如从本机借用固定工件，**严格遵守 R15**：`robocopy /E /SJ` + junction 重指到隔离目录，并记录前后来源目录快照。

#### 3. 具体实施步骤
- **Step 1：执行 §12.3 干净机 8 步实机验收（逐一截图与留 trace）**
  1. **安装**：运行 `Tzs-Setup-0.2.0-x64.exe`（检查安装目录、开始菜单/桌面快捷方式、卸载注册表 `DisplayVersion = 0.2.0`）；
  2. **独立首启**：在无 DSH 软件与 `~/.dsh` 的干净账户下启动 `Tzs.exe`，确认完成 IPC 握手、boot graph 激活、首条输入可用且界面标题为 `Tzs`（无 `DSH 本地构建`）；
  3. **OFM 标签**：通过管理接口装入隔离副本 `dsh-our-free-model@2.8.0`，验证模型列表与输入旁渠道标签可见；
  4. **WorkBuddy**：装入隔离副本 `dsh-connect-workbuddy@5.18.2`，完成真实扫码 OAuth、选择 WorkBuddy 模型，核对同排额度角标（`WB CN · <实数>`）、`active` 与 `generation`；
  5. **上下文压缩**：跑 `F-1` 长会话并执行 `/compact`，发下一轮验证真实降幅、checkpoint、ledger 与三标记留存；
  6. **档位**：同一会话执行 `/ponytail off`，对比前后系统提示装配差异；
  7. **窗口关闭**：① 存在活跃 SuperAgent Assignment 时点关闭 → 驻留系统托盘；② 空闲无活跃 Assignment 时点关闭 → 优雅退出并释放 SQLite 目录锁；
  8. **Host 崩溃恢复**：强杀 `tzs-desktop-host` 子进程 → 验证 Shell 自动重启（≤3 次）、会话/编排正常恢复及 `Residual` 记录。
- **Step 2：执行 0.1.0 → 0.2.0 升级与回退演练（在旧 profile 副本上）**
  1. 在隔离副本用 `0.1.0` 建测试会话/工作区/自定义设置并记下基准 SHA；
  2. 停 Host 升级至 `0.2.0`：验证旧 profile 幂等初始化 `operations.json`、老用户配置与会话/工作区 100% 可读；
  3. 演练回退：先停 `0.2.0` Host，保留日志和快照，利用 `db-backup`/`db-rollback` 或兼容版恢复，验证未来格式触发 `D-3` 保护不破坏数据。
- **Step 3：按 §12.5 严格协议采集 5 项硬指标原始数据**
  1. **连续装入成功率 ≥ 9/10**：恢复同一干净 profile 和空依赖连装 10 次，保留全部 10 条原始结果；
  2. **首屏去重 JS ≤ 6,000,000 B**：清浏览器缓存后记录可交互前所有 JS 响应解压后总字节及 URL 清单；
  3. **冷启动 ≤ 4 s**：SSD 环境固定条件跑 3 次（每次从进程启动到 Host 握手且首条可提交），3 次均 ≤ 4.000 s；
  4. **压缩 token 降幅 ≥ 30%**：固定模型/计量，用未舍入 `(initial - final) / initial >= 0.30` 判定；
  5. **双平台 13 门禁 ≤ 12 min**：引用 `S22.1` Ubuntu 与 Windows 原始计时日志。

#### 4. 技术难点与解决方案
- **难点 1（实机缺测试账号或无外部网络时无法完成真实 OAuth）**：
  - *硬纪律（§3.3 & §12.5）*：**绝不允许用假凭据或 mock 替代真实 OAuth 与干净机实测**；若外部账号/环境暂缺，必须显式将 `S22.3` 第 4 步标为 `阻塞/未验证`，待条件具备后再补齐签收。

#### 5. 测试与验证
- 完成 `M1–M10` 逐项勾稽、黄金样例 `A–J`、8 步实机日志/截图、5 项测量原始记录、R15 零污染前后对比及更新 `DOD-REPORT.md`。

#### 6. 小切片交付标准
- `§12.1–12.5` 全部通过（0 阻塞、0 未验证、0 跳过）；
- 交付签收包（安装器 + `SHA256SUMS.txt` + 全套验收档案）归档完毕，项目正式达到发布就绪状态。
