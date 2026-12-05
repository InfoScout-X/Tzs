# T02 / A10 — Direct Chat Goal / Plan / Todo 真状态闭环

- 基线：`deb8cb19f48dfbc332cb5228ffb68a048f957234`（A00 冻结 SHA）
- 分支：`codex/35-a10-goal-plan-todo`
- 工作树：`D:\MyProject\Test.Project\personal-agent\work\tzs35-a10-goal-plan-todo`
- 依据：35 号方案 §7.3、§8.1、§9.1、§6.4、T02；34 号规格未涉及本切片

## 1. 基线现状（可复现）

`/plan`、`/goal` 只出现在 `apps/desktop-host/src/direct-chat.ts` 的 `/help` 文本和 Web 的
`DIRECT_CHAT_SLASH_COMMANDS` 菜单里；`handleSlashCommand` 没有对应分支，命令会落到普通提示词送模型。
`/todo` 既不在帮助文本也不在分派里。基线没有会话级 goal/plan/todo 状态，重启只能看到聊天文本。

## 2. 本切片改动

| 文件 | 改动 |
|---|---|
| `apps/desktop-host/src/direct-chat-goal-plan-todo.ts`（新增） | 命令解析、状态机、revision、幂等回执、卡片数据、快照读取、fork 深拷贝 |
| `apps/desktop-host/src/direct-chat.ts` | `/goal` `/plan` `/todo` 接入分派；状态写入会话记录；批准/读取方法；turn 启动时 approved→executing；fork 复制状态；`/help` 文本；`system-notice` payload 扁平化（卡片随事件可见，原先只能在 `payload.value` 里） |
| `packages/orchestration/api/src/direct-chat-types.ts` | `SendDirectMessageRequest.clientRequestId?`（幂等键，加法字段） |
| `apps/desktop-host/tests/s35-goal-plan-todo.spec.ts`（新增） | 正常、非法迁移、旧 revision、重复审批、幂等、重启、并发决定、Todo CRUD、fork 深拷贝 |

不动：`routes.ts`、`apps/desktop-host/src/index.ts`、Web 顶层、锁文件、根配置、SQLite schema、
`D:\Tzs`、R15、真实 Profile。

## 3. 状态迁移表

### Goal（`goal.status`）

| 当前 | 命令 | 结果 | 失败 |
|---|---|---|---|
| 无 | `/goal <objective>` | active, rev 1 | 空目标 400 |
| active/paused | `/goal <objective>` | 拒绝（单会话单目标） | 409 `conflict` |
| completed/cancelled | `/goal <objective>` | 新目标 active | — |
| active | `/goal pause` | paused | — |
| paused | `/goal pause` | 幂等，原状态 | — |
| paused | `/goal resume` | active | — |
| active | `/goal resume` | 幂等 | — |
| cancelled/completed | `/goal resume` | 拒绝，不复活 | 409 `not-terminal` |
| active/paused | `/goal cancel` | cancelled | completed 时 409 |
| active/paused | `/goal complete` | completed | cancelled 时 409 |

### Plan（`plan.status`，单会话仅一个活跃 Plan）

| 当前 | 命令 | 结果 | 失败 |
|---|---|---|---|
| 无 / rejected / cancelled / completed | `/plan <objective>` | drafting→awaiting_approval（rev 2），旧计划进 `planHistory`（保留审批审计） | 活跃计划存在时 409 `conflict` |
| drafting | `/plan present` | awaiting_approval，步骤按当前未完成 Todo 重排 | 其他状态 409 |
| awaiting_approval | `/plan approve [revision]` | approved，写批准人/时间/revision | revision 过期 409 `stale-revision`；member 401 `unauthorized`；其他状态 409 |
| approved/executing | `/plan approve` | 幂等，不重复写审计 | — |
| awaiting_approval | `/plan reject [note]` | rejected + 审计 | 其他状态 409 |
| rejected | `/plan reject` | 幂等 | — |
| awaiting_approval | `/plan revise [note]` | drafting + 审计 | — |
| executing | `/plan revise [note]` | awaiting_approval（步骤变更需重新批准） | — |
| approved + 下一次普通提示词 | —（turn 启动） | executing，沿用原权限/污点/CUA 门禁 | — |
| executing | `/plan complete` | completed（步骤标记 done） | 其他状态 409 |
| drafting/awaiting_approval/approved/executing | `/plan cancel` | cancelled | completed 时 409 |

批准只改计划状态，不写 `permissionPreset`、不放宽审批；测试用 `read-only` 会话验证批准后权限仍为
`read-only`，且批准本身不产生模型请求。

### Todo（`todo.done`）

| 命令 | 结果 |
|---|---|
| `/todo` | 列表 + `done/total/percent` |
| `/todo add <text>` / `/todo <text>` | 新增，上限 200 |
| `/todo done <n|id>` / `undone` | 勾选/取消，重复勾选幂等 |
| `/todo remove <n|id>` / `rm` | 删除 |
| `/todo clear` | 清空；已空时幂等 |

目标/计划/Todo 每次接受变更递增自身 revision；`command:<sessionId>:<clientRequestId>` 命中回执时
只回放原结果，不产生第二次状态写入（回执保留最近 50 条，随会话记录持久化）。

## 4. 接线请求（交唯一集成人，本切片未改）

1. **Remote/HTTP**（`packages/orchestration/api/src/routes.ts`）：
   - `GET /api/v1/sessions/{id}/goal-plan-todo` → `directChat.readGoalPlanTodo(id)`
   - `POST /api/v1/sessions/{id}/plan/decide` → `directChat.decideGoalPlan(id, planId, decision, revision, principal, note)`
   - `principal` 取 Host 已认证主体；`role` 由 Host 判定 owner/admin/member，UI 不得自报角色。
2. **Port 契约**：`DirectChatPort` 增可选方法（`goalPlanTodo`、`decidePlan`），同步 Web client。
3. **Web**：`system-notice.payload.card` 已是结构化卡片（kind/title/status/revision/lines/actions），
   现有渲染器只显示 `text`；卡片视图由 Web 顶层按 `card.kind` 渲染，不解析文本。
4. **A11**：只复用现有 Direct Chat 输入入口；`commands/execute`（原生桌面命令注册表）尚未转接
   goal/plan/todo，需 A11 确认是否把同一 `runGoalPlanTodoCommand` 挂到命令注册表，避免第二套入口。
5. **A06**：普通会话 fork 已深拷贝 `goalPlanTodo`（`inheritGoalPlanTodoState`），父子互不影响；
   若 A06 改 `createRpcFork` 记录构造，请保留该字段复制。

## 5. 验证

| 命令（worktree 根，Node `D:\PATH\node` v24） | 退出码 | 结果 |
|---|---|---|
| `node node_modules/vitest/vitest.mjs run --pool=forks --maxWorkers=1 apps/desktop-host/tests/s35-goal-plan-todo.spec.ts` | 0 | 8 passed / 0 failed / 0 skipped |
| `node node_modules/vitest/vitest.mjs run --pool=forks --maxWorkers=1 apps/desktop-host/tests/s10-direct-chat-fullstack.spec.ts apps/desktop-host/tests/s13-compaction-wired.spec.ts` | 0 | 35 passed / 0 failed（含 `/help` Golden Sample、恢复、approval、SSE） |
| `pnpm run typecheck` | 0 | `typecheck PASS — 5 gate(s) in 288966 ms`（`tsconfig.host.json` 覆盖 `apps/desktop-host/tests/**/*.ts`） |
| `pnpm run build` | 0 | `build PASS — 6 gate(s) in 587251 ms`（在最后一次 payload 扁平化前；其后 `typecheck` 复跑通过） |
| `pnpm run check:reuse` | 0 | `PASS — 检查 1 个新文件`，`direct-chat-goal-plan-todo.ts` 为 F6 |
| `node node_modules/oxlint/bin/oxlint <4 个改动文件>` | 0 | 0 warnings / 0 errors |

隔离用例覆盖：三项 Todo + 目标 + 计划一次走通且模型请求数 0；未批准不能 complete；批准后 `permissionPreset` 仍为
`read-only` 且批准本身 0 模型请求，下一条普通提示词才进入 `executing`；reject 后步骤不跑；旧 revision 409；
并发 approve/reject 仅一个成功；重复审批只留一条审计；`clientRequestId` 重启后仍只落一条 Todo；
非法迁移（复活 cancelled goal 等）不改记录；fork 深拷贝后父子互不影响。

## 6. 未验 / 阻塞

- 新安装包真实 UI（G-GOAL-PLAN 截图、重开）依赖 A12/A13 产出同一提交的安装包，本切片只有隔离测试，**不把隔离通过写成实机通过**。
- 真实 fork 端到端（Host Session RPC + 重开）沿用 s10 的 fork harness，未在本切片重跑；已用深拷贝单测覆盖状态隔离，待与 A06 联跑。
- HTTP 409 状态码路由未接；隔离测试验证到 `ApiError.code`（`stale-revision`/`not-terminal`/`conflict`/`unauthorized`）。
- 斜杠命令路径的批准审计记 `session-owner`（`sendMessage` 没有 principal）；接线路由必须用 Host 认证主体写 `actorId`/`role`，否则审计无法区分本人与管理员。
