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
| 结论 | M19 / 样例 S 四项在**两个真实 Windows 用户**的 SID 边界上全部通过；宿主真实凭据（vault 目录 + `.credentials.yaml`）**无需额外参数**即随默认备份一同跨用户重密封；预检已不再触碰目标字节（§5、§8） |

本文件只登记可核对的加密产物 hash、观察到的状态与脱敏结果。状态目录、口令与密钥均为本次验收专用的测试材料（`D:\s31-qa4\`），未触及任何真实用户状态、R15 目录、编排库或锁文件。测试口令与测试 apiKey 在正文中一律写作 `<S31_FIXTURE_PASSPHRASE>` / `<S31_FIXTURE_API_KEY>` / `<S31_FIXTURE_API_KEY_2>` / `<S31_FIXTURE_YAML_TOKEN>` / `<S31_FIXTURE_YAML_RECORD>`，不落明文。

## 1. 环境：两个真实 Windows 用户（不是模拟）

| 角色 | 账户 | SID | 状态目录 | 凭据作用域 |
| --- | --- | --- | --- | --- |
| 源（A） | `神威\Administrator` | `S-1-5-21-2039498360-3151430911-2420561905-500` | `D:\s31-qa4\src-home` | A 的 CurrentUser DPAPI 主密钥 |
| 目标（B） | `神威\qa_s31_target` | `S-1-5-21-2039498360-3151430911-2420561905-1004` | `D:\s31-qa4\dst-home`、`dst-mapped` | B 的 CurrentUser DPAPI 主密钥 |

`Windows 11 专业版 10.0.22621`，`node v24.22.3`。B 是本次验收新建的本地账户（`net user /add`，Enabled，Users 组），A 是机器上既有的管理员账户。

隔离方式：

- 目标侧进程由 `Start-Process -Credential (神威\qa_s31_target) -LoadUserProfile` 拉起。**实测该方式下 `whoami /user` 为 B，但 `USERNAME`/`USERPROFILE`/`APPDATA`/`LOCALAPPDATA`/`TEMP` 仍指向 `C:\Users\Administrator`**（进程环境块未重建）。因此两个用户的所有 CLI 调用都显式给 `--state-dir` / `--target`，绝不依赖 `~/.tzs` 或 `%TZS_HOME%`，否则「跨用户」只是换了令牌、没换状态目录。
- 同上，`TEMP` 不可写会让探针的临时目录创建失败。**这不是可以静默降级的错误**：`readSchemaVersion` 在拿不到临时目录时抛 `could not read the schema of <path>`（E29），而不是返回 `undefined` 让旧归档越过版本闸（§8 第 2 条）。B 侧因此显式给进程 `-Environment @{ TEMP='D:\s31-qa4\tmp'; TMP='D:\s31-qa4\tmp' }`，该目录已对 B 授权。
- 身份证据只认两条：进程内 `whoami /user` 的 SID（§3），以及文件对象 Owner（`Get-Acl`，§3）。环境变量读数被明确排除——它在本场景下是错的。
- 交换目录 `D:\s31-qa4` 已对 B 授权：`icacls D:\s31-qa4 /grant "qa_s31_target:(OI)(CI)F" /T /Q` → `Successfully processed 20 files; Failed processing 0 files`。
- 工作树内的 `node_modules/.pnpm/**` 有部分文件只授 Administrator，B 无法直接 `import` 工作树包；CLI 与验收脚本都以 esbuild 打成单文件 `.mjs` 放到 `D:\s31-qa4\bin\` 后再由 B 执行。打包需带 `--banner:js="import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);"` 与 `--external:node:*`，否则 `proper-lockfile`/`yaml` 触发 `Dynamic require of "path" is not supported`。这是**打包方式**的绕行，不影响被验收的恢复逻辑。
- 归档、口令文件、状态目录三者分离；口令经 `--passphrase-file` 传入，明文口令从未进入命令行参数或归档。

被测二进制（由本轮代码全量 bundle）：

| 文件 | 字节 | SHA-256 |
| --- | --- | --- |
| `tzs-s31.mjs`（CLI，含 `state-backup` 与 DPAPI backend） | 1,630,417 | `3A8D1EF1EA6F57089BA4B9AD84583A83DB997E4C7CC6465F2B09D7B5AE7C9981` |
| `seed-a.mjs`（源端造状态） | 2,172,527 | `8077617BAF7DD83211433A6033D5BB3E7DDC9EBAB4B3745A9BD8F46C2523A9C2` |
| `verify-b.mjs`（目标端校验 + 模型调用） | 1,242,937 | `C2AE545559D3A49B5177D91BF26B2329A4AEFD05E6016C2BF93AFEED8BBA715A` |
| `preflight-attribution.mjs`（预检归因） | 884,684 | `F05AEDA9D6500C6AB580C2371CCF051325EB03CDEB36954FF55FF444F9F2E7E5` |
| `rollback-test.mjs`（回滚注入） | 884,969 | `05ABCF9E474741A9ED20D67989999B057676679BD8F2E7AE7C41A2FE7C001634` |

## 2. 源端：活跃 SQLite 下生成加密归档（M19/S 第 1 条）

源状态由真实模块铸造，不是手搓表：`Store`（orchestrator，`SCHEMA_VERSION=11`，版本写在 `kv` 表的 `store.schema` 行）、`AgentRunStore`（agent-runs，workspace 记为 `C:/previous-machine/workspace`）、`AmeMemoryStore`（AME v2，一条 episode）、`AutoloopKernel`（autoloop）、手建 `sessions.sqlite`（一条 session），外加**宿主真实写法的凭据三处**：

| 位置 | 形状 | 来源 |
| --- | --- | --- |
| `<stateDir>/llm/our-free-model/vault/<accountId>.json` | 每账号一文件，`data` 字段是 `tzs-os-sealed/v1` 信封 | `apps/desktop-host/src/llm-runtime.ts:114` 的 `CredentialVault` |
| `<stateDir>/llm/.credentials.yaml` | YAML，`refs`/`records` 下的值形如 `tzs-sealed:<base64(信封JSON)>` | `apps/desktop-host/src/llm-runtime.ts:150` 的 `LocalCredentialProvider` |
| `<stateDir>/credentials.json` | 单 store，`{fixture: <envelope>}` | 旧契约形状 |

```
$env:TZS_BACKUP_PASSPHRASE='<S31_FIXTURE_PASSPHRASE>'
node D:\s31-qa4\bin\tzs-s31.mjs backup D:\s31-qa4\out\state-A.tzs-backup `
     --state-dir D:\s31-qa4\src-home --json
BACKUP_EXIT=0
```

**没有 `--credentials` 参数**——这条命令是本轮最重要的验收动作。上一轮同样的命令只收走 `credentials.json`（而且那台机器上它根本没人写），vault 与 YAML 两处宿主真实凭据被静默丢弃，`sealedCredentialCount` 停在 0 或 1。现在默认清单是 `credentials.json`、`llm/.credentials.yaml`、`llm/our-free-model/vault`、`channel-pack-vault`，逐条展开、逐条重密封，并把「收不进来」的路径具名报到 stderr 与 `--json` 的 `skippedCredentials`（§8 第 3 条）。

```
{
  "ok": true,
  "sealedCredentialCount": 5,
  "skippedCredentials": [],
  "manifest.schemaVersions": {
    "orchestrator.sqlite": 11, "agent-runs.sqlite": 1, "sessions.sqlite": 0,
    "memory/ame.sqlite": 2, "autoloop.sqlite": 1
  }
}
```

`sealedCredentialCount: 5` = vault 两记录 + YAML 两标量 + 平面 store 一条。

归档产物：

| 项 | 值 |
| --- | --- |
| 路径 | `D:\s31-qa4\out\state-A.tzs-backup` |
| 大小 | 531,053 B（magic `TZSB1`） |
| SHA-256 | `3049d7c78a6abda74bb4b1f007b4c94fdab53d034008a0a057c5c06bc34b9226` |
| manifest.format | `tzs-state-backup/v1` |
| manifest.createdAt | `2026-12-03T13:17:51.645Z` |
| manifest.sourceStateDir | `D:\s31-qa4\src-home` |

manifest 逐文件摘要（与还原后目标侧逐字节一致，见 §3）：

| 条目 | sizeBytes | sha256 |
| --- | --- | --- |
| `orchestrator.sqlite` | 262,144 | `e01dcf732c11a456d16a85c50329febd78b1dd80a16f41eed69bd60c79f9c606` |
| `agent-runs.sqlite` | 40,960 | `621dc80f9c407ed5f6617af365ec2defadb90d1275df047a41e5faaed004157c` |
| `sessions.sqlite` | 12,288 | `e887fce1ab9c1e43987618298b94214078b8d63786d38ea165e5f72e6811e2d7` |
| `memory/ame.sqlite` | 102,400 | `ad2fc941f15bafa84fd223d42687fda8fb515ae8f99e7c6e6cf3bffa75086567` |
| `autoloop.sqlite` | 110,592 | `5df85653e72f10c93e8c83e440096217c5d91597d61023cf980a97ac88c14de2` |
| `config.json` | 69 | `77a1cd7c1511a3e43313aefb2743986c5468a2ca98e3bf32e9e93974b9af3ccd` |

`orchestrator: 11` 是本轮修复的直接可见效果：上一轮同一场景记的是 `0`。

明文零暴露核对（容器全字节，Latin1 与 base64 双路；18 个 needle 全部 `false`）。**注意其中 `tzs-sealed:` 与 `refs`/`records` 两个 YAML 键名也被扫**——模板 + 槽位方案替换的是标量值，不是整份文件，所以这三项能否不出现直接反映替换粒度：

```
<S31_FIXTURE_API_KEY>     <S31_FIXTURE_API_KEY_2>    <S31_FIXTURE_YAML_TOKEN>
<S31_FIXTURE_YAML_RECORD> <S31_FIXTURE_PASSPHRASE>   apiKey
our-free-model            s31-account-one            s31-account-two
payloadBase64             credentials.json           .credentials.yaml
"S31 primary"             src-home                   previous-machine
tzs-sealed:               refs                       records
```

即除 scrypt + AES-256-GCM 之外，凭据明文、账号名、工作区路径、状态目录名、YAML 键名都未以任何编码泄漏进容器。

## 3. 目标端：B 的 `tzs restore`（真实跨 SID）

```
Start-Process D:\PATH\node\node.exe -Credential (神威\qa_s31_target) -LoadUserProfile `
  -Environment @{ TEMP='D:\s31-qa4\tmp'; TMP='D:\s31-qa4\tmp' } `
  -ArgumentList 'D:\s31-qa4\bin\tzs-s31.mjs','restore','D:\s31-qa4\out\state-A.tzs-backup',
                '--target','D:\s31-qa4\dst-home','--json',
                '--passphrase-file','D:\s31-qa4\out\pass.txt'
```

```
{
  "ok": true,
  "dryRun": false,
  "restoredFiles": ["orchestrator.sqlite","agent-runs.sqlite","sessions.sqlite",
                    "memory/ame.sqlite","autoloop.sqlite","config.json","credentials.json",
                    "llm/.credentials.yaml",
                    "llm/our-free-model/vault/s31-account-one.json",
                    "llm/our-free-model/vault/s31-account-two.json"],
  "safetyDir": "D:\\s31-qa4\\dst-home\\restore-before-2026-12-03T13-18-23-974Z-7fc1b1e2",
  "missingWorkspaces": []
}
```

**10 个文件**——含 vault 两条记录与 YAML 一份。上一轮只有 7 个，因为真实宿主凭据根本不在 `credentials.json` 里。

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
| `orchestrator.sqlite` | ok | 0 | **11** | 16 | `e01dcf73…9f9c606` ✓ |
| `agent-runs.sqlite` | ok | 1 | — | 5 | `621dc80f…004157c` ✓ |
| `sessions.sqlite` | ok | 0 | — | 1 | `e887fce1…811e2d7` ✓ |
| `memory/ame.sqlite` | ok | 2 | — | 10 | `ad2fc941…75086567` ✓ |
| `autoloop.sqlite` | ok | 1 | — | 11 | `5df85653…88c14de2` ✓ |

内容抽查：orchestrator 的 ticket 读回 `{"ticketId":"S31-QA-1","title":"cross-user restore"}`；`sessions.sqlite` 的 session 行 `{"id":"s31-session-1","title":"S31 seed"}`；`memory/ame.sqlite` 有 episode（`ameHasEpisode: true`）。未加映射时 `config.json` 保留源端原值 `{"workspace":"C:/previous-machine/workspace","theme":"s31"}`。

路径映射：第二个目标 `dst-mapped` 上带两条映射 `--map-workspace C:/previous-machine/workspace=D:/s31-qa4/workspace --map-workspace C:/absent/workspace=D:/s31-qa4/nowhere`：

```
missingWorkspaces: ["D:/s31-qa4/nowhere"]
stderr          : tzs: warning: workspace D:/s31-qa4/nowhere is not on this machine
config.json     : {"workspace":"D:/s31-qa4/workspace","theme":"s31"}   (sha256 4CF2A3D0…)
```

即命中映射的被改写、未命中的只告警不阻断、其余键原样保留。

**目标侧重密封 · vault 两记录**：A 侧信封在 B 侧被重新密封，逐条比对：

| 记录 | A 侧 `data.payloadSha256` | B 侧 `data.payloadSha256` | 长度 | backend |
| --- | --- | --- | --- | --- |
| `s31-account-one.json` | `8e2439961acc4b521f32e58e779fcf3fa6d4cb15508569ee27ff2d0bd3f05d6a` | `304babaafcec70995bff6d8b8cac9bf3dc361e70d34f9da25bd12d89083e8136` | 372 → 372 | `win32-dpapi` / `current-user` |
| `s31-account-two.json` | `fe08f45ff4d28098a5a29d8ec79cf31889cd7c13364050a9c169d9ec591076c6` | `023b42673243979c582a034d4679683566946f785effa785483f594892b1dfbb` | 392 → 392 | `win32-dpapi` / `current-user` |

**目标侧重密封 · `.credentials.yaml`（本轮新增）**：这份文件不是 JSON，seal 层按文本模板处理——只把 `tzs-sealed:<b64>` 的 base64 段换掉，注释头、键名、缩进、引号全部逐字保留：

```
yaml: {
  bytes: 1408, scalars: 2,
  headerKept: true,                                # "# written by the desktop Host" 逐字还在
  keysKept: true,                                  # refs / records / our-free-model/primary 键名未变
  textContainsSecret: false,
  opened: [
    { backend: "win32-dpapi", keyScope: "current-user",
      plaintext: "<S31_FIXTURE_YAML_TOKEN>" },
    { backend: "win32-dpapi", keyScope: "current-user",
      plaintext: "{\"kind\":\"api-key\",\"key\":\"<S31_FIXTURE_YAML_RECORD>\",\"env\":{}}" }
  ]
}
```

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
| 归档被篡改 | 翻转容器末字节，篡改件 SHA-256 `17d3cd07b1e85e182ce875e77019817167bc767db5645dc98e28afea545d24e9` | 与错口令**同一条**文案（不区分，fail-closed 且不泄漏） |

拒绝后目标目录未被创建/未被改动（`target-deny` 事后 0 个条目），无残留 `restore-new-*` 暂存目录。

占用两条各自只信「持有者确实持锁」这一条判据，不看日志：`hold-db.mjs` 的 ready 文件写出时 `BEGIN EXCLUSIVE` 已经拿到，`hold-lock.mjs` 的 ready 文件写出时锁已在手。**踩过一次坑**：停止文件若在上一轮遗留，持有者启动后立刻看到它、释放锁并退出，此时 restore 自然成功——第一轮就是这样误得到 `ok: true` 的。现在每轮先删停止文件再拉起持有者，并核对 `orchestrator.lock.lock` 或 `autoloop.sqlite-shm` 确实存在。

## 5. 置换中途失败的回滚（含 `-wal`/`-shm` 哈希核对）与预检零副作用

目标用一个**带真实未 checkpoint 侧车**的静止前态 `prior-home`：由 `make-prior.mjs` 在副本上以 WAL + `wal_autocheckpoint=0` 写入 40 行后再把库、`-wal`、`-shm` 三件原样落回，共 17 个文件（五库 + `config.json` + `credentials.json` + `memory/` 子目录 + **10 个侧车**，遍历计 18 个条目）。生成脚本自己也遵守同一条纪律：数行数时把三件复制到临时子目录再开库，绝不在交付目录上开连接。

注入点 `faults.beforePlace('config.json')`（第 6 个落位前抛错），目标 `target-rollback`：

```
failure.message    : "restore failed and the previous state was rolled back"
failure.code       : BACKUP_IN_USE_OR_CORRUPT
fileCountBefore    : 18
rollbackComplete   : true
differing          : []
leftoverRestoreDirs: []
sidecarsPresentAfter: 全部 10 个（五库各 -wal/-shm）
```

15 条 db+侧车摘要（`databaseAndSidecarDigestsBefore`）逐条与注入后一致，例如 `orchestrator.sqlite e01dcf73…`、`orchestrator.sqlite-wal ca725d15…`、`memory/ame.sqlite-wal 00d0b408…`、`autoloop.sqlite 5df85653…`、`agent-runs.sqlite-shm 41b105db…`。safety 目录按设计在回滚成功后删除。

**预检阶段不再改动目标**（本轮修复的核心验证）：另取一份 `prior-home` 作 `target-attrib`，让 `beforePlace` 无条件抛错——即任何文件落位之前就中止，任何变化都只能归因于预检（`isDatabaseInUse` + `assertHostSchema` + `assertTargetsUnlinked`）：

```
abortedWith            : "restore failed and the previous state was rolled back"
nothingPlaced          : true
mutationCausedByPreflight : false
changed / added / removed : [] / [] / []
sidecarsBefore == sidecarsAfter : 10 个全部在场
```

对照：首轮（修复前同一脚本、同一构造）是 `mutationCausedByPreflight: true`，五库主文件哈希全变、`removed` 恰为全部 `-wal`/`-shm`。

## 6. 测试层

| 套件 | 例数 | 覆盖 |
| --- | --- | --- |
| `packages/platform/state-backup/tests/state-backup.spec.ts` | 5 | 活跃 WAL 备份还原、占用拒绝、错口令/篡改/越界路径 fail-closed、swap 中途失败逐字节回滚、重密封 + 工作区重映射（seal 后端为 `fakeBackend(kind, scope)` 桩） |
| `packages/platform/state-backup/tests/state-backup-hardening.spec.ts` | 9 | junction 拒绝、别名/设备名/侧车拒绝、header 重写与空口令、无表库、schema 升级拒绝、错误不链 header 字节、wrapped 形状保持、分隔符边界 remap |
| `packages/platform/state-backup/tests/state-backup-cross-machine.spec.ts`（**新增**） | 15 | 探针不扰动 db/侧车、仍能检出占用、从 `kv` 读编排库 schema=11、拒绝比目标旧的编排 schema、**读不到 schema 时 fail-closed 而不是放行**、vault 目录跨机逐记录重密封、平面 store 里名为 `credentials` 的 key 保持原样、不存在的 vault 不报错、`../escaped` 被拒、**无 seal 后端时 `../escaped` 仍被拒（该用例在 Linux/无 DPAPI 环境同样成立）**、无后端时具名列出被跳过的凭据、**默认清单收下 Host 三处凭据且 YAML 注释与键名逐字保留**、无 `tzs-probe` 残留、swap 失败不留半写 vault 记录、**旧版单 store 归档仍可恢复** |
| `apps/cli/tests/v03-maintenance.e2e.spec.ts` | 3（S/R/T） | S 例：真实 `resolveOsSealBackend()` DPAPI、CLI 端到端 backup→四种拒绝→dry-run→restore→重密封 |
| `apps/cli/tests/backup.spec.ts` | 14（+1） | 新增 `--credentials ../escaped` → E29 且不产出归档 |

真实执行结果：

```
node node_modules/vitest/vitest.mjs run packages/platform/state-backup/tests apps/cli/tests
  --pool=threads --maxWorkers=1     → Test Files 12 passed (12) · Tests 106 passed (106)

node node_modules/vitest/vitest.mjs run --pool=threads --maxWorkers=2   （全仓 unit）
  → Test Files 324 passed | 1 skipped (325) · Tests 4851 passed | 43 skipped (4894)

npx tsx scripts/build.ts            → build PASS（host-typert / client-references /
                                       host-references / bundle / client-check / host-check 六门全过）
npx tsx scripts/run-oxlint.ts .     → Found 0 warnings and 0 errors.（6189 files / 8 rules）
```

## 7. 与规格逐条对照（M19 / 样例 S）

| 要素 | 要求 | 本次证据 | 结论 |
| --- | --- | --- | --- |
| 活跃导出 | SQLite 活跃时在线页拷贝成功 | §2，五库 + 三处凭据一次导出（**无额外参数**），`BACKUP_EXIT=0`，`sealedCredentialCount=5` | 通过 |
| 占用拒绝 | E29 | §4 目录锁 / 库锁两种，文案各自具体 | 通过 |
| 注入失败回滚 | 完整回滚含 `-wal`/`-shm` | §5 带 10 个侧车的目标：`rollbackComplete=true`、`differing=[]`、侧车全在 | 通过 |
| 换目录还原 | 自动路径重映射 + 凭据重密封 | §3 两条映射、命中改写/未命中告警；vault 两记录与 YAML 两标量逐条重密封、新进程可消费 | 通过（真实 SID 边界） |
| R16 单写者/原子性 | 不绕过目录锁、不损坏编排库 | §4 目录锁拒绝；§3 `orchestrator.sqlite` schema 11 内容完好 | 通过 |
| R17 明文零暴露 | 归档与错误信息不泄漏 | §2 18 个 needle 全 `false`（含 `tzs-sealed:` 与 YAML 键名）；§3 `textContainsSecret: false`；错误文案不含口令/密钥 | 通过 |
| R20 原态保留 | 替换前先存 safety、失败全回滚 | §5 预检零副作用（`mutationCausedByPreflight: false`）+ 回滚逐字节；预检不再写目标任何字节（§8 第 1 条） | 通过 |
| SYS-20 跨机凭据 | 换机不再报 E19 | §3 `foreign_*` 证未重密封必 E19；重密封后 B 可解 | 通过 |

## 8. 本轮实现

三条来自上一轮验收与后续复盘的缺陷，逐条修在本切片内（只动 `packages/platform/state-backup/**` 与 `apps/cli/src/commands/backup.ts`）。

1. **预检会 checkpoint 目标库并删除 `-wal`/`-shm`（影响 R20）→ 已修，且不再有回填窗口。** 首轮把它当成「打开即 checkpoint」，用「字节快照—探测—回填」补偿；那仍然留了一个可被终止的窗口（进程在回填前被杀，侧车已被 checkpoint 掉，且写回到一半更糟）。本轮改为**一次都不打开目标库**：`isDatabaseInUse` 改成 rename 探针——先试 rename `<db>-shm` 到临时名再 rename 回（WAL 库），拿不到句柄就 `in-use`；`-shm` 不存在或成功则再试 rename 主库本身（DELETE 模式库）。`readSchemaVersion` 改成把库与两件侧车 `copyFile` 到 `mkdtemp` 下的副本、在副本上读 `readRecordedSchema`。两者都零写入，进程在任何时刻被杀都不会改动目标字节，`snapshotProbeFiles`/`restoreProbeFiles` 整体删除。代价：探针无法区分「SQLite 锁」与「任意进程持有文件句柄」，且 rename 失败也可能来自 ACL/缺 delete 权限——两种情况下都拒绝，方向上偏保守。被否决的候选逐条实测记录见下：`readOnly:true + BEGIN EXCLUSIVE` → `disk I/O error`；`PRAGMA query_only=1 + BEGIN EXCLUSIVE` → `attempt to write a readonly database`；只读 `BEGIN IMMEDIATE` → 漏判占用；纯只读连接 → 根本拿不到写锁，一律判空闲；在副本上判占用 → 副本不带活锁，空闲场景还报 `disk I/O error`；持 keeper 连接阻止 close-checkpoint → keeper 自己成为占用者，无法区分。
2. **`readSchemaVersion` 在拿不到临时目录时静默放行 → 已修。** 上一版 `catch { return undefined }`，而 `undefined` 在 `assertHostSchema` 里读作「宿主没有这个库」，于是版本闸被整条跳过。实测触发条件很现实：`Start-Process -Credential` 下 `TEMP` 仍指 `C:\Users\Administrator\...`，`mkdtemp` 直接 `EPERM`。现在改为抛 `could not read the schema of <path>`（E29），并新增用例锁住这条（写一个非库文件，断言 `readSchemaVersion` rejects）。
3. **默认备份静默漏掉宿主真实凭据 → 已修。** 原默认值只有一个契约位置 `credentials.json`，而宿主实际把凭据写在 `llm/our-free-model/vault/<accountId>.json` 与 `llm/.credentials.yaml`（`apps/desktop-host/src/llm-runtime.ts:114` / `:150`），两处都没人收；无 seal 后端时更是一句话带过。现在：`snapshot.ts` 的 `DEFAULT_CREDENTIALS_PATHS` 是四条路径（含 `channel-pack-vault`），目录按 `.json` 展开；**路径安全校验提前到 backend 判定之前**（这就是「Ubuntu CI 上 `--credentials ../escaped` 不报错」的根因——没有 DPAPI 的机器连路径都没验）；无后端时不再静默，`StateBackupExportResult.skippedCredentials` 具名返回，CLI 逐条 `tzs: warning: <path> was left out of the archive: this machine has no OS seal backend`。`.credentials.yaml` 的支持靠 `seal.ts` 的文本模板：`tzs-sealed:<base64>` 标量被换成 `tzs-slot:<name>` 占位符，还原时按槽位填回新信封，YAML 的注释/键名/引号一字不动（§3 `headerKept`/`keysKept`）。
4. **交叉记录给 S24（凭据包共用层）**：`packages/agent/llm-our-free-model/src/adapter.ts:1187` 的插件默认 vault 仍是 `<stateDir>/channel-pack-vault`，与 Host 的 `<stateDir>/llm/our-free-model/vault` 不同；两者现在都在默认清单里，都能被收，但「哪个才是权威默认」属凭据层约定，S31 不改 `packages/agent/llm/**`。另：YAML 里的密封值由 `packages/credentials/credentials-local/src/os-seal.ts` 定义（`PREFIX='tzs-sealed:'`，信封 5 键含 `sealedAt` 时间戳校验），`state-backup` 里就地定义了同一前缀常量而不 import 该包，避免 `platform` 层反向依赖 `credentials` 层。

## 9. 未做、阻塞与残留风险

- **独立第二台物理设备**：本机只有一台 Windows，跨设备项按任务约定记为**阻塞**。本次用同一台机器的两个真实 Windows 用户（不同 SID、不同 DPAPI 用户主密钥、不同状态目录）替代——DPAPI 密钥绑定用户 SID，跨 SID 与跨机的失败/成功边界同源，但硬件差异（磁盘、时钟、卷标）未覆盖。
- **残留风险（rename 探针的代价）**：探针按「能不能拿到独占句柄 / 能不能 rename」判占用，因此一个只是持有普通文件句柄（非 SQLite 锁）的进程也会让 restore 被拒。这是保守方向（拒绝而非破坏），但用户可能看到一个并非数据库占用者导致的 E29。
- **残留风险（副本读 schema 的代价）**：`readSchemaVersion` 要把库与两件侧车复制到临时目录。库很大时这一步有 I/O 成本，且临时目录必须可写——不可写现在会 fail-closed（§8 第 2 条），不会静默放行。
- **供应商真实端点**：以本机 stub 验证鉴权与流式消费，未对外网供应商发请求（避免消耗真实 key 与外网依赖）。
- **`channel-pack-vault` 的作者权**：见 §8 第 4 条，交 S24。
- 所有状态目录、归档、报告保留在 `D:\s31-qa4\`，可随时复核上述 hash；其中只含本次测试凭据，无真实用户数据。
