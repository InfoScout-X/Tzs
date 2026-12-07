/**
 * What the panel says to a person, keyed by code.
 *
 * `00-specification.md:8` splits the job in two: the Host's own strings stay English and are
 * written for a log, while the panel localises the *code* into the reader's language. That is
 * why nothing here reads `error.message` — the wire sentence exists so an operator reading a
 * log sees a stable phrase, not so a window can paste it into a dialog in the wrong language.
 *
 * The catalogues are checked for completeness at compile time by `satisfies` and again at
 * runtime by `copy.spec.ts`. The declared type stays loose on purpose: a Host from a newer
 * version may send a code this panel has never heard of, and a window should then fall back to
 * one sentence instead of rendering `undefined` into a dialog.
 * @module @tzs/panel/copy
 */

import type { ErrorCode, TicketStageView } from '@tzs/contracts'

/** Interface languages the panel ships. */
export type Locale = 'zh-Hans' | 'en'

/** Languages in the order a settings screen lists them. */
export const LOCALES: readonly Locale[] = ['zh-Hans', 'en']

/** One sentence per code, per language. */
const ERROR_COPY = {
  'zh-Hans': {
    unauthorized: '连接凭据已失效，请重启应用',
    'invalid-params': '填写的内容不符合要求',
    'empty-query': '请输入检索词',
    'not-found': '对象不存在或已归档',
    'ticket-ended': '该任务已结束，不能再改动',
    TICKET_ACCEPTANCE_NOT_READY: '交付尚未达到验收条件，请查看工单中的验证结果。',
    'not-terminal': '当前阶段不允许这个操作',
    'stale-revision': '有人先改动了这张工单，请刷新后再操作',
    'lease-epoch-mismatch': '任务已被重新接管，请刷新',
    conflict: '另一个人刚好也在处理，请重试',
    'intervention-expired': '这条干预请求已经过期',
    'compat-preflight-failed': '插件与本版本不兼容',
    'content-refused': '模型拒绝了这个请求，换个说法再试',
    'queue-full': '排队已满，稍后会自动重试',
    'budget-exceeded': '预算已用尽，请续期或新建任务',
    'rate-limited': '请求过于频繁，稍后会自动重试',
    'provider-rate-limited': '模型服务正在限流，稍后会自动重试',
    'provider-unavailable': '模型服务暂不可用，稍后会自动重试',
    'empty-response': '模型没有产出内容，正在重试',
    'watchdog-action-failed': '干预失败，已记录下来',
    internal: '出现了内部错误',
    'approval-timeout': '审批等待已超时，操作已自动取消',
    'sandbox-denied': '该操作被沙箱边界拦截',
    'lsp-server-unavailable': '当前文件类型暂未找到可用的语言服务器',
    'browser-driver-unavailable': '未检测到可用的浏览器驱动，请检查浏览器路径设置',
    'plugin-host-load-failed': '外部插件在 Host 端加载失败',
    'bundle-management-unavailable': '插件组合管理暂不可用，恢复后再试',
    'compaction-unavailable': '上下文压缩不可用，请检查压缩引擎是否就绪',
    'bundle-not-found': '该插件组合不在当前 profile 中',
    'bundle-patch-missing': '插件组合声明的补丁文件不存在',
    'bundle-install-failed': '插件组合安装失败，已回滚到安装前的状态',
    'capability-report-unavailable': '当前宿主未提供能力清单，无法判断哪些入口可用',
    PLUGIN_INTEGRITY_MISMATCH: '插件包完整性校验未通过，已阻止加载',
    UPSTREAM_AUTH_FAILED: '上游服务认证失败，请检查密钥或登录状态',
    UPSTREAM_RATE_LIMITED: '上游服务正在限流，稍后会自动重试',
    MODEL_ROUTE_INVALID: '这个任务绑定的模型已不可用，请重新绑定后再运行',
  },
  en: {
    unauthorized: 'The connection credential is no longer valid. Restart the app.',
    'invalid-params': 'Something in the form does not fit its field.',
    'empty-query': 'Type something to search for.',
    'not-found': 'That item does not exist or has been archived.',
    'ticket-ended': 'This work has already ended and cannot be changed.',
    TICKET_ACCEPTANCE_NOT_READY: 'Delivery is not ready for acceptance. Review the ticket’s verification results.',
    'not-terminal': 'The current stage does not allow this action.',
    'stale-revision': 'Someone changed this ticket first. Refresh and try again.',
    'lease-epoch-mismatch': 'The work was taken over elsewhere. Refresh to see it.',
    conflict: 'Someone else acted at the same moment. Try again.',
    'intervention-expired': 'That intervention request has expired.',
    'compat-preflight-failed': 'The plugin is not compatible with this version.',
    'content-refused': 'The model declined this request. Rephrase it and try again.',
    'queue-full': 'The queue is full. It will be retried automatically.',
    'budget-exceeded': 'The budget is spent. Renew it or open a new ticket.',
    'rate-limited': 'Too many requests. It will be retried automatically.',
    'provider-rate-limited': 'The model provider is rate limiting. It will be retried.',
    'provider-unavailable': 'The model provider is unavailable. It will be retried.',
    'empty-response': 'The model produced nothing. Retrying.',
    'watchdog-action-failed': 'The intervention failed and was recorded.',
    internal: 'Something failed inside the app.',
    'approval-timeout': 'Approval timed out, so the action was canceled.',
    'sandbox-denied': 'The sandbox blocked that action.',
    'lsp-server-unavailable': 'No language server is available for this file type.',
    'browser-driver-unavailable': 'No supported browser executable was detected. Check your browser path.',
    'plugin-host-load-failed': 'The external plugin could not be loaded on the host.',
    'bundle-management-unavailable': 'Bundle management is unavailable right now. Try again once it recovers.',
    'compaction-unavailable': 'Context compaction is unavailable. Check that the compaction engine is ready.',
    'bundle-not-found': 'That plugin bundle is not selected in this profile.',
    'bundle-patch-missing': 'A patch file the plugin bundle declares is missing.',
    'bundle-install-failed': 'The plugin bundle could not be installed and was rolled back.',
    'capability-report-unavailable': 'This host does not publish a capability report, so no entry can be checked.',
    PLUGIN_INTEGRITY_MISMATCH: 'The plugin package failed its integrity check and was blocked.',
    UPSTREAM_AUTH_FAILED: 'The upstream service rejected our credentials. Check the key or sign-in.',
    UPSTREAM_RATE_LIMITED: 'The upstream service is rate limiting. It will be retried.',
    MODEL_ROUTE_INVALID: 'The model bound to this ticket is no longer available. Rebind the ticket before running it.',
  },
} as const satisfies Readonly<Record<Locale, Readonly<Record<ErrorCode, string>>>>

/** The sentence shown for a code this panel does not know. */
const UNKNOWN_ERROR: Readonly<Record<Locale, string>> = {
  'zh-Hans': '出现了未预期的错误',
  en: 'Something unexpected happened.',
}

/** One sentence per stage/action pair, per language. */
const STAGE_COPY = {
  'zh-Hans': {
    working: '进行中',
    'working:queued': '排队中',
    person: '等你处理',
    'person:delivery': '有新消息',
    'person:answer': '等你回答',
    'person:review': '等你验收',
    'person:blocked': '被卡住，等你决定',
    'person:failed': '失败了，等你决定',
    idle: '空闲',
    ended: '已结束',
  },
  en: {
    working: 'Working',
    'working:queued': 'Queued',
    person: 'Needs you',
    'person:delivery': 'New message',
    'person:answer': 'Waiting for your answer',
    'person:review': 'Waiting for your review',
    'person:blocked': 'Stuck, needs a decision',
    'person:failed': 'Failed, needs a decision',
    idle: 'Idle',
    ended: 'Ended',
  },
} as const satisfies Readonly<Record<Locale, Readonly<Record<string, string>>>>

/** Labels the panel needs that are not error codes or stages. */
const LABEL_COPY = {
  'zh-Hans': {
    retryIn: '将在 {seconds} 秒后自动重试',
    traceId: '追踪编号',
    emptyList: '还没有任何工单',
    assignments: '执行轮次',
    inputs: '你发过的消息',
    artifacts: '产物',
    outcome: '结果',
    attempt: '尝试',
    retryable: '可以重试',
    permanent: '重试不会改变结果',
    healthOk: '正常',
    healthDegraded: '降级',
    healthDown: '异常',
    checkStore: '数据库',
    checkEffects: '后台任务',
    checkOutbox: '外发消息',
    checkWatchdog: '看门狗巡检',
    checkCapabilities: '能力清单',
    emptyFindings: '暂无巡检发现',
    personFirst: '优先处理',
    actionAccept: '验收通过',
    actionRework: '退回重做',
    actionDrop: '放弃这项工作',
    actionAnswer: '回答',
    actionStop: '停止',
    actionSend: '发送',
    queueDepth: '排队',
    effectsLabel: '后台任务',
    effectPending: '等待',
    effectRunning: '运行中',
    effectFailed: '失败',
    severity: '严重程度',
    occurrences: '出现次数',
    navNewTask: '新建任务',
    navLlm: '模型与账号池',
    workspaceDir: '项目目录',
    pickFolder: '选择目录',
    taskPrompt: '任务需求说明',
    taskPromptPlaceholder: '描述要完成的开发、修复或验证目标（例如：修复订单接口单测并执行 mvn test）',
    selectProvider: '模型来源',
    selectModel: '模型',
    maxSteps: '最大执行步数',
    createTask: '启动任务',
    creatingTask: '正在创建...',
    contextWindow: '上下文窗口',
    safeBudget: '安全输入预算',
    runTimeline: '实时执行时间线',
    noEventsYet: '暂无执行日志',
    gitDiff: '工作区代码变更 (Git Diff)',
    noDiff: '暂无代码差异',
    refreshRunLog: '刷新日志',
    llmSettingsTitle: 'LLM 来源切换与账号池管理',
    defaultModelTitle: '默认执行模型（支持 WorkBuddy 与 Our-Free-Model 自由切换）',
    saveDefaultModel: '设为默认模型',
    savedDefault: '已保存默认模型',
    probePools: '探测账号池并刷新目录',
    workbuddyLoginTitle: 'WorkBuddy 扫码登录（CN / Global）',
    workbuddyRegionCn: '国内版 (workbuddy)',
    workbuddyRegionGlobal: '国际版 (workbuddy-global)',
    startQrLogin: '发起登录',
    openLoginUrl: '打开登录页面',
    oauthPending: '等待扫码确认登录...',
    oauthSuccess: '登录成功，账号已加入账号池并刷新模型目录',
    channelPackTitle: 'Our-Free-Model / Channel-Pack 账号录入',
    accountIdLabel: '账号 ID',
    accountNicknameLabel: '备注名称（可选）',
    credentialFieldLabel: '凭据 Token / API Key',
    addAccount: '添加账号',
    removeAccount: '移除',
    poolSummaryTitle: '账号池实时状态',
    poolUsable: '可用',
    poolTotal: '总数',
    toggleSidebar: '收起侧栏',
    openSidebar: '展开侧栏',
    themeLight: '浅色',
    themeDark: '深色',
    heroHeadline: '今天想一起完成什么项目？',
    chooseWorkspace: '选择项目目录',
    sidebarSessions: '任务会话',
    sidebarSystem: '系统与状态',
    toggleDiffDrawer: '代码变更',
    replyPlaceholder: '输入补充指令、澄清或干预内容...',
    navHealth: '系统健康',
    navState: '队列与运行态',
    navFindings: '巡检发现',
    stepsShort: '{steps} 步',
    reportSkipped: '跳过项',
    reportUnverified: '未验证项',
    reportRisks: '确认风险',
    reportEmpty: '这一轮没有记录',
    reportUnverifiedReminder: '改了 {files} 个文件，但没有跑通任何测试或构建',
    reportShortcuts: '`shortcut:` 台账',
    reportShortcutsEmpty: '还没有记录到 shortcut: 备注',
    reportTruncated: '台账已截断到 {rows} 条',
    reportMore: '还有 {count} 条',
  },
  en: {
    retryIn: 'Retrying in {seconds}s',
    traceId: 'Trace',
    emptyList: 'No tickets yet',
    assignments: 'Attempts',
    inputs: 'Messages you sent',
    artifacts: 'Artifacts',
    outcome: 'Outcome',
    attempt: 'Attempt',
    retryable: 'Retryable',
    permanent: 'Retrying cannot change this',
    healthOk: 'OK',
    healthDegraded: 'Degraded',
    healthDown: 'Down',
    checkStore: 'Database',
    checkEffects: 'Background work',
    checkOutbox: 'Outbound messages',
    checkWatchdog: 'Watchdog',
    checkCapabilities: 'Capabilities',
    emptyFindings: 'No watchdog findings',
    personFirst: 'Needs you first',
    actionAccept: 'Accept',
    actionRework: 'Send back',
    actionDrop: 'Give up on this',
    actionAnswer: 'Answer',
    actionStop: 'Stop',
    actionSend: 'Send',
    queueDepth: 'Queue',
    effectsLabel: 'Background work',
    effectPending: 'Pending',
    effectRunning: 'Running',
    effectFailed: 'Failed',
    severity: 'Severity',
    occurrences: 'Seen',
    navNewTask: 'New Task',
    navLlm: 'Models & Pools',
    workspaceDir: 'Workspace directory',
    pickFolder: 'Browse',
    taskPrompt: 'Task instructions',
    taskPromptPlaceholder: 'Describe what to build, fix, or verify (e.g. fix failing tests and run mvn test)',
    selectProvider: 'Provider',
    selectModel: 'Model',
    maxSteps: 'Max steps',
    createTask: 'Start Task',
    creatingTask: 'Creating...',
    contextWindow: 'Context window',
    safeBudget: 'Safe input budget',
    runTimeline: 'Live execution timeline',
    noEventsYet: 'No execution events yet',
    gitDiff: 'Workspace changes (Git Diff)',
    noDiff: 'No working tree diff',
    refreshRunLog: 'Refresh log',
    llmSettingsTitle: 'LLM Providers & Account Pools',
    defaultModelTitle: 'Default execution model (switch freely between WorkBuddy & Our-Free-Model)',
    saveDefaultModel: 'Save default model',
    savedDefault: 'Default model saved',
    probePools: 'Probe pools & refresh catalog',
    workbuddyLoginTitle: 'WorkBuddy OAuth Sign-In (CN / Global)',
    workbuddyRegionCn: 'China (workbuddy)',
    workbuddyRegionGlobal: 'Global (workbuddy-global)',
    startQrLogin: 'Start Sign-In',
    openLoginUrl: 'Open Sign-In URL',
    oauthPending: 'Waiting for sign-in confirmation...',
    oauthSuccess: 'Signed in. Account added to pool and model catalog refreshed.',
    channelPackTitle: 'Our-Free-Model / Channel-Pack Account Setup',
    accountIdLabel: 'Account ID',
    accountNicknameLabel: 'Nickname (optional)',
    credentialFieldLabel: 'Token / API Key',
    addAccount: 'Add Account',
    removeAccount: 'Remove',
    poolSummaryTitle: 'Account Pool Health',
    poolUsable: 'Usable',
    poolTotal: 'Total',
    toggleSidebar: 'Collapse sidebar',
    openSidebar: 'Open sidebar',
    themeLight: 'Light',
    themeDark: 'Dark',
    heroHeadline: 'What would you like to build today?',
    chooseWorkspace: 'Choose workspace',
    sidebarSessions: 'Sessions',
    sidebarSystem: 'System',
    toggleDiffDrawer: 'Changes',
    replyPlaceholder: 'Send follow-up instructions or clarify...',
    navHealth: 'System Health',
    navState: 'Runtime State',
    navFindings: 'Findings',
    stepsShort: '{steps} steps',
    reportSkipped: 'Skipped',
    reportUnverified: 'Unverified',
    reportRisks: 'Known risks',
    reportEmpty: 'Nothing recorded for this turn',
    reportUnverifiedReminder: 'Edited {files} file(s) without a passing test or build',
    reportShortcuts: '`shortcut:` ledger',
    reportShortcutsEmpty: 'No shortcut: comments recorded yet',
    reportTruncated: 'Ledger truncated to {rows} rows',
    reportMore: '{count} more',
  },
} as const satisfies Readonly<Record<Locale, Readonly<Record<string, string>>>>

/**
 * The sentence to show for a failure.
 *
 * Takes the code and, when it has one, nothing else — never the wire message, so a Host
 * sentence can never appear in a language the person did not choose.
 * @param code - the failure code from the envelope.
 * @param locale - the interface language.
 * @returns one sentence, never empty.
 */
export function describeError(code: ErrorCode, locale: Locale): string {
  const catalogue: Readonly<Record<string, string>> = ERROR_COPY[locale]
  return catalogue[code] ?? UNKNOWN_ERROR[locale]
}

/**
 * The word to show for a ticket's stage.
 *
 * `working` and `person` each have an action that changes what the person should expect, so the
 * action is part of the key: `working:queued` is a ticket waiting for a slot, which is not the
 * same news as `working`.
 * @param stage - stage and optional action from `§8.2`.
 * @param locale - the interface language.
 * @returns one word or short phrase.
 */
export function describeStage(stage: TicketStageView, locale: Locale): string {
  const catalogue: Readonly<Record<string, string>> = STAGE_COPY[locale]
  if (stage.action === undefined) return catalogue[stage.stage] ?? stage.stage
  return catalogue[`${stage.stage}:${stage.action}`] ?? catalogue[stage.stage] ?? stage.stage
}

/**
 * A fixed label the panel needs, with `{name}` placeholders filled from `values`.
 * @param key - label key in the catalogue.
 * @param locale - the interface language.
 * @param values - placeholder values, substituted as `{name}`.
 * @returns the label, or the key itself when the catalogue has no entry — a missing
 *   translation shows up as a key in the screenshot instead of vanishing into an empty span.
 */
export function label(key: string, locale: Locale, values: Readonly<Record<string, string | number>> = {}): string {
  const catalogue: Readonly<Record<string, string>> = LABEL_COPY[locale]
  const template = catalogue[key] ?? key
  return template.replace(/\{(?<name>\w+)\}/gu, (match, name: string) => {
    const replacement = values[name]
    return replacement === undefined ? match : String(replacement)
  })
}

/**
 * The label for one `/health` check, which the Host names by a stable token.
 * @param name - check name from `§8.11` (`store`, `effects`, `outbox`).
 * @param locale - the interface language.
 * @returns the localised name, or the token when the panel does not know it yet.
 */
export function describeCheck(name: string, locale: Locale): string {
  const catalogue: Readonly<Record<string, string>> = LABEL_COPY[locale]
  const key = `check${name.charAt(0).toUpperCase()}${name.slice(1)}`
  return catalogue[key] ?? name
}
