# 26C S17–S19 安装事务、上下文与 ponytail

[实施手册目录](26-engineering-implementation-handbook.md) · [规格 19 v1.4](19-dsh-ecosystem-integration-and-ponytail-spec.md) · [S13–S16](26b-slices-13-to-16.md) · [S20–S22](26d-slices-20-to-22-and-quality.md)

S16 出口通过后按规格 §13.1 执行本章。持久化责任按 §5.9，HTTP 和端口输入按 §6.5–6.7，提交、取消和异常按 §8–§11。任务新增测试路径按 T1–T6、T8 命名，已有同名测试先扩充覆盖。

## S17 安装、卸载和层叠写入口

### S17.1 版本化 profile 日志与恢复入口

- **输入与调查**。S16 出口。读 `profile.ts#loadProfileDirectory/composeEntries`、`plugin-manager/src/index.ts#RESTORED_FILES`、原目录锁、`orchestration/store/src/store.ts` 的先验版本逻辑和 §5.8/§8.1。确认旧 profile、日志及快照的存在性契约。
- **实施**。在 D1 `packages/platform/compat/src/bundle-installer.ts` 建日志读取、严格格式/阶段校验和原子替换。使用 `.plugin-manager/operations.json` 与相对快照目录，保存原字节、存在性及 SHA。取得 profile 锁后读取现有文件。文件不存在才按 §5.9 写入 `{"schemaVersion":1,"revision":1,"operations":[]}`。未来版本或非法阶段保留原文件，只读和健康仍可用，管理写入返回 503。有效在途操作走恢复，终态及待审批按 §5.8 保留 24 小时，未完成/未补偿的快照继续保留。
- **难点与出口**。文件存在并不足以判定提交完成，依据阶段及磁盘事实恢复。先在 T1/T3 构造 D-3，验证 503、零 pnpm、无字节变化、旧 profile 重启只初始化一次。复用原锁，域 B SQLite v11 维持原契约。输出日志格式与迁移记录。

### S17.2 预检、请求幂等和审批绑定

- **输入与调查**。S17.1，读 `compat/src/installer.ts#PluginInstaller`、`routes.ts` 原角色和错误信封、§5.3/5.8/6.1、R9，确认清单与路径的权威入口。
- **实施**。验证裸包名、版本/range、manifest 声明中的相对 patch、大小、`If-Match`、幂等键和权限。补 spec-host 检查，保留失败阶段。规范化请求摘要，键作用域绑定 profile+主体+方法+路径。锁内先查在途和终态，再判同键重放、冲突或 revision。审批绑定 profile、目标、预检版本、权限集和有效期，落 pending 后释放锁，决定从新键进入并重验实际权限。拒绝、过期与权限变化均按原契约处置。
- **验证与交付**。T1/T3 验同键异请求、无键等价请求、不同键冲突、审批篡改、越权、路径逃逸、大小边界、旧 revision 与重放先后。越权及审批拒绝断言零 pnpm。保存状态矩阵和原错误码。

### S17.3 接真实 pnpm、持锁选择与失败补偿

- **输入与调查**。S17.2，读 `runPnpm/selectBundle/bundleRows`、依赖差、publish/reload 和既有安装钩子。核对 `app-boot/src/profile.ts` 的清单与补丁顺序。
- **实施**。D1/D2/D15 复用 manager 执行器与 app-boot 解析。取目录锁，重读 revision，持久化快照与阶段，再启动受控 pnpm。收集退出码后用 before/after 依赖差确认唯一目标，检查真实 manifest 和权限。调用同一 `selectBundle`，顺序严格按 bundle → profile → home → overlay → telemetry。已达目标态不重复改选。失败等待子进程退出，再恢复文件原字节、选择和原运行代次。确认补偿失败时记录 Residual 并按规格暂停同目标写。
- **恢复顺序**。已终态重放原结果。提交真值可确认时收敛，无法确认时按 §8.1/8.5 恢复原状态。先落盘终态再清快照、解锁。响应丢失不撤销已提交。
- **验证与交付**。T1/T2 验 `not-bundle/ambiguous-install/incompatible-version`、锁竞争和快照存在性。D-1 注入进程终止与重启，验字节复原、无幽灵 active、pnpm 一次、revision 不增。D-2 注入响应丢失，验重放原 installId 与原响应，revision 7→8 一次。附命令与实际磁盘快照。

```text
预检 → 需审批则写 pending 并释放锁
获得批准或无须审批 → 取 profile 写锁 → 重放检查 → 校验 revision
  → 持久快照与 installing → 执行 pnpm 并等退出
  → 验实际包/权限与选择 → applying → 验真实运行态 → 原子终态
任一失败 → compensating → 恢复原内容、选择与运行态
  → rolled-back，或 recovery-required 并保留恢复材料
启动 → 先验格式及阶段 → 在同一锁内恢复 → 开放写入口
```

响应只读当前终态或明确的审批/等待结果。请求丢失后，客户端向同路径重发原幂等键，由宿主决定重放。终态里保存原 HTTP 状态及安全响应，锁里写 revision 与终态。

故障定位先核对持久阶段、当前 revision、快照 SHA、进程退出和运行代次，再决定动作。按 §8.1/8.5–8.6 和 D-1～D-3 实施。

| 可观测事实 | 下一步与验证 |
|---|---|
| pnpm 已改文件，日志仍为 `installing`，无可核实提交 | 确认进程退出后逐文件按存在性和 SHA 补偿。检查原运行装配、原 revision 和无幽灵 active。重放原键两次，验证同 installId 且 pnpm 只调用一次 |
| 客户端断线，选择、实际运行态与终态均持久化 | 以 D-2 重启并重放。返回原 HTTP 状态与结果，验证 revision 只增一次，且未再启动 pnpm |
| 快照缺失、SHA 不符或恢复未收敛 | 保留原日志、现存快照和安全 trace，按恢复门控拒绝受影响写入。恢复案须能解释缺失内容和原始配置的来源，复跑 D-1 及相邻插件回归 |
| 日志版本超前或阶段未知 | 走 D-3。原字节与快照不变，读和健康可查，写返回 503，pnpm 调用数为 0 |

### S17.4 三条 Bundle API、卸载及旧入口适配

- **输入与调查**。S17.3，核对 D3 `packages/orchestration/api/src/routes.ts`、`PluginManagementPort`、桌面工作台和 §6.1/6.5。
- **实施**。GET 投影 `BundleRow`，空返回 `items:[]`，最多 64，已选随原顺序、其余按包名，带 ETag。POST 接审批和真实应用，返回原定义 `applied/restart-required/overridden`。DELETE 锁内取消选择、释放代次再移除外包。内置包只取消选择与释放。旧 `POST /plugins/install` 共用执行器、响应形状沿旧约。选择和 Fiber 双侧证实才认 active。执行器不可用时返回规格 503。
- **难点与出口**。Host/客户端 180 秒、pnpm 累计 120 秒、客户端确认 30 秒沿原合同。取消只影响等待，半提交保持锁。T3 验读写权限、空态、202/200/409/422/503、旧 ETag、编码包名、删除不存在和并发。比对卸载前后状态及资源，更新接口样例与兼容回归。

### S17.5 安全诊断、黄金样例 D 与 M1 安装复测

- **输入与调查**。S17.4，读 `HealthBoard`、现有日志、`outbound-guard` 脱敏及 §4.4.1。核对固定工件、包管理器及测试账户就绪。
- **实施**。D1 用原日志路径 `profiles/<p>/.plugin-manager/logs/operation-*/pnpm.log`，输出适用的 UTC、traceId、installId、phase、result、durationMs、retryable。安全投影嵌套 cause、stdout/stderr 和错误字段。健康暴露 bundle 状态、安装失败、回滚、待恢复、挂载超时及服务缺失，标签不含用户标识。
- **验证与交付**。`pnpm exec vitest run packages/platform/compat/tests/bundle-installer.spec.ts packages/platform/app-boot/tests/select-bundle.spec.ts packages/orchestration/api/tests/bundles-api.spec.ts --maxWorkers 1`。实走安装入口的 M1、M3 和 D-1～D-3。注入合成敏感标记，断言日志、错误 JSON、健康无该内容。归档成功、拒绝、真实子进程终止和重启补偿 trace，齐备后进 S18。安装用的固定工件按 R15 从隔离副本取，来源目录（本机 DSH 目录）在安装前后清单与 mtime 不变，证据行记来源与副本路径。

## S18 运行设置与真实上下文

### S18.1 业务设置投影与宿主可见性

- **输入与调查**。S17 出口。读 `plugin-host.ts#ensureLoader`、SettingsForms/SettingsController、ProfileContext、`workbench.ts` 原设置存储和 §5.5/5.8/6.2。确认业务 settings 的 owner 与 profile 权威。
- **实施**。发布 `tzs.plugins` 命名空间。`bundles` 从 profile 派生，旧数据走原导入，`enabled/local/permissions` 按原契约。复用 settings 的 revision、鉴权、通知和 dispose，外部插件从真实 scope 读，`configure({auto:true})` 挂入 describe。变更 bundle 必须回到 S17 入口。
- **验证与交付**。T6 `apps/desktop-host/tests/s13-settings-service.spec.ts` 用外部宿主真实 fixture 检查 get/describe、update/mutate 各自权限和修订、空值、注销。用真实 RPC 和客户端镜像核对 M5 并保存证据。

### S18.2 共享运行时并打通真实出站预算和校准

- **输入与调查**。S18.1。读 `desktop-host/src/{index,direct-chat,llm-runtime}.ts`、`worker-runtime/src/react-loop-adapter.ts`、`agent-loop/src/agent.ts`、旧 `coding-agent.ts`、`context-forge/src/model-compat.ts#buildContextForModel/compactForOverflow` 与 R2/R4。先在两个正常入口记录真实组装路径。
- **实施**。沿装配端口传播 S16 的共享 `LlmService` 和 ContextForge。保持 Direct/Worker 的会话边界和 Engine 写入。在共享循环的出站点确定 provider/model，执行 `planModelContextBudget → buildContextForModel`，遵守候选排序、去重及快照策略。结果绑定实际 request，接原 `SelectionLedger.record`，有效 usage 才触发 `observeAssistantUsage`。按 direct/worker 汇总健康。
- **验证与交付**。T5 在最终模型适配器截获实际请求，比较等于预算和超 1 token，两模式按同一入口决策。检查出站大小、选入集合、账本和校准样本。固定计量与响应只替换外部 I/O，保留真实流程。

### S18.3 AME 作用域与证据链对齐

- **输入与调查**。S18.2，读 `context-ame-bridge.ts#installAmeMemoryContext`、`ame-memory/src/{inject,search,store}.ts`、`selectForContext`、现有 `EvidenceRefSchema` 和工作区许可。
- **实施**。可信宿主根据当前会话和已授权工作区构造现有 scope，传入整句和关键词回退。先过滤再排序。采用既有状态与版本规则，排除归档、保留冲突标记及证据。无可信 scope 跳过本轮 AME。上限取 1024 与剩余预算较小值，ledger 仅记实际选入，引用沿同一授权范围解引用。
- **验证与交付**。T5 F-2 构造共享历史授权、异域、另一私有会话、归档、冲突与无 scope。固定 1024、额外 1 token 和更小剩余预算。两种召回路径均从实际请求和账本匹配应有标记，证明无越域内容与证据。

### S18.4 挂压缩引擎、落 checkpoint 并恢复补账

- **输入与调查**。S18.3。读 `packages/context/{compaction-basic,compaction-tool-result-pruner,command-compact}/src/index.ts`、`context-forge/src/ledger.ts`、Session 投影和 `DirectChatService` 的命令与队列。按 R5、§8.5、附录 F 找实际替代链。
- **实施**。按配置挂 `BasicCompactionEngine`、pruner 和图像模块。手动由 `@tzs/command-compact` 的 `executeCompact → ctx.compaction.compactNow` 进入同一引擎，自动溢出经 `compactForOverflow`。清理虚构 token 的占位分支，空历史保留已有结果。持会话锁量预算、生成并验证摘要、提交唯一 checkpoint。按 checkpoint ID 幂等补 ledger，完成后广播。重启对照持久 checkpoint 和 ledger 只补空项。提交阶段锁保持，竞争 prompt 排队。提交前取消与提交后断线按 §8.6 处理。
- **验证与交付**。T4/T5、M4、F-1/G-1。长会话固定约束、决定、未完项，验证检查点与实际下一轮。模拟 checkpoint 已落 ledger 未补时退出，重启补一次。空会话无比例，缺引擎 503，超时与坏摘要保留旧检查点、无成功账本。捕获竞争 prompt 顺序与失败 trace。

```text
withSessionWriteLock(session):
  resolveBudget(actualProvider, actualModel)
  if noCompressibleInput: return 原规格空结果
  summary = buildAndValidateSummary()        # 失败保留现有 checkpoint
  checkpoint = appendDurableCheckpoint(summary)
  recordMissingLedgerRow(checkpoint.id)    # 同 ID 重放不增加行
  publishSuccess(checkpoint)

onOwnerResume(session):
  checkpoint = readLastValidCheckpoint(session)
  if checkpoint: recordMissingLedgerRow(checkpoint.id)
  assembleNextRequestUsing(checkpoint)
```

### S18.5 实际工具结果的内联、裁剪与外置失败

- **输入与调查**。S18.4，读 `spill-policy`、`spill-local`、`compaction-tool-result-pruner` 与 `agent-loop/tests/s4-engineering-tools.spec.ts`。区分字节、token、Unicode 代码点。
- **实施**。短结果保持 UTF-8 和内容块顺序。已有路径超限时用原外置实现，写成功才生成预览、遗漏说明和实际引用，读取沿现有 guard。历史裁剪经 pruner 留头尾、单标记和原事件可追溯。存储失败或未挂后端按已有内联回退/不可用提示，继续受整体预算，原 checkpoint 保留。
- **验证与交付**。T5 F-3/F-4/G-2 构造 L−1/L/L+1、代码点阈值与超一、非 BMP 和首尾空白。取实际下一轮对比，断言引用可读取但无权限读取拒绝。失败注入嵌套敏感标记，日志安全且无伪引用、无越权、无虚构成功计数。

### S18.6 合并出站证据和健康记录

- **输入与调查**。S18.5，核对 T4/T5/T6、F/G 与 §§4.4.1、12.5。定位两模式健康指标和账本汇总。
- **实施**。聚合已有预算请求、校准、压缩成功/失败、账本行，缺服务呈 degraded。在同一隔离 profile 走两真实模式，多轮核对重启后边界。复用 S17 安全诊断夹具策略覆盖压缩及外置错误。
- **验证与交付**。`pnpm exec vitest run apps/desktop-host/tests/s13-compaction-wired.spec.ts apps/desktop-host/tests/s13-cf-direct-chat.spec.ts apps/desktop-host/tests/s13-settings-service.spec.ts --maxWorkers 1`。留实际请求计量、无敏感正文证据、M4/M5、F-1～F-4/G-1～G-2，实测降幅按 §12.4。出口闭合后进 S19。

## S19 会话档位、提示装配与台账

### S19.1 规则正本与档位生命周期

- **输入与调查**。S18 出口。读附录 D、上游 `skills/ponytail/SKILL.md` 与许可证、现有 mod 声明、命令注册和 S18 settings owner。
- **实施**。按 D12/D13 建 `mods/tzs-ponytail` 的 manifest、hook、规则模块及 `presets/skills/ponytail` 文本和许可证。按附录 D 转换规则。沿命令入口接 `/ponytail off/full` 与 review/audit/debt。由 session.start 确认 scope，档位持久在 `tzs.session.<id>`，缺省 full，仅处理 off/full，非法值按原命令边界拒绝。
- **验证与交付**。T8 覆盖默认、切换、重复、非法值、不同 session、重启。验持久化发生在当前会话。按 §4.2 和附录 D 将 T8 放在 `mods/tzs-ponytail/tests/mode.spec.ts`。当前根 `vitest.config.ts` 的 unit `include` 覆盖 packages、apps、scripts。按 §12.0.2 显式登记 T8 的确切路径，验证单跑和全量门禁都收集并执行，记录文件及实际用例数。

### S19.2 四类 hook 与真实提示顺序

- **输入与调查**。S19.1，读 SystemPrompt 的 `SECTION_ORDERS/CONTEXT_ORDERS/getSectionOrder/getContextOrder`、现有 session.start、prompt.context、agent.spawn、tools.post-execute 对应生产签名和 disposer。
- **实施**。session.start 取当前 scope。prompt.context 读取当前档位，产生一个具名段或零段，验证 UTF-8 ≤4 KB，动态 cwd/进程端点仍走既有动态项。agent.spawn 仅允许约定的显式可写传档位，Worker 和只读子代理沿自身规则。tools.post-execute 只传可验证的成功编辑，释放后停止处理。
- **验证与交付**。T8/H-1/H-2。full→off→full 同会话真实出站段落 1/0/1，移除该段后比较其余内容与次序。具名顺序快照和动态路径对照，核对缓存前缀。A off 重启、B 默认、worker C、只读子代理、显式可写传档位分别取证。

### S19.3 shortcut 台账与固定呈现

- **输入与调查**。S19.2，读 `agent-tool-presentation`、`packages/client/panel`、§5.6/5.8/9、附录 D 与工作区工具权限。
- **实施**。在授权项目根内从成功编辑事件确认修改，增量扫 `shortcut:`，按最新项目快照去重、排序，删除消失项。保存 `tzs.project.<root>` 的原定义视图，最多 500，沿现有游标分 50/最多 200 条。仅暴露规范相对路径、行号与内容。现有面板呈现跳过、未验证和确认风险三项，缺内容呈空态。按原 hook 契约、依据实际证据提示缺失验证。
- **验证与交付**。T8 覆盖重复、删除、分页、游标错误、跨项目隔离、500 临界、模型无文本仍呈现，检查释放和权限。 `pnpm exec vitest run mods/tzs-ponytail/tests/mode.spec.ts --maxWorkers 1`，联动 T6/T11 与实际请求，M6 和 H 出口通过再进 S20。
