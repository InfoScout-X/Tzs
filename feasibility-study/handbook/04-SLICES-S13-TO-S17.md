# 卷四 · 大切片与小切片可执行手册（S13–S16 回归基线 + S17 完整实施）

> 所属手册：[总目录](./00-INDEX.md) · 主规格：[TZS-SPEC-19 v1.4](../19-dsh-ecosystem-integration-and-ponytail-spec.md)
> **当前进度定位**：`S13–S16` 已验收通过（见 [v1.4 验收记录](../../docs/acceptance/tzs-spec-19-s16-review-v1.4.txt)）。**`S17.1` 是当前唯一合法的第一施工起点**。

---

## Part A · S13–S16 已验收基线复测与回归手册

> 用途：当后续改动触发以下区域回归或需要重验基线时，严格按对应切片执行复测。**禁止删减或改写现有通过断言**。

| 切片 | 归档证据快照 | 唯一权威复测命令 | 关键故障定位指针 |
|---|---|---|---|
| **S13.1 槽位库存对齐** | 声明 121、注册 98、字面量 115、调用 132（含 1 动态 `SidebarRight.tsx`）、链式 4、factory 17；T7 通过 | `pnpm exec vitest run packages/client/web/tests/s13-slot-contract.spec.ts --maxWorkers 1` | 见 `packages/client/ui-slots/src/contract/slot-inventory.json` 与 `tools/slots/scan-slot-map.mjs` |
| **S13.2 平台单例与 ConfigForms** | T11 `get/describe/whileServed` 与注销清理通过；平台种子/别名共享同一 Cordis/React | `pnpm exec vitest run packages/client/web/tests/s13-config-forms.spec.ts packages/client/web/tests/s13-client-aliases.spec.ts packages/client/web/tests/platform-seed.spec.ts --maxWorkers 1` | 核查 `packages/client/web/src/{platform,compat-aliases}.ts` |
| **S14.1–S14.2 引导图与 3KB combo** | 74 业务包 + 3 基础装配包全部对齐 `apps/web/client-packages.json`；combo ≤3072 UTF-8 B | `pnpm exec vitest run apps/desktop-host/tests/web-frontend.spec.ts packages/client/modules/tests/node-half.client.spec.ts --maxWorkers 1` + `pnpm run test:e2e` | 查 `apps/desktop-host/src/web-frontend.ts#createWebFrontendHandler` 与 `apps/web/src/main.tsx` |
| **S15.1–S15.2 宿主 RPC 与 Direct Chat** | Registry/Gateway/Controller/上传/冷读/分叉/队列全通过；`verify:cordis-api` 退出 0 | `pnpm exec vitest run packages/typert/registry/tests packages/api/gateway/tests/gateway.host.spec.ts packages/api/session-controller/tests packages/api/settings-controller/tests apps/desktop-host/tests/s10-direct-chat-fullstack.spec.ts --maxWorkers 1` | 查 `apps/desktop-host/src/{plugin-host,session-rpc,direct-chat}.ts` |
| **S16.1–S16.6 真实桌面联调** | 2026-12-01 通过：`WB CN · 1,299`、`creditsTotal 1299.33000027`、`contestedCount 30`、M10 七键全真、迟到登记 2581 ms 到 `active` | `pnpm exec vitest run packages/client/web/tests/s13-seven-services.client.spec.ts packages/client/web/tests/s13-seven-services.host.spec.ts apps/desktop-host/tests/s13-seven-services.host.spec.ts apps/web/tests/plugin-client-generation.spec.ts apps/desktop-host/tests/workbench-and-workspaces.spec.ts packages/client/web/tests/s13-plugin-mount-failure.spec.ts apps/desktop-host/tests/s13-plugin-unload-and-reenable.spec.ts packages/client/web/tests/s13-external-plugin-ui.spec.ts packages/agent/llm/tests/s13-list-models-merge.spec.ts apps/desktop-host/tests/s16-shared-llm-catalog.host.spec.ts apps/web/tests/host-transport.spec.ts packages/client/web/tests/s16-boot-graph.spec.ts --maxWorkers 1` | **Windows 工件复制规范（R15）**：必须用 `robocopy <源> <副本> /E /SJ`（禁 `Copy-Item`），然后用 Node 脚本将副本内指向源前缀的 junction `readlinkSync` 重指到副本内对应路径 |

### S16.4 WorkBuddy 角标缺失四阶排查速查表
1. `GET /api/v1/plugins` 非 `active` → 查 `boot graph`、`clientModules` 与 `generation` 回报（`plugin-host.ts`）。
2. 无 `modelSelection` 或区域不匹配 → 查会话 `next/lastUsed` 是否为 `workbuddy` / `workbuddy-global`。
3. `creditPosition !== 'composer'` 或 `usage.status !== 'signed-in'` → 查 OAuth 凭据与设置返回。
4. 以上均真仍无 DOM → 查 `conversation.input.right` 槽位 renderer 与 React/Cordis 实例唯一性。

---

## Part B · S17 安装、卸载和层叠写入口（当前开放施工主线）

---

### 小切片 S17.1：版本化 profile 操作日志与恢复入口

#### 1. 基本信息
- **所属阶段 / 大切片**：施工阶段二 / `S17 安装、卸载和层叠写入口`
- **编号与名称**：`S17.1` 版本化 profile 操作日志与恢复入口
- **开发目标**：落盘 `D1 packages/platform/compat/src/bundle-installer.ts` 的操作日志与快照基础设施，实现首启幂等初始化、未来版本/非法阶段拒绝写（503 `bundle-management-unavailable`），为 `S17.2–S17.4` 建立崩溃安全恢复底座。
- **解决的问题**：避免在尚未建立持久化 WAL 与版本门控的情况下修改 `package.json`/`pnpm-lock.yaml`，造成半写状态无法检测或降级写坏新版本日志。
- **前置依赖**：`S16` 出口已通过（2026-12-01）。
- **涉及模块**：`packages/platform/compat/`、`packages/platform/atomic-write/`、`packages/platform/outbound-guard/`、`packages/orchestration/store/`（仅参照）。

#### 2. 开发前调查
1. 阅读 `packages/orchestration/store/src/store.ts:51-120`：学习先检 `version > SCHEMA_VERSION` 抛 `db-newer`、在写前拦截的严谨顺序（本切片以此为模版实现文件版日志检查）。
2. 阅读 `packages/boot/plugin-manager/src/index.ts:1261-1276`（`readRestoredFiles` / `restoreFiles`）及 `RESTORED_FILES` 常量定义：确认安装过程中会被 `pnpm` 改写的精确文件列表（`package.json`、`pnpm-lock.yaml`、`pnpm-workspace.yaml` 等）。
3. 阅读 `packages/platform/app-boot/src/profile.ts:156-255`（`initProfile` / `readProfileManifest` / `writeProfileManifest`）和 `packages/platform/atomic-write/src/`：确认原子文件写入与 profile 目录锁 API 签名。
4. 确认目录权限与路径：操作日志固定为 `<profileDir>/.plugin-manager/operations.json`，快照目录固定为 `<profileDir>/.plugin-manager/operations/<installId>/`，**严禁改动 `orchestrator.sqlite` Schema v11**。

#### 3. 具体实施步骤
- **Step 1：定义文件头复用证据与类型契约**
  1. 新建 `packages/platform/compat/src/bundle-installer.ts`（第 1 行写 `// 复用形态: F2 | 来源: packages/boot/plugin-manager/src/index.ts:1261`）。
  2. 定义 `OPERATION_LOG_SCHEMA_VERSION = 1`、`OPERATION_PHASES` 闭集枚举（`preflight`、`awaiting_approval`、`installing`、`applying`、`committed`、`cancelled`、`rejected`、`compensating`、`rolled_back`、`recovery_required`）、`ProfileOperationsLog` 及 Zod 校验器（`OperationLogSchema`）。
- **Step 2：实现格式门控与旧 profile 幂等初始化**
  1. 编写 `openAndValidateOperationsLog(profileDir)`：
     - 持 profile 目录写锁（`proper-lockfile`）；
     - 若 `.plugin-manager/operations.json` 不存在：仅当 profile 合法存在时原子写入初始空文档 `{"schemaVersion":1,"revision":1,"operations":[]}`，**绝不覆盖已有 `package.json` 选择顺序**；
     - 若存在但 JSON 损坏、`schemaVersion > 1`、`schemaVersion < 1` 或任一记录 `phase` 不在闭集：抛出 `BundleManagementUnavailableError('bundle-management-unavailable', { failedAt: 'operation-log-format', schemaVersion })`，保留原文件与快照原字节不动，禁止自动降级。
- **Step 3：实现快照保存与相对路径验证**
  1. 编写 `captureSnapshot(profileDir, installId, targetRelativeFiles)`：
     - 校验每个 `relPath` 不含 `..`、非绝对路径且经 `realpath` 后仍在 `profileDir` 内；
     - 对每个文件记录 `{ relativePath, existed: boolean, sha256: string | null }`，存在则把原始字节写入 `.plugin-manager/operations/<installId>/files/<encoded>`；
     - 写入索引 `.plugin-manager/operations/<installId>/manifest.json`（使用 `@tzs/atomic-write`）。
- **Step 4：实现启动期未终结操作扫描与 24 小时保留清理**
  1. 编写 `reconcileOnBoot(profileDir)`：识别处于非终态的记录：若为 `awaiting_approval` 且未过 `expiresAt` 保留等待；若为 `preflight` 直接转 `cancelled` 并清快照；若为 `installing` / `applying` / `compensating` 标记需恢复并在 `S17.3` 接通真实还原（本切片先完成状态识别、阻塞同目标写及 `recovery_required` 门控）。
  2. 清理 `createdAt` 超过 24 小时且已为终态（且无挂起快照）的历史记录；**未终态或 `recovery_required` 的快照绝对禁止删除**。
- **Step 5：导出模块与写入 `D-3` 契约测试**
  1. 在 `packages/platform/compat/src/index.ts` 与 `package.json` 导出 `bundle-installer.ts`。
  2. 创建 `packages/platform/compat/tests/bundle-installer.spec.ts`（`T1` 起点），先实现 `D-3` 用例。

#### 4. 技术难点与解决方案
- **难点 1（并发初始化竞态）**：两个启动探针或请求同时首次打开无日志的旧 profile，可能互相覆盖 `operations.json`。
  - *方案比选*：方案 A 用 `fs.writeFile(..., { flag: 'wx' })`；方案 B 先拿 `proper-lockfile` 目录锁再判断是否存在并用 `@tzs/atomic-write` 落盘。**选 B**，因为后续读改写必须与初始化共享同一把互斥锁，避免读到半写 JSON。
  - *验证*：并发启动两个 `reconcileOnBoot` 调用，断言只初始化一次、文件内容合法且无 `EEXIST`/JSON 解析错误。
- **难点 2（假健康与静默降级风险）**：遇 `schemaVersion: 2` 时若默认当空日志重写会直接毁掉未来版本的待恢复快照。
  - *方案*：遇到未知高版本或非法 `phase`，置内部状态 `managementAvailable = false`，保存脱敏归因给 `/health`，任何写入口先查此状态直接抛 `503 bundle-management-unavailable`，只读投影继续返回现有清单。

#### 5. 测试与验证
- **测试文件**：`packages/platform/compat/tests/bundle-installer.spec.ts`（覆 `D-3`）
- **测试数据与输入**：
  1. 临时隔离目录构造含旧 `package.json`（`revision` 概念无日志）的旧 profile；
  2. 分支 1：预置 `{"schemaVersion":2,"revision":5,"operations":[]}` 与模拟快照文件；
  3. 分支 2：预置 `{"schemaVersion":1,"revision":3,"operations":[{"installId":"x","phase":"unknown-phase",...}]}`；
  4. 分支 3：注入可控 pnpm 计数器，断言调用次数为 `0`。
- **执行命令**：`pnpm exec vitest run packages/platform/compat/tests/bundle-installer.spec.ts --maxWorkers 1`
- **预期结果**：
  - 旧 profile 首次初始化为 `{"schemaVersion":1,"revision":1,"operations":[]}`，重启二次初始化不改变文件字节与 `package.json`；
  - 分支 1、2 均拒绝写操作并抛出 `bundle-management-unavailable`（对应 HTTP `503`），原 `operations.json`、快照与 `package.json` 字节 **SHA-256 零变化**，pnpm 调用数为 `0`。

#### 6. 小切片交付标准
- 新增 `packages/platform/compat/src/bundle-installer.ts`（含 `F2` 复用头）及导出；
- `bundle-installer.spec.ts` 中 `D-3` 全绿（0 skip）；
- `pnpm exec tsc -b packages/platform/compat/tsconfig.json` 退出 0；
- `orchestrator.sqlite` Schema v11 零改动；
- 归档日志记录初始化/拒绝 503 的安全诊断字段。

---

### 小切片 S17.2：预检、请求幂等和审批绑定

#### 1. 基本信息
- **所属阶段 / 大切片**：施工阶段二 / `S17 安装、卸载和层叠写入口`
- **编号与名称**：`S17.2` 预检、请求幂等和审批绑定
- **开发目标**：在 `bundle-installer.ts` 中实现严格输入校验、规范请求摘要、双层查重（`Idempotency-Key` 与无键等价并发）、`If-Match` 修订比较、`spec-host` 连通性预检、敏感权限解析与“锁外等待人工审批 + 一次消费 + 重验权限”机制。
- **解决的问题**：防止恶意包路径逃逸、重放攻击、同键异请求误覆盖、持锁等用户点击审批导致管理面死锁，以及审批后包内容被掉包扩展权限。
- **前置依赖**：`S17.1` 全部交付标准通过。
- **涉及模块**：`packages/platform/compat/src/{bundle-installer,installer,permissions,preflight}.ts`、`packages/boot/plugin-manager/src/`。

#### 2. 开发前调查
1. 阅读 `packages/platform/compat/src/installer.ts:102-320`（`validatePluginSpec`、`buildCompatCandidate`、`PluginInstaller`）：确认已有 `NPM_SPEC_RE`、`ALLOWED_GIT_PROTOCOLS`、权限解析及 `assertCompatible` 规则，避免重复实现校验器。
2. 阅读 `packages/platform/compat/src/{permissions,preflight}.ts`：核对 `requiresInstallApproval` 的权限词表与 `422 compat-preflight-failed` 返回结构。
3. 阅读 `packages/boot/plugin-manager/src/index.ts:817-875`（`planGitUpdate`、`checkGithubConnection`）：核对 Git 源预检失败时 `failedAt: 'spec-host'` 的产生条件。
4. 核对 `TZS-SPEC-19 §5.8 & §6.1`：明确 `Idempotency-Key` 正则 `^[A-Za-z0-9._:-]{1,128}$`、作用域 `(profile, principal, method, path)`、大小上限（单包 ≤50 MiB、patch ≤8、bundles ≤64）、以及 `If-Match` 格式 `"<正整数>"`。

#### 3. 具体实施步骤
- **Step 1：规范化输入与边界预检（持锁前执行）**
  1. 校验裸包名 `name`（npm 合法包名，禁止 `..` 与盘符）；`version` 可选但非空时须符合合法版本/range；`patch` 可选，若提供必须为单个相对路径（拒绝绝对路径、`..` 与符号链接越界）；`Idempotency-Key` 若提供须匹配 `^[A-Za-z0-9._:-]{1,128}$`，否则立即 400 `invalid-params`。
  2. 计算 `requestDigest = sha256(JSON.stringify({ method, path, name, version: version ?? null, patch: patch ?? null, approvalDecision: approval?.decision ?? null }))`。
  3. 解析远端/本地包元数据前执行 `spec-host` 连通性预检：不可达立即失败并标 `failedAt = 'spec-host'`，**不写 profile 也不启 pnpm**。
- **Step 2：锁内幂等查重与 `If-Match` 乐观锁**
  1. 获取 profile 写锁，校验 `log.schemaVersion === 1`；
  2. 若存在 `idempotencyKey`：按 `(profile, principal, method, path, idempotencyKey)` 查 `operations.json`：
     - 命中且 `requestDigest` 相同：若已终态则直接返回存储的 `terminalResponse`（保留原 `installId`）；若仍在途则返回冲突/等待状态（`409` 或按协议等待）；
     - 命中但 `requestDigest` 不同：立即抛 `ApiError('conflict', ...)`（409）。
  3. 若无 `idempotencyKey`：检查是否存在相同 `(target, method)` 的非终态在途操作，存在则返回 409 `conflict`。
  4. 校验 `If-Match`（剥离双引号解析正整数）：若未匹配 `log.revision`，立即释放锁并返回 `409 stale-revision`（`details: { field: 'If-Match', currentRevision: log.revision }`）。
- **Step 3：锁外审批流与防篡改一次消费**
  1. 对待装入清单跑 `parsePluginPermissions` 与 `assertCompatible`（`TZS-SPEC-19 §5.3`：`tzs.bundle` 优先，缺字段才回退 `dsh.bundle`，有字段但类型非法直接 422 报错）。
  2. 当 `requiresInstallApproval(permissions)` 为真且请求未带 `approval`：
     - 锁内追加 `phase: 'awaiting_approval'` 记录，绑定 `{ target, preflightVersion, permissions, expiresAt: now + 24h, consumed: false }`，落盘 `terminalResponse: { httpStatus: 202, body: { status: 'pending-approval', installId, permissions } }`；
     - **立即释放写锁**返回 202（严禁持锁等待人工交互）。
  3. 当请求携带 `approval: { installId, decision: 'approve' | 'reject' }`（须使用**新幂等键**）：
     - 锁内查找对应 `installId`，严格核验：`phase === 'awaiting_approval'`、`!approval.consumed`、未超 `expiresAt`、`record.target === req.name`、目标包当前声明的 `preflightVersion` 与 `permissions` 集合**完全一致**；
     - 任一项不符（如已被消费、过期或权限被悄悄放大）→ 标记或保持拒绝并返回 `409 conflict` / `422 compat-preflight-failed`；
     - 若 `decision === 'reject'`：原子置 `consumed = true`、`phase = 'rejected'`，返回 `200 { status: 'cancelled', installId }`，**零 pnpm 调用**；
     - 若 `decision === 'approve'`：原子置 `consumed = true` 进入下一阶段（`S17.3` 执行包层）。

#### 4. 技术难点与解决方案
- **难点 1（TOCTOU：审批后包被远端或本地替换为高权限版本）**：用户在 `pending-approval` 时同意了只读权限，到真正 `installing` 时 registry 返回了一个多出 `network/shell` 权限的包。
  - *解决方案*：审批记录冻结了 `{ preflightVersion, permissions }` 指纹；`S17.3` 在 `pnpm add` 落盘后、挂载 Fiber 前会再次读取实际 `node_modules/<pkg>/package.json` 的权限并与审批记录比对，若多出任何未审批权限立即拒绝并回滚快照。
- **难点 2（旧键重复请求审批提示 vs 新键提交审批决定）**：原规格 §6.1 明确规定“审批请求使用新幂等键，原键仍重放审批提示”。
  - *解决方案*：首次发请求带 `Idempotency-Key: k1` 生成 `awaiting_approval` 记录时同时保存 202 响应；用户携带 `approval` 发新请求必须用新键 `k2`（若误用 `k1` 发 `approval`，因 `requestDigest` 变了立即返回 409，保护原幂等记录不被覆盖）。

#### 5. 测试与验证
- **测试文件**：`packages/platform/compat/tests/bundle-installer.spec.ts` 与 `packages/orchestration/api/tests/bundles-api.spec.ts`
- **必测矩阵**：
  1. `Idempotency-Key` 非法字符（如含空格/中文/超 128 字符）→ 400；
  2. 同键同请求重放 → 返回同 `installId` 与原结果；同键异包名/版本 → 409；无键并发同目标 → 409；
  3. 路径逃逸（`patch: "../secret.yml"` 或 `C:\...`）→ 400；`spec-host` 不可达 → 422 `failedAt: 'spec-host'` 且 0 次 pnpm；
  4. `If-Match: "6"` 而当前为 `7` → 409 `stale-revision`；
  5. 审批流程：`pending-approval` 期间另一包安装不被锁死；`reject` 返回 `{ status: 'cancelled' }` 且 0 次 pnpm；重复用同一 `installId` 审批二次提交 → 409；审批过期或版本/权限不匹配 → 拒绝并 0 次 pnpm。
- **执行命令**：`pnpm exec vitest run packages/platform/compat/tests/bundle-installer.spec.ts --maxWorkers 1`

#### 6. 小切片交付标准
- 预检、摘要、幂等、修订校验与锁外审批逻辑全部合入 `bundle-installer.ts`；
- 审批拒绝、过期、越权、路径逃逸用例全部断言 **pnpm 调用次数 === 0**；
- 原规格 §5.3（`tzs` 优先、格式错误直接报而非静默回退 `dsh`）经正反测试验证通过。

---

### 小切片 S17.3：接真实 pnpm、持锁选择与失败补偿

#### 1. 基本信息
- **所属阶段 / 大切片**：施工阶段二 / `S17 安装、卸载和层叠写入口`
- **编号与名称**：`S17.3` 接真实 pnpm、持锁选择与失败补偿
- **开发目标**：打通 `D1` 与 `PluginManager`（`runPnpm`/`selectBundle`/`bundleRows`）及 `D2 app-boot/profile.ts`，彻底解决 `SPEC-GAP-02`（`dsh` vs `tzs` 清单裂脑），实现锁内崩溃安全补偿与 `D-1`/`D-2` 验收用例。
- **解决的问题**：多文件更新（`package.json`、`pnpm-lock.yaml`、`node_modules/`、`operations.json`）无 OS 级原子事务；`PluginManager` 原只写 `dsh.profile.bundles` 而 `app-boot` 读 `tzs.profile.bundles` 导致安装后无法在启动层叠中生效。
- **前置依赖**：`S17.2` 全部交付标准通过。
- **涉及模块**：`packages/platform/compat/src/bundle-installer.ts`、`packages/boot/plugin-manager/src/index.ts`、`packages/platform/app-boot/src/profile.ts`、`packages/platform/package-manifest/src/`。

#### 2. 开发前调查
1. 阅读 `packages/boot/plugin-manager/src/index.ts:1278-1315`（`selectBundle`、`bundleRows`、`declaredRows`）与 `:988-1118`（`installBundle`、`removeBundle`）。
2. 阅读 `packages/platform/app-boot/src/profile.ts:320-427`（`resolveBundleDir`、`loadProfileDirectory`、`composeEntries`）：核对唯一层叠顺序（`bundle patches → profile patch → home patch → overlays → telemetry patch`）。
3. 检查 `packages/platform/package-manifest/src/index.ts`（`readPackageTzsManifest`）：确认已有清单读取函数是否按 §5.3 处理 `tzs` vs `dsh` 回退与非法格式报错。

#### 3. 具体实施步骤
- **Step 1：解决清单裂脑（`SPEC-GAP-02` 根治）**
  1. 在 `packages/platform/app-boot/src/profile.ts`（`D2`）抽取并导出统一函数 `readUnifiedProfileBundles(dir)` 与 `writeUnifiedProfileBundles(dir, bundles)`：
     - 读：`tzs.profile.bundles` 优先；若 `tzs.profile` 存在但 `bundles` 非字符串数组直接抛错；仅当 `tzs.profile.bundles` 缺失时回退读 `dsh.profile.bundles`；
     - 写：写入 `tzs.profile.bundles`，若原清单曾显式带有 `dsh.profile.bundles` 则同步移除或保持一致避免双真源冲突（以 `tzs.profile.bundles` 为唯一权威）。
  2. 修改 `packages/boot/plugin-manager/src/index.ts` 的 `selectBundle`、`bundleRows`、`installBundle`（before/after 依赖对比）、`declaredRows`，改用上述统一读写器及“优先读 `manifest.tzs?.bundle`，格式非法直接报错，缺字段回退 `manifest.dsh?.bundle`”。
- **Step 2：实现 `D1` 事务化安装与补偿状态机**
  1. 在 profile 写锁内，再次校验 `If-Match`；调用 `captureSnapshot` 备份 `RESTORED_FILES`（`package.json`、`pnpm-lock.yaml`、`pnpm-workspace.yaml` 等）；
  2. 将记录持久化推进至 `phase = 'installing'`；
  3. **禁止使用 `shell: true`**：通过参数数组 `spawn('pnpm', ['add', specWithVersion, ...], { windowsHide: true })` 执行（规避 Windows 路径空格与中文参数解析漏洞 `X3`），累计超时 `120_000ms`；
  4. **后置核验与唯一目标判定**：
     - 若 pnpm 超时或非零退出：等子进程**完全退出**后执行补偿（`restoreFiles` 还原字节并删除本次新建文件）→ 转 `rolled_back` → 清理快照 → 释放锁 → 抛 `bundle-install-failed`（超时附 `failedAt: 'pnpm-timeout'`）；
     - 对比 before/after `dependencies` 差异：差异数 `!== 1` 且非已知同包升级 → 补偿回滚并抛 `ambiguous-install`；
     - 解析真实安装后目录 `package.json`：无合法 `bundle` 声明 → 补偿回滚并抛 `not-bundle`；不满足 `engines.tzs` / `engines.dsh` → 补偿回滚并抛 `incompatible-version`；若经过审批但实际权限多于审批记录 → 补偿回滚并抛 `compat-preflight-failed`。
- **Step 3：锁内选择与运行态双侧确认（`applying` → `committed`）**
  1. 推进至 `phase = 'applying'`；
  2. 调用 `selectBundle(name, true)`（若已在目标状态则不重复重写）；
  3. 若当前 profile 为活动运行宿主且存在该 bundle 的入口：通知 `DesktopPluginHost` / `Loader` 挂载（若无 HMR 且包覆盖旧版，标注 `status: 'restart-required', restartReason: 'no-hmr'`，不热替换运行中版本）；若存在配置覆盖则标注 `status: 'overridden'`；
  4. 只有以上全部确认后，原子更新 `log.revision += 1`、`phase = 'committed'`、保存 `terminalResponse`（HTTP 200 及安全响应体），**最后才删除快照并释放写锁**。
- **Step 4：实现启动期故障补偿与 `Residual` 阻断（`D-1` & `D-2`）**
  1. 在 `reconcileOnBoot` 中：
     - 遇 `installing`（尚未到 `applying` 且无已提交标记）：等残留子进程退净，按快照 `existed` 标记恢复原字节/删新建 lockfile，保证无幽灵 active 实例、无 revision 增量，写回 `rolled_back`；
     - 遇 `applying`：核对磁盘清单及运行态是否已完全收敛；未收敛则连带取消选择并恢复快照；
     - 若快照本身缺失或 SHA-256 校验失败：写入 `phase = 'recovery_required'` 并标记 `Residual`，拒绝针对该目标的后续任何写操作直至人工或合法恢复脚本解决。

#### 4. 技术难点与解决方案
- **难点 1（`pnpm` 子进程被外部杀死或超时未退净就开始回滚文件）**：在 Windows 下，父进程若不等待子进程句柄 `exit`/`close` 就去 `rmSync(pnpm-lock.yaml)`，会因文件句柄占用抛 `EBUSY`/`EPERM`，导致半回滚。
  - *解决方案*：先发终止信号并 `await waitForChildExit(child)`（必要时 `taskkill /T /F` 杀进程树），确认子进程彻底退出后再执行 `restoreFiles` 与 `rm`；并在测试中用可控替身显式验证顺序。
- **难点 2（`D-2` 已提交但客户端断线重连）**：客户端没收到 200 响应，用同一 `Idempotency-Key` 重试。
  - *解决方案*：因 `committed` 记录已持久化且保存了 `terminalResponse`，宿主重放直接返回原 `httpStatus: 200`、原 `installId` 与原 `ETag`，**不启动 pnpm、revision 不再次自增**。

#### 5. 测试与验证
- **测试文件**：`packages/platform/compat/tests/bundle-installer.spec.ts`、`packages/platform/app-boot/tests/select-bundle.spec.ts`（`T1`, `T2`）
- **必测黄金样例（`D-1`, `D-2`, `T2`）**：
  - `T2`：`selectBundle` 幂等性（已是目标态不改 revision/文件）、保持既有 bundles 顺序、未知包拒绝（`not-bundle`）、按 §5.2 顺序层叠校验。
  - `D-1`（分别覆盖“已有 lockfile”和“原本无 lockfile”两个分支）：可控 pnpm 替身改写 `package.json` 且日志已写 `installing` 时强杀进程 → 重建实例以同 profile 启动恢复 → 同幂等键重发两次 → 再发同键不同版本请求。
    - *断言*：`package.json` 原字节 SHA-256 还原、原本缺失的 lockfile 被删除、无幽灵 `active`、`revision` 保持初始 `7`、两次同键同请求均返回同一 `installId` 与补偿终态、pnpm 总调用次数 **严格为 `1`**、同键异版本请求返回 `409`。
  - `D-2`：完整提交至 `committed`（`revision` 7→8）但在返回响应前模拟断线 → 重启后原键重发 → *断言* 返回原 200 状态、同 `installId`、`revision` 保持 `8`、pnpm 总调用次数 **严格为 `1`**。
- **执行命令**：
  ```powershell
  pnpm exec vitest run packages/platform/compat/tests/bundle-installer.spec.ts packages/platform/app-boot/tests/select-bundle.spec.ts --maxWorkers 1
  ```

#### 6. 小切片交付标准
- `PluginManager` 与 `app-boot/profile.ts` 彻底消除 `dsh`/`tzs` 清单裂脑；
- `T1`（除路由外核心逻辑）与 `T2` 全绿，`D-1`（双 lockfile 分支）与 `D-2` 实测全绿；
- Windows 路径含空格的测试目录安装与回滚通过。

---

### 小切片 S17.4：三条 Bundle API、卸载及旧入口适配

#### 1. 基本信息
- **所属阶段 / 大切片**：施工阶段二 / `S17 安装、卸载和层叠写入口`
- **编号与名称**：`S17.4` 三条 Bundle HTTP API、卸载及旧入口适配
- **开发目标**：完成 `D3`（`routes.ts` 新增 `GET/POST/DELETE /api/v1/plugins/bundles`）与 `D15`（旧 `POST /api/v1/plugins/install` 接通 `D1` 执行器），并在 `apps/desktop-host/src/index.ts` 将真实管理端口注入 `startHost`。
- **解决的问题**：目前管理 API 仅有只读 `/plugins` 与内存审批桩 `/plugins/install`，缺少规范化的 Bundle CRUD、乐观锁 ETag、180s 超时窗口及真卸载补偿能力。
- **前置依赖**：`S17.3` 全部交付标准通过。
- **涉及模块**：`packages/orchestration/api/src/routes.ts`、`packages/orchestration/contracts/src/`、`packages/platform/compat/src/installer.ts`、`apps/desktop-host/src/index.ts`。

#### 2. 开发前调查
1. 阅读 `packages/orchestration/api/src/routes.ts:104-250, 1050-1070, 1770-1850`：确认路由分发器结构、Bearer/Same-Origin 鉴权、`TICKET_READ_PRINCIPALS`/`HUMAN_PRINCIPALS` 常量以及 `PluginManagementPort` 定义位置。
2. 阅读 `packages/orchestration/api/src/server.ts`（或 `routes.ts` 中默认 `requestTimeoutMs` 处）：核对默认 30s 超时如何被按路由覆盖为 180s（`POST/DELETE /plugins/bundles` 专用）。
3. 阅读 `apps/desktop-host/src/index.ts:340-346, 575-590`：确认现 `new PluginInstaller({ resolver })` 装配位置。

#### 3. 具体实施步骤
- **Step 1：定义卸载（`removeBundle`）与 `BundleRow` 投影**
  1. 在 `bundle-installer.ts` 实现 `listBundles(profileDir)`：结合 `operations.json`、`profile` 清单、`node_modules` 与运行中 Fiber 投影 `BundleRow[]`（最多 64 项，**不接受分页 query，传非法 query 抛 400**；已选按叠加顺序、其余按包名代码点顺序；`active` 仅当“已选 + 包可解析 + 无预检错 + 必需入口全真实激活”时为 `true`；缺失 `patchPath`/`lastError` 用 `null`）。
  2. 实现 `removeBundle(name, options)`：
     - 目标不存在且未安装且无匹配旧幂等键 → 404 `bundle-not-found`；
     - 锁内快照 + 校验 `If-Match`；
     - **内置 bundle（`source === 'builtin'`）**：仅取消选择并释放对应 Fiber/入口，**严禁调用 `pnpm remove` 删除安装包自带文件**；
     - **外部 installed bundle**：先取消选择与释放 Fiber（确认释放干净），再执行 `pnpm remove <name>`；任一步失败按快照恢复选择、文件与运行态，**绝不能把半卸载报成 `removed`**。
- **Step 2：扩展 `PluginManagementPort` 与 `routes.ts` 三路由**
  1. 在 `routes.ts` 为 `PluginManagementPort` 增加可选方法：`listBundles()`、`installBundle(...)`、`removeBundle(...)`。
  2. 挂载路由：
     - `GET /api/v1/plugins/bundles`（读权限：`root_user` / `admin` / `watchdog`，限时 30s）：未连接执行器仍可返回空 `{ items: [] }` 或 503（按初始化状态）；成功设响应头 `ETag: "\"<revision>\""`；
     - `POST /api/v1/plugins/bundles`（写权限：`root_user` / `admin`，限时 **180s**）：解析 `If-Match`、`Idempotency-Key` 与 JSON body；**若未连接执行器必须返回 `503 bundle-management-unavailable`（严禁返回虚假 `applied`）**；成功返回 200 `{ status, row, restartReason? }` + 新 `ETag`，或 202 `{ status: 'pending-approval', installId, permissions }`；
     - `DELETE /api/v1/plugins/bundles/{name}`（写权限：`root_user` / `admin`，限时 **180s**）：`decodeURIComponent` 单段包名（如 `%40example%2Ftzs-tools`），校验合法包名后执行删除，返回 200 `{ status: 'removed' }` + 新 `ETag`。
- **Step 3：旧入口 `POST /api/v1/plugins/install` 接通执行器（`D15`）**
  1. 修改 `packages/platform/compat/src/installer.ts`：保留 `{ spec: string }` 入参（长度 1–500）与 `{ installId, status: 'pending-approval' | 'installing' }` 返回契约，将 `onInstall` 与操作记录委托给同一个 `BundleInstaller` 执行，若执行器处于 `recovery_required` / 格式拒绝状态同样返回 `503`。
- **Step 4：接入 `desktop-host/src/index.ts`**
  1. 在 `desktop-host` 启动时对当前活动 profile 构造 `BundleInstaller` 实例（先调用 `reconcileOnBoot()` 完成恢复），注入 `startHost` 的 `pluginInstaller` 与 `workbench` 管理端口。

#### 4. 技术难点与解决方案
- **难点 1（scoped 包名 URL 编码与路由正则匹配）**：`DELETE /api/v1/plugins/bundles/%40example%2Ftzs-tools` 在某些 HTTP 解析器若先 `decodeURIComponent` 全路径再切分段，会把 `%2F` 拆成两段导致 404。
  - *解决方案*：在 `routes.ts` 路由分段切分**之前**或按原始 `pathname.split('/')` 提取第 4 段后再对该单段调用 `decodeURIComponent`，并校验解码后只含合法 npm 包名字符。
- **难点 2（请求 180s 超时但 pnpm 仍卡住或正在最后写入）**：HTTP 连接超时断开不代表服务端能随意丢锁或留半截文件。
  - *解决方案*：HTTP 超时仅向调用方返回 `504`，锁内任务通过 `AbortSignal` 传给 pnpm，待子进程退净且补偿/提交落盘后再释放锁；客户端用同一 `Idempotency-Key` 重查即可拿到真实终态。

#### 5. 测试与验证
- **测试文件**：`packages/orchestration/api/tests/bundles-api.spec.ts`（`T3`）
- **必测矩阵**：
  1. 鉴权矩阵：`watchdog` 调 `GET` 200、调 `POST/DELETE` 401；无 Token / 缺 `X-Tzs-Request` → 401；
  2. 执行器未连接时 `POST/DELETE` 返回 `503 bundle-management-unavailable`；
  3. 空 profile `GET /bundles` → `200 { items: [] }` + `ETag: "1"`；传非法 `?page=1` → `400`；
  4. `POST` 完整状态码：`202`（需审批）、`200`（`applied` / `restart-required` / `overridden` / `cancelled`）、`409`（已装 / `stale-revision` / 幂等键冲突）、`422`（不兼容 / 缺 patch / `not-bundle`）、`503`（D-3 未来格式）；
  5. `DELETE /bundles/%40example%2Ftzs-tools`：成功 `200 { status: 'removed' }` + 新 `ETag`；删不存在包 `404`；删内置包不删磁盘文件且 `selected: false`；模拟删除时 pnpm 失败 → 恢复选择与运行态，不报 `removed`；
  6. 旧入口 `POST /api/v1/plugins/install` 回归：返回 `{ installId, status }` 且实际落到统一包层。
- **执行命令**：`pnpm exec vitest run packages/orchestration/api/tests/bundles-api.spec.ts --maxWorkers 1`

#### 6. 小切片交付标准
- 三条 Bundle HTTP 路由 + 旧 `/plugins/install` 兼容适配全部落地；
- `T3` 全绿（含所有状态码与权限/并发分支）；
- 同步更新 `packages/orchestration/contracts/` 与 API 文档注释，无 TS 编译错误。

---

### 小切片 S17.5：安全诊断、黄金样例 D 与 M1 安装复测

#### 1. 基本信息
- **所属阶段 / 大切片**：施工阶段二 / `S17 安装、卸载和层叠写入口`
- **编号与名称**：`S17.5` 安全诊断脱敏、黄金样例 D 与 M1 安装复测
- **开发目标**：打通 `profiles/<p>/.plugin-manager/logs/operation-<installId>/pnpm.log` 持久化日志、接入 `@tzs/outbound-guard` 全路径脱敏、向 `/api/v1/health` 暴露 Bundle 运行健康统计，并实走 `M1` 安装全链与 `M3` 杀进程回滚验收。
- **解决的问题**：防止第三方错误、嵌套 `cause` 或子进程 stderr 将 Bearer Token、模型凭据或配置正文写入磁盘日志或 `/health` 响应；补齐 S16 留待 S17 验证的“管理安装入口 M1 全路径”。
- **前置依赖**：`S17.4` 全部交付标准通过。
- **涉及模块**：`packages/platform/compat/src/bundle-installer.ts`、`packages/platform/outbound-guard/`、`packages/orchestration/core/src/health.ts`、`packages/orchestration/api/src/routes.ts`。

#### 2. 开发前调查
1. 阅读 `packages/platform/outbound-guard/src/` 与 `packages/platform/telemetry/src/`：核对既有脱敏正则、安全字段投影函数及日志保留策略（默认 7 天）。
2. 阅读 `packages/orchestration/core/src/health.ts` 与 `routes.ts` `/api/v1/health` 处理分支：核对既有健康板结构，确保追加字段不破坏已有字段兼容性。
3. 核对 `TZS-SPEC-19 §4.4.1` 与 `§12.0.2` 脱敏要求：必须过滤 `Bearer spec19-test-auth`、`spec19-test-model-secret`、`spec19-test-prompt-private`、`spec19-test-config-private` 等敏感样本。

#### 3. 具体实施步骤
- **Step 1：实现安全诊断投影器与 `pnpm.log` 落盘**
  1. 在 `bundle-installer.ts` 编写 `projectSafeDiagnostics(raw)`：递归检查 `error.message`、嵌套 `error.cause`、`stdout`/`stderr`、对象枚举值，调用 `@tzs/outbound-guard` 掩码替换凭据与 Bearer 模式，无法安全序列化的复杂对象直接省略。
  2. 每次操作将脱敏后日志写入 `profiles/<p>/.plugin-manager/logs/operation-<installId>/pnpm.log`（结构化 JSON Lines，含 `utc`、`traceId`、`installId`、`phase`、`result`、`durationMs`、`retryable`）；按已有保留策略（缺省 7 天）清理过期日志目录。
- **Step 2：挂载 `/api/v1/health` Bundle 聚合统计**
  1. 在 `HealthBoard` / `queries.health()` 中追加 `bundles` 健康分节：包含各状态计数（`active` / `disabled` / `failed` / `client_mounting` 等）、`installFailures`、`rollbacks`、`recoveryRequired`、`mountTimeouts` 计数；若执行器缺失或处于 `recovery_required` 则标记 `degraded`。
  2. **严格禁止任何指标标签携带用户路径、会话 ID 或凭据**。
- **Step 3：端到端执行黄金样例 D、M3 与 M1 安装路径（严格遵守 R15）**
  1. 用 `robocopy /E /SJ` + junction 重指把本地 `dsh-connect-workbuddy@5.18.2` 复制到临时隔离目录 `.tmp-qa/s17-wb/`，再离线 `npm pack` 生成 `.tgz` 或本地路径；记录源目录前后顶层清单与 mtime（证明零修改）。
  2. 通过真实 Host `POST /api/v1/plugins/bundles`（携带 `If-Match` 与 `Idempotency-Key`）装入，验证走完“审批（如需）→ pnpm → selectBundle → Host Fiber → Client Slot → `active`”，再卸载验证还原。
  3. 实杀真实 pnpm 子进程（M3），检查 `package.json` 与 `pnpm-lock.yaml` 字节级恢复。

#### 4. 技术难点与解决方案
- **难点 1（错误对象嵌套 `cause` 或 `AggregateError` 绕过单层正则脱敏）**：Node 24 的 `fetch`/`spawn` 错误经常在 `error.cause` 或 `error.errors[]` 内携带完整配置对象。
  - *解决方案*：深度遍历（限深度 6、防循环引用 `WeakSet`）收集安全白名单字段（`name`, `code`, `errno`, `syscall`, `exitCode`）并对所有提取出的字符串统一过脱敏器，超出深度或非白名单对象字段直接丢弃为 `"[omitted]"`。

#### 5. 测试与验证
- **执行命令**：
  ```powershell
  pnpm exec vitest run packages/platform/compat/tests/bundle-installer.spec.ts packages/platform/app-boot/tests/select-bundle.spec.ts packages/orchestration/api/tests/bundles-api.spec.ts --maxWorkers 1
  ```
- **必过断言清单**：
  1. `T1` / `T2` / `T3` 全数通过（0 skip）；
  2. `D-1` / `D-2` / `D-3` 全部通过；
  3. 故障注入合成敏感标记（`Bearer spec19-test-auth`、`spec19-test-model-secret`、`spec19-test-prompt-private`、`spec19-test-config-private`）进入 stderr、错误 message、嵌套 `cause` 后，**`pnpm.log`、HTTP 错误 JSON、`/api/v1/health` 均零命中原值**，但 `traceId`、`installId`、`failedAt` 可精确对账；
  4. `M1` 经管理安装接口装入真实 WorkBuddy（隔离副本）达到 `active` 与角标渲染，`M3` 杀 pnpm 后原字节恢复；
  5. **测试结束立刻清理 `.tmp-qa/` 临时副本**，复核 `D:\DeepSeek_Harness_tools` mtime 未变。

#### 6. 小切片交付标准
- `T1`、`T2`、`T3` 全绿，`M1`（安装入口）、`M3`、`D-1..D-3` 归档进 `docs/acceptance/`；
- `S17` 全片出口闭合，具备进入 `S18.1` 的条件。
