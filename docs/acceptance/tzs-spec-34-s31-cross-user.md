# Tzs v0.3.x · S31 交付验收（跨 Windows 用户 / 跨设备状态恢复）

| 项 | 值 |
| --- | --- |
| 验收组 | Agent-S31（加密备份与跨用户恢复验收组） |
| 归档 | `docs/acceptance/tzs-spec-34-s31-cross-user.md` |
| 日期 | 2026-12-03（UTC+08:00） |
| 工作树 | `D:\MyProject\Test.Project\personal-agent\work\v03-qa-s31` |
| 分支 | `qa/v03-s31-cross-user-restore`（基线 `origin/main` `260ecb1727677df69a3da19b66b19323292c4cbc`） |
| 依据 | `feasibility-study/34-v03-personal-agent-evolution-spec.md` S31 / R20 / M19·样例 S；`feasibility-study/handbook-v03/06-SLICES-S31-TO-S34.md` S31.1–S31.3；卷七 SYS-20 |
| 被测实现 | `packages/platform/state-backup/**`、`apps/cli/src/commands/backup.ts`（本轮改动，见 §8） |
| 结论 | M19 / 样例 S 四项在**两个真实 Windows 用户**的 SID 边界上全部通过；上一轮登记的 3 项实现缺口已在本次实现中修复并复验（§8） |

本文件只登记可核对的加密产物 hash、观察到的状态与脱敏结果。状态目录、口令与密钥均为本次验收专用的测试材料（`D:\s31-qa4\`），未触及任何真实用户状态、R15 目录、编排库或锁文件。测试口令与测试 apiKey 在正文中一律写作 `<S31_FIXTURE_PASSPHRASE>` / `<S31_FIXTURE_API_KEY>` / `<S31_FIXTURE_API_KEY_2>`，不落明文。

## 1. 环境：两个真实 Windows 用户（不是模拟）

| 角色 | 账户 | SID | 状态目录 | 凭据作用域 |
| --- | --- | --- | --- | --- |
| 源（A） | `神威\Administrator` | `S-1-5-21-2039498360-3151430911-2420561905-500` | `D:\s31-qa4\src-home` | A 的 CurrentUser DPAPI 主密钥 |
| 目标（B） | `神威\qa_s31_target` | `S-1-5-21-2039498360-3151430911-2420561905-1004` | `D:\s31-qa4\dst-home`、`dst-mapped` | B 的 CurrentUser DPAPI 主密钥 |

`Windows 11 专业版 10.0.22621`，`node v24.22.3`。B 是本次验收新建的本地账户（`net user /add`，Enabled，Users 组），A 是机器上既有的管理员账户。

隔离方式：

- 目标侧进程由 `Start-Process -Credential (神威\qa_s31_target) -LoadUserProfile` 拉起。**实测该方式下 `whoami /user` 为 B，但 `USERNAME`/`USERPROFILE`/`APPDATA`/`LOCALAPPDATA`/`TEMP` 仍指向 `C:\Users\Administrator`**（进程环境块未重建）。因此两个用户的所有 CLI 调用都显式给 `--state-dir` / `--target`，绝不依赖 `~/.tzs` 或 `%TZS_HOME%`，否则「跨用户」只是换了令牌、没换状态目录。
- 身份证据只认两条：进程内 `whoami /user` 的 SID（§3），以及文件对象 Owner（`Get-Acl`，§3）。环境变量读数被明确排除——它在本场景下是错的。
- 交换目录 `D:\s31-qa4` 已对 B 授权：`icacls D:\s31-qa4 /grant "qa_s31_target:(OI)(CI)F" /T /Q` → `Successfully processed 20 files; Failed processing 0 files`。
- 工作树内的 `node_modules/.pnpm/**` 有部分文件只授 Administrator，B 无法直接 `import` 工作树包；CLI 与验收脚本都以 esbuild 打成单文件 `.mjs` 放到 `D:\s31-qa4\bin\` 后再由 B 执行。打包需带 `--banner:js="import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);"` 与 `--external:node:*`，否则 `proper-lockfile`/`yaml` 触发 `Dynamic require of "path" is not supported`。这是**打包方式**的绕行，不影响被验收的恢复逻辑。
- 归档、口令文件、状态目录三者分离；口令经 `--passphrase-file` 传入，明文口令从未进入命令行参数或归档。

被测二进制（由本轮代码全量 bundle）：

| 文件 | 字节 | SHA-256 |
| --- | --- | --- |
| `tzs-s31.mjs`（CLI，含 `state-backup` 与 DPAPI backend） | 1,628,212 | `52F40905D8A29608903EA88DDE1D3D76F285A35E135DC3032D65D2915253A388` |
| `seed-a.mjs`（源端造状态） | 2,171,595 | `FA90DC15B484170188075C6B182CDA7ED793C64EA065B2A7B173DCFC6849C563` |
| `verify-b.mjs`（目标端校验 + 模型调用） | 1,242,055 | `1437A9727C3856804D985D0AE38E3EA59CEDE09B9975FEC1648F609676B9A5E0` |
| `preflight-attribution.mjs`（预检归因） | 884,413 | `3A224B2677544FBBD22274E584DF7595F82C63BF56C636BADFB7022E3BFB1093` |
| `rollback-test.mjs`（回滚注入） | 884,698 | `3A565840AE3A3544DBFDCB5625FAC19AA6545C2B6157B07C7F7994B88820EE9D` |

## 2. 源端：活跃 SQLite 下生成加密归档（M19/S 第 1 条）

源状态由真实模块铸造，不是手搓表：`Store`（orchestrator，`SCHEMA_VERSION=11`，版本写在 `kv` 表的 `store.schema` 行）、`AgentRunStore`（agent-runs，workspace 记为 `C:/previous-machine/workspace`）、`AmeMemoryStore`（AME v2，一条 episode）、`AutoloopKernel`（autoloop）、手建 `sessions.sqlite`（一条 session），外加**真实 vault 目录**——`new CredentialVault({ baseDir: <stateDir>/llm/our-free-model/vault, sealer })` 存两个账号（`S31 primary` / `S31 secondary`），每个账号一个 `<accountId>.json`，其 `data` 字段是 `tzs-os-sealed/v1` 信封。另有一份契约位置上的平面 `credentials.json`（`{fixture: <envelope>}`）用于覆盖旧的单 store 形状。

```
$env:TZS_BACKUP_PASSPHRASE='<S31_FIXTURE_PASSPHRASE>'
node D:\s31-qa4\bin\tzs-s31.mjs backup D:\s31-qa4\out\state-A.tzs-backup `
     --state-dir D:\s31-qa4\src-home `
     --credentials llm/our-free-model/vault --json
BACKUP_EXIT=0   ("ok": true, "sealedCredentialCount": 2)
```

`--credentials` 指向**目录**时，导出把其中每个 `.json` 记录都收进归档（`S31_3`，见 §8）；指向文件时与旧行为一致。

归档产物：

| 项 | 值 |
| --- | --- |
| 路径 | `D:\s31-qa4\out\state-A.tzs-backup` |
| 大小 | 530,487 B（magic `TZSB1`） |
| SHA-256 | `7c2fcdcd0e4b0321787ff9fe95c976c420215b54ac466193dd51df8bea1a87be` |
| manifest.format | `tzs-state-backup/v1` |
| manifest.createdAt | `2026-12-03T12:01:30.439Z` |
| manifest.sourceStateDir | `D:\s31-qa4\src-home` |

manifest 逐文件摘要（与还原后目标侧逐字节一致，见 §3）与 schemaVersions：

| 条目 | sizeBytes | sha256 |
| --- | --- | --- |
| `orchestrator.sqlite` | 262,144 | `35c8bf14e737479560fd0168598c1e0f1c3fea47322c88645be647650fdda9d1` |
| `agent-runs.sqlite` | 40,960 | `0580e3f627a05ebe5bdbb97dbdfdde3555a59c1113dd89dc21b96c64dd417f24` |
| `sessions.sqlite` | 12,288 | `e887fce1ab9c1e43987618298b94214078b8d63786d38ea165e5f72e6811e2d7` |
| `memory/ame.sqlite` | 102,400 | `5403b8a7f8c71e615fe99e49c9a31f6a59af33d3ebd89b429b6dff201c2231ab` |
| `autoloop.sqlite` | 110,592 | `5df85653e72f10c93e8c83e440096217c5d91597d61023cf980a97ac88c14de2` |
| `config.json` | 69 | `77a1cd7c1511a3e43313aefb2743986c5468a2ca98e3bf32e9e93974b9af3ccd` |
| `schemaVersions` | — | `orchestrator:11, agent-runs:1, sessions:0, memory/ame:2, autoloop:1` |

`orchestrator: 11` 是本轮修复的直接可见效果：上一轮同一场景记的是 `0`。

明文零暴露核对（容器全字节，Latin1 与 base64 双路；14 个 needle 全部 `false`）：测试口令与两把测试 apiKey 的原文，以及它们所在的账号名、工作区路径、状态目录名、编排 ticket 内容，逐条扫描结果如下。

```
<S31_FIXTURE_API_KEY>    <S31_FIXTURE_API_KEY_2>    apiKey
our-free-model           s31-account-one           s31-account-two
payloadBase64            credentials.json          "S31 primary"
<S31_FIXTURE_PASSPHRASE> src-home                  previous-machine
s31.qa.ticket            S31-QA-1
```

即除 scrypt + AES-256-GCM 之外，凭据明文、账号名、工作区路径与状态目录名都未以任何编码泄漏进容器。

## 3. 目标端：B 的 `tzs restore`（真实跨 SID）

```
Start-Process node -Credential (神威\qa_s31_target) -LoadUserProfile `
  -ArgumentList 'D:\s31-qa4\bin\tzs-s31.mjs','restore','D:\s31-qa4\out\state-A.tzs-backup',
                '--target','D:\s31-qa4\dst-home','--json',
                '--passphrase-file','D:\s31-qa4\out\pass.txt'
```

```
{
  "ok": true,
  "dryRun": false,
  "restoredFiles": ["orchestrator.sqlite","agent-runs.sqlite","sessions.sqlite",
                    "memory/ame.sqlite","autoloop.sqlite","config.json",
                    "llm/our-free-model/vault/s31-account-one.json",
                    "llm/our-free-model/vault/s31-account-two.json"],
  "safetyDir": "D:\\s31-qa4\\dst-home\\restore-before-2026-12-03T12-01-44-373Z-1bc74988",
  "missingWorkspaces": ["D:/s31-qa4/workspace","D:/s31-qa4/nowhere"]
}
```

**8 个文件**——含 vault 目录下的两条记录。上一轮只有 7 个（缺 vault），因为真实宿主凭据根本不在 `credentials.json` 里。

身份证据（两条独立来源，均指向 B）：

```
whoami /user → 神威\qa_s31_target  S-1-5-21-2039498360-3151430911-2420561905-1004
Get-Acl .Owner → D:\s31-qa4\dst-home                                   神威\qa_s31_target
                 ...\orchestrator.sqlite                               神威\qa_s31_target
                 ...\llm\our-free-model\vault\s31-account-one.json     神威\qa_s31_target
                 ...\restore-before-<stamp>                            神威\qa_s31_target
```

环境变量同一进程里仍是 `Administrator` / `C:\Users\Administrator`——正是 §1 记录的那个陷阱，不作为证据。

目标侧完整性（B 身份、独立进程，`PRAGMA quick_check` + `user_version` + 表数 + 文件 SHA-256）：

| 库 | quick_check | user_version | kv `store.schema` | 表数 | sha256 与 manifest |
| --- | --- | --- | --- | --- | --- |
| `orchestrator.sqlite` | ok | 0 | **11** | 16 | `35c8bf14…da9d1` ✓ |
| `agent-runs.sqlite` | ok | 1 | — | 5 | `0580e3f6…417f24` ✓ |
| `sessions.sqlite` | ok | 0 | — | 1 | `e887fce1…811e2d7` ✓ |
| `memory/ame.sqlite` | ok | 2 | — | 10 | `5403b8a7…2231ab` ✓ |
| `autoloop.sqlite` | ok | 1 | — | 11 | `5df85653…88c14de2` ✓ |

内容抽查：orchestrator 的 ticket 读回 `{"ticketId":"S31-QA-1","title":"cross-user restore"}`；`sessions.sqlite` 的 session 行 `{"id":"s31-session-1","title":"S31 seed"}`；`memory/ame.sqlite` 有 episode（`ameHasEpisode: true`）。

路径映射：第二个目标 `dst-mapped` 上带两条映射 `--map-workspace C:/previous-machine/workspace=D:/s31-qa4/workspace --map-workspace C:/absent/workspace=D:/s31-qa4/nowhere`：

```
safetyDir       : D:\s31-qa4\dst-mapped\restore-before-2026-12-03T12-01-57-589Z-84881857
missingWorkspaces: ["D:/s31-qa4/nowhere"]
stderr          : tzs: warning: workspace D:/s31-qa4/nowhere is not on this machine
config.json     : {"workspace":"D:/s31-qa4/workspace","theme":"s31"}   (sha256 4CF2A3D0…)
```

即命中映射的被改写、未命中的只告警不阻断、其余键原样保留。

**目标侧重密封**（本次缺口的正题）：A 侧信封在 B 侧被重新密封，两条 vault 记录逐条比对：

| 记录 | A 侧 `data.payloadSha256` | B 侧 `data.payloadSha256` | 长度 | backend |
| --- | --- | --- | --- | --- |
| `s31-account-one.json` | `dd2086b4ada8ba3de64f5b94b4a77b1463388e6acff172ea04bc89ec57dc843b` | `d1674dee30e8c81a7c1855b6d6ba05d9b437f876a6d2b2b455cf49090946966c` | 372 → 372 | `win32-dpapi` / `current-user` |
| `s31-account-two.json` | `5128ebf2c98c125dcb4f35a2f1ccfc8bd236a6e14db5d42efee3024d5754c25b` | `26eeb9e4485a560721da6cba8b710c77580e768859d1ad8f3eba55dac95b38d8` | 392 → 392 | `win32-dpapi` / `current-user` |

密文变了、明文没变：`CredentialVault.list()` 在 B 侧读回两个账号，`accountId` / `provider` / `label` 保留，apiKey 与源端一致（sha256 `3d7ad74a…` = `<S31_FIXTURE_API_KEY>`、`7a80ff70…` = `<S31_FIXTURE_API_KEY_2>`）；两条记录的文本里都不含 secret（`textContainsSecret: false`）。

反向验证（卷七 SYS-20）：把 A 的原始信封直接交给 B 的 backend 解封，两条路径都失败——

```
foreign_vaultData: { "opened": false, "code": "OS_SEAL_DECRYPT_FAILED",
                     "message": "OS credential decryption failed" }
foreign_flat     : { "opened": false, "code": "OS_SEAL_DECRYPT_FAILED", ... }
```

即未重密封时 B 一定拿不到 A 的凭据（E19）。restore 后同一份明文可解，说明重密封链路真实可用。

**进程重启后的凭据读取 + 一次授权模型调用**：恢复在进程 P1 完成，校验在**另起的进程 P2**（同 B 身份）执行——P2 从还原目录读 vault 记录 → 解封得明文 → 用明文中的 apiKey 调本地 stub LLM 端点（`createOpenAICompatibleProvider`，`baseUrl=http://127.0.0.1:<port>/v1`，SSE 流式）：

```
modelCall: {
  "httpAuthorizationSeen": "Bearer <S31_FIXTURE_API_KEY>",
  "requestBodyBytes": 120,
  "streamedText": "s31-ok",
  "ok": true
}
```

即跨 SID 重密封后的凭据在**新进程**里可直接用于一次带鉴权的模型调用，调用侧收到的正是源端存的那把 key。端点是本机 stub（不依赖外网与真实供应商 key），验证目标是「凭据经备份—还原—重密封后仍可被消费」，不是供应商连通性。

## 4. 拒绝路径（B 身份复跑）

四种拒绝都在 B 侧、都返回 `BACKUP_IN_USE_OR_CORRUPT`：

| 场景 | 构造 | 输出 |
| --- | --- | --- |
| 目标目录被占用 | B 进程持 `lockDirectory(D:\s31-qa4\target-lock)` | `cannot restore: the target state directory could not be locked` |
| 目标库被占用 | B 进程对 `target-busy\autoloop.sqlite` 持 `BEGIN EXCLUSIVE` | `cannot restore: autoloop.sqlite is in use by another process; close it and retry` |
| 错误口令 | `--passphrase-file pass-wrong.txt` | `backup container cannot be opened: wrong passphrase or corrupted file` |
| 归档被篡改 | 翻转容器末字节，篡改件 SHA-256 `526884644c5b7c69bc57b8375cbfcfc32cdbbd881bfec1f61c1ba0eddfc38c4d` | 与错口令**同一条**文案（不区分，fail-closed 且不泄漏） |

拒绝后目标目录未被创建/未被改动（`target-deny` 事后 0 个条目），无残留 `restore-new-*` 暂存目录。

## 5. 置换中途失败的回滚（含 `-wal`/`-shm` 哈希核对）与预检零副作用

目标用一个**带真实未 checkpoint 侧车**的静止前态 `prior-home`：由 `make-prior.mjs` 在副本上以 WAL + `wal_autocheckpoint=0` 写入 40 行后再把库、`-wal`、`-shm` 三件原样落回，共 16 个文件（五库 + `config.json` + **10 个侧车**）。生成脚本自己也遵守同一条纪律：数行数时把三件复制到临时子目录再开库，绝不在交付目录上开连接。

注入点 `faults.beforePlace('config.json')`（第 6 个落位前抛错），目标 `target-rollback`：

```
failure.message    : "restore failed and the previous state was rolled back"
failure.code       : BACKUP_IN_USE_OR_CORRUPT
fileCountBefore    : 17（16 个文件 + memory 目录项）
rollbackComplete   : true
differing          : []
leftoverRestoreDirs: []
sidecarsPresentAfter: 全部 10 个（五库各 -wal/-shm）
```

15 条 db+侧车摘要（`databaseAndSidecarDigestsBefore`）逐条与注入后一致，例如 `orchestrator.sqlite 35c8bf14…`、`orchestrator.sqlite-wal 6d0fa34f…`、`memory/ame.sqlite-wal 47e999ec…`、`autoloop.sqlite 5df85653…`。safety 目录按设计在回滚成功后删除。

**预检阶段不再改动目标**（本轮修复的核心验证）：另取一份 `prior-home` 作 `target-attrib`，让 `beforePlace` 无条件抛错——即任何文件落位之前就中止，任何变化都只能归因于预检（`isDatabaseInUse` + `assertHostSchema` + `assertTargetsUnlinked`）：

```
abortedWith            : "restore failed and the previous state was rolled back"
nothingPlaced          : true
mutationCausedByPreflight : false
changed / added / removed : [] / [] / []
sidecarsBefore == sidecarsAfter : 10 个全部在场
```

对照：上一轮（修复前同一脚本、同一构造）是 `mutationCausedByPreflight: true`，五库主文件哈希全变、`removed` 恰为全部 `-wal`/`-shm`。

## 6. 测试层

| 套件 | 例数 | 覆盖 |
| --- | --- | --- |
| `packages/platform/state-backup/tests/state-backup.spec.ts` | 5 | 活跃 WAL 备份还原、占用拒绝、错口令/篡改/越界路径 fail-closed、swap 中途失败逐字节回滚、重密封 + 工作区重映射（seal 后端为 `fakeBackend(kind, scope)` 桩） |
| `packages/platform/state-backup/tests/state-backup-hardening.spec.ts` | 9 | junction 拒绝、别名/设备名/侧车拒绝、header 重写与空口令、无表库、schema 升级拒绝、错误不链 header 字节、wrapped 形状保持、分隔符边界 remap |
| `packages/platform/state-backup/tests/state-backup-cross-machine.spec.ts`（**新增**） | 10 | 探针不扰动 db/侧车、仍能检出占用、从 `kv` 读编排库 schema=11、拒绝比目标旧的编排 schema、vault 目录跨机逐记录重密封、平面 store 里名为 `credentials` 的 key 保持原样、不存在的 vault 不报错、`../escaped` 被拒、swap 失败不留半写 vault 记录、**旧版单 store 归档仍可恢复** |
| `apps/cli/tests/v03-maintenance.e2e.spec.ts` | 3（S/R/T） | S 例：真实 `resolveOsSealBackend()` DPAPI、CLI 端到端 backup→四种拒绝→dry-run→restore→重密封 |
| `apps/cli/tests/backup.spec.ts` | 14（+1） | 新增 `--credentials ../escaped` → E29 且不产出归档 |

真实执行结果：

```
node node_modules/vitest/vitest.mjs run packages/platform/state-backup/tests apps/cli/tests
  --pool=threads --maxWorkers=1     → Test Files 12 passed (12) · Tests 101 passed (101)

node node_modules/vitest/vitest.mjs run --pool=threads --maxWorkers=2   （全仓 unit）
  → Test Files 324 passed | 1 skipped (325) · Tests 4844 passed | 43 skipped (4887)

npx tsx scripts/build.ts            → build PASS（host-typert / client-references /
                                       host-references / bundle / client-check / host-check 六门全过）
```

## 7. 与规格逐条对照（M19 / 样例 S）

| 要素 | 要求 | 本次证据 | 结论 |
| --- | --- | --- | --- |
| 活跃导出 | SQLite 活跃时在线页拷贝成功 | §2，五库 + vault + 平面 store 一次导出，`BACKUP_EXIT=0`，`sealedCredentialCount=2` | 通过 |
| 占用拒绝 | E29 | §4 目录锁 / 库锁两种，文案各自具体 | 通过 |
| 注入失败回滚 | 完整回滚含 `-wal`/`-shm` | §5 带 10 个侧车的目标：`rollbackComplete=true`、`differing=[]`、侧车全在 | 通过 |
| 换目录还原 | 自动路径重映射 + 凭据重密封 | §3 两条映射、命中改写/未命中告警；两条 vault 记录逐条重密封、新进程可消费 | 通过（真实 SID 边界） |
| R16 单写者/原子性 | 不绕过目录锁、不损坏编排库 | §4 目录锁拒绝；§3 `orchestrator.sqlite` schema 11 内容完好 | 通过 |
| R17 明文零暴露 | 归档与错误信息不泄漏 | §2 14 个 needle 全 `false`；§3 `textContainsSecret: false`；错误文案不含口令/密钥 | 通过 |
| R20 原态保留 | 替换前先存 safety、失败全回滚 | §5 预检零副作用（`mutationCausedByPreflight: false`）+ 回滚逐字节 | 通过 |
| SYS-20 跨机凭据 | 换机不再报 E19 | §3 `foreign_*` 证未重密封必 E19；重密封后 B 可解 | 通过 |

## 8. 本轮实现（上一轮 §8 三项缺口的处理）

1. **预检会 checkpoint 目标库并删除 `-wal`/`-shm`（影响 R20）→ 已修。** 根因是 `isDatabaseInUse()` 与 `assertHostSchema()` 都要打开目标库，打开即触发 WAL checkpoint。改为探测前对 db/`-wal`/`-shm` 三件做字节快照、探测后按快照回填（探测时新生成的文件删除），`packages/platform/state-backup/src/sqlite.ts` 的 `snapshotProbeFiles` / `restoreProbeFiles`；`isDatabaseInUse` 与 `readSchemaVersion` 都走这条路径。决定只让探测持锁的方式（`readOnly`、`PRAGMA query_only`、只读 `BEGIN IMMEDIATE`）已逐个实测否决：前两者报 `disk I/O error` / `attempt to write a readonly database`，后者会把被占用的库误判为空闲。残留风险见 §9。
2. **`orchestrator.sqlite` 的 schema 对备份/还原不可见 → 已修。** `Store` 把版本写在 `kv` 表的 `store.schema` 行而不是 `user_version`，于是 manifest 恒记 0、`assertHostSchema` 对编排库退化为空操作。`sqlite.ts` 引入 `readRecordedSchema`：先读 `PRAGMA user_version`，为 0 时再读 `kv.store.schema`；`readDatabaseHealth` 与 `readSchemaVersion` 共用它。实测 manifest 记 `orchestrator: 11`，且目标 schema 更新时 restore 报 `already runs 12`（新用例覆盖）。
3. **真实凭据不在 `credentials.json`，CLI 也无参数可指 → 已修（S31 侧）。** `ArchivedCredentials` 原本是「一个文件 → name→envelope 平面映射」，无法表达 vault 的「一目录多记录、记录内 `data` 是信封」。改为**模板 + 槽位**：`archive.ts` 的 `ArchivedCredentialFile { fileName, template, slots[] }`，`seal.ts` 的 `unsealCredentialFile` / `resealCredentialFile` 递归把每个信封换成 `{"$slot":"<路径>"}`，还原时按槽位填回重密封后的信封——任意嵌套形状都能原样保留，也顺带消除了旧实现「靠唯一 key 猜 `{credentials:{...}}` 包装」的脆弱性。`snapshot.ts` 的 `expandCredentialPath` 允许 `--credentials` 指向目录并收其中每个 `.json`；`restore.ts` 逐文件重密封写回；`apps/cli/src/commands/backup.ts` 暴露 `--credentials <path>`。旧归档（单对象 `{fileName, entries, wrapped}`）由 `readLegacyCredentialFile` 折叠成等价模板，**向后兼容**（新用例覆盖）。
4. **交叉记录给 S24（凭据包共用层）**：`packages/agent/llm-our-free-model/src/adapter.ts` 的插件默认 vault 仍是 `<stateDir>/channel-pack-vault`，与 Host 的 `<stateDir>/llm/our-free-model/vault` 不同；两者现在都能被 `--credentials` 指到，但「默认该指哪个」属凭据层约定，S31 不改 `packages/agent/llm/**`。另：`apps/desktop-host/src/llm-runtime.ts` 还引用 `llm/.credentials.yaml`，`state-backup` 无 YAML 解析依赖，本轮未纳入。

## 9. 未做、阻塞与残留风险

- **独立第二台物理设备**：本机只有一台 Windows，跨设备项按任务约定记为**阻塞**。本次用同一台机器的两个真实 Windows 用户（不同 SID、不同 DPAPI 用户主密钥、不同状态目录）替代——DPAPI 密钥绑定用户 SID，跨 SID 与跨机的失败/成功边界同源，但硬件差异（磁盘、时钟、卷标）未覆盖。
- **残留风险（新增修复的代价）**：预检的保态是「快照—探测—回填」，若进程恰在探测与回填之间被杀，目标库的侧车可能已被 checkpoint 掉。窗口极短（一次 `BEGIN EXCLUSIVE`/`ROLLBACK` 之内），且数据不丢（WAL 内容并入主库），但 R20 的「拒绝不改目标字节」在该窗口内不成立。
- **供应商真实端点**：以本机 stub 验证鉴权与流式消费，未对外网供应商发请求（避免消耗真实 key 与外网依赖）。
- **`.credentials.yaml` 与 `channel-pack-vault` 默认路径**：见 §8 第 4 条，交 S24。
- 所有状态目录、归档、报告保留在 `D:\s31-qa4\`，可随时复核上述 hash；其中只含本次测试凭据，无真实用户数据。
