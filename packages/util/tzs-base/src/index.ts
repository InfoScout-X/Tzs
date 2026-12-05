/**
 * 复用形态: F2 | 来源: packages/util/official-bundles/src/index.ts:1
 * 同步: 只借"安装态元数据与执行逻辑分离"的包形态（一个导出常量的 index，配 tsconfig/tsdown
 * 脚手架由根 workspace 构建收编）；本包的清单是 YAML patch 而非 TS 常量表，故导出的是
 * patch 的行 id 契约而非 bundle 数组。
 *
 * The builtin desktop bundle's identity, kept next to the patch it describes.
 *
 * <p>The rows themselves live in `cordis.patch.yml` — that file is the product, and it has to be
 * readable and diffable by an operator who never opens a `.ts`. What belongs here is the contract
 * around it: the bundle name a profile selects, the patch path its manifest must point at, and the
 * row ids that tooling asserts on. A test that hard-coded `'tzs-base'` would pass while the
 * manifest said something else, which is exactly the drift this package exists to prevent.
 * @module tzs-base
 */

/** The profile `bundles` entry that turns the minimal echo composition root into the desktop. */
export const TZS_BASE_BUNDLE_NAME = 'tzs-base'

/** Patch path relative to this package, as declared by `tzs.bundle.patch` in `package.json`. */
export const TZS_BASE_PATCH = './cordis.patch.yml'

/**
 * Row ids the patch inserts for capabilities that resolve today.
 *
 * <p>Ordered as the patch declares them, because the mount order in `plugin-host.ts` is load
 * bearing: `session-status` injects `sessions` and `sessionPersistence`, `api-remotes` injects
 * `typertGateway`, and the config services inject `configEditor`.
 */
export const TZS_BASE_ROW_IDS = [
  'tzs-base:session',
  'tzs-base:session-projection',
  'tzs-base:llm',
  'tzs-base:system-prompt',
  'tzs-base:tools',
  'tzs-base:tool-executor',
  'tzs-base:token-meter',
  'tzs-base:commands',
  'tzs-base:agents',
  'tzs-base:agent-loop',
  // The permission rows carry bare ids: a settings namespace is published under its row id, and
  // `ui-permission-presets` asks for `permission` verbatim.
  'subprocess',
  'sandbox',
  'sandbox-policy',
  'pwsh-sandbox',
  'bash-sandbox',
  'approval',
  'permission',
  'tzs-base:typert',
  'tzs-base:remote-access',
  'fs',
  'tzs-base:session-persistence',
  'tzs-base:workspace-files',
  'tzs-base:session-status',
  'tzs-base:typert-gateway',
  'tzs-base:api-remotes',
  'tzs-base:config-editor',
  'tzs-base:settings',
  'tzs-base:settings-controller',
  'tzs-base:client-modules',
] as const

/**
 * Row ids for the governance mods, which stay `disabled: true` until the S19.2 hook bridge lands.
 *
 * <p>They are rows, not comments, so the roster is countable and reviewable now; `disabled: true`
 * is what keeps the Loader from importing a module that cannot mount yet.
 */
export const TZS_BASE_GATED_ROW_IDS = [
  'tzs-base:mod-agents-md',
  'tzs-base:mod-compliance',
  'tzs-base:mod-diff-view',
  'tzs-base:mod-easel',
  'tzs-base:mod-outbound-guard',
  'tzs-base:mod-policy-seat',
  'tzs-base:mod-telemetry',
  'tzs-base:mod-ponytail',
] as const
