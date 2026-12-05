# Schedule v3：迁移、回滚与接线请求

本文件属于 A11「自动化 Schedule 与运行历史」任务，记录 `@tzs/schedule` 从 v2 到 v3 的持久化变化、回滚办法，以及尚未接线（由唯一集成人合入）的部分。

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

## 4. 接线请求（交唯一集成人）

### 4.1 Host 注册（“无法加载任务”的根因）

`apps/desktop-host` 目前没有注册 `@tzs/schedule`，因此客户端 `remote.schedule.catalog/list` 得到方法缺失错误，任务页显示“无法加载任务”。需要：

- 在 desktop-host 的插件清单中注册 `@tzs/schedule`（`ScheduleService`，`inject: agents/sessions/storageDomain/sessionPersistence` 均已在 Host 中存在）。
- Host 停机时依赖现有的 `ctx.effect` 释放；无需额外注册。
- 不要为本任务新建 Agent Loop 或执行器：`run-now` 与定时运行都复用 `ScheduleRuntime` 向目标 Session 投递，由既有 Direct Chat 轮次执行。

### 4.2 HTTP 路由（`packages/orchestration/api/src/routes.ts`）

现有 `/api/v1/schedules` 只是 `runStore` 设置里的内存数组（`sched-` 前缀、`name/cron/runAt/enabled/workspaceDir`），没有 runner，也没有运行历史。请替换为对 `ctx.schedule` 的委托，并按下表映射状态：

| 方法与路径 | 委托 | 状态映射 |
| --- | --- | --- |
| `GET /api/v1/schedules?active=&limit=&offset=` | `list()` | 200 |
| `POST /api/v1/schedules` | `create({title,prompt,timing,target?})` | 输入错误 400 |
| `PATCH /api/v1/schedules/{id}` | `edit({id,action:'update',patch,expectedUpdatedAt})`（`enabled` ↔ `active`） | 404 / 409 |
| `DELETE /api/v1/schedules/{id}` | `edit({id,action:'delete'})` | 404 |
| `POST /api/v1/schedules/{id}/pause`、`/resume` | `pause()` / `resume()` | 404 / 409 |
| `POST /api/v1/schedules/{id}/run-now` | `run({id,clientRequestId})` | 404 / 409(执行中) |
| `GET /api/v1/schedules/{id}/runs?limit=&cursor=` | `runs()` | 404 / 400 |

`cause.code` 映射：`schedule_conflict → 409`，`schedule_not_found → 404`，`schedule_execution_pending → 409`，`schedule/input-invalid → 400`。

服务层只接受单一 `timing` 联合（`cron` 与 `runAt` 结构上互斥）。HTTP 层在归一化请求体时必须**同时拒绝**携带 `cron` 与 `runAt` 的请求（400，`invalid_rule`），并只接受 IANA 时区名或 `UTC`（`canonicalizeTimeZone` 已做校验，非法值返回 `invalid_time_zone`）。

响应体建议直接透传服务结果；`apps/web` 的 `AutomationsView` 同时兼容 `{items}` 与裸数组、`id` 与 `scheduleId`、`title` 与 `name`，以降低接线期的形状风险。

### 4.3 客户端页面

- `apps/web/src/views/AutomationsView.tsx` 已拆成「计划任务 / 队列指标 / Watchdog」三块，各自加载、各自报错，并有渲染错误边界；无需 Web 顶层改动。
- 桌面侧 `packages/client/ui-schedule` 的 `pause/resume/run` 仍走原有 Remote 名称，本次未破坏；新增 `runs` 只增不改。

## 5. 未改动范围

`pnpm-lock.yaml`、根 `package.json`、根 tsconfig/vitest 配置、持久化目录 `docs/persistence`、`D:\Tzs` 安装产物、R15 与真实 Profile 均未改动。Host 注册与 HTTP 路由接线不在本分支内（见 §4），因此本分支不声称实机页面已可用。
