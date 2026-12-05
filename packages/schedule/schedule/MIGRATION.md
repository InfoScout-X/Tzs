# Schedule v3：迁移、回滚与接线请求

本文件属于 A11「自动化 Schedule 与运行历史」任务，记录 `@tzs/schedule` 从 v2 到 v3 的持久化变化、回滚办法，以及桌面 Host 集成。

## 1. 持久化变化（v2 → v3）

- 域 `schedule` 版本 `2 → 3`，`compatibleVersions` 扩为 `[1, 2]`：v1/v2 的介质可直接打开，**打开时不写回、不改写旧行**。
- 新增表 `runs`（键 `runId`），一行代表一次运行尝试：`runId / scheduleId / trigger / requestKey / scheduledInstant / state / attempts / queuedAt / startedAt? / endedAt? / skipReason? / errorCode? / errorMessage? / completion?`。
- `tasks` 表**结构不变**；读取改为宽容解码：无法解码的行留在原键位，作为 `quarantined` 行输出（含原始值 `raw` 与 `migrationError`），不参与定时、不出现在 `items`，通过 `list().invalidItems` 暴露。
- 运行历史每任务保留最近 `runHistoryRecords` 条（默认 200，`ScheduleService` 配置项）。投递历史（`deliveryHistory*`）的语义与默认值不变。

## 2. 回滚

v3 的 `runs` 是新增表，任务行没有改写；但旧 Host（v2 描述符只声明兼容 `[1]`）打开 v3 介质会得到 `version-mismatch` 并拒绝启动。回滚按以下顺序之一执行：

1. **推荐**：升级前备份整个 `schedule` 域介质，回滚时整体还原备份。
2. 无备份时：关闭 Host，把介质内 `schedule` 的版本戳改回 `2`，并删除 `runs` 表。
   - 只丢失运行历史；任务本身（含 `migrationError` 标记产生的 `quarantined` 行）保持不变。
   - 若曾产生过 `quarantined` 行，回滚后 v2 读取会因该行解码失败而使整个域打开失败（v2 没有隔离能力）。回滚前应先修复或手工删除这些行。

`docs/persistence/format.txt` 未覆盖 `schedule` 域（该目录只生成 contracts/SQLite 形状），因此本次无需重生成。运行 `pnpm verify:persistence-format` 应为通过。

## 3. 运行语义（验收口径）

- **幂等键**：定时运行 `schedule-run:<scheduleId>:<scheduledInstant>`；手动运行 `run-now:<scheduleId>:<clientRequestId>`（缺省由 Host 生成）。同一键只存在一行 run，重试复用该行并累加 `attempts`。
- **不重叠**：同一任务在 `executing` 或投递下限内再次到期/再次 run-now，记 `skipped` + `skipReason: overlap`，不排队、不补发。
- **停机漏跑**：Host 启动时，`scheduledAt <= startedAt` 的到期任务一律记 `skipped` + `skipReason: missed` 并推进到下一次/结束，**不投递**。启动时发现的 `queued`/`running` 残留 run 先以 `failed` + `HOST_RESTART` 收尾。
- **run-now**：不改变 `status`/`enabled`，不移动 `scheduledAt`；暂停的任务也能手动运行一次。
- **暂停/恢复**：`pause`/`resume` 走与 `edit({patch:{active}})` 相同的写路径，`expectedUpdatedAt` 不匹配返回 `schedule_conflict`（HTTP 409）；恢复从下一个未来发生点开始，不重放。
- **删除/取消**：删除前把该任务 `queued`/`running` 的 run 记为 `cancelled` 并删除其 run 行。已投递的消息仍在目标 Session 中——Host 只记录取消，**不声称撤销已发生的副作用**。
- **状态可证明范围**：`succeeded` 只代表“投递被 Session 持久化确认，且目标 Agent 到达 whole-agent idle”（`completion: turn-idle`；不观察 turn 的 `new` 目标为 `delivery-ack`）。turn 内部工具/模型失败不会表现为拒绝，因此不据此判 `failed`。

## 4. Desktop Host integration

- The installed Host mounts the storage hub, JSON backend and schedule domain under its isolated state directory (\`domains/schedule\`), and registers the native \`schedule/*\` manifest. It stops the runner before tearing down its Direct Chat Sessions.
- Both timed and manual jobs use the target Session's existing Direct Chat turn admission (tool permissions, approval, capacity and cancellation), and acknowledge through that Session's owning store. Jobs with no explicit workspace use the Host state directory; an explicit cwd goes through the existing Direct Chat workspace validation.
- Authenticated HTTP at \`/api/v1/schedules\` uses that same service for list/create/edit/delete/pause/resume/run-now/runs. Only human principals may mutate. Conflicting or in-flight writes return 409, missing records return 404, and invalid timing or cursors return 400. Legacy \`cron\` and \`runAt\` input remain mutually exclusive and cannot be combined with typed \`timing\`.
- Former HTTP-only \`tzs_direct_schedules\` settings remain unchanged and are visible as disabled legacy entries requiring explicit recreation. They are never armed on upgrade because the old Host had no executor. This is separate from the durable v1/v2 schedule-domain migration above.
- The frontend keeps scheduled tasks, queue metrics and Watchdog findings in separate loading and failure boundaries.

## 5. Verification scope

The Desktop Host full-stack test uses a temporary state directory and a deterministic local model double. It exercises real loopback HTTP, native Remote catalog, Direct Chat runtime and storage. It does not claim installed-Electron or release-candidate validation; those still require the integrated signed-off artifact.

Only the Desktop Host workspace import edges change in the lockfile. The installed app and any real profile remain untouched.
