# 13 · 开发路线（从零到可用产品）

> 前提：本研究已确认复用基线。路线按"每个里程碑可独立验收"组织；只研究与规划，本文不构成实施授权。

## M0 · 运行时地基（预计 2–3 周）

- 建仓：vendor 九包（A 级，保留 LICENSE/修改日志）+ pnpm workspace + tsconfig host/client 拓扑 + tsdown/vitest/oxlint。
- 最小 Host：Cordis root + Loader/Include/Group + profile 加载（裁剪版 app-boot：保留 patch 合并/兼容预检，剥离账号/市场）。
- 验收：`cordis.yml` 装载 echo 插件；effect 卸载清理测试；volatile 热提交；`verify-cordis-api` 契约快照 CI。

## M1 · 基础设施插件集 + 独立性剥离（3–4 周）

- 引入 DSH A 级包：agent/agent-loop/llm(+retry/token-meter)/tools(+native executor)/session 全族/shell/fs/jobs/sandbox/approval/permission-presets/subagent(spawn/fork)/mcp/compaction/skill/storage/system-prompt/spill/workspace。
- 剥离：llm-deepseek-account→本地 credentials；官方市场→自有索引占位；product-telemetry→默认关闭。
- CC 插件层移植（15）：搬 `mods/types` → `types/tzs-plugin-api.d.ts`；七个插件跑 `tools/identity/codemod.mjs`；**同时自建 d.ts 生成链**（来源侧生成器未随仓库分发，见 15 §5）——这一步不完成，`types/` 就只能靠一次性替换维护。
- CLI 无头模式跑通真实 LLM 会话（含工具调用/审批/压缩/持久化恢复）。
- 验收：会话 format v4 迁移夹具全绿；沙箱 Linux/Windows 各一套回归；**独立性清单**（无 DeepSeek 云端默认端点）核验；`node tools/identity/gate.mjs .` 绿灯。

## M2 · 桌面壳（2–3 周，可与 M1 并行后段）

- Electron 壳 + Host 子进程（继承 desktop-host IPC/secret/quit-inspection）+ webserver(loopback/token) + React client 基座 + slot 契约。
- 会话 UI（投影驱动）+ 设置/插件管理最小面。
- 验收：UI 关闭 Host 驻留策略；Host 崩溃重启会话恢复；多窗口共享 Host；electron-builder win/mac 打包。

## M3 · 编排内核 + Worker + Watchdog（4–5 周，核心里程碑）

- 搬运 SA core（Engine/ports/model/stage，零改动）+ Store/Effects/migration（schema 11 起步）+ Runtime 组合根改接新 Host。
- worker-runtime：DshExecutor 适配（preset 名/工具面/WorkerSlots/resume）+ background.ts（jobs/subagents 契约对齐基线）。
- assessor + sources-local（POST 入口）+ outbox-channels（本地通知）。
- **Watchdog 新实现**：SIG 检测算法插件化（Windows 采样新写）+ SA2 Finding/Heartbeat/Intervention 契约 + Router 复核。
- 验收：继承 SA 测试集（core-engine/stage/effects/runtime-concurrency/background/bundle-patch）；长任务中 steer 注入；崩溃恢复裁决；两振 stall 重启；孤儿进程树清理。

## M4 · 兼容层 + 插件管理（3–4 周）

- compat baseline 快照 + shims + preflight + conformance 套件（07）。
- plugin-manager 安装链（pnpm/git）+ 自有市场索引 + manifest v1 读取。
- 代表 DSH 插件真实装载验证（tool-todo/compaction-basic/session-title-llm/tool-subagent/mcp-client）；SuperAgent bundle 兼容模式（与自研编排互斥）。
- 验收：兼容等级表（07 §3）逐类实测；卸载清理断言；engines 预检拒绝路径。

## M5 · Context & Memory（4–6 周）

- context-forge：M1 账本→M2 预算→M3 排序→M5 校验→M7 校准（按 CF V2 规格，M6 评测基建先行）。
- ame-memory：S1–S9（按 AME V1 规格；S7 复用 Effects kind；M4 并入记忆 schema）。
- 验收：CF/AME 规格验收标准（黄金样例/对照评测/迁移幂等）；中文检索 trigram/LIKE 分流；注入预算与去重。

## M6 · Sources 扩展 + 面板完善（3–4 周）

- sources-github/feishu（CLI 依赖可选化）+ 编排面板（待人优先/健康条目/策略版本）+ 通知策略（最小注意力）。
- 验收：GitHub PR 全生命周期（bind/followsDone/merged 结束）；Feishu 话题往返；面板与模型面一致性测试（model-surface 模式）。

## M7 · 安全加固 + 发布（2–3 周）

- 插件 permissions 声明+安装审批；出站 DLP 规则（`tzs-outbound-guard`，M1 已移植，此处接 DSH 工具管线的 PostTool 通道）；数据保留/归档策略插件（补 SA 无限增长缺口）。
- 更新通道、签名、THIRD_PARTY_NOTICES CI、pi 系列许可证核实（若引入相关代码）。
- 验收：10 §6 安全清单全绿；安装包 win x64/mac arm64；崩溃/断电恢复演练。

## V2 候选（不承诺工期）

- connector-remote（SIG protocol，多机）；SA2 Lease/多目标编排（TicketDependency）；插件进程级隔离评估；预算硬执行（Budget 契约）；向量检索（若规模需求出现）。

## 里程碑依赖与总量

M0→M1→M3；M2 与 M1 并行；M4 依赖 M1/M3；M5 依赖 M3（Effects/事实流）；M6/M7 收尾。**合计约 21–28 周（单人全职当量）**，其中复用代码占比高的 M0/M1/M3 风险最低，新实现集中在 Watchdog、兼容层、CF/AME 落地。