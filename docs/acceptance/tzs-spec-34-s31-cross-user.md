# Tzs v0.3.x · S31 交付验收（跨 Windows 用户 / 跨设备状态恢复）

| 项 | 值 |
| --- | --- |
| 验收组 | Agent-S31（加密备份与跨用户恢复验收组） |
| 归档 | `docs/acceptance/tzs-spec-34-s31-cross-user.md` |
| 日期 | 2026-12-03（UTC+08:00） |
| 工作树 | `D:\MyProject\Test.Project\personal-agent\work\v03-qa-s31` |
| 分支 | `qa/v03-s31-cross-user-restore`（跟踪 `origin/main`） |
| 基线 SHA | `260ecb1727677df69a3da19b66b19323292c4cbc`（Merge PR #28 `feat/v03-w3b-release-gate`） |
| 依据 | `feasibility-study/34-v03-personal-agent-evolution-spec.md` S31 / R20 / M19·样例 S；`feasibility-study/handbook-v03/06-SLICES-S31-TO-S34.md` S31.1–S31.3；卷七 SYS-20 |
| 被测实现 | `packages/platform/state-backup/**`、`apps/cli/src/commands/backup.ts`（基线原样，未改动） |
| 结论 | M19 / 样例 S 的「真实换机凭据重密封」缺口**已在本机两个真实 Windows 用户的 SID 边界上闭合**；同时暴露 3 项实现缺口（见 §8），其中 1 项影响 R20 的「原态保留」语义 |

本文件只登记可核对的加密产物 hash、观察到的状态与脱敏结果。所有状态目录、口令与密钥均为本次验收专用的测试材料，未触及任何真实用户状态、R15 目录、编排库或锁文件。测试口令与测试 apiKey 在正文中一律写作 `<S31_FIXTURE_PASSPHRASE>` / `<S31_FIXTURE_API_KEY>`，不落明文。归档本体、各状态目录与全部探测报告保留在 `D:\s31-qa\`，可随时复核 hash；其中只含本次测试凭据，无真实用户数据。

## 1. 环境：两个真实 Windows 用户（不是模拟）

| 角色 | 账户 | SID | 状态目录 | 凭据作用域 |
| --- | --- | --- | --- | --- |
| 源（A） | `神威\Administrator` | `S-1-5-21-2039498360-3151430911-2420561905-500` | `D:\s31-qa\src-home` | A 的 CurrentUser DPAPI |
| 目标（B） | `神威\qa_s31_probe2` | `S-1-5-21-2039498360-3151430911-2420561905-1003` | `D:\s31-qa\dst-home` | B 的 CurrentUser DPAPI |

隔离方式与必须显式传参的原因：

- 目标侧进程由 `Start-Process -Credential (Get-Credential 神威\qa_s31_probe2) -LoadUserProfile` 启动。实测该方式下 `whoami /user` 为 B，但 `USERNAME`/`USERPROFILE`/`APPDATA`/`LOCALAPPDATA` **仍指向 `C:\Users\Administrator`**（未重建进程环境）。因此两个用户的所有 CLI 调用都显式给 `--state-dir` / `--target`，绝不依赖 `~/.tzs` 或 `%TZS_HOME%`，否则「跨用户」只是换了令牌、没换状态目录。
- 共享交换目录 `D:\s31-qa` 已对 B 授权（`icacls /grant *<B-SID>:(OI)(CI)F`）。工作树内的 `node_modules/.pnpm/**` 有部分文件只授 Administrator，B 无法直接 `import` 工作树包；因此 CLI 与验收脚本都以 esbuild 打成单文件 `.mjs` 放到 `D:\s31-qa\bin\` 后再由 B 执行——这是**打包方式**的绕行，不影响被验收的恢复逻辑。
- 归档、口令文件、状态目录三者分离；口令经 `--passphrase-file` 传入，明文口令从未进入命令行参数或归档。

被测二进制：`D:\s31-qa\bin\tzs-s31.mjs`（1,622,187 B，由 `apps/cli/src/bin.ts` 以 esbuild `--platform=node --format=esm --target=node24` 全量 bundle，含 `packages/platform/state-backup` 与 DPAPI backend）。运行时 `node v24.22.3`。

## 2. 源端：活跃 SQLite 下生成加密归档（M19/S 第 1 条）

源状态由真实模块铸造，不是手搓表：`Store`（orchestrator，Schema 11）、`AgentRunStore`（agent-runs）、`AmeMemoryStore`（AME v2）、`AutoloopKernel`（autoloop）、`credentials.json`（A 用 `resolveOsSealBackend()` 真实 DPAPI 密封）。

为了让「在线页拷贝」在真实并发写者下成立，备份期间另起进程对五个库保持 WAL 连接并每 150 ms 写入一行：

```
node D:\s31-qa\bin\hold-wal.mjs D:\s31-qa\src-home D:\s31-qa\out\stop.flag
```

备份执行瞬间五个库的 `-wal` / `-shm` 同时在场：

```
orchestrator.sqlite-wal/-shm   agent-runs.sqlite-wal/-shm   sessions.sqlite-wal/-shm
memory\ame.sqlite-wal/-shm     autoloop.sqlite-wal/-shm
```

```
$env:TZS_BACKUP_PASSPHRASE='<S31_FIXTURE_PASSPHRASE>'
node D:\s31-qa\bin\tzs-s31.mjs backup D:\s31-qa\out\state-A.tzs-backup `
     --state-dir D:\s31-qa\src-home --json
BACKUP_EXIT=0   ("ok": true, "sealedCredentialCount": 1)
```

并发写者共写入 18 个 tick 后由 stop flag 正常退出（`{"ticks":18}`），备份全程未丢归档一致性。

归档产物：

| 项 | 值 |
| --- | --- |
| 路径 | `D:\s31-qa\out\state-A.tzs-backup` |
| 大小 | 550,289 B |
| SHA-256 | `b2adeb6dd14788cdd34c0daa0a31a78d237fa5e967bada3c0bbe7441b0f65975` |
| manifest.format | `tzs-state-backup/v1` |
| manifest.createdAt | `2026-12-03T10:41:54.734Z` |
| manifest.sourceStateDir | `D:\s31-qa\src-home` |

manifest 内逐文件摘要（与还原后目标侧逐字节一致，见 §3）：

| 条目 | sizeBytes（归档时） | sha256 |
| --- | --- | --- |
| `orchestrator.sqlite` | 266,240 | `84b5ee6dce756310a296286b1c0ae1f9bcd611dc340f42683281a29cd9a94bb5` |
| `agent-runs.sqlite` | 45,056 | `2f14f55100b71b6de2f7703d960c61442f942e829060481aaebcf1da20a82348` |
| `sessions.sqlite` | 16,384 | `3424165c0793bb7748270c83e5d35ef0b9c4b9fd1db85056324aff57aacaa1a8` |
| `memory/ame.sqlite` | 106,496 | `5f191cdb636e70e43ea5763780fe234babeefa93b32ec5f6d2496479d4be1716` |
| `autoloop.sqlite` | 114,688 | `7d2fe775babf4d40fac4fd152a597e757f69195a8c8881bbc00bf77bacf0f475` |
| `config.json` | 69 | `77a1cd7c1511a3e43313aefb2743986c5468a2ca98e3bf32e9e93974b9af3ccd` |
| `schemaVersions` | — | `orchestrator:0, agent-runs:1, sessions:0, memory/ame:2, autoloop:1` |

明文零暴露核对（对容器全字节 UTF-8 扫描）：

```
contains passphrase ("<S31_FIXTURE_PASSPHRASE>") : False
contains api key    ("<S31_FIXTURE_API_KEY>")    : False
contains "C:/previous-machine"                    : False
contains "src-home"                               : False
```

即 scrypt + AES-256-GCM 之外，路径与凭据都未以任何编码泄漏进容器。

## 3. 目标端：B 的 `tzs restore`（真实跨 SID）

```
Start-Process node -Credential (神威\qa_s31_probe2) -LoadUserProfile `
  -ArgumentList 'D:\s31-qa\bin\tzs-s31.mjs','restore','D:\s31-qa\out\state-A.tzs-backup',
                '--target','D:\s31-qa\dst-home',
                '--map-workspace','C:/previous-machine/workspace=D:\s31-qa\workspace',
                '--json','--passphrase-file','D:\s31-qa\out\pass.txt'
```

```
{
  "ok": true,
  "dryRun": false,
  "restoredFiles": ["orchestrator.sqlite","agent-runs.sqlite","sessions.sqlite",
                    "memory/ame.sqlite","autoloop.sqlite","config.json","credentials.json"],
  "safetyDir": "D:\\s31-qa\\dst-home\\restore-before-2026-12-03T10-42-58-296Z-7f3eb186",
  "missingWorkspaces": []
}
```

目标侧完整性（B 身份、独立进程，`PRAGMA quick_check` + `user_version` + 表数 + 文件 SHA-256）：

| 库 | quick_check | user_version | 表数 | sha256（与 manifest 比对） |
| --- | --- | --- | --- | --- |
| `orchestrator.sqlite` | ok | 0 | 17 | `84b5ee6d…94bb5` ✓ 一致 |
| `agent-runs.sqlite` | ok | 1 | 6 | `2f14f551…82348` ✓ 一致 |
| `sessions.sqlite` | ok | 0 | 2 | `3424165c…aa1a8` ✓ 一致 |
| `memory/ame.sqlite` | ok | 2 | 11 | `5f191cdb…e1716` ✓ 一致 |
| `autoloop.sqlite` | ok | 1 | 12 | `7d2fe775…f475` ✓ 一致 |

路径映射：源 `config.json` 的 `workspace` 为 `C:/previous-machine/workspace`，还原后为 `D:\s31-qa\workspace`，其余键（`theme: s31`）原样保留；`missingWorkspaces` 为空（映射目标事先建好）。侧车文件按设计不入档，还原后目录内无残留 `-wal`/`-shm`。

**目标侧重密封**（本次缺口的正题）：A 侧信封（`sealedPayloadSha256` 前缀 `AQAAANCMnd8BFdERjHoAwE/C`，DPAPI 密文）在 B 侧被重新密封——

```
credentialEnvelope.backend      : "win32-dpapi"
credentialEnvelope.payloadSha256: 1358a0551cf0009e3deca49f90513d03cf3361540b4a6b32c5777513d8138b98
                                 （A 侧原始信封为 4 段不同的 DPAPI blob，见 §2 sealedPayloadSha256）
credentialPlaintextSha256       : 789e99f15f32d3e915d68779c949849412f1d4ad25ce2449fdb3b0335ecec519
```

反向验证既有缺陷机理（卷七 SYS-20）：把 A 的原始信封交给 B 的 backend 直接解封——

```
foreignEnvelope: { "opened": false, "code": "OS_SEAL_DECRYPT_FAILED",
                   "message": "OS credential decryption failed" }
```

即未重密封时 B 一定拿不到 A 的凭据（E19）。本次 restore 后 B 能解开同一份明文，说明重密封链路真实可用。

**进程重启后的凭据读取 + 一次授权模型调用**：恢复在进程 P1 完成，校验在**另起的进程 P2**（同 B 身份）执行——P2 从还原目录读 `credentials.json` → `backend.unseal` 得明文 → 用明文中的 `apiKey` 调用本地 stub LLM 端点（`createOpenAICompatibleProvider`，`baseUrl=http://127.0.0.1:<port>/v1`，SSE 流式响应）：

```
modelCall: {
  "httpAuthorizationSeen": "Bearer <S31_FIXTURE_API_KEY>",
  "streamedText": "s31-ok",
  "ok": true
}
```

即：跨 SID 重密封后的凭据在**新进程**里可直接用于一次带鉴权的模型调用，调用侧接收到的正是源端存的那把 key。此处模型端点是本机 stub（不依赖外网与真实供应商 key），验证目标是「凭据经备份—还原—重密封后仍可被消费」，不是供应商连通性。

## 4. 拒绝路径（B 身份复跑）

三种拒绝都在 B 侧、都返回 `BACKUP_IN_USE_OR_CORRUPT`，且目录内容哈希前后一致：

| 场景 | 构造 | stderr/stdout 摘要 | 目标目录是否变动 |
| --- | --- | --- | --- |
| 目标目录被占用 | B 进程持 `lockDirectory(D:\s31-qa\dst-home)` | `cannot restore: the target state directory could not be locked` | 否（`unchanged=true`，17 个文件全同） |
| 目标库被占用 | B 进程对 `agent-runs.sqlite` 持 `BEGIN EXCLUSIVE` | `cannot restore: agent-runs.sqlite is in use by another process; close it and retry` | 否（`unchanged=true`，17 个文件全同） |
| 错误口令 | `--passphrase-file pass-wrong.txt` | `backup container cannot be opened: wrong passphrase or corrupted file` | 否 |
| 归档被篡改 | 翻转容器末字节；篡改件 SHA-256 `b500a407363cae568c353234b0ba4515ebf6c1386fb48bc64af3c5015dc6ef2d` | 与错口令**同一条**文案（不区分，符合 fail-closed 与不泄漏） | 否 |

拒绝后无残留 `restore-new-*` 暂存目录。

## 5. 置换中途失败的回滚（含 `-wal`/`-shm` 哈希核对）

注入点 `faults.beforePlace('autoloop.sqlite')`，在第 5 个文件落位前抛错。目标为「已关闭」的前装状态（7 个文件）时：

```
failure.message   : "restore failed and the previous state was rolled back"
failure.code      : BACKUP_IN_USE_OR_CORRUPT
filesBefore       : 7 个（5 库 + config.json + credentials.json）
rollbackComplete  : true
differing         : []
leftoverRestoreDirs: []      safetyDirRemoved: true
```

**逐字节回滚成立**：`orchestrator.sqlite` `2cd356b9…`、`agent-runs.sqlite` `16aa71a8…`、`autoloop.sqlite` `16aa71a8…`、`memory/ame.sqlite` `61afa51b…`、`sessions.sqlite` `2cd356b9…`、`config.json` `dc8ca025…`、`credentials.json` `2194885a…` 全部与注入前一致，safety 目录按设计在回滚成功后删除。

**带活跃侧车的目标则不是逐字节原态**——这是本次验收实测到的实现缺口，不是断言失败：目标若残留 `-wal`/`-shm`（10 个侧车文件），即使 restore 在任何文件落位**之前**就中止（`beforePlace` 无条件抛错，`nothingPlaced=true`），结束后 10 个侧车全部消失、5 个主库字节全变（`mutationCausedByPreflight: true`，`removed` 恰为全部 `-wal`/`-shm`）。

归因已单独隔离，不再是推断：只对一个库调用一次 `isDatabaseInUse()`，不跑任何 restore、不生成 safety 目录——

```
before: "orchestrator.sqlite 4096:4096"  "orchestrator.sqlite-wal 16512:16512"  "orchestrator.sqlite-shm 32768:32768"
inUse : false
after : "orchestrator.sqlite 8192:8192"  <orchestrator.sqlite-wal 已被删除>     "orchestrator.sqlite-shm 32768:32768"
```

即 `isDatabaseInUse()` 为了拿写锁而以读写方式打开目标库（`PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE`），打开本身触发 WAL checkpoint，把 `-wal` 并进主库并删除之。这一步发生在 `restore-before-<stamp>` 生成**之前**，因此没有原件副本可供回滚。数据未丢失（WAL 内容已并入主库，SQLite 的 checkpoint 语义保证这一点），但 R20 的「替换前必先生成 safety 原态保留目录」在**预检阶段**并不成立：被拒绝的 restore 已经改动了目标的磁盘状态。详见 §8 第 1 条。

## 6. 测试层（基线原样未改）

以下为基线已存在的覆盖，本次未修改，仅记录它们**不覆盖**真实第二用户：

| 套件 | 例数 | 覆盖 | 未覆盖 |
| --- | --- | --- | --- |
| `packages/platform/state-backup/tests/state-backup.spec.ts` | 5 | 活跃 WAL 备份还原、占用拒绝、错口令/篡改/越界路径 fail-closed、swap 中途失败逐字节回滚、重密封 + 工作区重映射 | 一切 seal 后端均为 `fakeBackend(kind, scope)` 桩，非真实 DPAPI、非真实 SID 边界 |
| `packages/platform/state-backup/tests/state-backup-hardening.spec.ts` | 9 | junction 拒绝、别名/设备名/侧车拒绝、header 重写与空口令、无表库、schema 升级拒绝、错误不链 header 字节、wrapped 形状保持、分隔符边界 remap | 同上 |
| `apps/cli/tests/v03-maintenance.e2e.spec.ts` | 3（S/R/T） | S 例：真实 `resolveOsSealBackend()` DPAPI、CLI 端到端 backup→四种拒绝→dry-run→restore→重密封断言 | **同一用户**。旧自认「未做真实第二用户或跨机跑测」（`docs/acceptance/tzs-spec-34-v03-wave-3.txt` 第 56 行） |

本次验收补的正是最后一行：在 SID `…-1003` 的用户下消费 SID `…-500` 用户产出的归档。

## 7. 与规格逐条对照（M19 / 样例 S）

| 要素 | 要求 | 本次证据 | 结论 |
| --- | --- | --- | --- |
| 活跃导出 | SQLite 活跃时在线页拷贝成功 | §2，五库 WAL 并存且并发写者 18 tick，`BACKUP_EXIT=0` | 通过（真实跨用户场景下复现） |
| 占用拒绝 | E29 | §4 两种占用（目录锁 / 库锁）均 `BACKUP_IN_USE_OR_CORRUPT` | 通过 |
| 注入失败回滚 | 完整回滚含 `-wal`/`-shm` | §5 干净目标逐字节一致；带侧车目标被预检 checkpoint 破坏原态 | 部分通过，缺口见 §8-1 |
| 换目录还原 | 自动路径重映射 + 凭据重密封 | §3，路径映射到位、B 侧 DPAPI 重密封、新进程可用 | 通过（真实 SID 边界） |
| R20 原态保留 | 替换前先存 safety、失败全回滚 | §5 | 预检阶段除外，见 §8-1 |
| R17 明文零暴露 | 归档与错误信息不泄漏 | §2 四类泄漏扫描全 False；错误文案不含口令/密钥 | 通过 |
| SYS-20 跨机死锁 | 换机不再报 E19 | §3 `foreignEnvelope` 证未重密封必 E19；重密封后可解 | 通过 |

## 8. 实测缺口（本次不修，交负责人裁定）

1. **预检会 checkpoint 目标库并删除 `-wal`/`-shm`，且发生在 safety 目录创建之前。** 影响：任何在预检阶段中止的 restore（占用、schema 不符、路径未链接等）都会改动拒绝前的目标字节，与 R20「替换前必先生成 safety 原态保留目录」及既有测试「拒绝后目录字节不变」的语义不一致。根因是 `isDatabaseInUse()` 必须拿到写锁（`PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE`），打开即触发 WAL checkpoint。可行方向：预检先对侧车做快照，或改为在副本上探活。**归属 S31 实现方。**
2. **`orchestrator.sqlite` 的 schema 版本对备份/还原不可见。** `Store` 把版本写在 `kv` 表（`SCHEMA_VERSION=11`），而 manifest 的 `schemaVersions` 与 `assertHostSchema` 只读 `PRAGMA user_version`，于是归档里恒记 `0`、还原时恒比 `0`，`assertHostSchema` 对编排库退化为空操作（本次 manifest 实测 `orchestrator:0`）。影响：跨 schema 的编排库不会被拦。**归属 S31 实现方。**
3. **真实凭据不在 `credentials.json`，CLI 也无参数可指。** 桌面宿主把凭据放在 `<stateDir>/channel-pack-vault/<accountId>.json`（`packages/agent/llm-our-free-model/src/adapter.ts:1187`、`apps/desktop-host/src/llm-runtime.ts:114`），而 `createStateBackup` 只认单文件 `credentials.json`（`snapshot.ts:30`），`apps/cli/src/commands/backup.ts` 未暴露该参数。影响：默认 `tzs backup` 不会带上真实宿主凭据——本次验收用的是契约位置上的 `credentials.json`，机制成立但产品路径未接通。按任务要求**交叉记录给 S24 负责人**（凭据包共用层），S31 侧不改 `packages/agent/llm/src/vault.ts`（S24 独占）。

## 9. 未做与阻塞项

- **独立第二台物理设备**：本机只有一台 Windows，`winver`/单机环境无第二主机可用。跨设备项按任务约定记为**阻塞**；本次用同一台机器的两个真实 Windows 用户（不同 SID、不同 DPAPI 用户主密钥、不同状态目录）替代，覆盖了「换机」中除硬件差异外的全部机制——DPAPI 密钥绑定的是用户 SID，跨 SID 与跨机的失败/成功边界同源。
- 供应商真实端点的模型调用：以本机 stub 端点验证鉴权与流式消费，未对外网供应商发请求（避免消耗真实 key 与外网依赖）。
- 未新增 vitest 用例，未改动 `packages/platform/state-backup/**` 与 `apps/cli/src/commands/backup.ts` 的任何字节；§8 三项缺口只登记不修（修改会超出本次验收范围，且第 1 条需要设计选择而非补丁）。
