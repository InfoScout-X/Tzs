# 35 / A02 — 能力清单与可选 RPC 的可用状态

基线：`deb8cb19f48dfbc332cb5228ffb68a048f957234`（A00 冻结 SHA）
分支：`codex/35-a02-capability-rpc`
worktree：`D:\MyProject\Test.Project\personal-agent\work\tzs35-a02-capability-rpc`

本文件是 A02 的交付说明：方法对账、能力声明与状态模型、历史 404 归因、验证证据，以及需要唯一集成人合入的接线。

## 1. 方法与调用方对账

能力声明在 `apps/desktop-host/src/capability-manifest.ts` 的 `DESKTOP_CAPABILITIES`，独立于注册代码书写：源里删掉一次注册，必需项仍会判缺失，readiness 变红。

必需（缺失即 readiness failed）38 项：

| 方法 | 调用方 | 必需/可选 | 注册方式 / 何时 | 本次运行证据（基线构建） |
| --- | --- | --- | --- | --- |
| `session/list` | web-client（`packages/client/ui-sidebar`） | 必需 | Typert manifest，Host 启动 `mountDesktopSessionRpc` | 200，`gateway/arguments-invalid` |
| `session/create` | web-client（`ui-workspace/navigation`） | 必需 | 同上 | 200 typed |
| `session/events` | web-client（`ui-session` 历史） | 必需 | 同上 | 200 typed |
| `session/page` | web-client（transcript 分页） | 必需 | 同上 | 200 typed |
| `session/follow` | web-client（事件流） | 必需 | 同上 | 200，`gateway/arguments-invalid` |
| `session/observeEvent` | web-client（单会话观察） | 必需 | 同上 | 200 typed |
| `session/state` | web-client（状态快照） | 必需 | 同上 | 200 typed |
| `session/observeState` | web-client（状态流） | 必需 | 同上 | 200 typed |
| `session/control` | web-client（跨会话控制流） | 必需 | 同上 | 200 typed |
| `session/prompt` | web-client（发送） | 必需 | 同上 | 200 typed |
| `session/cancel` | web-client（停止） | 必需 | 同上 | 200 typed |
| `session/updateQueue` | web-client（队列编辑） | 必需 | 同上 | 200 typed |
| `session/attachment` | web-client（附件读取） | 必需 | 同上 | 200 typed |
| `session/selectModel` | web-client（模型菜单） | 必需 | 同上 | 200 typed |
| `session/modelCatalog` | web-client（模型菜单） | 必需 | 同上 | 200 typed |
| `session/initializeDefaultModel` | web-client（首轮默认模型） | 必需 | 同上 | 200 typed |
| `session/rename` | web-client（重命名） | 必需 | 同上 | 200 typed |
| `session/fork` | web-client（会话分叉） | 必需 | 同上 | 200 typed |
| `session/search` | web-client（搜索） | 必需 | 同上 | 200 typed |
| `session/projections` | web-client（投影快照） | 必需 | 同上 | 200 typed |
| `session/observeProjections` | web-client（投影流） | 必需 | 同上 | 200 typed |
| `session/wait` | web-client（等待条件） | 必需 | 同上 | 200 typed |
| `session/canOpenWorkspacePath` | web-client（“在工作区打开”是否可用） | 必需 | 同上 | 200 typed |
| `session/openWorkspacePath` | web-client（在工作区打开） | 必需 | 同上 | 200 typed |
| `session/workspacePathApplications` | web-client（应用菜单） | 必需 | 同上 | 200 typed |
| `workspace/create` | web-client（注册工作区） | 必需 | Typert manifest，Host 启动 | 200 typed |
| `workspace/initializeDefault` | web-client（默认工作区） | 必需 | 同上 | 200 typed |
| `workspace/follow` | web-client（`ui-workspace` 基线，页面 ready 前置） | 必需 | 同上 | 200，`gateway/signature-invalid` |
| `fileUploads/upload` | web-client（附件上传） | 必需 | Typert manifest，Host 启动 | 200 typed |
| `fileReferences/list` | web-client（@ 文件候选） | 必需 | 同上 | 200 typed |
| `skills/list` | web-client（技能目录） | 必需 | 同上 | 200 typed |
| `commands/list` | web-client（斜杠命令） | 必需 | 同上 | 200 typed |
| `commands/execute` | web-client（执行命令） | 必需 | 同上 | 200 typed |
| `settings/describe` | web-client（设置页/设置镜像） | 必需 | Typert manifest（`@tzs/api-settings-controller`），Host 启动 | 200（本次实测成功返回） |
| `credentials/describe` | web-client（凭据状态） | 必需 | 同上 | 200 typed |
| `permissionPresets/catalog` | web-client（权限预设菜单） | 必需 | Typert manifest（`@tzs/permission-presets`） | 200 typed |
| `remoteAccess/follow` | web-client（Owner 访问基线） | 必需 | Typert manifest（`@tzs/api-remote-access`） | 200 typed |
| `sessionStatus/follow` | web-client（未读/已读基线） | 必需 | Typert manifest（`@tzs/client-ui-session-status`） | 200，`gateway/signature-invalid` |

可选（缺失只影响对应入口，不影响 readiness）4 项：

| 方法 | 调用方 | 必需/可选 | 注册方式 / 何时 | 本次运行证据 | 结论 |
| --- | --- | --- | --- | --- | --- |
| `dynamicCordisRunner/inventory` | `packages/extensions/ui-cordis/src/client/index.ts:58`（`connection/reset` 时 `refresh()`，:81-84） | 可选 | Service 标记（`@tzs/cordis-host-runner`），插件挂载时 | HTTP 404 | 未装配：desktop 组合未挂该 Service，Gateway 不认领 |
| `dynamicCordisRunner/syncInspectManifest` | `packages/extensions/cordis-client-runner/src/client/index.ts:191` | 可选 | 同上 | HTTP 404 | 未装配 |
| `web/listProviders` | `packages/client/ui-settings-web-search/src/client/web-search-card-controller.ts:493`（`connection/reset` 触发 `refreshProviders()`，index.ts:68） | 可选 | Typert manifest（`@tzs/web`），Host 启动 | HTTP 404 | 未装配：`tzs-base` 不含 `@tzs/web` |
| `agentPresets/list` | `packages/client/ui-agent-preset/src/client/settings-store.ts:71` | 可选 | Typert manifest 已注册（`apps/desktop-host/src/plugin-host.ts:510`），Service 未挂载 | 200，`gateway/service-unavailable` | 已声明、未组合；不能当成“资源不存在” |

## 2. 三类状态分开的依据

`readCapabilities(ctx)` 每次现读：`ctx.typert.local.list()` 的严格注册 + 已挂载 Service 的 `@Remote` 标记（与 Gateway 的认领口径相同），再要求 Service 仍在树上。因此：

- `state: 'available'` — 端点被认领且 Service 已挂载；`requestPolicy: 'send'`。
- `state: 'unavailable'` + `reason: 'service-not-mounted'` — 描述符在、Service 不在（`agentPresets/list`）。
- `state: 'unavailable'` + `reason: 'not-registered'` — 连描述符都没有（`web/listProviders`、`dynamicCordisRunner/*`）。
- `state: 'unavailable'` + `reason: 'method-missing'` — Service 在、方法未导出。
- `classifyRemoteFailure()` 把“不可用 / 权限拒绝 / 资源真不存在”分成 `unavailable` / `forbidden` / `not-found` / `other`；Remote 端点上的传输层 404 归 `unavailable`，业务 `*-not-found` 归 `not-found`。

readiness 只看必需项：缺失即 `status: 'failed'`，`diagnostics` 只含端点与原因（如 `required Remote method unavailable: session/list (not-registered)`），不含路径、令牌或环境值。`capabilityHealth()` 给 `/health` 一行（`down` + 缺失 id 列表）。

## 3. 历史 404 的成因（不是业务错误）

1. **Cordis inventory / syncInspectManifest**：`tzs-base` 与 desktop 组合都没有挂 `@tzs/cordis-host-runner`，Gateway 只认领已挂载 Service，自然 404。`ui-cordis` 在每次 `connection/reset` 无条件 `refresh()`，于是每次启动都打一条 404；面板入口 `sidebar.footer.action/cordis-panel` 仍照常注册。
2. **Web provider 列表**：`@tzs/web` 未进入 desktop 组合，`/api/web/listProviders` 404。设置页在每次 `connection/reset` 调 `refreshProviders()`，失败只落一句 “菜单可能不完整” 的软提示，列表仍以空集合呈现。3. **agentPresets**：描述符已注册但 Service 未挂载，返回 `gateway/service-unavailable`；而 `ui-agent-preset` 把 `gateway/invocation-unavailable` 与 `gateway/service-unavailable` 都折算成 **空 roster 成功**（`settings-store.ts:76-78`），这正是需要用能力状态替换的“假成功/空数组”。

## 4. 接线

已在本分支合入（Host 侧，最小改动）：

1. `apps/desktop-host/src/index.ts`：`startHost({ capabilities: () => capabilityPayload(activePluginHost.capabilityReport()) })`；启动完成后把 `capabilityHealth(report)` 写入 `host.healthBoard`，`/health` 于是带一行 `capabilities`（ready=`ok`，缺失=`down`）。
2. `packages/orchestration/api/src/routes.ts`：新增 `GET /api/v1/capabilities`，返回能力报告本体 + `readiness`；该组合未接报告时答 `503 capability-report-unavailable`（错误表新增同名码，闭集按仓规登记，`packages/client/panel/src/copy.ts` 补中英文案）。
3. `packages/orchestration/api/src/host.ts`：`HostOptions.capabilities?: () => unknown` 透传到 `ApiDeps`。
4. `apps/desktop-host/src/plugin-host.ts`：`capabilityReport()` 每次现算，挂载/卸载后下一次请求即反映。

仍交唯一集成人：

5. Web 顶层：连接建立后拉一次 `/api/v1/capabilities`，暴露为客户端能力快照；`connection/reset` 后重拉。
6. 消费方（对应 owner 改，A02 不代写业务）：
   - `ui-cordis`：注册 `sidebar.footer.action` 与 `connection/reset → inventory.refresh()` 前先看 `requestPolicy`；`do-not-send` 时入口置灰并写明“本安装包未接入动态插件执行”，不发请求。
   - `ui-settings-web-search`：`connection/reset` 前同样判 `web/listProviders`；不可用时空列表改为明确的“未接入”，而不是“可能不完整”。
   - `cordis-client-runner`：`syncInspectManifest` 前判可用性。
   - `ui-agent-preset`：删掉 `settings-store.ts:76-78` 的空 roster 折算；不可用时展示“本安装包无预设名册”，不发 `list()`。

## 5. 验证

- 构建：`tsx scripts/build.ts --scope artifacts`，4 gate 全过（host-typert ~212–230 s、host-references 2–142 s、client-references 28–247 s、bundle ~30 s）。
- 类型：`tsc -p tsconfig.host.json`，退出 0。
- 定向 Vitest：`apps/desktop-host/tests/capability-rpc.spec.ts` 6/6 通过（含真实 Host 子进程、真实状态目录、重启复测）；`packages/orchestration/api/tests/errors.spec.ts` 13/13 通过（错误码闭集与可达表）。
- 实机证据：`work/tzs35-a02-evidence.json`（脱敏，仅状态码与错误码），关键三条——`web/listProviders`/`dynamicCordisRunner.inventory`/`syncInspectManifest` = 404；`agentPresets/list` = 200 `gateway/service-unavailable`；`session/list` = 200 `gateway/arguments-invalid`。
- 路由实测：`GET /api/v1/capabilities` 200（`status: ready`、`readiness.ready: true`、4 个可选项 `requestPolicy: do-not-send`）；`GET /api/v1/health` 的 `checks` 含 `capabilities: ok`。

## 6. 未覆盖 / 阻塞

- 候选安装包（installer）本机未构建，只验证了源码构建产物；安装包内入口的同类 404 需在候选包上复测。
- Web 顶层快照与 4 处消费方门禁未合入，因此“界面不发请求”目前只到契约层（`requestPolicy` + `canRequest`），不是实机行为；Host 侧入口已可用。
- 未改锁文件、根配置、持久化 schema；共享改动仅限 `GET /api/v1/capabilities` 路由所需的 `ApiDeps`/`HostOptions` 透传、错误表一行与对应文案、错误表可达清单一行。
