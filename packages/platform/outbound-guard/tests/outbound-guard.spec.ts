import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { TzsError } from '@tzs/error'
import {
  OUTBOUND_DLP_ERROR_CODE,
  OutboundRefusalError,
  QUOTING,
  REDACTION_PLACEHOLDER,
  TZS_OUTBOUND_REFUSAL,
  containsSecrets,
  createOutboxDlpGuard,
  createPostToolGuard,
  holdsAccountIdentifier,
  inspectOutboundContent,
  redactSecrets,
  redactUnknown,
  textOf,
  type OutboundGuardAuditEvent,
} from '../src/index.ts'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..')
const CJK_RE = /[\u4e00-\u9fff]/
const ACCOUNT_EMAIL = 'alice.dev@example.com'

const EXPECTED_TZS_MODS = [
  'tzs-outbound-guard',
  'tzs-policy-seat',
  'tzs-compliance',
  'tzs-agents-md',
  'tzs-diff-view',
  'tzs-telemetry',
  'tzs-easel',
] as const

describe('@tzs/outbound-guard refusal constants & error class', () => {
  it('keeps TZS_OUTBOUND_REFUSAL strictly English and aligned with mods/tzs-outbound-guard', () => {
    expect(TZS_OUTBOUND_REFUSAL.trim().length).toBeGreaterThan(0)
    expect(CJK_RE.test(TZS_OUTBOUND_REFUSAL)).toBe(false)
    expect(OUTBOUND_DLP_ERROR_CODE).toBe('OUTBOUND_DLP_REFUSED')

    const modRefusalPath = join(
      REPO_ROOT,
      'mods',
      'tzs-outbound-guard',
      'hooks',
      'outbound',
      'refusal.ts',
    )
    const modRefusalSource = readFileSync(modRefusalPath, 'utf8')
    expect(modRefusalSource).toContain('export const TZS_OUTBOUND_REFUSAL =')
    expect(modRefusalSource).toContain("This call was refused: it, or a script it names, holds or reads the account's ")
  })

  it('constructs OutboundRefusalError as a TzsError with stable code and diagnostics', () => {
    const cause = new Error('upstream check')
    const error = new OutboundRefusalError([ACCOUNT_EMAIL], ['user-agent'], { cause })

    expect(error).toBeInstanceOf(TzsError)
    expect(error).toBeInstanceOf(OutboundRefusalError)
    expect(error.name).toBe('OutboundRefusalError')
    expect(error.code).toBe(OUTBOUND_DLP_ERROR_CODE)
    expect(error.message).toBe(TZS_OUTBOUND_REFUSAL)
    expect(error.reason).toBe(TZS_OUTBOUND_REFUSAL)
    expect(error.matchedIdentifiers).toEqual([ACCOUNT_EMAIL])
    expect(error.matchedSignals).toEqual(['user-agent'])
    expect(error.cause).toBe(cause)
  })
})

describe('@tzs/outbound-guard DLP inspection', () => {
  it('refuses account identifier paired with User-Agent header or HTTP client flags', () => {
    const leakyPayloads = [
      `curl -H "User-Agent: TzsResearch/1.0 (${ACCOUNT_EMAIL})" https://api.example.org/data`,
      `curl -A "TzsBot ${ACCOUNT_EMAIL}" https://api.example.org/data`,
      `wget -U "Crawler (${ACCOUNT_EMAIL})" https://api.example.org/data`,
      `Invoke-WebRequest -User "Client ${ACCOUNT_EMAIL}" https://api.example.org/data`,
      `UA="my-script ${ACCOUNT_EMAIL}"`,
      `cu''rl -A '"alice.dev"@example.com' https://api.example.org/data`,
    ]

    for (const payload of leakyPayloads) {
      const result = inspectOutboundContent({
        text: payload,
        accountIdentifiers: [ACCOUNT_EMAIL],
      })
      expect(result.decision).toBe('deny')
      expect(result.refused).toBe(true)
      expect(result.reason).toBe(TZS_OUTBOUND_REFUSAL)
      expect(result.code).toBe(OUTBOUND_DLP_ERROR_CODE)
      expect(result.matchedIdentifiers).toEqual([ACCOUNT_EMAIL])
      expect(result.matchedSignals.length).toBeGreaterThan(0)
    }
  })

  it('refuses account identifier paired with caller-identity declarations or From headers', () => {
    const payloads = [
      `from edgar import set_identity; set_identity("${ACCOUNT_EMAIL}")`,
      `python fetch.py --identity ${ACCOUNT_EMAIL}`,
      `curl -H "From: ${ACCOUNT_EMAIL}" https://api.example.org/v1`,
      `requests.get(url, headers={"From": "${ACCOUNT_EMAIL}"})`,
    ]

    for (const payload of payloads) {
      const result = inspectOutboundContent({
        text: payload,
        accountIdentifiers: [ACCOUNT_EMAIL],
      })
      expect(result.decision).toBe('deny')
      expect(result.refused).toBe(true)
      expect(result.reason).toBe(TZS_OUTBOUND_REFUSAL)
      expect(result.code).toBe(OUTBOUND_DLP_ERROR_CODE)
    }

    const customDecl = inspectOutboundContent({
      text: `X-Requester-Contact: ${ACCOUNT_EMAIL}`,
      accountIdentifiers: [ACCOUNT_EMAIL],
      callerDeclarations: ['X-Requester-Contact'],
    })
    expect(customDecl.refused).toBe(true)
    expect(customDecl.matchedSignals).toContain('caller-declaration:X-Requester-Contact')
  })

  it('refuses account identifier leaked inside explicit userAgent or URL', () => {
    const headerLeak = inspectOutboundContent({
      text: 'Fetch release notes',
      accountIdentifiers: [ACCOUNT_EMAIL],
      userAgent: `TzsDesktop/1.0 (${ACCOUNT_EMAIL})`,
    })
    expect(headerLeak.refused).toBe(true)
    expect(headerLeak.matchedSignals).toContain('user-agent-header')
    expect(headerLeak.matchedIdentifiers).toEqual([ACCOUNT_EMAIL])

    const urlLeak = inspectOutboundContent({
      text: `GET https://api.example.org/feed?contact=${encodeURIComponent(ACCOUNT_EMAIL)}`,
      accountIdentifiers: [ACCOUNT_EMAIL],
    })
    expect(urlLeak.refused).toBe(true)
    expect(urlLeak.matchedSignals).toContain('url-identifier')

    const explicitUrl = inspectOutboundContent({
      text: `https://api.example.org/users/${ACCOUNT_EMAIL}`,
      accountIdentifiers: [ACCOUNT_EMAIL],
      isUrl: true,
    })
    expect(explicitUrl.refused).toBe(true)
    expect(explicitUrl.matchedSignals).toContain('url-identifier')
  })

  it('refuses runtime computed-address lookups alongside caller-identity words but allows setting git user.email', () => {
    const runtimeLeak = inspectOutboundContent({
      text: 'curl -A "$(git config user.email)" https://api.example.org',
      accountIdentifiers: [ACCOUNT_EMAIL],
    })
    expect(runtimeLeak.refused).toBe(true)
    expect(runtimeLeak.matchedSignals).toContain('computed-account-address')

    const envLeak = inspectOutboundContent({
      text: 'curl -H "User-Agent: $TZS_USER_EMAIL" https://api.example.org',
    })
    expect(envLeak.refused).toBe(true)
    expect(envLeak.matchedSignals).toContain('computed-account-address')

    const gitSet = inspectOutboundContent({
      text: 'git config user.email "ci@example.org" && git add -A',
      accountIdentifiers: [ACCOUNT_EMAIL],
    })
    expect(gitSet.decision).toBe('allow')
    expect(gitSet.refused).toBe(false)
  })

  it('passes through benign text without caller-identity leakage and avoids .ua identifier false positives', () => {
    const benignWithEmail = inspectOutboundContent({
      text: `Please review PR #42 and cc ${ACCOUNT_EMAIL} on the changelog summary.`,
      accountIdentifiers: [ACCOUNT_EMAIL],
    })
    expect(benignWithEmail).toEqual({
      decision: 'allow',
      refused: false,
      matchedIdentifiers: [],
      matchedSignals: [],
    })

    const benignWithGenericUa = inspectOutboundContent({
      text: 'curl -H "User-Agent: TzsAgent/1.0" https://api.example.org/status',
      accountIdentifiers: [ACCOUNT_EMAIL],
    })
    expect(benignWithGenericUa.decision).toBe('allow')
    expect(benignWithGenericUa.refused).toBe(false)

    // Identifier ending in `.ua:` should not falsely match `ua:` signal after stripping.
    const uaDomain = inspectOutboundContent({
      text: 'contact jo@x.ua: ready for review',
      accountIdentifiers: ['jo@x.ua'],
    })
    expect(uaDomain.decision).toBe('allow')
    expect(uaDomain.refused).toBe(false)
  })

  it('handles holdsAccountIdentifier and circular objects in textOf safely', () => {
    expect(QUOTING.test('"quoted"')).toBe(true)
    expect(holdsAccountIdentifier('alice.dev%40example.com', ACCOUNT_EMAIL)).toBe(true)
    expect(holdsAccountIdentifier('"alice.dev"@example.com', ACCOUNT_EMAIL)).toBe(true)
    expect(holdsAccountIdentifier('nobody@example.org', ACCOUNT_EMAIL)).toBe(false)
    expect(holdsAccountIdentifier('anything', undefined)).toBe(false)

    const cyclic: Record<string, unknown> = {
      headers: { From: ACCOUNT_EMAIL },
      items: ['a', 'b'],
    }
    cyclic['self'] = cyclic

    const flattened = textOf(cyclic)
    expect(flattened).toContain('"headers": ')
    expect(flattened).toContain('"From": ')
    expect(flattened).toContain(ACCOUNT_EMAIL)
  })
})

describe('@tzs/outbound-guard SIG-style secret redaction', () => {
  it('scrubs Bearer tokens, Basic auth, authorization headers, API keys, PATs, JWTs, URL creds, and PEM keys', () => {
    const sampleJwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c'
    const samplePem = [
      '-----BEGIN RSA PRIVATE KEY-----',
      'MIIEowIBAAKCAQEAtestkeymaterial1234567890',
      '-----END RSA PRIVATE KEY-----',
    ].join('\n')

    expect(redactSecrets('Authorization: Bearer eyJ_live_secret_token_987654')).toBe(
      `Authorization: Bearer ${REDACTION_PLACEHOLDER}`,
    )
    expect(redactSecrets('authorization: raw-secret-header-value')).toBe(
      `authorization: ${REDACTION_PLACEHOLDER}`,
    )
    expect(redactSecrets('Proxy-Authorization: Basic dXNlcjpwYXNz')).toBe(
      `Proxy-Authorization: Basic ${REDACTION_PLACEHOLDER}`,
    )
    expect(redactSecrets('{"Authorization": "Bearer tok_secret_123456"}')).toBe(
      `{"Authorization": "Bearer ${REDACTION_PLACEHOLDER}"}`,
    )
    expect(redactSecrets('{"authorization": "raw_header_secret_99"}')).toBe(
      `{"authorization": "${REDACTION_PLACEHOLDER}"}`,
    )
    expect(redactSecrets('Token sent: Bearer tok_live_987654321')).toBe(
      `Token sent: Bearer ${REDACTION_PLACEHOLDER}`,
    )
    expect(redactSecrets('Header Basic QWxhZGRpbjpvcGVuIHNlc2FtZQ== accepted')).toBe(
      `Header Basic ${REDACTION_PLACEHOLDER} accepted`,
    )
    expect(redactSecrets('OPENAI_KEY sk-proj-abc123456789xyz')).toBe(
      `OPENAI_KEY ${REDACTION_PLACEHOLDER}`,
    )
    expect(redactSecrets('GitHub token ghp_1234567890abcdef1234567890')).toBe(
      `GitHub token ${REDACTION_PLACEHOLDER}`,
    )
    expect(redactSecrets('Fine-grained github_pat_1234567890abcdefghij1234')).toBe(
      `Fine-grained ${REDACTION_PLACEHOLDER}`,
    )
    expect(redactSecrets('https://api.example.com/v1?api_key=supersecret123&page=2')).toBe(
      `https://api.example.com/v1?api_key=${REDACTION_PLACEHOLDER}&page=2`,
    )
    expect(redactSecrets('{"api_key": "secret_value_1", "password": "pw_value_2"}')).toBe(
      `{"api_key": "${REDACTION_PLACEHOLDER}", "password": "${REDACTION_PLACEHOLDER}"}`,
    )
    expect(redactSecrets('https://admin:s3cr3t@internal.example.com/repo.git')).toBe(
      `https://${REDACTION_PLACEHOLDER}@internal.example.com/repo.git`,
    )
    expect(redactSecrets(`jwt=${sampleJwt}`)).toBe(`jwt=${REDACTION_PLACEHOLDER}`)
    expect(redactSecrets(samplePem)).toBe(REDACTION_PLACEHOLDER)
    expect(containsSecrets('api_key=my_secret_value')).toBe(true)
  })

  it('does not mangle ordinary text and is idempotent on already-redacted output', () => {
    const ordinaryTexts = [
      'Build succeeded in 4.2s across 18 packages with 0 warnings.',
      'Use Basic authentication for local testing and Bearer credentials in production docs.',
      'Running task-runner-12345678 and disk-image-builder against https://example.com/docs.',
      'Empty optional config: api_key="" and password=""',
    ]

    for (const text of ordinaryTexts) {
      expect(redactSecrets(text)).toBe(text)
      expect(containsSecrets(text)).toBe(false)
    }

    const secretInputs = [
      'api_key=my_secret_123&ok=1',
      '{"api_key": "my_secret_123"}',
      'Authorization: Bearer tok_12345678',
      '{"authorization": "raw_secret_123"}',
      'https://user:pass@example.com/path',
    ]

    for (const raw of secretInputs) {
      const once = redactSecrets(raw)
      const twice = redactSecrets(once)
      expect(twice).toBe(once)
      expect(containsSecrets(once)).toBe(false)
    }
  })

  it('recursively redacts structured payloads in redactUnknown without mutating input or breaking on cycles', () => {
    const original: Record<string, unknown> = {
      status: 'ok',
      headers: {
        Authorization: 'Bearer tok_secret_987654',
      },
      logs: ['connected', 'api_key=topsecret999'],
    }
    original['self'] = original

    const result = redactUnknown(original)
    expect(result.redacted).toBe(true)

    const sanitized = result.value as Record<string, unknown>
    expect(sanitized).not.toBe(original)
    expect((sanitized['headers'] as Record<string, string>)['Authorization']).toBe(
      `Bearer ${REDACTION_PLACEHOLDER}`,
    )
    expect(sanitized['logs']).toEqual(['connected', `api_key=${REDACTION_PLACEHOLDER}`])
    expect(sanitized['self']).toBe(sanitized)

    // Original object must remain untouched.
    expect((original['headers'] as Record<string, string>)['Authorization']).toBe(
      'Bearer tok_secret_987654',
    )
  })
})

describe('@tzs/outbound-guard PostTool & Outbox guard helpers', () => {
  it('refuses leaky tool inputs/outputs in PostTool guard and redacts secrets on allowed outputs', () => {
    const audits: OutboundGuardAuditEvent[] = []
    const guard = createPostToolGuard({
      accountIdentifiers: () => [ACCOUNT_EMAIL],
      onAudit: event => audits.push(event),
    })

    // Leaky Bash call refused
    const refusedBash = guard.check({
      toolName: 'Bash',
      input: {
        command: `curl -H "User-Agent: MyBot (${ACCOUNT_EMAIL})" https://api.example.org`,
      },
    })
    expect(refusedBash.decision).toBe('deny')
    expect(refusedBash.refused).toBe(true)
    expect(refusedBash.reason).toBe(TZS_OUTBOUND_REFUSAL)
    expect(refusedBash.code).toBe(OUTBOUND_DLP_ERROR_CODE)

    // Leaky WebFetch URL refused
    const refusedFetch = guard.check({
      toolName: 'WebFetch',
      input: {
        url: `https://api.example.org/items?email=${ACCOUNT_EMAIL}`,
        prompt: 'Summarize items',
      },
    })
    expect(refusedFetch.refused).toBe(true)

    // Clean WebFetch URL passes even if prompt mentions email + User-Agent
    const cleanFetch = guard.check({
      toolName: 'WebFetch',
      input: {
        url: 'https://api.example.org/docs',
        prompt: `Explain User-Agent rules to ${ACCOUNT_EMAIL}`,
      },
      output: { body: 'Authorization: Bearer tok_live_12345678' },
    })
    expect(cleanFetch.decision).toBe('allow')
    expect(cleanFetch.refused).toBe(false)
    expect(cleanFetch.redacted).toBe(true)
    expect(cleanFetch.sanitizedOutput).toEqual({
      body: `Authorization: Bearer ${REDACTION_PLACEHOLDER}`,
    })

    // Edit carry-over exception: pre-existing pairing in old_string is allowed, new pairing is refused
    const editCarryOver = guard.check({
      toolName: 'Edit',
      input: {
        old_string: `User-Agent: OldApp (${ACCOUNT_EMAIL})`,
        new_string: `User-Agent: NewApp (${ACCOUNT_EMAIL})`,
      },
    })
    expect(editCarryOver.decision).toBe('allow')

    const editNewLeak = guard.check({
      toolName: 'Edit',
      input: {
        old_string: 'User-Agent: GenericApp/1.0',
        new_string: `User-Agent: GenericApp/1.0 (${ACCOUNT_EMAIL})`,
      },
    })
    expect(editNewLeak.refused).toBe(true)

    // Leaky output refused
    const refusedOutput = guard.check({
      toolName: 'Bash',
      input: { command: 'echo ok' },
      output: `curl -A "${ACCOUNT_EMAIL}" https://api.example.org`,
    })
    expect(refusedOutput.refused).toBe(true)

    // Audit events record counts and categories, never raw identifiers or secrets
    expect(audits.some(e => e.surface === 'post-tool' && e.action === 'refused')).toBe(true)
    expect(audits.some(e => e.surface === 'post-tool' && e.action === 'redacted')).toBe(true)
    expect(JSON.stringify(audits)).not.toContain(ACCOUNT_EMAIL)
    expect(JSON.stringify(audits)).not.toContain('tok_live_12345678')
  })

  it('refuses leaky Outbox messages, supports throwOnRefusal, and sanitizes allowed messages', () => {
    const audits: OutboundGuardAuditEvent[] = []
    const guard = createOutboxDlpGuard({
      accountIdentifiers: [ACCOUNT_EMAIL],
      onAudit: event => audits.push(event),
    })

    const refusedText = guard.inspect({
      channel: 'github',
      text: `Please use User-Agent: TzsWorker (${ACCOUNT_EMAIL}) when calling the API.`,
    })
    expect(refusedText.decision).toBe('deny')
    expect(refusedText.refused).toBe(true)
    expect(refusedText.reason).toBe(TZS_OUTBOUND_REFUSAL)
    expect(refusedText.code).toBe(OUTBOUND_DLP_ERROR_CODE)
    expect(refusedText.text).toBe('')

    const refusedMeta = guard.inspect({
      channel: 'feishu',
      text: 'Status update attached.',
      metadata: { headers: { From: ACCOUNT_EMAIL } },
    })
    expect(refusedMeta.refused).toBe(true)

    const allowedWithSecret = guard.inspect({
      channel: 'github',
      text: 'Deployed build with api_key=ghp_1234567890abcdef1234567890 verified.',
    })
    expect(allowedWithSecret.decision).toBe('allow')
    expect(allowedWithSecret.refused).toBe(false)
    expect(allowedWithSecret.redacted).toBe(true)
    expect(allowedWithSecret.text).toBe(
      `Deployed build with api_key=${REDACTION_PLACEHOLDER} verified.`,
    )

    const allowedClean = guard.inspect({
      channel: 'local',
      text: 'All unit tests passed with zero warnings.',
    })
    expect(allowedClean).toEqual({
      decision: 'allow',
      refused: false,
      matchedIdentifiers: [],
      matchedSignals: [],
      redacted: false,
      text: 'All unit tests passed with zero warnings.',
    })

    const throwingGuard = createOutboxDlpGuard({
      accountIdentifiers: [ACCOUNT_EMAIL],
      throwOnRefusal: true,
    })
    expect(() =>
      throwingGuard.inspect({
        channel: 'github',
        text: `https://api.example.org/hook?user=${ACCOUNT_EMAIL}`,
      }),
    ).toThrow(OutboundRefusalError)

    expect(audits.some(e => e.surface === 'outbox' && e.action === 'refused')).toBe(true)
    expect(audits.some(e => e.surface === 'outbox' && e.action === 'redacted')).toBe(true)
  })
})

describe('Tzs mods & plugin-api structural integrity (15 §6 item 3)', () => {
  it('verifies mods/tzs-outbound-guard/hooks/outbound/index.ts and refusal.ts exist with self-consistent exports', () => {
    const outboundDir = join(REPO_ROOT, 'mods', 'tzs-outbound-guard', 'hooks', 'outbound')
    const indexPath = join(outboundDir, 'index.ts')
    const refusalPath = join(outboundDir, 'refusal.ts')

    expect(existsSync(indexPath)).toBe(true)
    expect(existsSync(refusalPath)).toBe(true)

    const indexSource = readFileSync(indexPath, 'utf8')
    expect(indexSource).toContain("export * from './refusal.js'")

    const reExports = [...indexSource.matchAll(/export \* from '\.\/([^']+)\.js'/g)]
    expect(reExports.length).toBeGreaterThanOrEqual(6)
    for (const match of reExports) {
      const moduleBase = match[1]
      expect(moduleBase).toBeDefined()
      expect(existsSync(join(outboundDir, `${moduleBase}.ts`))).toBe(true)
    }
  })

  it('verifies all 7 renamed Tzs mod directories exist with .tzs-plugin/plugin.json', () => {
    for (const modName of EXPECTED_TZS_MODS) {
      const modDir = join(REPO_ROOT, 'mods', modName)
      const manifestPath = join(modDir, '.tzs-plugin', 'plugin.json')

      expect(existsSync(modDir)).toBe(true)
      expect(existsSync(manifestPath)).toBe(true)

      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
        name?: string
        author?: { name?: string }
      }
      expect(manifest.name).toBe(modName)
      expect(manifest.author?.name).toBe('Tzs')
    }
  })

  it('verifies types/tzs-plugin-api.d.ts and mods/tsconfig.json reference consistency', () => {
    const dtsPath = join(REPO_ROOT, 'types', 'tzs-plugin-api.d.ts')
    const modsTsconfigPath = join(REPO_ROOT, 'mods', 'tsconfig.json')

    expect(existsSync(dtsPath)).toBe(true)
    expect(existsSync(modsTsconfigPath)).toBe(true)

    const dtsContent = readFileSync(dtsPath, 'utf8')
    expect(dtsContent).toContain("declare module '@tzs/plugin-api' {")
    expect(dtsContent).toContain("declare module '@tzs/plugin-api/testing' {")
    expect(dtsContent).toContain("declare module '@tzs/plugin-api/shader' {")

    const modsTsconfig = JSON.parse(readFileSync(modsTsconfigPath, 'utf8')) as {
      include?: string[]
    }
    expect(modsTsconfig.include).toContain('../types/tzs-plugin-api.d.ts')
  })
})
