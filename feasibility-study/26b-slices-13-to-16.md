# 26B S13–S16 宿主与客户端

[实施手册目录](26-engineering-implementation-handbook.md) · [规格 19 v1.4](19-dsh-ecosystem-integration-and-ponytail-spec.md) · [结构与复用](26a-source-reuse-and-architecture.md) · [S17–S19](26c-slices-17-to-19.md)

S13–S15 按既有台账复核。下列小切片按规格 §13.1 编号，写明可重跑入口和恢复动作，供证据失效或出现回归时使用。S16 已于 2026-12-01 通过（[v1.4 验收记录](../docs/acceptance/tzs-spec-19-s16-review-v1.4.txt)），本章保留为 S16 的复测手册：需要复核 S16 判据或在 S17 之后回归 S16 时，按 S16.1–S16.6 顺序重跑。每节均使用首页执行协议。命令从 Tzs 根目录执行，按 §12.7 分开记录受控、工作区浏览器及 Electron 证据。

## S13 槽位契约

### S13.1 扫描固定快照并对齐槽位库存

- **输入与调查**。规格 §6.3、附录 A/A.2 与本地固定 DSH `packages/bundle/web-app/cordis.patch.yml`，读取 `slot-inventory.json`、`SlotMap` 声明及 `s13-slot-contract.spec.ts` 调用来源。检查扫描器区分声明、注册、渲染、链式渲染和 factory。
- **实施**。先记录来源清单 SHA-256。复用扫描器重扫具名条目，同键跨包逐项对齐。普通渲染的字面量和唯一动态允许集分别比对，链式和 factory 独立输出。若源码和 inventory 有差，先定位是包缺失、动态提取还是生成物失效，只修改实际故障的扫描或声明入口。
- **验证与交付**。`pnpm exec vitest run packages/client/web/tests/s13-slot-contract.spec.ts --maxWorkers 1`。在固定快照核对声明 121、注册 98、渲染字面量 115、调用 132 含动态 1，另有链式 4、factory 17。提交容许值和逐名证据，不靠改计数收敛。出口 T7。

### S13.2 核对平台单例与表单镜像释放

- **输入与调查**。S13.1。读 `packages/client/web/src/{platform,compat-aliases}.ts`、Client ConfigForms 源及 T11。辨别“模块已装入”与“同一个服务已发布”。
- **实施**。核对平台种子和生成别名的原始来源。保留 canonical 与 DSH 外部调用共享同一 React/Cordis 实例的回归。供受控 settings RPC 送初始、变化、无命名空间和离线，观察镜像的 get/describe/whileServed 与注销释放。
- **验证与交付**。`pnpm exec vitest run packages/client/web/tests/s13-config-forms.spec.ts packages/client/web/tests/s13-client-aliases.spec.ts packages/client/web/tests/platform-seed.spec.ts --maxWorkers 1`。注销后无回调且服务撤销。保存平台表与 T11 结果。实际宿主表单留 S16 联调。

## S14 客户端图与 combo

### S14.1 校对打包名单与模块入口

- **输入与调查**。S13。读 `apps/web/client-packages.json`、`apps/web/scripts/build-web.mjs`、源包 `package.json` 与实际客户端产物。从附录 A/A.2 逐行提取 74 个业务包，另核对 Gateway、Remote Access、Typert 三个装配包。
- **实施**。核对每包入口、inject、resources、槽位、平台身份与产物路径。已有实现只补缺失的 staging 或声明，定位同步 import 所属的 graph/package-local 模块，再修构建参与面。保留现有静态入口和工作区正常访问。
- **验证与交付**。以 `apps/desktop/tests/electron-host-smoke.e2e.spec.ts` 的 graph 断言验证 74+3 唯一入口、全体 JS 可访问、依赖边与各 manifest 一致。资产、入口、归属表进入证据。

### S14.2 验真实图、修订和 URL 资源边界

- **输入与调查**。S14.1，核对 `web-frontend.ts#createWebFrontendHandler`、`ClientModuleRegistry.graph/fetchBundle`、`prepareDesktopClientModules`。追现有无图 AppShell 和带图 kernel 分支。
- **实施**。让 packaged manifests 进入真实 descriptor 引导与 combo。按 UTF-8 字节预算分批，核对 exact limit、旧 rev、缓存与不存在资源。Web dist 与宿主库不同步时先查 source→lib→dist 生成链和实际响应。
- **验证与交付**。运行 `pnpm exec vitest run apps/desktop-host/tests/web-frontend.spec.ts packages/client/modules/tests/node-half.client.spec.ts --maxWorkers 1`、`pnpm run build:desktop-electron`、`pnpm run test:e2e apps/desktop/tests/electron-host-smoke.e2e.spec.ts apps/desktop-host/tests/desktop-host.e2e.spec.ts --maxWorkers 1`。记录真实脚本注册 ID 与 graph 顺序、边界和启动 SHA。外部插件 active 证据留 S16。

## S15 宿主 RPC

### S15.1 注册描述符、服务与设置底座

- **输入与调查**。S14。定位 `apps/desktop-host/src/plugin-host.ts#ensureLoader`、`session-rpc.ts#mountDesktopSessionRpc`，对生成 Typert 描述符的 service、namespace、lookup、role、codec、cancel 与注销。
- **实施**。沿用现有 API Gateway、Remote Access、Typert registry。将服务注册到实际派发作用域，挂基础 ConfigEditor/ProfileContext/SettingsForms。若 endpoint 有描述符但运行时找不到服务，先复现 `gateway/service-unavailable`，从 lookup 到 owner 顺序查，手写镜像接口只会增加漂移。
- **验证与交付**。`pnpm exec vitest run packages/typert/registry/tests packages/api/gateway/tests/gateway.host.spec.ts packages/api/settings-controller/tests --maxWorkers 1`。覆盖合法角色、越权、缺服务、stream 断连。生成及核对 `pnpm exec tsx scripts/gen-cordis-api.ts` 和 `pnpm run verify:cordis-api`，保留 trace。

### S15.2 复核 Direct Chat 和工作区真实读写

- **输入与调查**。S15.1。读 `DirectChatService` 的历史 lease、原生 Agent 队列、附件回执、分叉 pending 记录和 workspace guard。对照 `session-rpc.ts` 中的会话、工作区、附件、技能描述符映射。
- **实施**。保留实际会话 owner 和生成描述符。定向检查冷读不会误激活，提示去重、队列可恢复，分叉使用包含切点的原生日志而且失败不发布，文件及技能按权限可见。冷读、取消、二进制/编码上传、断线和删除共享原语，发现偏差应回到原 owner 修复。
- **验证与交付**。`pnpm exec vitest run apps/desktop-host/tests/s10-direct-chat-fullstack.spec.ts packages/api/session-controller/tests packages/api/workspace-controller/tests --maxWorkers 1`，随后重走 S14.2 的产物和 E2E。以 [台账最终 S15](../docs/acceptance/tzs-spec-19-slices.txt) 的原命令核对完整扩展回归、正常失败样本和健康。复核本章后续改动未改变旧 REST 写入口及角色语义。

## S16 真实宿主客户端联调

### S16.1 固定工件并复现真实桌面断点

- **输入与调查**。S15 出口、规格 §12.0.1、[现有 S16 矩阵](../docs/acceptance/tzs-spec-19-s16-matrix.txt)、两款包的源目录、可用测试账号及批准的环境。比较公开入口实际加载的 web dist、工作区 Host 和 Electron Host 的源码与哈希。
- **实施**。从现有配置提供工件路径，按 §12.0.1 固定 WorkBuddy 5.18.2、Our-Free-Model 2.8.0 的源 manifest 和 payload SHA、锁格式、打包方式。工件在本机 DSH 目录下时按 R15 先复制到隔离目录再打包，来源目录保持只读。记录已见 Our-Free-Model 来源锁根版本 2.7.3 与 2.8.0 工件不一致。对 WorkBuddy 检查实际 import、包内 peer 与原锁解析。曾出现 `pi-ai` 静态 import 及旧依赖缺导出，先验证当前版本和已登记工件能否装入。根因是外部工件依赖时，用独立测试 profile 和已核实依赖复现。若做不到且与 §3.2 约束冲突，记阻塞并交规格评审。
- **验证与交付**。读取/校验现有固定工件，必要时把来源目录复制到隔离目录后，以副本执行 `npm pack <副本目录> --ignore-scripts --offline --pack-destination <隔离目录> --json` 并复核解包 manifest。建立 WorkBuddy、OFM 两条实际登记的证据行，记录当前 = active/未就绪/拒绝 以及原错误和命令退出码，同时记来源路径、副本路径与来源目录扫描前后的清单一致性。准备好后继续七服务。配置秘密留在授权环境。

### S16.2 逐字核对七项客户端服务与传输

- **输入与调查**。S16.1。读 `apps/web/src/{main.tsx,api/host-transport.ts,plugins/kernel-plugins.ts}`、`packages/client/modules/src/client/index.ts#apply`、`s13-seven-services.client.spec.ts`。现用例检查 `modules`，原规格 M10 字面键为 `clientModules`。
- **实施**。先在真实装配的一个客户端 ctx 做 §12.1 M10 七键逐项断言，附真实功能调用。优先把既有原生 modules 实例以同一所有者发布为 `clientModules`，并验证旧键 `modules` 和实例身份。其他服务在正常启动依赖链补齐，检查有权主体能用 configForms、layout、pluginNavigation、remote、typert、remoteAccess。用同源测试查 HTTP、WS 建连、订阅、断开、重连。核对 `credentialedFetch/credentialedWebSocket` 是否仅向已绑定 Host 目的地附加凭据。连接地址偏离该目的地时应在附加凭据和发请求前拒绝，诊断只保存状态和脱敏 trace。使用合成 token 与本地受控载体断言跨 origin 不发送凭据。
- **验证与交付**。`pnpm exec vitest run packages/client/web/tests/s13-seven-services.client.spec.ts packages/client/web/tests/s13-seven-services.host.spec.ts apps/desktop-host/tests/s13-seven-services.host.spec.ts --maxWorkers 1`，另采真实桌面 ctx 在插件装入后七键同帧证据及适用调用。跨 Host/client 分开检查可以定位问题，M10 以真实客户端原键为准。

### S16.3 验证代次、超时和完整卸载

- **输入与调查**。S16.2，读 `ExternalPluginHostLoader.load/reportClientMount/unload`、`ExternalClientPluginManager.sync`、Cordis `internal/status`、`kernel-plugins.ts`。检查实际 renderer 是否在变化后继续驱动 manager，以及 pending 与运行中的句柄。
- **实施**。用当前 generation 绑定请求与 Fiber，等待真实激活，状态回报同代同结果幂等。旧代、终态迟到和新图缺代次循 §6.1.1 拒绝，旧式协议仅作用旧式模块。取消或超时按 §8.4 释放所涉 Fiber、路由、监听、样式和模块引用，保留其他插件。kernel 若仅启动同步一次，挂入现有 UI 状态刷新和释放路径，减少第二套轮询与生命周期。
- **验证与交付**。`pnpm exec vitest run apps/web/tests/plugin-client-generation.spec.ts apps/desktop-host/tests/workbench-and-workspaces.spec.ts packages/client/web/tests/s13-plugin-mount-failure.spec.ts apps/desktop-host/tests/s13-plugin-unload-and-reenable.spec.ts --maxWorkers 1`。依次覆盖首次挂载、同代同结果重报、停用后的旧代回报、超时后的终态冲突和下一代重挂。旧代/终态冲突为 409 `conflict`。按 §8.6 核对 30 秒、相邻插件状态和释放后的监听、样式、缓存与路由计数。留失败/恢复 trace。

### S16.4 核实 E9 并补 WorkBuddy 实际渲染

- **输入与调查**。S16.3，读固定工件的 manifest、`lib/client.js`、`src/client/index.tsx`、`ComposerCreditsGate.tsx`、Tzs 会话 Scope、InputBar 槽位及 configForms。记录 `ui-settings-plugins` 在 manifest 与实际 require/inject 的差异。
- **实施**。用当前产物执行真实引导并确定依赖失败点。只有确认是固定版本的废弃注入且找到等价服务，才按 E9 在 Tzs 侧做版本限定映射与 `preflightWarning`，记录前后哈希。若仅元数据命中，保持证据并对照旧式与新图处理。对真实未知依赖执行 E6。先用 T10 的固定工件验证空态、选 WorkBuddy、异 provider 不渲染和 dispose 后节点消失。然后用真实桌面开会话，选择 WorkBuddy 模型，走规定 OAuth 流程并从真实输入旁取证。捕获同代次 active 与角标。按黄金样例 B 验固定 OFM 的模型标签。
- **验证与交付**。设置 `TZS_WORKBUDDY_CLIENT_BUNDLE` 指向固定 payload 中 client.js，运行 `pnpm exec vitest run packages/client/web/tests/s13-external-plugin-ui.spec.ts --maxWorkers 1`。此前真实 active 时角标数为零，且该探针无真实会话。保留当前实际会话、模型投影、UI 状态、generation 和安全 health/trace。缺账号时 M1 角标阻塞。

角标仍为空时，按固定版本 `ComposerCreditsGate` 的判断顺序定位，参照 S16 矩阵 d4/d5/d7。

| 同一次实机观察 | 回到哪里查 | 复验结果 |
|---|---|---|
| `GET /plugins` 未显示当前代次 active，或资源/代次回报失败 | 按 S16.3 查真实 boot graph、模块请求和回报，再查 E6/E9 的实际 inject | 同代回报 200，插件 active，控制台和 trace 可追到挂载 |
| 无 `modelSelection`，或 `next/lastUsed` 的 provider 未经 `composerCreditsRegionOf` 解析为 WorkBuddy 区域 | 查真实会话 Scope 到 InputBar 的投影，比较 `workbuddy` / `workbuddy-global` 和其他 provider 的结果 | 在同一会话选择 WorkBuddy 后投影可见。其他 provider 不渲染 |
| `regionCreditPositionOf` 未返回 `composer`，或 `usage.status` 未达 `signed-in` | 核对生效设置和测试账号的 OAuth 状态，记录显示条件与结果状态 | 条件满足后，在输入旁观察 `span.dsm-workbuddy-composer-credits`。停用后观察节点移除 |
| 上述条件齐备但节点仍为空 | 查 `conversation.input.right` 的实际 renderer、插件注册句柄和 Provider/Scope 单例 | 先复现差异，再修入口并重跑 T10 与 M1 实机。保存同一次活动代次与 UI 证据 |

### S16.5 修同 provider 目录合并并验证 M9

- **输入与调查**。S16.4，读 `registry.ts#registerProvider/registerAdapter/prepareRoutes/warmAdapterModels/mergeModelCatalog` 和 `plugin-host.ts` 共享发布。审查桥接 adapter 与外部 adapter 是否争同一路由，以及旧的 canonical provider 提前返回。
- **实施**。先在 T12 定义同 provider 的同名模型、各自独有模型、hidden、反序 ID、发布前卸载与迟到刷新。沿现有 registry 将 canonical 桥接和外部适配器的目录来源、销毁令牌分清。保持实际调用路由的原选择与错误语义。异步预热外部描述符，仅当前注册可以提交，失败保留上次有效目录。合并键 `(provider,id)`，完整 canonical 先写，adapter 补空缺，最后按 provider/hidden 过滤与 provider、ID 稳定排序。
- **验证与交付**。`pnpm exec vitest run packages/agent/llm/tests/s13-list-models-merge.spec.ts apps/desktop-host/tests/s16-shared-llm-catalog.host.spec.ts --maxWorkers 1`。使用固定 WorkBuddy 工件调用真实 `/api/v1/llm/providers` 和 `/api/v1/llm/models`，同时记录注册前后/卸载的来源快照，不能只靠内置同名 provider 或目录条数变化。实际 adapter 若与 canonical 完全同集，用真实注册来源、覆盖和卸载身份取证，保留同 provider 的独有模型回归。

```text
外部注册(provider, owner) → 发起目录预热
预热完成 → 仅该 owner 的注册仍有效时替换其缓存
查询(filter) → 以 (provider, modelId) 写 canonical 完整模型
            → 为缺少的键填 adapter 模型
            → 应用 provider 与 hidden 筛选
            → 对 provider、modelId 做确定性排序
卸载(owner) → 撤销该来源，过期的异步预热结果不能回写
```

### S16.6 固定当前 Electron 产物并归档整片出口

- **输入与调查**。S16.5，核对所有 §13 要求和当前 workspace Host 与 Electron 包产物来源。此前被检查的 Electron Host SHA 与 S15 相同。
- **实施**。按本章顺序重跑定向用例，执行 `pnpm run build -- --scope artifacts --serial` 和 `pnpm run build:desktop-electron`，同步取 Host/web/浏览器产物哈希。由重建的 Electron 运行真实登记与启停，核对 M1 激活及角标、M9、M10、T10/T12、缺服务、卸载和重挂结果，保留实际生成的 API catalog、trace 与健康数据。
- **验证与交付**。执行 `pnpm run test:e2e apps/desktop/tests/electron-host-smoke.e2e.spec.ts apps/desktop-host/tests/desktop-host.e2e.spec.ts --maxWorkers 1`。按 §12.5/12.7 存命令、退出码、环境、源码快照、工件 SHA 与可复测记录。逐项勾稽 §12.1 的 M1/M9/M10 与 §13.1 的 S16.6。对缺账号、工件依赖或用例跳过分别记录未验证。只有 S16 出口全部满足才写通过并进入 S17（已于 2026-12-01 满足，见本节末出口记录）。

**出口记录（2026-12-01 通过）**：见 [tzs-spec-19-s16-review-v1.4.txt](../docs/acceptance/tzs-spec-19-s16-review-v1.4.txt)。产物 SHA：main.cjs `5572A962…` 89701 B、preload.cjs `6C9D5B8F…` 2990 B、primary-runtime/index.mjs `E14E6D30…` 5940931 B、index.html `291920485A…` 816 B、assets/index-DoKStch4.js `2FBC3DA1…` 1633942 B。M1 角标 `WB CN · 1,299`（usage signed-in、creditsTotal 1299.33000027）；M9 `contestedCount 30`；M10 七键全真；迟到登记 2581 ms 到 active。
**复制工件的两条硬约束**（本轮实测）：不得用 `Copy-Item -Recurse`（会展开 pnpm junction，装载报 `Cannot find package 'typebox'`），须用 `robocopy /E /SJ`（正常完成退出码 1）；`/SJ` 保留的链接指向来源树绝对路径，复制后必须把落在来源前缀内的链接重指到副本内，否则读取穿透回来源目录、违反 R15。
