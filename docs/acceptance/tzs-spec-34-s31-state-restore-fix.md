# Tzs v0.3.x · S31 修复验收：恢复预检原态、编排库 schema、桌面凭据默认覆盖

本文件是 PR #34 验收发现的三项缺口的修复记录。PR #34（分支 `qa/v03-s31-cross-user-restore`，证据提交 `c673363`）记录了缺口本身；本文件记录修复、复测与签收结论。

| 项 | 值 |
| --- | --- |
| 工作树 | `D:\MyProject\Test.Project\personal-agent\work\v03-fix-s31-state-restore` |
| 分支 | `fix/v03-s31-state-restore` |
| 基线 | `main` @ `260ecb1727677df69a3da19b66b19323292c4cbc` |
| 关联 PR | #34（缺口来源，不合并同一分支） |
| 主机 | Windows，单机；node v24.22.3，pnpm 11.28.5 |

§1–§9 记录第一轮（三项缺口）。§10 记录第二轮（S31 复验提出的两个阻塞），其验收基线是 `67f4be8`。

## 1. 环境：两个真实 Windows 用户（与 PR #34 同一对账号）

| 角色 | 账户 | SID | 状态目录 |
| --- | --- | --- | --- |
| 源（A） | `神威\Administrator` | `S-1-5-21-2039498360-3151430911-2420561905-500` | `D:\s31-qa\src-fix` |
| 目标（B） | `神威\qa_s31_probe2` | `S-1-5-21-2039498360-3151430911-2420561905-1003` | `D:\s31-qa\dst-fix` |

B 由 `Start-Process -Credential ... -LoadUserProfile` 启动，进程令牌 SID 为 …-1003。DPAPI 用户主密钥绑定令牌 SID，故跨 SID 的失败/成功边界与跨机同源。

B 侧运行 CLI 必须传 `--passphrase-file`：不传会走 TTY stdin 而阻塞。口令文件以 `icacls /grant '*S-1-5-21-...-1003:R'` 单独授权。

CLI 以 esbuild 打成单文件（`D:\s31-qa\bin\tzs-fix.mjs`，1,638,338 B，SHA-256 `25407134e484a62ebe437f3c0c72ca89d895364f1a58d03b4be0c553f1c2a44f`），因为 `node_modules` 深层文件 ACL 只授 `Administrator`，B 无法直接 import 工作树依赖。

## 2. 源端状态（真实模块铸造，非手搓表）

`Store`（orchestrator，`SCHEMA_VERSION=11`，版本写在 `kv` 表）、`AgentRunStore`（workspace 记为 `C:/previous-machine/workspace`）、`AmeMemoryStore`（AME v2，一条 episode）、手建 `sessions.sqlite` 与 `sessions/conversation.jsonl`、`config.json`，外加**真实 `CredentialVault`**：

```ts
new CredentialVault({ baseDir: join(stateDir, 'llm', 'our-free-model', 'vault'), sealer: backend })
  .save({ accountId: 's31-desktop', provider: 'openai-compatible', data: { apiKey, baseUrl } })
```

落成 `llm/our-free-model/vault/s31-desktop.json`（783 B）：整条 `StoredCredential` 记录，`data` 字段是 `format: 'tzs-os-sealed/v1'`、`backend: 'win32-dpapi'`、`keyScope: 'current-user'` 的信封。**注意这与旧 `credentials.json` 的「name → envelope 平面映射」是两种形状**，是第 3 项修复的核心。

## 3. 源端备份（活跃 SQLite，无 `--credentials` 参数）

```
tzs backup D:\s31-qa\out2\state-fix.tzs-backup --state-dir D:\s31-qa\src-fix --json
```

`BACKUP_EXIT=0`。归档 427,853 B，**SHA-256 `520d11ae9d200a713f465825160333a447f502777c572194322798b4045e5644`**。

manifest `schemaVersions`：

| 库 | 版本 | 来源 |
| --- | --- | --- |
| `orchestrator.sqlite` | **11** | `kv` 表 `store.schema` |
| `agent-runs.sqlite` | 1 | `PRAGMA user_version` |
| `sessions.sqlite` | 0 | `PRAGMA user_version` |
| `memory/ame.sqlite` | 2 | `PRAGMA user_version` |
| `autoloop.sqlite` | 0 | `PRAGMA user_version` |

修复前此处是 `orchestrator.sqlite: 0`（见 PR #34 §8 第 2 条），修复后记 11。

`sealedCredentialCount: 1`，且 `manifest.files` 只有 7 项——**vault 记录不在 files 里**（凭据只进容器，不进清单）。修复前该值为 0：默认只找 `credentials.json`，而真实宿主凭据根本不在那里。

明文泄漏扫描（在归档字节中搜索）全部 `false`：口令、`sk-` 形式的 apiKey、`C:/previous-machine`、`src-fix`、DPAPI 密文前缀 `AQAAANCMnd8BFdERjHoAwE`。

篡改件（翻转末字节）SHA-256 `aac131a1f6c1190ee88cb4210a09b5eccc187a39f60053a26cf00a4b6ad01b3d`。

## 4. 目标端：B 的 `tzs restore`（真实跨 SID）

```
tzs restore D:\s31-qa\out2\state-fix.tzs-backup --target D:\s31-qa\dst-fix \
  --map-workspace C:/previous-machine/workspace=D:\s31-qa\workspace \
  --passphrase-file <file> --json
```

```json
{"ok":true,"dryRun":false,"restoredFiles":[
  "orchestrator.sqlite","agent-runs.sqlite","sessions.sqlite","memory/ame.sqlite",
  "autoloop.sqlite","config.json","sessions/conversation.jsonl",
  "llm/our-free-model/vault/s31-desktop.json"],
 "safetyDir":"D:\\s31-qa\\dst-fix\\restore-before-2026-12-03T12-15-25-217Z-6bfdf79b",
 "missingWorkspaces":[]}
```

8 个文件落位，含 vault 记录。

### 4.1 恢复后在新进程里验证（模拟重启后读取）

| 检查 | 结果 |
| --- | --- |
| 密封后端 | `win32-dpapi`，`isAvailable: true`（B 自己的密钥） |
| 五库 `PRAGMA quick_check` | 全部 `ok` |
| `orchestrator.sqlite` | 16 张表，schema **11**，来源 `kv` |
| `agent-runs.sqlite` / `sessions.sqlite` / `memory/ame.sqlite` / `autoloop.sqlite` | 5/1、1/0、10/2、1/0（表数/版本，来源 `user_version`） |
| 路径重映射 | `config.workspace` = `D:\s31-qa\workspace`（原 `C:/previous-machine/workspace`） |
| vault 记录 | `accountId: 's31-desktop'`，`backend: 'win32-dpapi'`，`unsealed: true` |
| 受控鉴权调用 | `authHeaderMatches: true`、`requestMentionsModel: true`、`streamedText: 's31-fix-ok'` |
| 源机记录在 B 下 | `opened: false`，`code: 'OS_SEAL_DECRYPT_FAILED'` |

最后一行是「真的重密封了」的证否证据：A 封的原始记录在 B 下解不开；能解的是 restore 期间用 B 的 DPAPI 重新封的那份。

受控鉴权调用用本地 stub HTTP 端点（校验 `Authorization: Bearer <key>` 后回 SSE），经 `createOpenAICompatibleProvider` 发起并消费流——不访问外网供应商，不消耗真实密钥。报告里的 `Bearer <redacted>` 是脱敏后的记录，原文只存在于内存。

## 5. 拒绝与回滚矩阵（B 身份，7 例）

前态由子进程以 WAL + `wal_autocheckpoint=0` 写入后 `process.exit(0)` 崩溃退出，从而**真实留下 `-wal`/`-shm`**（每库侧车共 10 个）。比对在持有者仍持有锁时取快照，避免把持有者自己 close 时的 checkpoint 记到 restore 头上。

| 场景 | 错误/结果 | 目标文件差异 |
| --- | --- | --- |
| 任何文件落位前失败 | `restore failed and the previous state was rolled back` / E29 | `[]` |
| 部分文件落位后失败（第 3 个文件） | 同上 | `[]` |
| 错误口令 | `backup container cannot be opened: wrong passphrase or corrupted file` | `[]` |
| 篡改归档 | 同上 | `[]` |
| 编排库 schema 更新（目标 `kv`=12） | `refusing to restore orchestrator.sqlite: the archive holds schema 11 but this machine already runs 12` | `[]` |
| 目标库被占用（`BEGIN IMMEDIATE`） | `cannot restore: agent-runs.sqlite is in use by another process; close it and retry` | `[]` |
| 正常恢复 | 8 文件落位，safety 13 项，`orchestratorKvSchema: 11`，`missingWorkspaces: []` | — |

`differing: []` 的含义：恢复前快照的每个文件（含 `-wal`/`-shm`）在恢复后存在性与 SHA-256 均一致。**Windows 对被 `BEGIN IMMEDIATE` 持有的库施加强制锁**，该库本身 `readFileSync` 直接 `EBUSY`，故两份快照对它是 `sha256: null` + 同 size；其余文件逐字节比对。这是平台上限，不是放宽。

### 5.1 第 1 项修复的直接证据

修复前（PR #34 §5 记录）：让 `beforePlace` 无条件抛错、任何文件都不落位时，目标的 10 个侧车全部消失、五主库字节全变——变化只能归因于预检。

修复后：同一构造下 `differing: []`，10 个侧车全部在场。

机理与实测：`isDatabaseInUse()` 要拿写锁才能看见并发写者，而 SQLite 在最后一个写锁连接关闭时会合并并删除 `-wal`。现状代码用 `BEGIN EXCLUSIVE; ROLLBACK`，注释曾声称「`ROLLBACK` 而非 `COMMIT` 就不会 checkpoint」——实测证伪：

```
wal+shm   open_close            preserved=true
wal+shm   lock_read             preserved=false  removed=[db.sqlite-wal]
wal+shm   lock_begin_rollback   preserved=false  removed=[db.sqlite-wal]
wal+shm   readonly_lock_read    preserved=true   verdict=disk I/O error
main_only lock_read             preserved=true
```

同时占用检测能力矩阵（另一进程持 `BEGIN IMMEDIATE`）：

```
busy=true  open_close  verdict=FREE            ← 检不出
busy=true  read_only   verdict=FREE            ← 检不出
busy=true  lock_read   verdict=database is locked
```

两者夹住一个结论：没有任何一种打开方式既能检出占用又不碰字节。因此修复取「先捕获、再探测、后回填」：

1. `probeTargetDatabase()` 对**每个**目标库单独捕获 `-wal`/`-shm` 与主库字节，探测后立刻回填——逐个而不是整批，是因为后面的库抛出时前面的空闲库不能被留在 checkpoint 状态；
2. 探测本身改为 `locking_mode = EXCLUSIVE` + 一条读查询（**不 `BEGIN`**），空闲库被改写的 `-wal` 由第 1 步回填补齐；
3. 回填有守卫 `if (!busy)`：**被占用的库不写回**——SQLite 在那里什么都没改，也写不进去（Windows 会拒绝 rename，实测 `EPERM ... .tmp`，这是第一版的失败原因）；
4. `assertHostSchema` 也会打开目标库，故整批 `captureTargetDatabases()` 紧接着它之后、`mkdir(safetyDir)` 之前由 `restoreOriginals()` 回填一次；外层 `catch` 同样回填，保证任何拒绝路径都不留 checkpoint；
5. swap 锁内再跑一次 `assertTargetIdle`，覆盖「预检通过到第一次 `moveAside` 之间 Host 启动」的窗口。

## 6. 三项修复的实现

### 6.1 预检保持目标原态（R20）

`packages/platform/state-backup/src/restore.ts`：新增 `probeTargetDatabase`（逐库捕获—探测—回填，`!busy` 守卫）、`captureTargetDatabases` / `restoreTargetDatabases`（整批捕获与回填，含 `atime`/`mtime` 还原），主流程在 `assertHostSchema` 之后、`mkdir(safetyDir)` 之前调用 `restoreOriginals()`，外层 `catch` 同样调用；swap 锁内再探一次。

`packages/platform/state-backup/src/sqlite.ts`：`isDatabaseInUse` 从 `BEGIN EXCLUSIVE; ROLLBACK` 改为 `locking_mode = EXCLUSIVE` + `SELECT COUNT(*) FROM sqlite_master`，注释按实测重写。

### 6.2 校验编排库的真实 schema

`sqlite.ts` 新增 `declaredSchemaVersion()`：先看有无 `kv` 表，有则读 `store.schema` 行并 `JSON.parse`，否则回落 `PRAGMA user_version`。`readDatabaseHealth` 与 `readSchemaVersion` 共用它。

`restore.ts` 新增 `LEGACY_UNRECORDED_SCHEMA = 0`：历史归档把编排库版本记 0（旧写入者只读 pragma），把 0 视为「写入者不知道」，实际版本从**已过完整性校验的暂存副本**读，故旧归档仍可恢复且仍受真实版本保护。

三例覆盖：归档记 11 / 同版本恢复成功 / 目标 12 时拒绝且原态保持；另有「历史归档记 0 仍可恢复」。

### 6.3 默认覆盖桌面凭据

`packages/platform/state-backup/src/paths.ts`：新增 `STATE_CREDENTIAL_FILES = ['credentials.json']` 与 `STATE_CREDENTIAL_DIRS = ['llm/our-free-model/vault']`（桌面 Host 的真实 vault，见 `apps/desktop-host/src/llm-runtime.ts`），以及 `collectCredentialInventory()`。

`seal.ts`：识别两种磁盘形状——平面信封映射，与 vault 的「整条记录、`data` 内是信封」。后者把记录原样带走、只把 `data` 换成明文；重密封时把新信封塞回 `data`，输出与 `CredentialVault.writeAccount` 同格式（含尾换行）。判定要求 `accountId` 非空字符串且 `data` 是信封，避免把「凭据名叫 `data`」的平面映射误判。

`archive.ts`：`ArchivedCredentials` 加 `kind: 'envelope-store' | 'vault-record'`，`credentials` 从单值改为数组以支持一目录多记录。旧归档（无 `kind`、单对象）仍解析为 `envelope-store`。

`snapshot.ts` / `index.ts` / `apps/cli/src/commands/backup.ts`：默认走 `collectCredentialInventory`；新增 `--credentials-file <path>` 用于只导单个文件；stderr 提示从 `credentials.json was left out` 改为 `credentials were left out`。

明文只在内存：staging 目录在成功与失败路径都删除，容器外不留凭据文件。

## 7. 测试层

| 套件 | 例数 | 结果 |
| --- | --- | --- |
| `packages/platform/state-backup/tests`（4 文件，含新增 `state-backup-s31.spec.ts` 11 例） | 26 | 全绿，2.10 s |
| `apps/cli/tests`（8 文件，`backup.spec.ts` 增至 15 例） | 77 | 全绿，10.09 s |
| 两者合并 | 103 | 全绿，10.31 s |
| `apps/cli/tests/v03-maintenance.e2e.spec.ts`（S/R/T） | 3 | 全绿，5.06 s |
| `tsc -p packages/platform/state-backup/tsconfig.json --noEmit` | — | 0 错 |
| `tsc -b apps/cli/tsconfig.json` | — | 0 错 |
| `oxlint packages/platform/state-backup apps/cli/...`（17 文件） | — | 0 warning / 0 error |
| `check:reuse --since origin/main` | — | PASS（新增文件是 `.spec.ts`，按门禁设计豁免） |

新增 11 例覆盖：预检拒绝时主库与侧车逐字节一致、带遗留 `-wal` 的空闲目标不被改动、部分落位后回滚逐字节、错口令与篡改不动目标、`kv` 版本被记录、同版本恢复成功、目标更新时拒绝且原态保持、历史归档记 0 仍可恢复、vault 记录往返（含源机解不开）、旧 `credentials.json` 归档仍可读、多账户全带走。

新增 2 例 CLI 测试用**真实 DPAPI**（`resolveOsSealBackend()`）：不带 `--credentials-file` 时 vault 记录被带走且归档内搜不到明文、恢复后本机可解；带 `--credentials-file` 时只带该文件。

## 8. 与规格逐条对照（M19 / 样例 S）

| 要素 | 要求 | 本次证据 | 结论 |
| --- | --- | --- | --- |
| 活跃导出 | SQLite 活跃时在线页拷贝成功 | §3 五库 + 真实 vault 一次导出，`BACKUP_EXIT=0`，`sealedCredentialCount=1` | 通过 |
| 占用拒绝 | E29 | §5 目录锁 与 库锁（`BEGIN IMMEDIATE`）两种，文案各自具体 | 通过 |
| 注入失败回滚 | 完整回滚含 `-wal`/`-shm` | §5 两例（落位前 / 部分落位后）`differing=[]`，10 个侧车全在 | 通过 |
| 换目录还原 | 自动路径重映射 + 凭据重密封 | §4 重映射命中；vault 记录在 B 下可解、A 的记录在 B 下 E19 | 通过（真实 SID 边界） |
| R16 单写者/原子性 | 不绕过目录锁、不损坏编排库 | §5 目录锁拒绝；§4 `orchestrator.sqlite` schema 11 完好 | 通过 |
| R17 明文零暴露 | 归档、日志、错误不泄漏 | §3 五个 needle 全 `false`；§4 报告只出现 `Bearer <redacted>` | 通过 |
| R20 原态保留 | 替换前先存 safety、失败全回滚 | §5.1 预检零副作用 + 两例逐字节回滚 | 通过 |
| SYS-20 跨机凭据 | 换机不再报 E19 | §4 重密封后 B 可解；A 原记录在 B 下 `OS_SEAL_DECRYPT_FAILED` | 通过 |

**M19 / 黄金样例 S 结论：签收。** 三项缺口均已修复并有可复核证据，R20 与 M19/S 全部要素在本轮真实双用户复测中通过。

### 8.1 CI（本提交 `6518c7b`）

run `47108406584` — https://github.com/InfoScout-X/Tzs/actions/runs/47108406584

| job | 结果 |
| --- | --- |
| `gates (windows-latest, 24)` | success |
| `gates (ubuntu-latest, 24)` | success |

前两次失败与本次修复无关，记录在此以免被误读为回归：

- run `47107079696`（`5401822`）被 `concurrency: cancel-in-progress` 取消，属正常调度。
- run `47107471801`（`6c6399d`）两个 job 同因 4 条类型错误失败，全在测试源码：
```
state-backup-hardening.spec.ts(202,62): TS2322: Type 'null' is not assignable to type 'readonly ArchivedCredentials[]'.
state-backup-hardening.spec.ts(229,71): TS2322: 同上
state-backup-s31.spec.ts(287,5): TS2532: Object is possibly 'undefined'.
state-backup.spec.ts(229,62): TS2322: 同上
```
  成因是 `ArchivePayload.credentials` 由 `ArchivedCredentials | null` 改为 `readonly ArchivedCredentials[]`，三处 crafted 归档仍传 `null`；篡改行在 `noUncheckedIndexedAccess` 下索引可能为 `undefined`。`6518c7b` 改为传 `[]`，并把篡改改写为 `writeUInt8`。
- **教训**：包内 `tsc -p packages/platform/state-backup/tsconfig.json --noEmit` 通过**不代表** CI 通过——CI 的 `host-check` 门用 `tsc -p tsconfig.host.json`，会把 `tests/` 一并纳入。改动本包须用 aggregate 配置自查。

## 9. 未做、阻塞与残留风险

- **独立第二台物理设备**：本机只有一台 Windows，按任务约定记为**阻塞**。用两个真实 Windows 用户（不同 SID、不同 DPAPI 主密钥、不同状态目录）替代；硬件差异（磁盘、时钟、卷标）未覆盖。
- **与 PR #34 分支上的并行修复重复**：`qa/v03-s31-cross-user-restore` 在 `c673363` 之后多出 `be9c643`（同样处理这三项）。两者取舍不同，需负责人裁定合并方向：
  - 凭据覆盖：`be9c643` 要求显式 `--credentials <目录>`，并把「默认该指哪个 vault」交叉记录给 S24；本分支让**默认**就覆盖 `llm/our-free-model/vault`（正是任务第 3 条「默认 CLI 备份覆盖桌面凭据」的字面要求），`--credentials-file` 只作收窄。
  - 预检保态：`be9c643` 在 `sqlite.ts` 内做「快照—探测—回填」，对空闲库有效；本分支额外用 `if (!busy)` 守卫**避免向被占用的库写回**（Windows 会 `EPERM` 拒绝 rename），逐库处理以免某个忙库让前面的空闲库留在 checkpoint 状态，并在 swap 锁内再探一次。
  - 归档格式：`be9c643` 用「模板 + 槽位」递归替换，通用性更强但格式改动更大；本分支用 `kind` 区分两种形状，旧归档零改动可读。
- **本地 e2e 未全跑**：`desktop` / `updater` 系 e2e 需要全量 `pnpm run build`（本工作树未做），本地 6 个文件因 `Cannot find module ...lib/index.js` 失败，与本次改动无关。CI 会全跑。
- **残留窗口**：预检保态是「捕获—探测—回填」，若进程恰在探测与回填之间被杀，目标库的侧车可能已被 checkpoint。窗口是一次读查询之内，数据不丢（WAL 内容并入主库），但该窗口内 R20 的「不改目标字节」不成立。swap 锁内二次探测缩小的是另一个窗口（预检到置換），两者不重叠。
- **供应商真实端点**：以本地 stub 验证鉴权与流式消费，未向外网供应商发请求。
- **跨用户测试材料**：源/目标状态目录、归档、报告保留在 `D:\s31-qa\`，只含本次测试凭据。主机上遗留弱口令测试账户 `qa_s31_probe2`，需手动回收。

## 10. 第二轮：S31 复验提出的两个阻塞

验收基线 `67f4be8`（§1–§9 的交付头）。本轮只动 §10 涉及的四份源码、两份测试与本文件。

### 10.1 阻塞一：显式凭据路径被跳过校验

**现象**：`snapshot.ts` 的 `collectCredentials` 首行是 `if (backend === undefined) return []`，位置在一切路径校验之前。没有密封后端的机器（CI 的 Ubuntu runner、无 DPAPI 的容器）上传 `--credentials-file ../missing-credential.json` 会**成功写出**一个 0 条凭据的归档，调用者无从得知凭据没进去。

**修复**（`packages/platform/state-backup/src/snapshot.ts`）：新增 `collectNamedCredentials()`，`collectCredentials` 在可用性短路**之前**先分派给它。它按顺序做三件事：

1. `lstatInside(stateDir, relativePath)` 逐段 lstat——绝对路径、`..`、反斜杠、Windows 保留设备名由既有的 `assertSafeRelativePath` 拒绝；符号链接/junction 由 `lstatInside` 拒绝；不存在返回 `undefined`；
2. 存在但不是普通文件（目录、设备、管道）报错；
3. 通过前两步后才看后端：没有后端抛 `StateSealUnavailableError`（`E18`）。

三类失败都发生在 `createStateBackup` 的 `writeArchive` 之前，所以「新输出路径不产生归档、已有输出文件保持原样」不需要额外代码——`mkdtemp` 的 staging 在 `finally` 里删除，目标文件从未被打开。

| 输入 | 结果 | 归档 |
| --- | --- | --- |
| `--credentials-file ../missing-credential.json` | `E29`，`backup entry "../missing-credential.json" is unsafe: …` | 不产生；已有输出逐字节不变 |
| `--credentials-file pinned/store.json`（不存在） | `E29`，`credentials file "pinned/store.json" is not in the state directory` | 不产生 |
| 显式合法文件、后端不可用 | `E18`，`cannot back up "…": no OS seal backend on this machine` | 不产生 |
| 不指定 `--credentials-file`、后端不可用 | 不报错 | 产生，`sealedCredentialCount: 0`，stderr 提示凭据未进归档 |

文本与 `--json` 两种输出走同一函数、同一错误码，`--json` 时 `{ok:false, code, error}` 的 `code` 为 `E29`/`E18`。

`E18` 是仓库既有的密封错误码（`OS_SEAL_UNAVAILABLE`，与 `credentials-local` 的 `SEAL_UNAVAILABLE` 同值），调用者据此能区分「这台机器不能密封」与「归档坏了」。

### 10.2 阻塞二：默认备份与恢复不覆盖 `llm/.credentials.yaml`

**现象**：桌面 Host 在 `apps/desktop-host/src/llm-runtime.ts` 把 `llm/.credentials.yaml` 交给 `LocalCredentialProvider`；上一轮只覆盖了 `llm/our-free-model/vault/*.json`。用户在 Host 里手填的模型密钥在换机后丢失。

**格式**（用真实 `LocalCredentialProvider` 铸出，非手写）：

```
version: 1
refs:
  OPENAI_API_KEY: tzs-sealed:<base64 of the sealed envelope JSON>
records:
  desktop/s31: tzs-sealed:<base64 of the sealed envelope JSON>
```

两个 `tzs-sealed:` 标量各 390 字符、不折行；缩进两空格。这既不是 `credentials.json` 的「name → envelope」平面映射，也不是 vault 的「整条记录、信封在 `data` 里」——是第三种形状。

**修复**：

- `paths.ts` 新增 `STATE_CREDENTIAL_DOCUMENTS = ['llm/.credentials.yaml']`，`collectCredentialInventory()` 把它并入默认清单。
- `archive.ts` 的 `CredentialStoreKind` 增加 `'yaml-document'`；缺省仍解析为 `envelope-store`，旧归档零改动可读。
- `seal.ts` 新增第三种形状的处理：`parseYamlDocument()`（拒绝非 `version: 1` 布局、未知顶层键、无 section 的缩进行；折行的标量按上一行续接）→ 每个 `tzs-sealed:` 值剥前缀、base64 解码、`backend.unseal` 得到明文；重密封时 `backend.seal` 生成新信封、base64 后加回前缀，`renderYamlDocument()` 按 `refs`/`records` 两段重建文档。

  不引入 `@tzs/credentials-local`：该包的依赖是 `yaml` + `chokidar`，而 `state-backup` 只依赖 `@tzs/atomic-write`/`@tzs/contracts`/`@tzs/error`，加进来会把一个 YAML 解析器与一个文件监视器塞进备份的依赖树。这里需要的能力只有「单行 `key: value`、两空格缩进、两个固定 section」，三十行文本处理即可，故就地实现。`shortcut: 只支持 version: 1 布局，出现旧 flat 布局的 state 目录时必须改用 credentials-local 的迁移逻辑`。

  语义取舍：文件缺失 → 沿用可选状态文件语义（跳过，不报错）；文件存在但标量解不开、或布局不是 `version: 1` → **报错**，绝不在成功归档里悄悄漏凭据。`--credentials-file llm/.credentials.yaml` 仍可把它单独收窄。

### 10.3 本轮复测（第二用户 = `qa_s31_probe2`，SID …-1003）

源端 `D:\s31-qa\src-yaml` 由真实模块铸出：`Store`（`kv` 记 schema 11）、`AgentRunStore`（workspace `C:/previous-machine/workspace`）、`AmeMemoryStore`、`autoloop.sqlite`、`sessions.sqlite`、`sessions/conversation.jsonl`、`config.json`，外加**真实** `CredentialVault`（`llm/our-free-model/vault/s31-desktop.json`）与**真实** `LocalCredentialProvider`（`llm/.credentials.yaml`，1 个 ref + 1 个 record）。

源端文件哈希：

| 文件 | 字节 | SHA-256 |
| --- | --- | --- |
| `orchestrator.sqlite` | 262144 | `8d128d64d4816fee33f0276edceddbfa7fe4a0a1319846c3b8fb01a7b4a3a8aa` |
| `agent-runs.sqlite` | 40960 | `bfb3c7aadb2ab1b54dabf5ebad14ecddbb29fd58ef67d351d54252b1a3975253` |
| `sessions.sqlite` | 12288 | `d638bea6c793404d13e8bb9d9b8c2f0eb7bf16970804de86cdeb892fcdc1e437` |
| `memory/ame.sqlite` | 102400 | `0eb5ae22ea0ac0c427e226a336585a75cfbc01722049f1083dad2c663debb74d` |
| `autoloop.sqlite` | 8192 | `55bc32b64c17cffe10dd9ddb6c73c55fe3fc0420a29af08da50579b974171a8c` |
| `config.json` | 74 | `7bddd5ce77c29862e3c94f2003201fa0a97919f6a4b6cbac932d8cde3dbf6a63` |
| `sessions/conversation.jsonl` | 43 | `9e3e03385cbbd6c09ff22bdbc95f6617cb48d509e4df69c20ea09bd8a9c18017` |
| `llm/.credentials.yaml` | 1327 | `24139e1253c429907b66f6e419f7ff3ed72b7be7b571111c8753fc3c838d37d2` |
| `llm/our-free-model/vault/s31-desktop.json` | 763 | `f3beb4c3b3fcf1262fe14e7d1cd716708ab421f1560ba6f3bc97cc301245f2ca` |

备份（无 `--credentials-file`，`BACKUP_EXIT=0`）：归档 `D:\s31-qa\out4\state-yaml.tzs-backup` 428,112 B，**SHA-256 `6aee16d1fe3d9ca9afe6b0137ffad477fef58174a1e99e4e746c90d0d725f6b9`**；`sealedCredentialCount: 3`（1 ref + 1 record + 1 vault 账户）；`files` 7 项，`manifest.files` 不含 `llm/` 下任何路径（凭据只进容器）；`schemaVersions` 为 `orchestrator 11 / agent-runs 1 / sessions 0 / ame 2 / autoloop 0`。

明文泄漏扫描（逐字节搜归档）全部 `false`：口令、`sk-s31-yaml-ref`、`sk-s31-yaml-record`、`sk-s31-vault-key`、`C:/previous-machine`、`src-yaml`、DPAPI 密文前缀 `AQAAANCMnd8BFdERjHoAwE`。

篡改件（翻转末字节）428,112 B，SHA-256 `ff864973e09a656b2a3430d602440cb33459ddc56db19e097247b120e3b77ffa`。

目标端 `tzs restore --target D:\s31-qa\dst-yaml --map-workspace C:/previous-machine/workspace=D:\s31-qa\workspace --passphrase-file <file> --json`：`ok: true`，9 个文件落位（含 `llm/.credentials.yaml` 与 `llm/our-free-model/vault/s31-desktop.json`），`safetyDir` = `restore-before-2026-12-03T13-49-10-226Z-4849300f`，`missingWorkspaces: []`。

新进程内验证（B 的 DPAPI）：

| 检查 | 结果 |
| --- | --- |
| 独立 `LocalCredentialProvider` 读 YAML | `version: 1`、2 个标量、`resolve('OPENAI_API_KEY')` 命中、`recordKind: 'api-key'` |
| 独立 `CredentialVault` 读 vault | `accountId: 's31-desktop'`，`data` 解出与源端一致的明文 |
| 源机信封在 B 下 | `opened: false`，`code: 'OS_SEAL_DECRYPT_FAILED'` |
| 受控鉴权调用 | `authHeaderMatches: true`，`streamedText: 's31-yaml-ok'` |
| 五库 `quick_check` | 全 `ok`；表数/版本 16/0(kv 11)、5/1、1/0、10/2、1/0 |
| 路径重映射 | `config.workspace` = `D:\s31-qa\workspace` |

同一脚本对 A 的源目录跑一遍作对照：`foreignEnvelope.opened: true`。即 `opened: false` 是跨 SID 造成的，不是脚本噪声。

受控鉴权调用仍是本地 stub HTTP（校验 `Authorization: Bearer <恢复出的 key>` 后回 SSE），不访问外网供应商、不消耗真实密钥；报告里的 `Bearer <redacted>` 是脱敏记录。

### 10.4 旧归档兼容

用 `origin/main` @ `260ecb1` 构建的 CLI（`D:\s31-qa\bin\tzs-origin-main.mjs`）对只含 `credentials.json` 的源目录备份：`BACKUP_EXIT=0`，`sealedCredentialCount: 1`，`schemaVersions.orchestrator.sqlite: 0`（历史归档就是这样记的），归档 427,556 B，SHA-256 `a1772e08e7628cdcf892844f7586f0dee03254fc826038f985e488d6ef9c6dd4`。

用本轮修复后的 CLI 以 B 身份恢复该归档：`ok: true`，8 个文件（含 `credentials.json`）。B 侧 `unseal` 该信封得到与源端一致的明文。**旧格式归档仍可恢复，且顺带覆盖了 `LEGACY_UNRECORDED_SCHEMA` 那条兼容路径。**

### 10.5 拒绝与回滚矩阵（B 身份，7 例，全部 `differing: []`）

前态由子进程以 WAL + `wal_autocheckpoint=0` 写入后 `process.exit(0)` 崩溃退出，真实留下 10 个侧车；快照在持有者仍持锁时取。

| 场景 | 消息 / 码 | 差异 | 残留 |
| --- | --- | --- | --- |
| 任何文件落位前失败 | `restore failed and the previous state was rolled back` / E29 | `[]`，10 个侧车全在 | 无 |
| 部分文件落位后失败 | 同上 | `[]`，10 个侧车全在 | 无 |
| 错误口令 | `backup container cannot be opened: …` / E29 | `[]` | 无 |
| 篡改归档 | 同上 | `[]` | 无 |
| 编排库 schema 更新（目标 `kv`=12） | `refusing to restore orchestrator.sqlite: … already runs 12` / E29 | `[]` | 无 |
| 目标库被占用（`BEGIN IMMEDIATE`） | `cannot restore: agent-runs.sqlite is in use by another process; close it and retry` / E29 | `[]` | 无 |
| 正常恢复 | 9 文件落位，`orchestratorKvSchema: 11`，`credentialsDocumentPresent: true`、`credentialsDocumentScalars: 2` | — | safety 13 项 |

「差异」= 恢复前后每个主库、`-wal`、`-shm` 的存在性与 SHA-256 一致。被 `BEGIN IMMEDIATE` 持有的库在 Windows 上是强制锁，`readFileSync` 直接 `EBUSY`，两份快照对它是 `sha256: null` + 同 size；其余逐字节比对。这是平台上限。

### 10.6 门禁

| 命令 | 结果 |
| --- | --- |
| `vitest run packages/platform/state-backup/tests --pool=threads --maxWorkers=1` | **4 文件 / 36 例 全绿**，2.36 s（`state-backup-s31.spec.ts` 21 例） |
| `vitest run apps/cli/tests --pool=threads --maxWorkers=2` | **8 文件 / 82 例 全绿**，13.51 s（`backup.spec.ts` 20 例） |
| `vitest run packages/credentials/credentials-os-seal/tests --pool=threads --maxWorkers=1` | **2 文件 / 8 例 全绿**，2.13 s |
| `vitest run --config vitest.e2e.config.ts apps/cli/tests/v03-maintenance.e2e.spec.ts --maxWorkers=1` | **1 文件 / 3 例 全绿**，8.03 s |
| `tsc -p packages/platform/state-backup/tsconfig.json --noEmit` | 0 错 |
| `tsc -b tsconfig.host.json`（过滤本包与 `apps/cli`） | 0 条相关错误（余 4 条为 `vendor/hmr` 缺 `@babel/code-frame`/`picomatch` 声明与 `packages/util/tzs-base` 的 junction 重复声明，均与本次改动无关） |
| `oxlint packages/platform/state-backup apps/cli/src/commands/backup.ts apps/cli/tests/backup.spec.ts` | 0 warning / 0 error |

E2E 用的是**当前提交构建**的 CLI：`esbuild apps/cli/src/bin.ts --bundle --platform=node --format=esm --target=node24 --outfile=apps/cli/lib/bin.js`，产出 1.6 MB，`Done in 165ms`。

跨 SID 复验用的 CLI 是同一份源码另打的单文件 `D:\s31-qa\bin\tzs-fix2.mjs`，1,639,296 B，SHA-256 `313815e8c2931798a2c4aeb72e4e3a986e3d564ea9f7ffd2c754aadf250ea716`。

新增用例（相对 §7 的 11 + 15 例）：

- `state-backup-s31.spec.ts` 增 10 例：「显式命名凭据文件先校验」6 例（越界 / 缺失 / 已有输出保持原样 / 链接（Windows 需特权，跳过）/ 无后端 + 合法文件 → `E18` / 无后端 + 未指定 → 0 条仍产出）；「默认导出携带桌面凭据文档」4 例（vault + YAML 同时带且 `sealedCredentialCount: 3`、文档标量解不开时报错且不写归档、非 `version: 1` 布局报错、`--credentials-file llm/.credentials.yaml` 收窄为 1 条）。
- `apps/cli/tests/backup.spec.ts` 增 5 例：真实 DPAPI 写出的 YAML 文档默认被带走并可在恢复后解出、归档不含明文；`--credentials-file` 指名的路径在 text 与 `--json` 两种模式下都校验（越界 / 已有输出保持 / 缺失 / 无后端 → `E18`，无后端那例在 Windows 上 `return` 跳过、**Ubuntu CI 会实际执行**）。

### 10.7 CI（提交 `9bd6a0b`）

run `47121980849` — https://github.com/InfoScout-X/Tzs/actions/runs/47121980849

| job | 结果 |
| --- | --- |
| `gates (windows-latest, 24)` | success |
| `gates (ubuntu-latest, 24)` | success |

Ubuntu 侧逐文件计数：`state-backup-s31.spec.ts` **21 tests**、`apps/cli/tests/backup.spec.ts` **20 tests**，单元层合计 `323 passed | 2 skipped`（跳过的是与本轮无关的既有用例），`test:contract` 2、`test:conformance` 2、`test:e2e` 10 全通过。

**无后端负例确实在 Ubuntu 上执行**：`resolveOsSealBackend()` 在 Linux 上返回 `UnavailableSealBackend`，`isAvailable()` 为 false，所以 `backup.spec.ts:404` 的 `if (await backend.isAvailable()) return` 不会提前返回，`E18` + 「归档未写出」的断言真实跑过。Windows 上该用例提前返回——这是设计如此，不是伪造通过。

同一份记录的下一个提交 `c5364ea` 由 run `47123684325` 验证，双平台同样 success。分支头与最新 run 以 PR #36 为准。

### 10.8 结论

| 阻塞 | 状态 | 证据 |
| --- | --- | --- |
| 显式凭据路径被跳过校验 | 已修复 | §10.1 四类输入的行为表 + 6 例备份库测试 + 4 例 CLI 测试（Ubuntu 执行无后端负例） |
| 默认备份/恢复不覆盖 `llm/.credentials.yaml` | 已修复 | §10.2 真实 `LocalCredentialProvider` 写出的文档、§10.3 端到端往返与跨 SID 证否、§10.4 旧归档兼容、4 例备份库 + 1 例 CLI 测试 |

R20、M19 / 黄金样例 S 的前一轮结论（§8）在本轮复测中依然成立：预检不碰目标字节、占用拒绝 `E29`、中途失败原库与 10 个侧车逐字节回滚、路径重映射与跨 SID 重密封均通过，且侧车回滚在**新增第三种凭据形状参与 staging 与 swap** 之后仍然成立。

### 10.9 本轮未做与残留

- **独立第二台物理设备**：仍是**阻塞**。跨 SID 与跨机在 DPAPI 上同源（密钥绑 SID），但磁盘、时钟、卷标、机器名差异未覆盖。
- **预检保态窗口**：§9 的残留窗口不变（探测那一次读查询之内被杀，侧车可能已被 checkpoint）。
- **YAML 解析面**：只支持 `version: 1` 的 `refs`/`records` 布局，与桌面 Host 现在写出的一致；`credentials-local` 的旧 flat 布局走的是迁移路径，本包不实现。上面已用 `shortcut:` 注释标注。
- **desktop / updater 系 e2e**：需要全量 `pnpm run build`，本工作树未做，本地未跑；CI 会跑。
- **测试材料**：`D:\s31-qa\{src-yaml,dst-yaml,src-legacy,dst-legacy,out4}` 与 `bin\tzs-fix2.mjs`、`bin\tzs-origin-main.mjs` 保留为证据，只含合成凭据。主机上遗留弱口令测试账户 `qa_s31_probe2` 需手动回收。

## 11. 独立写锁回归：DELETE 与 WAL

基线 PR #36 为 `c79ce8c`。在 Ubuntu（WSL2，Node v24.22.3）重跑原始对照：主线的真实 CLI 在独立进程持有 DELETE 模式 `BEGIN IMMEDIATE` 时退出 **1 / BACKUP_IN_USE_OR_CORRUPT（E29）**，主库哈希不变；旧 PR CLI 退出 **0** 并替换主库。两者备份均退出 **0**。独立进程只持 SQLite 锁，不持 Tzs 目录锁。

### 11.1 修复与边界

- DELETE 日志模式下，先设置 `locking_mode=EXCLUSIVE` 再做普通 SELECT 仍可能与另一连接的 RESERVED 写锁共存。改为零等待 `BEGIN EXCLUSIVE`，在同一事务内读取 schema、回滚并关闭。按 SQLite 主错误码识别 BUSY/LOCKED；Windows 共享冲突等无法安全读取也报 E29，而不是把文件当作不存在。
- 每个空闲库只还原自身探针可能造成的 checkpoint，比较后才恢复发生变化的字节。忙库绝不回写。恢复锁内、文件开始移动前再检查路径、锁和 schema，未跨锁保存一份旧字节快照。新增回归：在两次检查间提交一条记录再持锁，返回 E29 且该条提交仍在。
- `-journal` 与 `-wal`、`-shm` 一并保留、移入安全区、随失败回滚；回滚在恢复锁内完成。CLI 仍持 Host 用的目录锁。不遵守目录锁的外部进程若恰在最终 SQLite 探针释放后才打开，复检不能消除这一窗口；开始恢复前应关闭任何外部 SQLite 客户端。

### 11.2 双平台隔离实测

下表逐文件比较**完整 SHA-256 及文件存在性**，表内为便于阅读的前 12 位，DB 指合成 `agent-runs.sqlite`。写锁用独立 Node 子进程，CLI 用另一进程真实执行。Windows WAL 共享内存侧车的锁区不能在事务持有时读完整；先空跑同一事务预热读标记，再比较第二次 BEGIN 前与 ROLLBACK 后的字节，连接全程未关闭或 checkpoint。其余占用用例在持锁时直接比较。部分落位故障由库的 `beforePlace` 在库文件安装后注入。

| 平台 | 场景 | 退出 / 错误 | SHA-256 前 | SHA-256 后 |
| --- | --- | --- | --- | --- |
| Windows | 修复后 CLI / DELETE | 1 / E29 | DB=`d720e2a714c0`，DB-journal=`d203b8ec7986` | 与前相同 |
| Windows | 修复后 CLI / WAL | 1 / E29 | DB=`ef4b9d9da631`，DB-shm=`69b21b67a527`，DB-wal=`227cfe1c9bfe` | 与前相同 |
| Windows | 部分落位故障注入 / DELETE | 库调用拒绝 / E29 | DB=`d720e2a714c0`，DB-journal=`f38ebc9b02b8` | 与前相同 |
| Windows | 部分落位故障注入 / WAL | 库调用拒绝 / E29 | DB=`ef4b9d9da631`，DB-shm=`5be8f0abda8e`，DB-wal=`584934c7c04c` | 与前相同 |
| Ubuntu（WSL2） | 旧 PR CLI / DELETE | 0 / 无 | DB=`d720e2a714c0`，DB-journal=`a8f652561b8b` | DB=`ae669302eb8d`，DB-journal=`a8f652561b8b` |
| Ubuntu（WSL2） | 修复后 CLI / DELETE | 1 / E29 | DB=`d720e2a714c0`，DB-journal=`c9bf075d5d2e` | 与前相同 |
| Ubuntu（WSL2） | 修复后 CLI / WAL | 1 / E29 | DB=`ef4b9d9da631`，DB-shm=`1270781a2d8b`，DB-wal=`4dd2c32bcd0f` | 与前相同 |
| Ubuntu（WSL2） | 部分落位故障注入 / DELETE | 库调用拒绝 / E29 | DB=`d720e2a714c0`，DB-journal=`2b07acefb68c` | 与前相同 |
| Ubuntu（WSL2） | 部分落位故障注入 / WAL | 库调用拒绝 / E29 | DB=`ef4b9d9da631`，DB-shm=`bd6ee6efdc95`，DB-wal=`7ea6cf02bd5c` | 与前相同 |

- Ubuntu 旧 PR DELETE 主库的完整 SHA-256：`d720e2a714c0764d01f6feefb6a6cf1b1891a24bb64715bacdac6599e1476e00` → `ae669302eb8de897de0ebb66f014835d3422395040593ebb6c2000fd083faad0`。
- 修复后两平台的 DELETE/WAL 空闲库恢复均退出 **0**，源合成行可读，安全区和恢复前目标逐文件哈希一致；两平台合成对照脚本均退出 **0**。
- Windows：`node node_modules/vitest/vitest.mjs run packages/platform/state-backup/tests apps/cli/tests/backup.spec.ts packages/credentials/credentials-os-seal/tests --pool=threads --maxWorkers=1`，**66/66**，退出 **0**；`node node_modules/vitest/vitest.mjs run --config vitest.e2e.config.ts apps/cli/tests/v03-maintenance.e2e.spec.ts --pool=threads --maxWorkers=1`，**5/5**，退出 **0**。本地 CLI 用当前源码构建。Ubuntu 本地用同一源码构建的 CLI 与恢复库执行隔离对照；仓库 Vitest 两平台结果以 PR #36 当前 HEAD 的 CI 为准。
- 旧归档兼容、schema 保留、凭据覆盖仍跑原回归。Windows 本轮复跑了当前用户 DPAPI 相关用例；历史跨 SID 的实机用例和证据仍保留于 §10，本轮未创建新 SID 或重做跨 SID。所有本轮写入均在合成临时状态目录内。

## 12. 并发提交保真复验（替换 §11 的预检回写策略）

旧 HEAD `ebdbce2` 有一个独立于 SQLite 占用检测的数据丢失竞态：预检先读取主库和侧车，独立写进程在抓取之后、探测之前提交并退出，独占探测随后成功，预检却把旧快照写回目标。恢复即使最终报 `E29`，新提交也已经丢失。以同一条合成插入确定性复现：旧版 Windows 用例 **2 失败 / 退出 1**。DELETE 主库 SHA-256 从提交后的 `69c56cfe85b9…` 退回 `8113a8466a14…`；WAL 主库 SHA-256 未变，但新提交所在的 `-wal` 及其 `-shm` 消失。

预检不再回写任何目标数据库或侧车。隔离暂存目录中的硬链接只用于对同一数据库文件取 SQLite 独占锁；该路径不关联现场 WAL 或回滚日志。schema 仍从独立复制的主库和日志中读取，在副本中完成 SQLite 恢复。预检发现文件或日志已变化时拒绝恢复，不重放旧数据。不能创建同卷硬链接的文件系统按 `E29` 拒绝；真正交换仍遵守 Tzs Host 目录锁，操作前仍须关闭不配合该锁的外部 SQLite 客户端。

| 平台（Node 24.22.3） | 模式 | 提交后到拒绝后的 SHA-256（前 12 位） | 结果 |
| --- | --- | --- | --- |
| Windows | DELETE | DB `d87f8c1181bc`，一致 | E29，新行可读 |
| Windows | WAL | DB `ef4b9d9da631`、WAL `eceef72ed02e`、SHM `f6ce72c845c2`，均一致 | E29，新行可读 |
| Ubuntu WSL2 | DELETE | DB `d87f8c1181bc`，一致 | E29，新行可读 |
| Ubuntu WSL2 | WAL | DB `ef4b9d9da631`、WAL `c5e7f300a3ec`、SHM `e695f780634b`，均一致 | E29，新行可读 |

- 独立进程先提交再退出；受控用例同时覆盖两种日志模式与同版本、不同版本 schema。成功判据包含提交后主库与侧车文件清单、完整 SHA-256 相等，并重新通过 SQLite 查到新行。
- Windows 与 Ubuntu WSL2 的合成验收脚本均退出 **0**：真实 CLI 占用拒绝 **1 / E29**，原库及侧车 SHA-256 不变；空闲恢复 **0**，安全副本保真；模拟部分交换失败返回 E29，原库及侧车逐字节还原。
- Windows 使用 §11.2 的两条 Vitest 命令复测，单测 **70/70，退出 0**，真实 CLI E2E **5/5，退出 0**。跨 SID 重密封本轮未重跑，保留 §10 的原始结果。
