import { access, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  DoctorRedactionBreachError,
  USER_HOME_PLACEHOLDER,
  assertZeroSecretLeak,
  buildDoctorBundle,
  containsUnredactedSecret,
  findSecretLeaks,
  readZip,
  sanitizeDiagnosticJson,
  sanitizeDiagnosticPayload,
} from '../src/index.ts'
import { V03_ERROR_CODES } from '@tzs/contracts'

const FAKE_HOME = process.platform === 'win32' ? 'C:\\Users\\Alice' : '/home/alice'

/**
 * Fifteen real-shaped credentials plus OS identity. Every value below is a
 * synthetic fixture; none is a live key, and each one is asserted absent from
 * the finished archive.
 */
const SECRETS = {
  openai: 'sk-Q7b2Lm4Xr9Tz1Vp6Nd8Wk3Jc5Hf0Gy',
  openaiProject: 'sk-proj-Aa1Bb2Cc3Dd4Ee5Ff6Gg7Hh8Ii9Jj0Kk',
  scoped: 'sk-ant-0a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P',
  github: 'ghp_9f8e7d6c5b4a39281706f5e4d3c2b1a0z9y8',
  githubFineGrained: 'github_pat_11ABCDEFG0a1b2c3d4e5f6_9z8y7x6w5v4u3t2s1',
  awsAccessKey: 'AKIAZ7YQ3XK2WJ5VHN4B',
  awsSecret: 'aws_secret_access_key=wJalrXUtnFEMI7K7MDENGbPxRfiCYEXAMPLEKEY',
  googleApiKey: 'AIzaSyD8f7G6h5J4k3L2m1N0p9Q8r7S6t5U4v3W',
  slack: 'xoxb-274109385761-847291056382-Zq8xLm2Nr5Tp9Vw3',
  stripe: 'sk_live_51H8xQ2Lm9Np4Rt7Vw1Yz6Bc3Df0Gh5Jk',
  gitlab: 'glpat-Zx8Cv7Bn6Mm5Ll4Kk3Jj2Hh1Gg',
  huggingface: 'hf_Qw7Er6Ty5Ui4Op3As2Df1Gh0Jk9Lz8Xc7Vb6',
  alibaba: 'LTAI5tBq7Rx2Nf9Kd3Mv8Wy1',
  npmToken: 'npm_aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3zA5',
  privateKey: '-----BEGIN RSA PRIVATE KEY-----MIIEowIBAAKCAQEAf8p3-----END RSA PRIVATE KEY-----',
  jwt: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVPmB92K27uhbUJU1p1r_wW1gFWFOEjXk',
  bearer: 'Bearer 8f3a2c1e9b7d6f5a4c3e2b1d0f9a8c7e',
  webhook: 'whsec_c9f8a7b6d5e4c3b2a1908f7e6d5c4b3a',
  assigned: 'api_key=Zx81nQm4Lp7Rt2Vw5Yb8Kc3Jd6Hf9Gs0',
} as const

/** The identity strings that must be generalized rather than shipped. */
const IDENTITIES = [FAKE_HOME, 'Alice'] as const

let root = ''

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'tzs-doctor-bundle-'))
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

async function exists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

function secretLog(): string {
  const lines = [
    `2026-01-01T00:00:00Z boot home=${FAKE_HOME} user=Alice`,
    `2026-01-01T00:00:01Z provider openai key=${SECRETS.openai}`,
    `2026-01-01T00:00:02Z provider project key=${SECRETS.openaiProject}`,
    `2026-01-01T00:00:03Z vendor scoped=${SECRETS.scoped}`,
    `2026-01-01T00:00:04Z git token=${SECRETS.github}`,
    `2026-01-01T00:00:05Z git fine=${SECRETS.githubFineGrained}`,
    `2026-01-01T00:00:06Z cloud ${SECRETS.awsSecret}`,
    `2026-01-01T00:00:07Z cloud access=${SECRETS.awsAccessKey}`,
    `2026-01-01T00:00:08Z maps key=${SECRETS.googleApiKey}`,
    `2026-01-01T00:00:09Z chat token=${SECRETS.slack}`,
    `2026-01-01T00:00:10Z billing key=${SECRETS.stripe}`,
    `2026-01-01T00:00:11Z forge token=${SECRETS.gitlab}`,
    `2026-01-01T00:00:12Z hub token=${SECRETS.huggingface}`,
    `2026-01-01T00:00:13Z cloud2 key=${SECRETS.alibaba}`,
    `2026-01-01T00:00:14Z registry token=${SECRETS.npmToken}`,
    `2026-01-01T00:00:15Z signer ${SECRETS.privateKey}`,
    `2026-01-01T00:00:16Z session ${SECRETS.jwt}`,
    `2026-01-01T00:00:17Z header Authorization: ${SECRETS.bearer}`,
    `2026-01-01T00:00:18Z hook ${SECRETS.webhook}`,
    `2026-01-01T00:00:19Z config ${SECRETS.assigned}`,
    `2026-01-01T00:00:20Z log path ${FAKE_HOME}/.tzs/logs/runtime.log`,
  ]
  return lines.join('\n')
}

describe('stage 1: sanitize', () => {
  it('generalizes the OS home and user name', () => {
    const text = `opened ${FAKE_HOME}/.tzs/state for Alice`
    const sanitized = sanitizeDiagnosticPayload(text, { homeDir: FAKE_HOME, userName: 'Alice' })

    expect(sanitized).toContain(USER_HOME_PLACEHOLDER)
    expect(sanitized).not.toContain(FAKE_HOME)
    expect(sanitized).not.toContain('Alice')
  })

  it('sanitizes every string leaf of a structured payload', () => {
    const payload = {
      user: 'Alice',
      nested: [{ path: `${FAKE_HOME}/.tzs`, key: SECRETS.openai }],
      count: 3,
    }
    const sanitized = sanitizeDiagnosticJson(payload, { homeDir: FAKE_HOME, userName: 'Alice' })

    expect(sanitized.count).toBe(3)
    expect(sanitized.nested[0]?.path).toBe('<USER_HOME>/.tzs')
    expect(sanitized.nested[0]?.key).not.toContain('sk-Q7b2Lm4Xr9Tz1Vp6Nd8Wk3Jc5Hf0Gy')
  })

  it('leaves all fifteen families unshippable', () => {
    const sanitized = sanitizeDiagnosticPayload(secretLog(), { homeDir: FAKE_HOME, userName: 'Alice' })

    for (const [name, value] of Object.entries(SECRETS)) {
      expect(sanitized, `${name} survived stage 1`).not.toContain(value)
    }
    expect(containsUnredactedSecret(sanitized)).toBe(false)
  })
})

describe('stage 2: gate', () => {
  it('detects the vendor families by name', () => {
    const families = new Set(findSecretLeaks(secretLog()).map((finding) => finding.family))

    for (const expected of [
      'openai-key',
      'project-key',
      'scoped-key',
      'github-token',
      'github-fine-grained',
      'aws-access-key',
      'aws-secret-assignment',
      'google-api-key',
      'slack-token',
      'stripe-key',
      'gitlab-token',
      'huggingface-token',
      'alibaba-access-key',
      'npm-token',
      'private-key-block',
      'jwt',
      'bearer-token',
      'webhook-secret',
      'assigned-secret',
    ]) {
      expect(families, `family ${expected} not detected`).toContain(expected)
    }
  })

  it('never echoes the matched value in the breach error', () => {
    let captured: unknown
    try {
      assertZeroSecretLeak(new Map([['redacted-logs/runtime.log', secretLog()]]))
    } catch (error) {
      captured = error
    }

    expect(captured).toBeInstanceOf(DoctorRedactionBreachError)
    const error = captured as DoctorRedactionBreachError
    expect(error.code).toBe(V03_ERROR_CODES.E28)
    for (const value of Object.values(SECRETS)) {
      expect(error.message).not.toContain(value)
    }
  })

  it('accepts a payload that stage 1 already cleaned', () => {
    const cleaned = sanitizeDiagnosticPayload(secretLog(), { homeDir: FAKE_HOME, userName: 'Alice' })
    expect(() => assertZeroSecretLeak(new Map([['redacted-logs/runtime.log', cleaned]]))).not.toThrow()
  })
})

describe('golden sample R: bundle', () => {
  it('ships a valid archive with zero plaintext secrets and no identity', async () => {
    const outputPath = join(root, 'trust-me.zip')
    const summary = await buildDoctorBundle({
      stateDir: join(root, 'state'),
      homeDir: FAKE_HOME,
      userName: 'Alice',
      outputPath,
      logs: [{ name: 'runtime.log', text: secretLog() }],
    })

    expect(summary.bundlePath).toBe(outputPath)
    expect(summary.checks.length).toBeGreaterThan(0)
    expect(await exists(outputPath)).toBe(true)
    expect(await exists(`${outputPath}.tmp`)).toBe(false)

    const archive = await readFile(outputPath)
    const entries = readZip(archive)
    const paths = entries.map((entry) => entry.path)
    expect(paths).toContain('doctor-report.json')
    expect(paths).toContain('summary.md')
    expect(paths).toContain('manifest.json')
    expect(paths).toContain('redacted-logs/runtime.log')

    // Nothing anywhere in the archive — names, bodies, or comment bytes.
    const raw = archive.toString('latin1')
    const decoded = entries.map((entry) => entry.data.toString('utf8')).join('\n')
    for (const [name, value] of Object.entries(SECRETS)) {
      expect(raw, `${name} leaked into raw archive bytes`).not.toContain(value)
      expect(decoded, `${name} leaked into an entry`).not.toContain(value)
    }
    for (const identity of IDENTITIES) {
      expect(decoded).not.toContain(identity)
    }

    const manifest = JSON.parse(entries.find((entry) => entry.path === 'manifest.json')?.data.toString('utf8') ?? '{}')
    expect(manifest.files).toHaveLength(entries.length - 1)
    for (const file of manifest.files as readonly { path: string; bytes: number; sha256: string }[]) {
      const entry = entries.find((candidate) => candidate.path === file.path)
      expect(entry?.data.length).toBe(file.bytes)
      expect(file.sha256).toMatch(/^[0-9a-f]{64}$/u)
    }
  })

  it('records the report, the summary, and a truncated tail for a huge log', async () => {
    const outputPath = join(root, 'big.zip')
    const huge = `${'n'.repeat(200_000)}${SECRETS.openai}`

    await buildDoctorBundle({ stateDir: join(root, 'state'), outputPath, logs: [{ name: 'huge.log', text: huge }] })

    const entries = readZip(await readFile(outputPath))
    const log = entries.find((entry) => entry.path === 'redacted-logs/huge.log')?.data.toString('utf8') ?? ''
    expect(log).toContain('[truncated to last')
    expect(log).not.toContain(SECRETS.openai)
  })

  it('drops log entries rather than exceed the archive ceiling', async () => {
    const outputPath = join(root, 'cap.zip')
    const summary = await buildDoctorBundle({
      stateDir: join(root, 'state'),
      outputPath,
      maxBytes: 200,
      logs: [{ name: 'runtime.log', text: 'x'.repeat(4096) }],
    })

    const entries = readZip(await readFile(outputPath))
    const paths = entries.map((entry) => entry.path)
    expect(paths).toContain('doctor-report.json')
    expect(paths.some((path) => path.startsWith('redacted-logs/'))).toBe(false)

    const manifest = JSON.parse(entries.find((entry) => entry.path === 'manifest.json')?.data.toString('utf8') ?? '{}')
    expect(manifest.truncated).toBe(true)
    expect(summary.bundlePath).toBe(outputPath)
  })
})

describe('golden sample R: forced stage-1 bypass', () => {
  it('aborts with E28, echoes nothing, and leaves no file behind', async () => {
    const outputPath = join(root, 'breach.zip')
    // Stage 1 runs normally, then the seam re-injects one live-looking key, so
    // only stage 2 stands between that key and the archive.
    const raw = `Authorization: ${SECRETS.bearer}`
    const afterSanitize = (text: string): string => `${text}\n${raw}`

    let captured: unknown
    try {
      await buildDoctorBundle({
        stateDir: join(root, 'state'),
        homeDir: FAKE_HOME,
        userName: 'Alice',
        outputPath,
        logs: [{ name: 'runtime.log', text: 'harmless line' }],
        afterSanitize,
      })
    } catch (error) {
      captured = error
    }

    expect(captured).toBeInstanceOf(DoctorRedactionBreachError)
    const error = captured as DoctorRedactionBreachError
    expect(error.code).toBe(V03_ERROR_CODES.E28)
    expect(error.message).not.toContain(SECRETS.bearer)
    expect(error.message).toContain('redacted-logs/runtime.log')

    // Fail-closed: no archive, no temp file, nothing left in the output directory.
    expect(await exists(outputPath)).toBe(false)
    expect(await exists(`${outputPath}.tmp`)).toBe(false)
    const leftovers = (await readdir(root)).filter((name) => name.startsWith('breach.zip'))
    expect(leftovers).toEqual([])
  })

  it('leaves an existing archive untouched when a later gate trips', async () => {
    const outputPath = join(root, 'previous.zip')
    await writeFile(outputPath, 'previous bundle')
    await mkdir(join(root, 'state'), { recursive: true })

    await expect(
      buildDoctorBundle({
        stateDir: join(root, 'state'),
        outputPath,
        logs: [{ name: 'runtime.log', text: 'x' }],
        afterSanitize: () => `token=${SECRETS.gitlab}`,
      }),
    ).rejects.toBeInstanceOf(DoctorRedactionBreachError)

    expect(await readFile(outputPath, 'utf8')).toBe('previous bundle')
    expect(await exists(`${outputPath}.tmp`)).toBe(false)
  })
})
