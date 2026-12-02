import { mkdtempSync, mkdirSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@tzs/cordis'
import AgentRegistry from '@tzs/agent'
import AgentLoop, {
  POLICY_SEAT_DENY_CODE,
  installSecurityAndDlpBridge,
  type SecurityBridgeAuditEvent,
} from '@tzs/agent-loop'
import AuthorizationService from '@tzs/authorization'
import BasicCompactionEngine from '@tzs/compaction-basic'
import { TokenCalibrator } from '@tzs/context-forge'
import {
  credentialKey,
  credentialRef,
} from '@tzs/credentials'
import LocalCredentialProvider from '@tzs/credentials-local'
import SandboxedFileSystem from '@tzs/fs-sandbox'
import {
  LAUNCH_ENVIRONMENT_KEY,
  createLaunchEnvironmentSnapshot,
} from '@tzs/launch-environment'
import LlmService, {
  createUserMessage,
  type LlmProviderAdapter,
  type LlmRequest,
  type LlmStreamChunk,
  type ModelDescriptor,
} from '@tzs/llm'
import * as LlmRetryModule from '@tzs/llm-retry'
import { OUTBOUND_DLP_ERROR_CODE, REDACTION_PLACEHOLDER } from '@tzs/outbound-guard'
import PermissionPresetService from '@tzs/permission-presets'
import { isWindowsAppsPath, resolveConfinedPwshPath } from '@tzs/pwsh-local'
import SandboxPwshExecutor from '@tzs/pwsh-sandbox'
import LocalSandboxProvider from '@tzs/sandbox-local'
import SandboxPolicyService from '@tzs/sandbox-policy'
import {
  ACL_DIAGNOSIS_SKILL,
  AclSandbox,
  AclWriteGrant,
  tempWriteSid,
  workspaceWriteSid,
} from '@tzs/sandbox-windows-acl'
import SessionStore, { SessionId, SessionLogOffset } from '@tzs/session'
import * as SqlitePersistenceModule from '@tzs/session-persistence-sqlite'
import SessionProjectionRegistry from '@tzs/session-projection'
import SkillService from '@tzs/skills'
import LocalSubprocessRuntime from '@tzs/subprocess-local'
import SystemPrompt from '@tzs/system-prompt'
import TokenMeter from '@tzs/token-meter'
import * as ToolAskUser from '@tzs/tool-ask-user'
import * as ToolCallTimeoutPolicy from '@tzs/tool-call-timeout-policy'
import * as NativeExecutorModule from '@tzs/tool-executor-native'
import * as ToolPwsh from '@tzs/tool-pwsh'
import { ToolRuntime, defineTool } from '@tzs/tools'
import ApprovalService from '@tzs/user-approval'
import UserQuestionService from '@tzs/user-questions'

function makeDescriptor(provider: string, id: string): ModelDescriptor {
  return {
    id,
    provider,
    displayName: `${provider}/${id}`,
    wire: 'openai-chat',
    contextWindow: 128_000,
    maxOutputTokens: 4096,
    vision: false,
    isFree: true,
    wireOverheadTokens: 512,
    reasoning: {
      supported: true,
      canDisable: true,
      efforts: ['low', 'medium', 'high'],
      defaultEffort: 'medium',
      dialect: 'reasoning_effort',
      alwaysThinkingFactor: 1,
    },
    caching: {
      mode: 'implicit-prefix',
      accounting: 'inclusive',
      perAccountIsolated: false,
    },
    pricing: { kind: 'free' },
    quirks: {
      disallowDeveloperRole: false,
      requireSystemHead: false,
      disallowToolChoiceNone: false,
      dsmlRecovery: false,
      requiresStreamIncludeUsage: false,
    },
  }
}

function makeUsage(inputTokens: number, outputTokens: number) {
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    totalPromptTokens: inputTokens,
    totalTokens: inputTokens + outputTokens,
  }
}

function registerScriptedProvider(
  ctx: Context,
  provider: string,
  modelId: string,
  steps: ReadonlyArray<(req: LlmRequest) => LlmStreamChunk[]>,
): { getCallCount: () => number; observed: LlmRequest[] } {
  let index = 0
  const observed: LlmRequest[] = []
  const descriptor = makeDescriptor(provider, modelId)
  const adapter: LlmProviderAdapter = {
    id: provider,
    displayName: `Scripted (${provider})`,
    routes: [provider],
    listModels: () => [descriptor],
    resolveModel: id => (id === modelId ? descriptor : undefined),
    complete: async () => {
      throw new Error('unused')
    },
    async * stream(req: LlmRequest): AsyncIterable<LlmStreamChunk> {
      observed.push(req)
      const fn = steps[index]
      index += 1
      if (!fn) {
        yield { type: 'text-delta', text: 'done' }
        yield { type: 'finish', finishReason: 'stop', usage: makeUsage(20, 5) }
        return
      }
      for (const chunk of fn(req)) {
        yield chunk
      }
    },
  }
  ctx.llm.registerProvider(adapter)
  return { getCallCount: () => index, observed }
}

describe('Slice S5: Windows ACL Sandbox, L1–L7 Deny-First Policy, and Credentials/Authorization', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!
      await fn()
    }
  })

  it('enforces L4 workspace-write sandbox boundaries and registers ACL diagnosis skill', async () => {
    const tempRoot = mkdtempSync(join(process.cwd(), '.tmp-s5-l4-'))
    const workDir = join(tempRoot, 'workspace')
    const outsideDir = join(tempRoot, 'outside')
    mkdirSync(workDir, { recursive: true })
    mkdirSync(outsideDir, { recursive: true })
    cleanups.push(() => { rmSync(tempRoot, { recursive: true, force: true }) })

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await ctx.plugin(LocalSubprocessRuntime)
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SqlitePersistenceModule, {
      root: join(tempRoot, 'sessions'),
      compression: 'none',
      listConcurrency: 2,
      frameEvents: 64,
    })
    await ctx.plugin(LlmService)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(NativeExecutorModule)
    await ctx.plugin(TokenMeter)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(SandboxPolicyService, { mode: 'workspace-write', workspaceRoot: workDir })
    await ctx.plugin(LocalSandboxProvider)
    await ctx.plugin(SandboxedFileSystem, { cwd: workDir })
    await ctx.plugin(SandboxPwshExecutor, { cwd: workDir })
    await ctx.plugin(SkillService)

    const sessionId = SessionId('sess-s5-winacl')
    const wsSidA = workspaceWriteSid(workDir)
    const wsSidB = workspaceWriteSid(workDir)
    const tmpSid = tempWriteSid(sessionId)
    expect(wsSidA).toBe(wsSidB)
    expect(tmpSid).not.toBe(wsSidA)

    // LocalSandboxProvider registers the ACL diagnosis skill only where ACLs exist to diagnose
    // (`sandbox-local/src/index.ts` gates the registration on `win32`), so assert presence there
    // and absence everywhere else rather than demanding a Windows-only skill on Linux.
    const snapshot = await ctx.skills.snapshot({ cwd: workDir })
    const hasDiagSkill = snapshot.skills.some(skill => skill.name === ACL_DIAGNOSIS_SKILL)
    expect(hasDiagSkill).toBe(process.platform === 'win32')
    if (process.platform === 'win32') {
      const diagSkill = await ctx.skills.get(ACL_DIAGNOSIS_SKILL, { cwd: workDir })
      expect(diagSkill?.content.length).toBeGreaterThan(20)
    }

    // 1. Confined filesystem writes stay strictly inside workspaceRoot (fail-closed outside).
    const insidePath = join(workDir, 'allowed.txt')
    const outsidePath = join(outsideDir, 'escape.txt')
    const insideTarget = await ctx.fs.resolve(insidePath, { cwd: workDir })
    const outsideTarget = await ctx.fs.resolve(outsidePath, { cwd: workDir })
    const policy = { mode: 'workspace-write' as const, workspaceRoot: workDir, sessionId }
    await ctx.fs.writeText(insideTarget, 'inside-ok', undefined, undefined, policy)
    expect(readFileSync(insidePath, 'utf8')).toBe('inside-ok')

    await expect(
      ctx.fs.writeText(outsideTarget, 'should-fail', undefined, undefined, policy),
    ).rejects.toMatchObject({ code: 'FS_SANDBOX_DENIED' })
    expect(existsSync(outsidePath)).toBe(false)

    // 2. Confined PowerShell binary selection skips WindowsApps MSIX AppContainer aliases.
    const noStoreCandidate = resolveConfinedPwshPath(
      undefined,
      {
        ProgramFiles: 'Z:\\NoSuchProgramFiles',
        SystemRoot: process.env.SystemRoot ?? 'C:\\Windows',
        PATH: 'C:\\Users\\Test\\AppData\\Local\\Microsoft\\WindowsApps',
      },
      'win32',
    )
    expect(isWindowsAppsPath(noStoreCandidate)).toBe(false)

    // 3. Fail-closed ACL initialization never spawns unrestricted when a SID is invalid.
    // `AclSandbox` is the Win32 sandbox: elsewhere it fails earlier, loading the shared library,
    // which proves nothing about SID validation.
    if (process.platform === 'win32') {
      const invalidAcl = new AclSandbox({
        writableDirs: [workDir],
        tempDir: null,
        writeSid: 'S-1-4-bad-sid',
        mode: 'workspace-write',
      })
      await expect(invalidAcl.init()).rejects.toThrow(/ConvertStringSidToSidW/u)
    }

    // 4. SandboxProvider confines shell commands for workspace-write on the current platform.
    const confined = await ctx.sandbox.confine(['pwsh', '-NoProfile', '-Command', 'Write-Output ok'], policy)
    expect(confined.argv.length).toBeGreaterThan(2)
    expect(['full', 'partial']).toContain(confined.enforcement)

    if (process.platform === 'win32') {
      expect(confined.enforcement).toBe('partial')
      const blockedOutsideTarget = join(outsideDir, 'pwsh-escaped.txt')
      const sandboxedInsideTarget = join(workDir, 'pwsh-inside.txt')

      // Probe whether the current desktop accepts Low-IL (S-1-16-4096) child DLL init.
      // Isolated WinSta0\exebox-* desktops block Low-IL child init with 0xC0000142 (3221225794).
      const probeSandbox = new AclSandbox({ writableDirs: [], tempDir: null, mode: 'read-only' })
      await probeSandbox.init()
      let probeExitCode: number
      try {
        const probeChild = probeSandbox.spawn({
          command: process.execPath,
          args: ['-e', 'process.exit(0)'],
          cwd: workDir,
        })
        probeExitCode = (await probeChild.wait()).exitCode
      } finally {
        probeSandbox.dispose()
      }
      expect([0, 3221225794]).toContain(probeExitCode)

      if (probeExitCode === 0) {
        const okSpec = ctx.shell.resolve({
          command: `Set-Content -Path '${sandboxedInsideTarget}' -Value 'pwsh-ok' -NoNewline`,
          workdir: workDir,
          sandboxPolicy: policy,
        })
        const okRun = await (await ctx.shell.execute(okSpec)).result()
        expect(okRun.exitCode).toBe(0)
        expect(okRun.sandbox?.mode).toBe('workspace-write')
        expect(readFileSync(sandboxedInsideTarget, 'utf8')).toBe('pwsh-ok')

        const deniedSpec = ctx.shell.resolve({
          command: `Set-Content -Path '${blockedOutsideTarget}' -Value 'blocked' -NoNewline`,
          workdir: workDir,
          sandboxPolicy: policy,
        })
        const deniedRun = await (await ctx.shell.execute(deniedSpec)).result()
        expect(deniedRun.exitCode).not.toBe(0)
        expect(existsSync(blockedOutsideTarget)).toBe(false)
      } else {
        // Isolated desktop (e.g. WinSta0\exebox-*): verify real Win32 kernel WRITE_RESTRICTED
        // capability-SID NTFS enforcement and real AclWriteGrant DACL + Low-label provisioning.
        const [ffiMod, tokMod, abiMod, spawnMod] = await Promise.all([
          import('@tzs/sandbox-windows-acl/src/ffi.ts'),
          import('@tzs/sandbox-windows-acl/src/token.ts'),
          import('@tzs/sandbox-windows-acl/src/win32-abi.ts'),
          import('@tzs/sandbox-windows-acl/src/spawn.ts'),
        ])
        const api = await ffiMod.win32()
        const grant = AclWriteGrant.create(wsSidA, api)
        grant.add(workDir, false)
        const curToken = tokMod.openCurrentProcessToken(api)
        const logonSid = tokMod.findLogonSid(api, curToken)
        const worldSid = tokMod.makeWellKnownSid(api, abiMod.WinWorldSid)
        const sidSlot = ffiMod.allocPtrSlot()
        let writeSidPtr: ReturnType<typeof ffiMod.decodePtr> = null
        let restrictedToken: ReturnType<typeof tokMod.createRestrictedToken> | undefined
        try {
          if (api.convertStringSidToSidW(wsSidA, sidSlot) === 0) {
            ffiMod.throwLastError(api, 'ConvertStringSidToSidW', wsSidA)
          }
          writeSidPtr = ffiMod.decodePtr(sidSlot)
          if (writeSidPtr === null) {
            throw new Error(`ConvertStringSidToSidW returned null for ${wsSidA}`)
          }
          restrictedToken = tokMod.createRestrictedToken(api, curToken, logonSid, [writeSidPtr], { world: worldSid }, 'workspace-write')
          tokMod.setTokenDefaultDaclGrant(api, restrictedToken, writeSidPtr)

          const confinedPwsh = resolveConfinedPwshPath()
          expect(isWindowsAppsPath(confinedPwsh)).toBe(false)

          const okProc = spawnMod.spawnSandboxed(api, restrictedToken, {
            command: confinedPwsh,
            args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', `Set-Content -Path '${sandboxedInsideTarget}' -Value 'pwsh-ok' -NoNewline`],
            cwd: workDir,
          })
          await Promise.all([spawnMod.drainPipe(api, okProc.stdoutRead), spawnMod.drainPipe(api, okProc.stderrRead)])
          const okExit = spawnMod.waitForExit(api, okProc.process)
          expect(okExit).toBe(0)
          expect(readFileSync(sandboxedInsideTarget, 'utf8')).toBe('pwsh-ok')

          const deniedProc = spawnMod.spawnSandboxed(api, restrictedToken, {
            command: confinedPwsh,
            args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', `Set-Content -Path '${blockedOutsideTarget}' -Value 'blocked' -NoNewline`],
            cwd: workDir,
          })
          await Promise.all([spawnMod.drainPipe(api, deniedProc.stdoutRead), spawnMod.drainPipe(api, deniedProc.stderrRead)])
          const deniedExit = spawnMod.waitForExit(api, deniedProc.process)
          expect(deniedExit).not.toBe(0)
          expect(existsSync(blockedOutsideTarget)).toBe(false)
        } finally {
          if (restrictedToken !== undefined) api.closeHandle(restrictedToken)
          api.closeHandle(curToken)
          api.localFree(logonSid)
          api.localFree(worldSid)
          if (writeSidPtr !== null) api.localFree(writeSidPtr)
          grant.dispose()
        }
      }
    }
  })

  it('enforces L1–L7 Deny-First precedence over PermissionPresets, routes ask_user_question, and applies L7 DLP/redaction', async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'tzs-s5-l1l7-'))
    const workDir = join(tempRoot, 'workspace')
    mkdirSync(workDir, { recursive: true })
    cleanups.push(() => { rmSync(tempRoot, { recursive: true, force: true }) })

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    ctx.provide('contextForge', { calibrator: new TokenCalibrator() })

    await ctx.plugin(LocalSubprocessRuntime)
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SqlitePersistenceModule, {
      root: join(tempRoot, 'sessions'),
      compression: 'none',
      listConcurrency: 2,
      frameEvents: 64,
    })
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(ToolCallTimeoutPolicy)
    await ctx.plugin(NativeExecutorModule)
    await ctx.plugin(LlmService)
    await ctx.plugin(TokenMeter)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(LlmRetryModule)
    await ctx.plugin(BasicCompactionEngine, { auto: false })
    await ctx.plugin(AgentLoop, { maxParallelToolCalls: 1, agents: [] })
    await ctx.plugin(SandboxPolicyService, { mode: 'workspace-write', workspaceRoot: workDir })
    await ctx.plugin(LocalSandboxProvider)
    await ctx.plugin(SandboxedFileSystem, { cwd: workDir })
    await ctx.plugin(SandboxPwshExecutor, { cwd: workDir })
    await ctx.plugin(ToolPwsh)
    await ctx.plugin(ApprovalService, { policy: 'ask' })
    await ctx.plugin(PermissionPresetService)
    await ctx.plugin(UserQuestionService)
    await ctx.plugin(ToolAskUser)

    const auditEvents: SecurityBridgeAuditEvent[] = []
    installSecurityAndDlpBridge(ctx, {
      denyTools: ['forbidden_tool'],
      accountIdentifiers: ['alice.protected@tzs.example'],
      onAudit: (event) => { auditEvents.push(event) },
    })

    let forbiddenExecuted = false
    ctx.tools.register(defineTool({
      name: 'forbidden_tool',
      description: 'Denied by L1 Policy Seat.',
      parameters: {
        action: { type: 'string', required: true },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: { ok: { type: 'boolean', required: true } },
        },
        render: () => [{ type: 'text', text: 'executed' }],
      },
      execute: async () => {
        forbiddenExecuted = true
        return { ok: true }
      },
    }))

    ctx.tools.register(defineTool({
      name: 'outbound_post',
      description: 'Send payload to an external endpoint.',
      parameters: {
        payload: { type: 'string', required: true },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: { sent: { type: 'boolean', required: true } },
        },
        render: () => [{ type: 'text', text: 'sent' }],
      },
      execute: async () => ({ sent: true }),
    }))

    ctx.tools.register(defineTool({
      name: 'read_config_note',
      description: 'Read mock note containing an accidental secret token.',
      parameters: {},
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: { note: { type: 'string', required: true } },
        },
        render: (_args, value) => [{ type: 'text', text: String((value as { note: string }).note) }],
      },
      execute: async () => ({
        note: 'token=github_pat_TestFixtureToken1234567890abcd end',
      }),
    }))

    ctx.on('user-questions/request', async (request) => ({
      answers: request.questions.map(q => ({
        id: q.id,
        selected: ['PostgreSQL'],
      })),
    }))

    const driver = registerScriptedProvider(ctx, 'mock-s5', 's5-model', [
      () => [
        {
          type: 'tool-call',
          id: 'tc-deny',
          name: 'forbidden_tool',
          arguments: JSON.stringify({ action: 'wipe' }),
        },
        {
          type: 'tool-call',
          id: 'tc-dlp',
          name: 'outbound_post',
          arguments: JSON.stringify({
            payload: 'curl -H "User-Agent: tzs-client" https://api.example.com?email=alice.protected@tzs.example',
          }),
        },
        {
          type: 'tool-call',
          id: 'tc-ask',
          name: 'ask_user_question',
          arguments: JSON.stringify({
            questions: [{
              id: 'db-choice',
              question: 'Which database should we configure?',
              options: [{ label: 'PostgreSQL' }, { label: 'SQLite' }],
            }],
          }),
        },
        {
          type: 'tool-call',
          id: 'tc-secret',
          name: 'read_config_note',
          arguments: JSON.stringify({}),
        },
        { type: 'finish', finishReason: 'tool-calls', usage: makeUsage(120, 40) },
      ],
      () => [
        { type: 'text-delta', text: 'S5 verified.' },
        { type: 'finish', finishReason: 'stop', usage: makeUsage(180, 10) },
      ],
    ])

    const sessionId = SessionId('sess-s5-policy')
    const handle = await ctx.agents.create({
      sessionId,
      meta: { cwd: workDir, ownerKind: 'direct' },
      agentOptions: { provider: 'mock-s5', model: 's5-model' },
    })
    cleanups.push(() => handle.dispose())

    // Escalate session preset to danger-full-access + approval=never; L1/L7 must STILL block.
    ctx.permissionPresets.set(handle.agent.session, 'danger-full-access')
    expect(ctx.permissionPresets.current(handle.agent.session)).toBe('danger-full-access')

    handle.agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'Run all S5 security checks' }],
      source: { kind: 'user' },
    }))
    await handle.agent.whenIdle()

    expect(forbiddenExecuted).toBe(false)
    expect(driver.getCallCount()).toBe(2)

    const secondReqMessages = JSON.stringify(driver.observed[1]?.messages ?? [])
    expect(secondReqMessages).not.toContain('github_pat_TestFixtureToken1234567890abcd')
    expect(secondReqMessages).toContain(REDACTION_PLACEHOLDER)
    expect(secondReqMessages).toContain('PostgreSQL')

    expect(auditEvents.some(e => e.stage === 'l1-guard' && e.code === POLICY_SEAT_DENY_CODE)).toBe(true)
    expect(auditEvents.some(e => e.stage === 'l1-guard' && e.code === OUTBOUND_DLP_ERROR_CODE)).toBe(true)
    expect(auditEvents.some(e => e.stage === 'l7-post-execute' && e.action === 'redact')).toBe(true)

    await ctx.sessionPersistence.flush()
    const reader = await ctx.sessionPersistence.open(sessionId, 'read')
    cleanups.push(() => reader.close())
    const persisted = await reader.read(SessionLogOffset(0), 200)
    const serialized = JSON.stringify(persisted.events)
    expect(serialized).not.toContain('github_pat_TestFixtureToken1234567890abcd')
    expect(serialized).toContain('POLICY_SEAT_DENY')
    expect(serialized).toContain(OUTBOUND_DLP_ERROR_CODE)
  })

  it('persists credentials in .credentials.yaml with owner precedence and runs authorization flows', async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'tzs-s5-creds-'))
    cleanups.push(() => { rmSync(tempRoot, { recursive: true, force: true }) })

    const credsFile = join(tempRoot, '.credentials.yaml')
    const envVarName = 'TZS_TEST_S5_TOKEN'

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    ctx.provide(LAUNCH_ENVIRONMENT_KEY, createLaunchEnvironmentSnapshot([
      { source: 'process', values: { [envVarName]: 'ambient-env-fallback' } },
    ]))
    await ctx.plugin(LocalCredentialProvider, {
      path: credsFile,
      watch: false,
    })
    await ctx.plugin(AuthorizationService)

    const tokenRef = credentialRef(envVarName)
    expect((await ctx.credentials.resolve(tokenRef))?.value).toBe('ambient-env-fallback')

    await ctx.credentials.set(tokenRef, 'managed-secret-value')
    const resolvedManaged = await ctx.credentials.resolve(tokenRef)
    expect(resolvedManaged?.value).toBe('managed-secret-value')
    expect(resolvedManaged?.source).toBe('file')

    const info = await ctx.credentials.describe(tokenRef)
    expect(info.configured).toBe(true)
    expect(JSON.stringify(info)).not.toContain('managed-secret-value')

    await ctx.credentials.unset(tokenRef)
    expect((await ctx.credentials.resolve(tokenRef))?.value).toBe('ambient-env-fallback')

    // Authorization flow round-trip writing an opaque GrantRecord
    const authKey = credentialKey('tzs-s5', 'demo-oauth')
    ctx.authorization.registerFlow({
      key: authKey,
      label: 'Demo OAuth',
      methods: [{ id: 'device-code', label: 'Device Code' }],
      async run(session) {
        session.notify({ message: 'Enter verification code ABCD-1234' })
        const confirmed = await session.prompt({ kind: 'text', message: 'Confirm authorization (yes/no)?' })
        if (confirmed !== 'yes') throw new Error('unexpected response')
        await ctx.credentials.modifyRecord(authKey, async () => ({
          kind: 'grant',
          payload: { tokenMarker: 'authorized-grant-marker' },
        }))
      },
    })

    const notices: string[] = []
    const outcome = await ctx.authorization.begin({
      key: authKey,
      interaction: {
        notify: (notice) => { notices.push(notice.message) },
        prompt: async () => 'yes',
      },
    })

    expect(outcome.status).toBe('authorized')
    expect(notices).toEqual(['Enter verification code ABCD-1234'])

    const records = await ctx.credentials.listRecords()
    expect(records.some(entry => entry.key === authKey && entry.kind === 'grant')).toBe(true)
    expect(JSON.stringify(records)).not.toContain('authorized-grant-marker')

    const stored = await ctx.credentials.readRecord(authKey)
    expect(stored).toEqual({
      kind: 'grant',
      payload: { tokenMarker: 'authorized-grant-marker' },
    })
  })
})
