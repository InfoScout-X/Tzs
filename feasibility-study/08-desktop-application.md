# 08 · 桌面应用架构与技术选型

## 1. 选型结论：Electron（壳）+ 独立 Node Host（Agent Runtime）

| 维度 | Electron | Tauri | 判定 |
|---|---|---|---|
| Cordis 运行时承载 | Host 子进程即 Node，`ELECTRON_RUN_AS_NODE` 复用同一二进制（`DSH/apps/desktop-host/src/index.ts:59`） | 核心是 Rust；Node 运行时须以 sidecar 附带，等于"Electron 的进程模型 + 额外 Rust 层" | Electron 胜 |
| 既有资产 | DSH desktop 全套：electron-builder 配置、installer、windows-signing、mac/win 打包/上传脚本、退出检查、更新任务（`DSH/apps/desktop/`、`desktop-host/src/{quit-inspection,update-tasks}.ts`） | 全部重写 | Electron 胜 |
| native 依赖 | DSH native/system（N-API addon）、sandbox-windows-acl、bash-sandbox 的 Landlock launcher 均按 Node 设计 | sidecar 同样可用，但构建链翻倍 | Electron 胜 |
| 体积/内存 | 较大（~150MB 级） | 壳小，但附带 Node sidecar 后优势大幅缩水 | 平手偏 Tauri |
| 插件生态兼容 | DSH 插件 UI 是 React Web 模块，两者都能渲染 | 同 | 平手 |
| 团队成本 | 继承 DSH 脚本与经验 | 新增 Rust 工具链 | Electron 胜 |

**Tauri 的唯一实质优势（壳体积）在"必须附带 Node 运行时"前提下不成立。** 其他方案（Neutralino/Wails/纯 Web+PWA）同理：Cordis 是 Node 框架，Node 进程不可省略；纯 Web 方案无法满足本地 shell/fs/沙箱需求。

## 2. 进程模型（继承 DSH 已验证实现）

```
Electron Main（壳）
 ├─ spawn Host 子进程（ELECTRON_RUN_AS_NODE=1）
 │    ├─ secret 握手（receiveDesktopSecret，desktop-host/src/authentication.ts）
 │    ├─ loadProfileDirectory → runProfile('desktop')
 │    ├─ Cordis root + 全部插件 + webserver(127.0.0.1:0)
 │    └─ IPC 上报 {type:'starting'|url|shutdown-complete}
 ├─ Renderer（React Web 客户端，加载 Host URL + token）
 └─ 监管：崩溃重启 / quit-inspection / update-tasks
```

证据：`DSH/apps/desktop-host/src/index.ts:21-80`（IPC 协议、--no-open --host 127.0.0.1 --port 0、优雅停机）。

## 3. 十三问逐答

1. **UI↔Runtime 通信**：HTTP/WS 到 Host webserver（loopback + token 认证 + 同源校验，`SA/src/app/http.ts` 示范管理 API 防护）；Electron Main↔Host 用 Node IPC 只传控制消息（启动/URL/退出/更新），不传业务数据。
2. **Cordis 位于哪个进程**：Host 子进程。Renderer 内**禁止**跑 Cordis（DSH client 侧是独立的 client-runner 契约，`DSH/packages/extensions/cordis-client-runner/`，仅 UI 模块装配）。
3. **是否独立 Agent Host**：是，且已验证（desktop-host）。CLI 无头模式复用同一 Host 入口（`apps/cli`）。
4. **UI 与 Agent 解耦**：Renderer 只消费 webserver API 与 client slot 契约；Host 不 import UI 代码；Shell 不 import Agent 代码。
5. **插件 UI 扩展**：`dsh.client.inject` + slot 服务（sidebar/settings/workspace/renderer/layout）；插件 client 模块经 client 构建管线打包（`DSH/packages/util/package-manifest/src/client-module.ts`）；禁止 iframe/require primitives（CF 禁止清单）。
6. **本地文件权限**：fs 工具经 sandbox-policy + 工作区根限定；目录选择走 directory-picker 族（`DSH/packages/host/directory-picker*`）；敏感路径审批走 user-approval。
7. **终端与子进程**：shell 族（bash/pwsh × local/sandbox × persistent）+ subprocess 服务 + jobs 后台化；Host 停机时 stopBackground 收尸（06 §3）。
8. **安全沙箱**：sandbox-local（Landlock launcher on Linux）/ sandbox-windows-acl（Windows）/ bash-sandbox、pwsh-sandbox 包装；详见 10。
9. **多窗口**：Electron 多 BrowserWindow 共享同一 Host URL（不同路由）；Host 单实例（目录锁）；窗口级会话路由由 client 基座管理。
10. **后台任务**：Host 独立生命周期；Shell 退出按"活跃 Assignment→驻留托盘"策略；jobs 与 subagent 树随 Assignment 结束清理；Watchdog orphaned_tree 兜底。
11. **插件热加载**：生产态 plugin-manager 安装→entry 插入→fiber 激活；volatile 配置不重挂载；开发态 HMR（vendor/hmr）。
12. **应用更新**：electron-builder + 更新通道（继承 desktop/publishing 与 update-tasks 机制，替换 DSH 官方端点为自有渠道）；Host 与壳版本锁定发布（同一 runtime 目录，`DSH_PRIMARY_RUNTIME`，desktop-host index.ts:44）。
13. **打包分发**：electron-builder（mac arm64/x64、win x64，含签名目录 windows-signing）；primary-runtime 预打包（根脚本 prepare:primary-runtime）；插件市场索引静态生成（plugin-market-generator 模式）。

## 4. 关键约束

- **UI 不承载 Agent 逻辑**（硬约束）：面板/会话 UI 全部是 Host API 的投影；断线重连后状态从 Host 恢复（SA client provider 的 restart 轮询模式，`SA/src/client/provider.tsx`）。
- **Host 崩溃 ≠ 数据损坏**：Store 目录锁 + afterCommit + Effects 持久队列 + session persistence 崩溃恢复（interruptedTurnClosers）四重保证。
- **loopback 安全**：webserver 绑定 127.0.0.1、随机端口、token 认证、同源校验、请求体限额（`SA/src/app/http.ts` 已示范全套）。