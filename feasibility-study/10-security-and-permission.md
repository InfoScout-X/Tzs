# 10 · 安全、权限、沙箱与执行隔离设计

## 1. 分层安全模型

| 层 | 机制 | 来源（源码依据） |
|---|---|---|
| L1 授权准入 | Policy gate：谁能让 Agent 干活（allowed list / 开放会话 / 书面规则）；Mandate 记录授权基线并可 revalidate | `SA/src/policy.ts`、`SA/src/core/ports.ts:17-27` |
| L2 工具面裁剪 | preset 按角色裁剪工具（worker 无提问/无跨 Session 消息/无插件管理）；`ctx.tools.restrict()/guard()` | `SA/cordis.patch.yml`；`DSH/packages/core/tools/src/contracts.ts:395-413` |
| L3 审批 | user-approval 交互审批 + permission-presets 预设（standard/受限等） | `DSH/packages/interaction/{user-approval,permission-presets}/` |
| L4 执行沙箱 | bash-sandbox（Linux Landlock launcher）/ pwsh-sandbox / sandbox-local / sandbox-policy / sandbox-windows-acl | `DSH/packages/sandbox/`、`DSH/packages/shell/`；THIRD_PARTY_NOTICES 提及 Landlock launcher workspace |
| L5 进程/资源边界 | jobs 生命周期、subagent 树 drain、WorkerSlots、目录锁、stopBackground 收尸 | 06 §3/§6 |
| L6 界面/网络安全 | webserver loopback+token+同源+限额；IPC secret 握手 | `SA/src/app/http.ts`；`DSH/apps/desktop-host/src/authentication.ts` |
| L7 数据保护 | credentials 服务（OS keychain）、SIG redact 脱敏思想、隐私出站拒绝（Tzs `outbound-guard` 插件族，源码移植自 CC privacy 并完成标识改写） | `DSH/packages/credentials/`；`SIG/apps/connector/src/redact.ts`；`CC/mods/privacy/hooks/outbound/` |

## 2. 权限管理设计（Permission Management 插件）

- **统一裁决点**：工具执行管线 PreToolDecision（allow/deny/ask，`contracts.ts:375`）；权限插件以 guard + approval 组合实现，不旁路管线。
- **策略来源优先级**：组织/托管策略 > 用户全局 > 工作区 > Session preset。seating 机制移植自 CC sec-default（"托管策略不可被用户插件覆盖"）：Tzs 中落地为 `@tzs/plugin-policy-seat`，插件 id 改写为 `tzs-policy-seat`，事件名词与 tier 取值按 15 换成 Tzs 命名（`CC/mods/README.md`）。
- **授权与执行分离**：SA 的 Mandate 解决"谁授权了这件工作"，L2–L4 解决"这件工作允许怎么做"；两层都不可被 prompt 绕过（worker 工具面在 preset 层物理裁剪，而非提示词约束）。
- **审批 UX**：继承最小注意力原则——一次一个具体问题（结构化），默认拒绝超时；危险操作（删除/覆盖/外发）必须显式审批。

## 3. 插件权限（新增能力，DSH 本体无完整插件级权限）

- manifest 扩展 `permissions`：fs 根范围、net 域名白名单、subprocess、敏感服务（credentials/approval 配置）声明。
- 安装时审批（plugin-manager build-approval 机制扩展）；运行时以 intercept 元数据 + guard 强制；越权调用返回明确错误码并记健康条目。
- **V1 不做进程级插件沙箱**（每插件一进程会破坏 Cordis 同进程服务模型，成本见 12 R12）；以"声明+审批+guard+审计"为 V1 边界，V2 评估对高危第三方插件的 worker_threads/子进程隔离。
- 插件 UI 隔离：slot 契约内渲染；禁 iframe Host HTML、禁 require UI primitives（CF 禁止清单）。

## 4. 执行隔离细则

- **shell**：默认沙箱包装（平台分派 `!!js process.platform`，`SA/cordis.patch.yml:49-66`）；Windows 走 pwsh-sandbox + sandbox-windows-acl；Linux Landlock；macOS 沙箱能力以 sandbox-local 实现为准（**待确认其 macOS 覆盖度**，DSH 文档转储 `AME/_scratch/docs/subsystems__sandbox.zh.md` 可查）。
- **fs**：工作区根限定 + 敏感路径审批；directory-picker 显式授权目录。
- **子进程**：subprocess 服务统一 spawn；进程树身份 pid+startTime（SIG 思想）；Assignment 结束 killJobs+drainDescendants；Watchdog orphaned_tree 兜底。
- **浏览器/computer-use**：独立插件族，默认关闭，启用需审批；凭据不进 prompt。
- **远程 connector（V2）**：配对码 + token 轮换 + epoch（SIG protocol 已实现）；出站连接不开入站端口（SIG README 模型）。

## 5. 数据安全

- 凭据：credentials 服务 + OS keychain；不落 cordis.patch.yml 明文；日志脱敏（redact）。
- 出站 DLP：`CC/mods/privacy/hooks/outbound/` 全目录移植为 Tzs `plugins/tzs-outbound-guard/hooks/outbound/`（`index/names-user-agent/outgoing-text/refusal/script-names/shell-tools/text-of`），"账号标识 + 调用方声明词 → 拒绝"规则原样保留，常量与错误码改名（`REFUSAL` → `TZS_OUTBOUND_REFUSAL`），挂到工具管线 PostTool 与出站通道。
- 记忆数据：AME 永远 Archive 不物理删除；审计链（Operation）可追溯；Scope SQL 硬过滤防跨工作区泄漏。
- 遥测：默认关闭/本地化；剥离 DSH product-telemetry 默认端点（12 R8）。

## 6. 安全验收清单

1. 未授权 Source 消息不能创建 Ticket（gate 测试，继承 `SA/tests/policy.spec.ts`）。
2. worker 工具面物理裁剪生效（preset 测试，继承 `SA/tests/bundle-patch.spec.ts`）。
3. 沙箱逃逸回归：fs 越界/shell 越权在 Linux/Windows 各跑一套（继承 DSH sandbox 测试模式）。
4. webserver 非 loopback/无 token/跨源请求全部拒绝（继承 `SA/tests/http.spec.ts`）。
5. 插件卸载后无残留定时器/监听/子进程（conformance 套件，07 §5）。
6. Host 崩溃重启后无孤儿进程树、无重复副作用（Effects 幂等 + resume 测试）。