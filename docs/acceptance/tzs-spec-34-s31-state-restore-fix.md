# Tzs v0.3.x · S31 修复验收：恢复预检原态、编排库 schema、桌面凭据默认覆盖

本文件是 PR #34 验收发现的三项缺口的修复记录。PR #34（分支 `qa/v03-s31-cross-user-restore`，证据提交 `c673363`）记录了缺口本身；本文件记录修复、复测与签收结论。

| 项 | 值 |
| --- | --- |
| 工作树 | `D:\MyProject\Test.Project\personal-agent\work\v03-fix-s31-state-restore` |
| 分支 | `fix/v03-s31-state-restore` |
| 基线 | `main` @ `260ecb1727677df69a3da19b66b19323292c4cbc` |
| 关联 PR | #34（缺口来源，不合并同一分支） |
| 主机 | Windows，单机；node v24.22.3，pnpm 11.28.5 |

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
