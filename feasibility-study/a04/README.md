# A04 / T10 包完整性复核记录（2026-12-05）

本目录只保存**可复现的命令与只读结果**。没有改写任何官方校验数据，没有向 `D:\Tzs` 安装件写入文件。

## 1. OFM：用其自带签名清单复核安装件

包内 `feed/manifest.json` 是发布方自己的发布清单（77 个文件，带 Ed25519 `signature`，公钥钉在包内 `src/updater.js`）。

```powershell
node feasibility-study/a04/ofm-integrity-check.mjs "D:\Tzs\local-plugins\dsh-our-free-model" --record feasibility-study/a04/ofm-installed-integrity.json
node feasibility-study/a04/ofm-integrity-check.mjs "D:\DeepSeek_Harness_tools\plugins\dsh-our-free-model-main\dsh-our-free-model-main" --record feasibility-study/a04/ofm-source-integrity.json
```

结果（两次均退出码 1，即“与官方清单不一致”）：

| 对象 | 缺失 | 哈希不符 | 签名 |
| --- | --- | --- | --- |
| 安装件 `D:\Tzs\local-plugins\dsh-our-free-model` | 9 | 6 | 存在但不通过钉住公钥 |
| R15 源 `dsh-our-free-model-main` | 0 | 6 | 同样不通过 |

缺失的 9 个：`icon.svg`、`LICENSE`、`src/engine-parts/win32-x64.000..006.part`。
哈希不符的 6 个：`client.js`、`index.js`、`package.json`、`src/adapter.js`、`src/catalog.js`、`vendor/channel-pack/pack.js`。

这正是历史上“9 缺失 / 6 哈希”的复现，且是**对着包自己的签名清单**复现的，不是我们另造基准。

## 2. OFM：按官方清单重建评审包并验证 fail-closed

```powershell
node node_modules/tsx/dist/cli.mjs feasibility-study/a04/rebuild-review-package.ts `
  "D:\DeepSeek_Harness_tools\plugins\dsh-our-free-model-main\dsh-our-free-model-main" `
  "$env:TEMP\a04-ofm-rebuild" `
  --record feasibility-study/a04/ofm-rebuild-verification.json `
  --installed "D:\Tzs\local-plugins\dsh-our-free-model"
```

退出码 0，`ofm-rebuild-verification.json` 记录：

- 按官方清单复制 **77** 个文件 → 生成 `tzs.integrity.json` → `ok: true`；
- 改动 1 个字节 → `hash-mismatch` 阻止；
- 删除 1 个文件 → `missing-file` 阻止；
- 安装件对这 77 个重建字节：缺失 9、哈希不符 1（仅 `package.json`，因为重建件写入了 `tzs.integrity` 字段）。

## 3. 结论与边界

- 安装件与 R15 工作树逐字节一致（除 `package.json`），而与 2.8.0 签名清单不一致 → **安装来源是本地工作树打包，不是已签名发布件**；清单签名本身也不通过钉住公钥。这是“来源待发布方确认”的事实陈述，不是“被篡改”的断言。
- 本任务不把 OFM 的 `feed/manifest.json` 改写成 `tzs.integrity`，也不为安装件伪造 pin：要让 OFM 走 fail-closed 门，需要发布方给出可验证的签名清单并由集成人决定清单格式。
- WorkBuddy 包内**没有**任何官方清单（`feed/manifest.json`、`tzs.integrity` 均不存在），因此只能做文件集对比：相对 R15 源缺 376 个开发文件（tests/docs/CHANGELOG/tsconfig/screenshots 等）、多 0 个、共同文件哈希不符 0 个。没有基准就不断言它通过或失败。

## 4. WorkBuddy `regions` 保存路径（本任务修复）

外部插件 fiber 挂在 profile Loader 树之外，因此 `configEditor.entries()` 永远看不到它，`settings.describe()` 没有该命名空间，`__save` 直接 503。修复由三处组成：

- `ExternalPluginHostLoader` 加载成功后回调 `registerConfigEntry`，Host 把 fiber 作为 settings 行 `adopt` 进 `configEditor`；
- `configEditor` 为这类行提供 profile 级存储 `external-plugin-settings.json`（`external-settings.ts`，原子写、0600、同一插件的读改写串行），写入时只提交 volatile 引用，不重启正在应答请求的插件；
- 启动时 `resolveInitialConfig` 从同一文档回读，重启后值一致。

证据：`apps/desktop-host/tests/a04-workbuddy-regions.spec.ts` 第 1 例保存嵌套 `cn`/`global` 两个 region → 200 → `describe()` 读回 → 重启 Host → 值相等；另两例覆盖未批准包 404、`auth: 'deny'` 403。全部合成 id，不触碰真实账号池。

### 真实插件实跑（2026-12-05）

真实包整包复制到临时目录后装载，安装树保持只读；只写 `regions.cn/global` 的合成目录名，不带账号、凭据、套餐或配额。

```powershell
$env:TZS_A04_WB_PLUGIN='D:\Tzs\local-plugins\dsh-connect-workbuddy'
$env:TZS_A04_WB_DIR='<已复制并修好 pnpm 链接的临时包目录>'   # 可省略，省略时测试自行复制
node node_modules/vitest/vitest.mjs run --pool=forks --maxWorkers=1 apps/desktop-host/tests/a04-workbuddy-real.spec.ts
```

结果：**1 passed**（8.9 s），`__save` 返回 200，`describe()` 读回 `regions.cn.directory='synthetic-real-cn'`，重启 Host 后值一致。

复制件必须先补齐一件事：安装树的 pnpm 布局只保留了 `.pnpm/` 存储，缺 211 个顶层链接（如 `typebox@1.3.7`、`partial-json@0.1.7`），插件自带的 `@earendil-works/pi-ai` 会在运行时按顶层名导入。测试在**复制件**里重建这些链接（`healHoistedLinks`），安装件不动。这是打包缺陷：真实安装树本身按现有链接无法独立装载该插件，需发布方或安装器补齐 pnpm 链接。

## 5. 安装件完整性：当前处置

- OFM 安装件按官方签名清单仍为缺 9 / 不符 6 / 签名不通过，未启用 `tzs.integrity` 所以 Host 仍会装载它。要让这类包 fail-closed，需要把“包自带签名清单校验”接成门禁；这是新策略，需集成人批准，本任务不擅自打开。
- WorkBuddy 无官方清单，只能按 211 个缺失 pnpm 链接这一事实记入打包缺陷，不判定为篡改。
