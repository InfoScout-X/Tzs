# S33 原生 Windows 验收：M21 / 黄金样例 U

**状态：部分通过，不签收 M21。** 本记录区分真窗、模拟驱动、真实 Host 路由与物理急停。采样日期：2026-12-03；隔离分支 `qa/v03-s33-native-cua`，基线 `260ecb1727677df69a3da19b66b19323292c4cbc`（当次 `origin/main`）。依据：TZS-SPEC-34 S33、R22、§7 M21/U；实施手册 S33.1–S33.2、SYS-28。原始证据基线未改生产实现；后续正式启用门禁只改 S33 白名单内的 Shell、控制包与测试，未改锁文件或受保护原生目录。

## 实机与标定

- Windows 11 Pro 10.0.22621（Build 22621），交互会话 1，Node 24.22.3。内置驱动为该基线的 `Win32UiaDriver`（Windows PowerShell、系统 UIAutomationClient 和 Win32 SendInput），不使用外置 CLI。Intel UHD Graphics 驱动 32.0.101.6790；NVIDIA RTX 4060 Laptop GPU 驱动 32.0.15.9186。系统也装有虚拟显示驱动，未将它算作第二块实屏。
- WMI 枚举两块标为 Active 的面板（AUO75AC、HKC2423），但 `Screen.AllScreens` 和驱动的 `EnumDisplayMonitors` 在此次交互桌面都只得到一个输出。窗口实际 DPI 为 120（125%），物理桌面 `1920 × 1080`，逻辑桌面 `1536 × 864`，原点均为 `(0,0)`。WMI 的面板枚举不证明两屏处于扩展模式。
- 独立 WPF 测试窗口：驱动读到按钮，UIA 物理边界 `(64,103,382,43)`，中心点 `(255,125)` ↔ DIP `(204,100)`，往返完全一致。确认命中测试 HWND 后，控制器按逻辑坐标点击，收到窗口自身的按钮 Click 事件；按 UIA 引用输入合成字符串，收到预期 TextChanged 事件。只使用测试窗，不保存截图或表单内容。
- WPF PasswordBox：整窗树里节点名称与 AutomationId 均脱敏；定向读取、写入、窗口截图均拒绝（`E31/password-control`）；没有 PasswordChanged 事件。另一个实际合成 HWND 不在白名单时读/写均拒绝（`E31/target-denied`）；合成黑名单标题即使显式列入也拒绝，未发生输入。未测真实密码、UAC 或锁屏。早期 WinForms 夹具未稳定暴露所需 Edit/IsPassword 节点，未计入通过；这一轮的真窗结论仅覆盖已验证的 WPF 提供程序。

- 同窗复测：上一轮先分别建窗；本轮保持同一 HWND 与 PID，移动后重新读树、点按钮、输入另一条合成文本。仍只有一块 125% 输出，实际做的是同屏平移：UIA 中心从像素 (255,125) / DIP (204,100) 移至 (375,125) / (300,100)，两个点与夹具自身 WPF PointToScreen 结果各相差 1 px。驱动比例与 Win32 窗口 DPI（120）一致，两轮真实点击和输入均成功。此结果不是跨屏证据。
- 增加独立固定坐标期望：左侧副屏负坐标、上方错位、共享边界及显示器空隙。参考 [Electron screen API](https://github.com/electron/electron/blob/main/docs/api/screen.md)、[Chromium ScreenWin 测试](https://github.com/chromium/chromium/blob/main/ui/display/win/screen_win_unittest.cc) 和 [微软 WPF DPI 样例](https://github.com/microsoft/Windows-classic-samples/tree/main/Samples/PerMonitorDPIAware) 的验证思路，未复制第三方代码或引入依赖。

### 扩展双屏实测（同为 125%）

启用 Windows 扩展后，WinForms 与原生驱动都枚举到两块输出。主屏 DISPLAY2 物理范围 (0,0,2560,1600)，逻辑 (0,0,2048,1280)；右侧 DISPLAY1 物理范围 (2560,0,1920,1080)，逻辑 (2048,0,1536,864)。两屏实测窗口 DPI 都为 120。

- 同一 HWND、同一进程：主屏 UIA 中心 (255,125) ↔ DIP (204,100)，右屏 (2815,125) ↔ DIP (2252,100)。两个坐标都和 WPF 独立屏幕坐标相差 1 px。两屏都收到本窗按钮 Click 和合成输入 TextChanged。
- 同一命令再次验证 WPF PasswordBox、白名单外和合成黑名单拒止，退出码 0，actualScreensExercised=2，sameWindowCrossScreen=true，mixed100And150=false。此前尝试出现一次拒止和一次前台焦点超时；保留产品的前台门禁，不自动重放点击。
- 此处只结清实际扩展拓扑与同缩放跨屏，不结清异构 DPI 或物理 Esc。
### 单屏物理 Esc 试次（隔离 QA 入口）

使用 S22 安装候选同一 Windows Electron 44.7.0 二进制的临时副本、一次性 Profile 和可见测试窗。QA 入口用真实 Electron globalShortcut、原有 Shell 急停桥、真实 Host 急停路由函数和原有 CUA 控制器；回环 HTTP 仅在本机，测试驱动不向桌面分派输入。此次使用 QA 入口和同进程回环，不是原始包装 Shell 拉起独立生产 Host 的完整链路。

| 试次 | Esc 快捷键回调到停发 | 按下到停发的保守上界 | 队列 |
| --- | ---: | ---: | --- |
| 1，人工物理键盘 | 3.3296 ms | 6.3219 ms | 1 个在执行、2 个排队，全部 E31/killed；后续开始数 0，执行完成数 0 |

计时使用同一进程的单调时钟。只在测试窗处于前台时采样 Esc 的按下状态；以上界起点取该次按下前最后一次未按下采样，变更区间 4.8654 ms，共 529 次前台采样，未注入按键；在 stop 后再观察 400 ms 确认无后续分派。只有这一轮实测，不外推最坏情况。初次隐藏窗口未计为试次。用户要求暂不更改屏幕缩放，异构 DPI 暂缓。
### 打包候选 QA 副本：物理 Esc 到独立 Host

第二条实测不再使用同进程回环夹具。将 S22 安装候选复制到临时目录（Electron 44.7.0），保留打包 Shell 的 `HostSupervisor`、生产 `globalShortcut` 与 `triggerCuaKill`、受认证的急停 HTTP 路由，以及独立进程里的原有 CUA 控制器和队列。QA 改动仅在临时副本：Shell 注册确认后传入仅含一条合成目标的白名单和 `--cua-arm`；Host 使用无桌面副作用的合成驱动；注入一个可见的测试窗及计时探针。没有改桌面显示设置，没有注入按键，没有改变原安装候选或日常 Profile。

| 试次 | Shell 快捷键回调 → 独立 Host 停发 | 实体 Esc 按下 → 停发保守上界 | 队列结果 |
| --- | ---: | ---: | --- |
| 1，用户物理键盘 | 18.4727 ms | 32.4173 ms | 1 个活动、2 个排队，全部 `E31/killed`；后续分派 0，执行完成 0 |

两进程同用 Windows `QueryPerformanceCounter`，频率 10 MHz。前台仅采样 Esc，按下落在最后未按下与首次已按下两个样本之间，采样区间 28.6283 ms。以上界起点取最后一次未按下采样；停发以后再观察约 414 ms，累计分派数仍为 1（停发前已开始的唯一动作）。具体时钟和计数：

| 原始事件 | PID | QPC tick |
| --- | ---: | ---: |
| Shell 最后一次未按下 | 37572 | 346518714887 |
| Electron 全局 Esc 回调 | 37572 | 346518854333 |
| Shell 首次采到已按下 | 37572 | 346519001170 |
| Host 急停路由完成队列取消 | 48720 | 346519039060 |
| Host 队列结果，三次 `E31/killed` | 48720 | 346523183241 |

原安装候选的 Shell/Host SHA-256 分别为 `3898dbf42c32f2ae29343dd45636dc8df16458b66afe8629a080bdd0c885ae2c` / `b4ee20a80437dec84bc9898c4b99e385af65b25e6ba42cbc615bf75abbb12ed0`；仅 QA 副本的两个入口分别为 `73daee347208d6b31d744fc7561ad8f1a2fc2f9f4133cc879d93b38665eadb1e` / `e0b26f2f68083394e7be26fe2d5d427a67ae07fe04ccc39ffd3f300a74b7ce3c`。两份 `Tzs.exe` 哈希相同。本次 raw JSONL SHA-256：`5d0c3f9d0ef6cc34ecb1831b9cd98131c4e732491ed93c9c8da19687c561f4ba`。试次结束后 Shell 和 Host 均已退出。

**判定：装包路径的跨进程急停在隔离 QA 副本中通过单次指标；原版安装候选默认不启用 CUA、返回 503 的事实仍成立，不改判为原版默认路径已验。** 100%/150% 实机结果仍按用户决定暂缓，M21 不做全项签收。


### S33 正式 Shell 启用门禁与新候选自验

实现放在正式 Electron Shell 与桌面控制包，不需要修改安装后文件。Windows 入口只接受一个显式的本地绝对 JSON 路径参数，例如 `--desktop-cua-allowlist=C:\S33-QA\allow.json`。白名单仍由 Host 校验精确窗口句柄、进程名和标题，既有前台、密码框、审计及 S28 审批不变。默认不向 Host 传递 CUA 参数；首次启动必须先取得系统 Esc 注册，之后才能传给 Host 白名单及 `--cua-arm`。在 Host 尚未就绪时按 Esc，或认证急停请求失败，Shell 关闭受管 Host；已用过的许可不会自动给重启子进程。父子 IPC 断开时，控制器取消队列、撤销注册，不能凭旧注册重新启用。退出时先停止 Host 再释放快捷键。

新构建的未插桩 Windows 包用一次性 Profile 及合成白名单启动，未安装、未发送真实桌面动作。使用启动后的真实认证路由自验：

| 条件 | 认证停止 POST | 无凭据 POST |
| --- | ---: | ---: |
| 默认启动 | 503 | 401 |
| 白名单文件不存在 | 503 | 401 |
| 白名单存在且取得系统 Esc | 200 | 401 |
| 独立测试进程已占用 Esc，即使白名单存在 | 503 | 401 |

本机单测 37/37（含父子 IPC 断开时活动和等待工作均取消、不能重启用），S28/S33 Host E2E 3/3，Host/Client 类型检查、lint、identity（0 命中）、reuse 及完整 Electron 构建均退出 0。新候选启动自验与 Windows 快捷键冲突自验均退出 0。这个自动自验不等于在新未插桩候选上重新测了物理按键和受控队列；物理跨进程时间仍引用上面的独立 QA 试次。旧安装候选的默认行为未改，不合并、不发布；混合 DPI 暂缓，完整 M21 不签收。


打包：标准 `pnpm run package:win` 成功生成完整 unpacked 候选；NSIS 首次以深工作树路径编译退出 1（已有第三方长文件名超过工具路径限制）。保持相同 payload，仅将生成的 NSIS 脚本的 dist 绝对路径临时缩短为本地盘符后复跑编译，退出 0。安装包 `apps/desktop/dist/Tzs-Setup-0.2.0-x64.exe`，255,689,045 B，SHA-256 `6ee2049262e6472adff7035738b55ced9fa953049ec239f556a58744e1d474cb`，Authenticode `NotSigned`。沿用仓库原包版本，不是正式发布；未安装或上传二进制。
## 分层结果

| 层 | 结果 | 边界 |
| --- | --- | --- |
| 真窗 / Win32 UIA | 读树、DPI 往返、点击与输入、WPF 密码框和白名单拒止通过 | 125%/125% 双屏同窗通过；100%/150% 尚未验，SYS-28 未签收 |
| 模拟驱动 / Shell 单测 | 33/33，0 skip | 覆盖合成 100%/150% 和负原点；模拟急停断言 <100 ms、活动动作取消及队列清空；不是物理键盘时延 |
| S28 + S33 / Host E2E | 3/3，0 skip | 真实 taint mod 的 web、mcp、feishu、external-file 标记进入桌面工具：4/4 要求审批，拒批后无分派；工作区普通读写未误杀。真实子进程 Host 控制路由接受桥接 POST；快捷键回调用替身，没有物理按键 |
| S22 安装候选 / Electron | 44.7.0；一次性 user-data 与 Host state，真实本地渲染器暴露 `dshDesktop.cua.setActive`，true/false IPC 都能返回 | 未注入按键。空闲候选的真实认证急停路由返回 HTTP 503，没有启用 CUA 控制器；不能算有队列联动，不能算全局快捷键已生效 |
| 物理 Esc / 真实队列 | 打包 QA 跨进程一次：上界 32.4173 ms，后续派发 0；另有同进程试次 6.3219 ms | 物理按键、真实 Shell 和独立 Host；合成驱动与临时 QA 激活；未改原安装候选 |

S22 候选 `Tzs.exe` SHA-256 `2529b494f4123f152bce346051f7bd855ef95006424a561953cf17c49a3d1ba8`；同包 `dist-electron/main.cjs` SHA-256 `3898dbf42c32f2ae29343dd45636dc8df16458b66afe8629a080bdd0c885ae2c`。源码核对：候选 Shell 启动自己的 Host 时未传入 CUA 白名单和显式启用参数；Host 仅有白名单时才创建控制器；Renderer 的活动桥存在，但普通生产 UI 未找到调用者。不能把“IPC 返回”当作“R22 已贯通”，也不能为测量而默认开启桌面动作。

## 复测命令与结果

从隔离工作树根目录执行。仅 opt-in 探针会显示自己的测试窗，可能需要人工激活标题栏；它不抢占非测试窗口的输入，不注入 Esc。若两屏可用，它移动同一窗口并重新读取 UIA，要求按钮位于目标屏的驱动物理范围内，同时与独立 WPF 像素测量比对。只有确实测过 96 和 144 DPI 时才报告 mixed100And150=true。

```powershell
pnpm install --frozen-lockfile --offline
pnpm run build
$env:TZS_S33_NATIVE = '1'
node --import tsx packages/execution/desktop-cua/tests/s33-native-window.manual.ts
Remove-Item Env:TZS_S33_NATIVE
node --max-old-space-size=2048 node_modules/vitest/vitest.mjs run packages/execution/desktop-cua/tests apps/desktop/tests/cua-kill-switch.spec.ts --pool=threads --maxWorkers=1
node --max-old-space-size=2048 node_modules/vitest/vitest.mjs run --config vitest.e2e.config.ts apps/desktop-host/tests/v03-security-cua.e2e.spec.ts --pool=threads --maxWorkers=1
node node_modules/typescript/bin/tsc -p tsconfig.host.json
```

上述安装、正式构建、原生探针、单测、Host E2E 和 Host 类型检查均记录到退出码 0。早期只跑 bundler 的构建尝试因缺少 TypeScript 产物退出 1，改用正式构建顺序后通过。候选 smoke 的第一次探测在 Renderer 尚未就绪时退出 1；等待 preload 就绪后探测退出 0，此处只代表 smoke 命令通过，HTTP 503 原样保留。

## 签收前仍需完成

1. 用户目前要求仅做单屏；恢复异构 DPI 范围后，Windows 显示设置使用“扩展这些显示器”，在同一交互会话以 100% 和 150% 两块实际输出重跑探针，保存每屏 DPI、原点、物理/DIP 坐标和按钮、文本事件。仅有两条 WMI 面板记录不能代替。
2. 若要签收未插桩发行形态，准备具备可信激活顺序的 S22 测试候选：仅使用受控白名单与一次性 Profile，使真正的 OS 快捷键注册成功成为动作队列允许分派的前置条件。不改默认禁用、不加入其他应用。候选的真实 Host 应先能接受认证急停请求，再开始试次。
3. 在未插桩发布构建提供可信激活入口后，用同样的独立队列方法复测。在焦点留给自建窗口、已有活动与后续排队动作时，由现场人员逐次按物理 Esc。用同一 QPC 时基记录 Windows 非注入 Esc keydown、Electron/Host 的止发点和动作分派序号；逐次验证差值 <100 ms、之后无后续排队动作执行。人工动作与模拟用例分别归档后才签收 M21/U。

## 2026-12-04：同一未插桩候选的单屏复验

- 产品基线：PR #33 的 `149ed04931e20d75cfc2188cf9d41710dad633c7`，构建前工作树干净。不修改打包后的 Shell、Preload、Host 或原生驱动；试验脚本只在包外启动受控 WPF 窗口、回环模型和一次性 Profile。未安装、未发布安装包。
- `pnpm run build:desktop-electron` 退出 0。标准打包已生成 `win-unpacked`，NSIS 编译在长路径处退出 1；用同一未改 payload、仅缩短编译源路径的 NSIS 脚本复跑退出 0。安装包 `Tzs-Setup-S33-149ed04-x64.exe`，255,689,027 B，未签名，SHA-256 `979e005d95033f84477bd8fdc611abad982ad7f3193b1214aeca721cc750a598`。
- 运行的 unpacked 文件 SHA-256：`Tzs.exe` = `2529b494f4123f152bce346051f7bd855ef95006424a561953cf17c49a3d1ba8`；`resources/app/dist-electron/main.cjs` = `68d14447ff243ffb7f3811653336adeb48ed8feeeeac38501eb373cf6c99d8b`；`resources/primary-runtime/index.mjs` = `9d6d186135ae4e8308690b1c241d3a80ab784fe7a6b24947ac33129fb6666018`。
- 启动参数：`--user-data-dir=<一次性 Profile>`，Host 状态也在隔离目录；诊断连接仅绑定回环，使用 `--remote-debugging-address=127.0.0.1 --remote-debugging-port=0 --disable-background-networking`。opt-in 仅加 `--desktop-cua-allowlist=<本轮临时 JSON>`，包含 WPF 测试窗口的精确句柄、进程名和标题。模型响应来自回环合成服务，不使用真实账号。未变更显示器配置。
- 打包候选 HTTP 语义复测：正常启动、白名单文件缺失、受控进程抢占系统 Esc 时，鉴权急停均为 503；有效白名单且系统注册成功为 200；四种情形中未鉴权请求均为 401。这组探针不作为物理按键链路证据。
- 上述定向单测命令重跑 **37/37，退出 0**；Host 联合 E2E **3/3，退出 0**。构建基线提交的 GitHub [Windows](https://github.com/InfoScout-X/Tzs/actions/runs/47098850782/job/144226960258) 和 [Ubuntu](https://github.com/InfoScout-X/Tzs/actions/runs/47098850782/job/144226960738) CI 均通过。

### 实体 Esc：从真实窗输入到独立 Host 停发

预跑先用三个隔离会话从正常 Host HTTP 入口提交合成工具调用，仅允许向上述 WPF 测试窗口输入无害字符；焦点离开时三条均被拒止，文本事件数 0，该轮不计入物理测量。正式两轮由现场操作者先点测试窗按钮；活动动作开始实际输入 4096 个合成字符时窗口显示按键提示。另两个会话提交短动作（分别输入有别于活动动作的标记字符）。Host 仍是原版打包独立子进程，第二轮回环 TCP 监听者 PID 27912，Shell PID 8948。没有向 `/cua/kill` 发送测试请求，也没有注入键盘事件；由现场操作者实际按 Esc。

所有边界时间均换算到同一机器 QPC（10 MHz）。测量程序只在受控窗口有前台且出现第一笔文字输入时采集 Esc 的最后一次未按与首次按下，不采集其他键。Host 停发以三个已提交动作都返回停止为证：正常 Host 工具结果到达回环服务，均为 `is_error: true`，文本是对应 `E31/killed` 的 `Desktop automation was stopped`。这是比队列取消更晚的外部可观察点；时延取「最后一个停止结果到达」减「最后一次未按」，不把这些时间当作 Shell 回调或队列内部时间。Shell 回调与 Host 内部取消发生在按键与首个停止结果之间，未插桩包没有可用的独立回调时间戳。Host 没有对外暴露瞬时队列深度；记录的是一条已在测试窗输入的活动动作、两条已提交且均返回停止的后续动作，以及第二轮的实际输入观测。

| 轮次 | Esc 未按 / 首次按下 (QPC) | 最后文字事件 (QPC) | 活动 / 后续 2 / 后续 1 停止回包 (QPC) | 端到端保守上界 | 实际输入 |
| --- | --- | ---: | --- | ---: | --- |
| 1 | 110102572830 / 110102595439 | 110102675658 | 110102947227 / 110102954228 / 110102957459 | 38.4629 ms | 活动输入未完成，最终 384 字符；三条均返回停止。此轮只记录长度，未单独识别后续标记。 |
| 2 | 111241559168 / 111241572458 | 111241916684 | 111241979813 / 111241985436 / 111241988135 | 42.8967 ms | 活动输入在 296 字符停止；三条均返回停止，额外观察 1 秒后续两种标记出现 0 次。 |

两轮最后一次界面文字事件的上界分别为 10.2828 ms 和 35.7516 ms，文字事件可能是按键前已送达操作系统的缓冲输入，不等同于新的队列派发。两轮测试进程退出 0。外部记录文件 SHA-256：第一轮 `3ce63f48792fbfcb6f46c62b8f110cb9aacdf27a3823b72628dd2974faad6065`；第二轮 `34a04129b47095b4516322b031a7ecbbb4efd92897b20b970f2c1ec4f46d7f43`。

**结论：本轮限定的 Windows 单屏物理 Esc 端到端停发，实测两轮均低于 100 ms；第二轮确认后续动作未产生输入。未取得 Shell 回调的独立时间戳，未做异构 DPI，也不以本文签收完整多屏 M21/U。没有为通过验收而修改候选代码。**
