# 35 / A02 能力清单与可选 RPC 可用状态

- 基线: `deb8cb19f48dfbc332cb5228ffb68a048f957234`（A00 冻结 SHA）。分支 `codex/35-a02-capability-rpc`，worktree `work/tzs35-a02-capability-rpc`。环境: Windows x64、Node v24.22.3、Vitest 4.1.11。
- 判据: `feasibility-study/35-windows-acceptance-remediation-plan.md` T00/T10、§4.1、§7.1、§14.2/G1；TZS-SPEC-34 M19–M22（工作手册卷七 §7）。
- 切片: Host 能力声明与 `GET /api/v1/capabilities`（`69e63d7`、`32f33ac`）；Web 读取该清单并在派发前抑制不可用端点（`846c9dc`）。

## 用例与原失败

| 用例 | 原失败 | 根因 | 现在 |
| --- | --- | --- | --- |
| `dynamicCordisRunner/inventory`、`syncInspectManifest`、`web/listProviders` | HTTP 404 落在面板，界面当成“功能坏了” | 组合未挂对应 Service / 未引入 `@tzs/web`，Gateway 不认领端点 | 报告标 `unavailable/not-registered` + `do-not-send`；派发前本地拒绝，零请求 |
| `agentPresets/list` | 200 + `gateway/service-unavailable`，`ui-agent-preset` 折算成空 roster 成功 | 描述符已注册、Service 未挂载；消费方把不可用当空集合 | 报告标 `unavailable/service-not-mounted`；本次只保证不发请求，roster 呈现仍属该 owner |
| 必需方法缺失 | 只在运行时 404/503 暴露 | 无 readiness 投影 | `status: 'failed'` + `missingRequired` + `/health` 的 `capabilities` 行 `down` |

## 变更摘要

- Host：`apps/desktop-host/src/capability-manifest.ts`（38 必需 + 4 可选声明、现读注册与挂载、`classifyRemoteFailure`、`capabilityHealth`）；路由/透传/错误码/文案（见 `35-a02-capability-rpc-reconciliation.md` §4）。
- Client：`packages/api/gateway/src/client/capabilities.ts` 读报告并给出 `decide()`；`packages/api/gateway/src/client/index.ts` 在 `onConnected` 重读后再发 `connection/reset`，`invoke()` 对 `do-not-send` 返回 `gateway/invocation-unavailable`（`no request was sent`）且不发请求；`$capabilities` / `$capabilitiesRefresh()` 供入口层读状态。派发保持同步，未声明的端点、无报告与坏 body 一律 fail-open，失败重读有 30 s / 1 s 两道下限。
- 未加：新 package、锁文件、根配置、持久化 schema、Web 顶层名册、客户端模块清单。

## 验证命令与结果

| 命令 | 退出码 | 结果 |
| --- | ---: | --- |
| `tsc -p packages/api/gateway/tsconfig.client.json` / `…host.json` | 0 / 0 | 无诊断 |
| `vitest run packages/api/gateway/tests/capabilities.client.spec.ts` | 0 | 10/10 通过，0 跳过 |
| `vitest run packages/api/gateway/tests` | 0 | 15 文件，448/448 通过（含 `gateway.client.spec.ts` 134/134） |
| `vitest run packages/util/tzs-base/tests` | 0 | 2 文件，17/17 |
| `vitest run packages/api/remotes/tests` | 0 | 6/6 |
| `vitest run packages/client/web/tests` | 1 | 19 通过、5 失败、5 跳过、4 个 worker 起不来；失败为宿主 15 s 超时/内存，主工作树未改动同样失败 |
| `tsx scripts/build.ts --scope artifacts` | 0 | 4 gate 通过，474.9 s |
| `tsx scripts/check-reuse-evidence.ts` | 0 | 新文件 1 个，F6 四问已写 |

## 快照与脱敏证据

- `apps/desktop-host/lib/index.js` SHA-256 `0AC0F91E413DCAF75E6DF839C66CFF09C9E539BBAA13F39BECB418DF84332B14`（Host 侧自 `32f33ac` 未变）。
- `packages/api/gateway/lib/client.js` SHA-256 `D461ACE27254B014BD97F46BC3B9203A8095ACBC7511B647643E4AEE0E52570F`（含 `/api/v1/capabilities`、`no request was sent`）。
- `work/tzs35-a02-capabilities-evidence.json`：真实 Host 子进程 `ready: true`、声明 42 项、不可用 4 项；`session/list`、`workspace/follow`、`settings/describe` → `send: true`；四条可选项 → `send: false`（`not-registered` ×3、`service-not-mounted` ×1）。只含状态、原因与决策，无路径、令牌或环境值。
- `work/tzs35-a02-evidence.json`：Host 端端点状态码与错误码（脱敏）。

## 未覆盖

- 候选安装包未构建（本 worktree 无 `apps/web/dist`），安装包内入口未复测。
- 浏览器内入口呈现（`sidebar.footer.action` 置灰/隐藏、web-search“未接入”文案、agent-preset 删掉空 roster 折算）未改，属各 owner；当前行为是请求不发、面板收到明确不可用。

## 下一可执行切片

1. 在候选包上跑同一条 `a02-capabilities-decide.mjs`，确认 `web-dist` 与 Host 组装一致、四条决策仍为 `send: false`。
2. owner 侧入口呈现：`ui-cordis` 用 `ctx.remote.$capabilities` 决定 `sidebar.footer.action` 的可见性；`ui-agent-preset` 删掉 `settings-store.ts:76-78` 的空 roster 折算。

## 再验：隔离依赖、真实 Host 与界面降级（Windows）

- 基线 `3e5cd09f335ea5f00665abcdc8f20c12149ae0d0`。本工作树原先借用了主仓的 `node_modules`，`proper-lockfile@4.1.2` 解析到不兼容的 `signal-exit@4.1.0`。以锁文件为准，在本工作树用 pnpm 11.28.5 执行 `install --frozen-lockfile --offline --ignore-scripts --store-dir D:\.pnpm-store`，退出 0，用时 31.7 s；重新解析为 `signal-exit@3.0.7`。主仓依赖和锁文件未改。
- 实际桌面 Host 重启前后必需端点均可调用，能力报告 HTTP 200，健康检查包含通过的 capabilities 项。3 个未注册端点和 1 个未挂载服务明确标记为 `do-not-send`；旧 Host／损坏报告的兼容策略未改变。
- 动态 Cordis 区分“不可用”与暂时读取失败；真实桌面外壳的独立插件页显示提示，不影响本地或内置插件管理。搜索服务不可用时禁用选择而不是显示空目录；代理预设保留真实错误，不再把拒绝转为成功的空名单。能力报告的空 readiness 不再抛异常。
- 生产 Host 启动与重启、Gateway 传输回归在隔离依赖下通过（29/29，0 跳过，exit 0）；A02 定向生产入口 + 新增消费者回归 20/20（0 跳过，exit 0）。
- `node node_modules/tsx/dist/cli.mjs scripts/build.ts --scope artifacts --serial`（4/4，exit 0）；`node node_modules/tsx/dist/cli.mjs scripts/build.ts --serial`（共享 UI 修复后 6/6，exit 0）；改动范围 Oxlint 与 `git diff --check` 通过。此节覆写前文所记“依赖阻塞”和“UI 未改”；原始验收记录保留。

- 最终生产路径复验：`build.ts --serial` 6/6，61.125 s、exit 0；改动范围 Oxlint、`git diff --check` exit 0。真正的 Windows 桌面使用 Host boot graph / kernel（不是裸静态 AppShell）；首个指针事件释放延迟模块，再用真实渲染器指针点击“插件”。一次性 Profile 中，`GET /api/v1/capabilities` 与 `GET /api/v1/plugins` 均返回 200，动态 Cordis 显示“当前 Host 不支持动态 Cordis 插件清单。仍可管理本地和内置插件。”，观察窗口内四个被禁止的 RPC 实际发送 0 次。真实 Electron 脚本与截图分别为 `desktop-a02-kernel-gesture.mjs`、`a02-desktop-plugins.png`。
- 未覆盖：签名及安装向导（没有运行 NSIS、没有覆盖已安装 Tzs）；独立对真实 Web Search 供应商进行业务调用或逐个安装第三方插件均不在 A02 此次能力降级验收范围；未运行 Ubuntu 或 CI。旧“点位未出现”探针未触发延迟页面模块，不计作最终验收通过。
- Windows NSIS: exit 0; apps/desktop/dist/Tzs-Setup-0.2.0-x64.exe (254900643 bytes); SHA-256: ebcbacc72323b93f2e97ff678e1000191603293eead448e752d247862d1e26d1. Portable desktop smoke: exit 0; screenshot SHA-256: 111d6f90cce2fe16f76362c13d2e5396db262c0f1a1903d2150d306b1e7b6711.
