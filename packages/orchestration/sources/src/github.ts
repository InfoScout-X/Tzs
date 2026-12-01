/**
 * GitHub trigger source and PR reconciliation adapter (`§2.1 #10`, `§5.1`, `§11.4`, Sample H).
 *
 * Wraps the optional `gh` CLI behind a pluggable {@link GhCliPort}. When `gh` is missing
 * (`ENOENT`) or unauthenticated, the source degrades `source-github` on `HealthBoard`, backs
 * off polling, and never throws to block local tickets. When recovering from a lost PR-create
 * response, {@link GitHubSource.reconcilePullRequest} queries `(head, base)` first and claims
 * the unique existing PR rather than creating a duplicate.
 * @module @tzs/sources/github
 */

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { ApiError, newId, utcNow, type ChannelRef } from '@tzs/contracts'
import type {
  CommandContext,
  Disposition,
  EngineForSources,
  HealthBoard,
  TriggerInput,
} from '@tzs/core'
import { TzsError } from '@tzs/error'
import { deriveIdempotencyKey } from './local.ts'

const execFileAsync = promisify(execFile)

/** Subsystem name recorded on `HealthBoard` for the GitHub source (`§5.1`, `§11.4`). */
export const GITHUB_HEALTH_CHECK = 'source-github'

/** Operator-facing English detail reported when `gh` CLI is unavailable (`Line 8`, Sample H). */
export const GITHUB_DEGRADED_DETAIL =
  'gh CLI is unavailable; GitHub source degraded while local tickets continue'

const DEFAULT_CLI_TIMEOUT_MS = 15_000
const DEFAULT_BACKOFF_BASE_MS = 15_000
const DEFAULT_BACKOFF_MAX_MS = 60_000

/** Failure classes a `gh` CLI port may report (`CLI_MISSING`, `CLI_UNAUTHENTICATED`, `CLI_FAILED`). */
export type SourceCliFailure = 'CLI_MISSING' | 'CLI_UNAUTHENTICATED' | 'CLI_FAILED'

/**
 * Error thrown by CLI ports when spawning or parsing `gh` fails.
 *
 * No constructor: the inherited one already takes `(message, code, options)`, and the narrowed
 * `code` is declared rather than re-typed, so the class cannot drift from `TzsError`'s signature.
 */
export class SourceCliError extends TzsError {
  declare readonly code: SourceCliFailure
}

/** Result of probing `gh` CLI availability and authentication status. */
export interface GhCliProbeResult {
  /** Whether the `gh` executable can be spawned. */
  readonly available: boolean
  /** Whether the `gh` CLI holds a usable authenticated session. */
  readonly authenticated: boolean
  /** Reported `gh` version line, when available. */
  readonly version?: string
  /** Structured failure class when unavailable or unauthenticated. */
  readonly reason?: 'missing' | 'unauthenticated' | 'error'
  /** English explanation when unavailable or unauthenticated. */
  readonly detail?: string
}

/** Pull request summary returned by {@link GhCliPort}. */
export interface GitHubPullRequest {
  /** Repository-scoped PR number. */
  readonly number: number
  /** Repository slug (`owner/repo`). */
  readonly repo: string
  /** PR title. */
  readonly title: string
  /** Head branch name. */
  readonly head: string
  /** Base branch name. */
  readonly base: string
  /** PR lifecycle state. */
  readonly state: 'open' | 'closed' | 'merged'
  /** Explicit merge indicator when reported separately from `state`. */
  readonly merged?: boolean
  /** Web URL of the pull request. */
  readonly url: string
}

/** Filter for matching existing pull requests by `(head, base)` (`§11.4`). */
export interface GitHubPrFilter {
  /** Head branch name. */
  readonly head: string
  /** Base branch name. */
  readonly base: string
}

/** Parameters for creating a new pull request via {@link GhCliPort}. */
export interface GitHubCreatePrParams {
  /** Head branch name. */
  readonly head: string
  /** Base branch name. */
  readonly base: string
  /** Pull request title. */
  readonly title: string
  /** Optional pull request description body. */
  readonly body?: string
  /** Whether to open the pull request as a draft. */
  readonly draft?: boolean
}

/** One comment observed on a GitHub pull request. */
export interface GitHubComment {
  /** Stable GitHub comment identifier. */
  readonly id: string
  /** Repository slug (`owner/repo`). */
  readonly repo: string
  /** Pull request number. */
  readonly prNumber: number
  /** Comment body text. */
  readonly body: string
  /** GitHub login of the comment author. */
  readonly author: string
  /** True when the comment was authored by a bot rather than a person. */
  readonly isBot?: boolean
  /** Comment creation instant, ISO 8601 UTC. */
  readonly createdAt: string
  /** Optional web URL for the comment. */
  readonly url?: string
  /** Addressing strength, when the comment mentioned or directly addressed the agent. */
  readonly addressed?: 'mention' | 'direct'
  /** Optional BCP-47 language tag for outbound thread replies (`Line 8`). */
  readonly threadLanguage?: string
}

/** Receipt returned after posting a comment to a pull request. */
export interface GitHubCommentReceipt {
  /** Stable identifier of the posted comment. */
  readonly id: string
  /** Optional web URL of the posted comment. */
  readonly url?: string
}

/** Pluggable port abstracting the `gh` CLI (`§5.1`, `§11.4`). */
export interface GhCliPort {
  /** Probe whether `gh` is installed and authenticated. */
  probe(): Promise<GhCliProbeResult>
  /** List pull requests in `repo` matching `(head, base)`. */
  listPullRequests(repo: string, filter: GitHubPrFilter): Promise<readonly GitHubPullRequest[]>
  /** Create a pull request in `repo`. */
  createPullRequest(repo: string, params: GitHubCreatePrParams): Promise<GitHubPullRequest>
  /** List comments on a pull request. */
  listComments(repo: string, prNumber: number): Promise<readonly GitHubComment[]>
  /** Post a comment on a pull request. */
  postComment(repo: string, prNumber: number, body: string): Promise<GitHubCommentReceipt>
  /** Fetch current metadata for a single pull request, or `undefined` if not found. */
  getPullRequest(repo: string, prNumber: number): Promise<GitHubPullRequest | undefined>
}

/** Configuration for {@link NodeGhCliPort}. */
export interface NodeGhCliPortOptions {
  /** Executable name or path; defaults to `'gh'`. */
  readonly binary?: string
  /** Per-command timeout in milliseconds; defaults to `15_000`. */
  readonly timeoutMs?: number
  /** Optional working directory for spawning `gh`. */
  readonly cwd?: string
}

/** PR thread binding created by {@link GitHubSource.bindPullRequest}. */
export interface GitHubPrBinding {
  /** Repository slug (`owner/repo`). */
  readonly repo: string
  /** Pull request number. */
  readonly prNumber: number
  /** Canonical thread key `github:${repo}#${prNumber}`. */
  readonly thread: string
  /** Outbound channel reference for replying to the PR. */
  readonly channel: ChannelRef
  /** Timestamp the binding was recorded, ISO 8601 UTC. */
  readonly boundAt: string
}

/** Current degradation and backoff snapshot for {@link GitHubSource}. */
export interface GitHubSourceStatus {
  /** True while `gh` CLI is missing, unauthenticated, or failing. */
  readonly degraded: boolean
  /** Number of consecutive CLI failures since the last healthy probe. */
  readonly consecutiveFailures: number
  /** Earliest instant the next poll should run while backed off, ISO 8601 UTC. */
  readonly nextPollAt?: string
  /** Operator-facing English detail when degraded. */
  readonly detail?: string
}

/** Outcome of {@link GitHubSource.checkFollowsDone}. */
export interface GitHubFollowsDoneResult {
  /** True when the pull request reached a terminal GitHub outcome (`merged` or `closed`). */
  readonly done: boolean
  /** Detected terminal outcome matching `TicketOutcome`, present when `done` is true. */
  readonly outcome?: 'merged' | 'closed'
  /** Latest PR snapshot when fetched successfully. */
  readonly pr?: GitHubPullRequest
  /** True when `gh` CLI was unavailable and the check degraded gracefully. */
  readonly degraded: boolean
}

/** Outcome of {@link GitHubSource.reconcilePullRequest} (`§11.4`, Sample H). */
export type GitHubPrReconcileResult =
  | { readonly action: 'claimed'; readonly pr: GitHubPullRequest; readonly thread: string }
  | { readonly action: 'created'; readonly pr: GitHubPullRequest; readonly thread: string }

/** Outcome of {@link GitHubSource.pollComments}. */
export interface GitHubPollResult {
  /** True when `gh` CLI is unavailable and polling degraded gracefully. */
  readonly degraded: boolean
  /** True when the poll was skipped because the backoff window has not elapsed. */
  readonly backedOff: boolean
  /** Next allowed poll instant while backed off, ISO 8601 UTC. */
  readonly nextPollAt?: string
  /** Engine dispositions produced for comments ingested in this poll. */
  readonly dispositions: readonly Disposition[]
}

/** Optional trace and idempotency overrides for {@link GitHubSource.intakeComment}. */
export interface GitHubIntakeOptions {
  /** Explicit idempotency key; defaults to `sha256(github:thread:commentId)` (`§7.6`). */
  readonly idempotencyKey?: string
  /** Optional trace identifier propagated into audit events. */
  readonly traceId?: string
  /** Optional command identifier; defaults to a generated UUID v4. */
  readonly commandId?: string
  /** Optional causation identifier; defaults to `commandId`. */
  readonly causationId?: string
}

/** Configuration for {@link GitHubSource}. */
export interface GitHubSourceOptions {
  /** Pluggable `gh` CLI port; defaults to {@link NodeGhCliPort}. */
  readonly cli?: GhCliPort
  /** Optional health board updated on CLI availability changes (`§5.1`, `§11.4`). */
  readonly healthBoard?: HealthBoard
  /** Wall clock in epoch milliseconds; injected so tests can pin timestamps. */
  readonly now?: () => number
  /** Initial backoff interval when degraded, in milliseconds; defaults to `15_000`. */
  readonly backoffBaseMs?: number
  /** Maximum backoff interval when degraded, in milliseconds; defaults to `60_000`. */
  readonly backoffMaxMs?: number
}

/**
 * Derive the canonical GitHub pull request thread key (`github:${repo}#${prNumber}`).
 * @param repo - Repository slug (`owner/repo`).
 * @param prNumber - Positive integer PR number.
 * @returns Thread key string.
 */
export function githubPrThreadKey(repo: string, prNumber: number): string {
  return `github:${repo.trim()}#${String(prNumber)}`
}

/**
 * Default {@link GhCliPort} spawning the local `gh` binary through `execFile`.
 */
export class NodeGhCliPort implements GhCliPort {
  private readonly binary: string
  private readonly timeoutMs: number
  private readonly cwd?: string

  /**
   * @param options - Optional executable path, timeout, and working directory.
   */
  constructor(options: NodeGhCliPortOptions = {}) {
    this.binary = options.binary ?? 'gh'
    this.timeoutMs = options.timeoutMs ?? DEFAULT_CLI_TIMEOUT_MS
    if (options.cwd !== undefined) this.cwd = options.cwd
  }

  /** Probe `gh --version` and `gh auth status`. */
  async probe(): Promise<GhCliProbeResult> {
    let version: string | undefined
    try {
      const { stdout } = await this.exec(['--version'])
      const firstLine = stdout.split(/\r?\n/u)[0]?.trim()
      if (firstLine !== undefined && firstLine !== '') version = firstLine
    } catch (error: unknown) {
      if (isMissingCliError(error)) {
        return {
          available: false,
          authenticated: false,
          reason: 'missing',
          detail: `${this.binary} CLI binary was not found in PATH`,
        }
      }
      return {
        available: false,
        authenticated: false,
        reason: 'error',
        detail: errorMessage(error),
      }
    }

    try {
      await this.exec(['auth', 'status'])
      return {
        available: true,
        authenticated: true,
        ...(version === undefined ? {} : { version }),
      }
    } catch (error: unknown) {
      if (isMissingCliError(error)) {
        return {
          available: false,
          authenticated: false,
          reason: 'missing',
          detail: `${this.binary} CLI binary was not found in PATH`,
        }
      }
      return {
        available: true,
        authenticated: false,
        ...(version === undefined ? {} : { version }),
        reason: 'unauthenticated',
        detail: `${this.binary} CLI is not authenticated`,
      }
    }
  }

  /** List pull requests matching `(head, base)` via `gh pr list`. */
  async listPullRequests(
    repo: string,
    filter: GitHubPrFilter,
  ): Promise<readonly GitHubPullRequest[]> {
    const { stdout } = await this.exec([
      'pr',
      'list',
      '--repo',
      repo,
      '--head',
      filter.head,
      '--base',
      filter.base,
      '--state',
      'all',
      '--json',
      'number,title,headRefName,baseRefName,state,mergedAt,url',
    ])
    const parsed: unknown = JSON.parse(stdout || '[]')
    if (!Array.isArray(parsed)) {
      throw new SourceCliError('gh pr list returned non-array JSON', 'CLI_FAILED')
    }
    return parsed.map(item => parseGhPullRequest(repo, item))
  }

  /** Create a pull request via `gh pr create` and resolve its metadata. */
  async createPullRequest(
    repo: string,
    params: GitHubCreatePrParams,
  ): Promise<GitHubPullRequest> {
    const args = [
      'pr',
      'create',
      '--repo',
      repo,
      '--head',
      params.head,
      '--base',
      params.base,
      '--title',
      params.title,
      '--body',
      params.body ?? '',
    ]
    if (params.draft === true) args.push('--draft')
    const { stdout } = await this.exec(args)
    const url = stdout.trim().split(/\r?\n/u).at(-1)?.trim() ?? ''
    const match = /\/pull\/(\d+)\b/u.exec(url)
    if (match?.[1] !== undefined) {
      const prNumber = Number.parseInt(match[1], 10)
      const fetched = await this.getPullRequest(repo, prNumber)
      if (fetched !== undefined) return fetched
      return {
        number: prNumber,
        repo,
        title: params.title,
        head: params.head,
        base: params.base,
        state: 'open',
        merged: false,
        url,
      }
    }
    const candidates = await this.listPullRequests(repo, {
      head: params.head,
      base: params.base,
    })
    const created = candidates[0]
    if (created !== undefined) return created
    throw new SourceCliError('gh pr create succeeded without returning a pull request reference', 'CLI_FAILED')
  }

  /** List comments on a pull request via `gh pr view --json comments`. */
  async listComments(repo: string, prNumber: number): Promise<readonly GitHubComment[]> {
    const { stdout } = await this.exec([
      'pr',
      'view',
      String(prNumber),
      '--repo',
      repo,
      '--json',
      'comments',
    ])
    const parsed: unknown = JSON.parse(stdout || '{}')
    if (!isRecord(parsed) || !Array.isArray(parsed.comments)) {
      throw new SourceCliError('gh pr view returned malformed comments payload', 'CLI_FAILED')
    }
    return parsed.comments.map(item => parseGhComment(repo, prNumber, item))
  }

  /** Post a comment on a pull request via `gh pr comment`. */
  async postComment(
    repo: string,
    prNumber: number,
    body: string,
  ): Promise<GitHubCommentReceipt> {
    const { stdout } = await this.exec([
      'pr',
      'comment',
      String(prNumber),
      '--repo',
      repo,
      '--body',
      body,
    ])
    const url = stdout.trim().split(/\r?\n/u).at(-1)?.trim()
    const idMatch = /issuecomment-(\d+)/u.exec(url ?? '')
    return {
      id: idMatch?.[1] ?? newId(),
      ...(url !== undefined && url !== '' ? { url } : {}),
    }
  }

  /** Fetch one pull request via `gh pr view`, returning `undefined` when not found. */
  async getPullRequest(
    repo: string,
    prNumber: number,
  ): Promise<GitHubPullRequest | undefined> {
    try {
      const { stdout } = await this.exec([
        'pr',
        'view',
        String(prNumber),
        '--repo',
        repo,
        '--json',
        'number,title,headRefName,baseRefName,state,mergedAt,url',
      ])
      const parsed: unknown = JSON.parse(stdout || '{}')
      return parseGhPullRequest(repo, parsed)
    } catch (error: unknown) {
      if (isNotFoundCliError(error)) return undefined
      throw error
    }
  }

  private async exec(args: readonly string[]): Promise<{ stdout: string; stderr: string }> {
    try {
      const result = await execFileAsync(this.binary, [...args], {
        encoding: 'utf8',
        timeout: this.timeoutMs,
        ...(this.cwd === undefined ? {} : { cwd: this.cwd }),
      })
      return { stdout: result.stdout, stderr: result.stderr }
    } catch (error: unknown) {
      if (isMissingCliError(error)) {
        throw new SourceCliError(
          `${this.binary} CLI binary was not found in PATH`,
          'CLI_MISSING',
          { cause: error },
        )
      }
      if (isUnauthenticatedCliError(error)) {
        throw new SourceCliError(`${this.binary} CLI is not authenticated`, 'CLI_UNAUTHENTICATED', {
          cause: error,
        })
      }
      throw new SourceCliError(errorMessage(error), 'CLI_FAILED', { cause: error })
    }
  }
}

/**
 * GitHub PR trigger source and reconciliation adapter (`§2.1 #10`, `§5.1`, `§11.4`, Sample H).
 */
export class GitHubSource {
  private readonly cli: GhCliPort
  private readonly backoffBaseMs: number
  private readonly backoffMaxMs: number
  private readonly bindings = new Map<string, GitHubPrBinding>()
  private degraded = false
  private consecutiveFailures = 0
  private nextPollAtMs: number | undefined
  private detail: string | undefined

  /**
   * @param engine - Narrow engine interface permitted for sources (`§8.12`).
   * @param options - Optional CLI port, health board, clock, and backoff settings.
   */
  constructor(
    private readonly engine: EngineForSources,
    private readonly options: GitHubSourceOptions = {},
  ) {
    this.cli = options.cli ?? new NodeGhCliPort()
    this.backoffBaseMs = options.backoffBaseMs ?? DEFAULT_BACKOFF_BASE_MS
    this.backoffMaxMs = options.backoffMaxMs ?? DEFAULT_BACKOFF_MAX_MS
  }

  /** Return the current degradation and polling-backoff state. */
  getStatus(): GitHubSourceStatus {
    return {
      degraded: this.degraded,
      consecutiveFailures: this.consecutiveFailures,
      ...(this.nextPollAtMs === undefined
        ? {}
        : { nextPollAt: new Date(this.nextPollAtMs).toISOString() }),
      ...(this.detail === undefined ? {} : { detail: this.detail }),
    }
  }

  /**
   * Probe `gh` CLI availability and update `HealthBoard` without throwing (`§5.1`, `§11.4`).
   * @returns The probe result; degraded state is recorded whenever `gh` is missing or unauthenticated.
   */
  async checkHealth(): Promise<GhCliProbeResult> {
    try {
      const probe = await this.cli.probe()
      if (probe.available && probe.authenticated) {
        this.markHealthy()
        return probe
      }
      this.markDegraded()
      return {
        available: probe.available,
        authenticated: probe.authenticated,
        ...(probe.version === undefined ? {} : { version: probe.version }),
        reason: probe.reason ?? (probe.available ? 'unauthenticated' : 'missing'),
        detail: probe.detail ?? GITHUB_DEGRADED_DETAIL,
      }
    } catch (error: unknown) {
      this.markDegraded()
      return {
        available: false,
        authenticated: false,
        reason: classifyCliFailure(error),
        detail: GITHUB_DEGRADED_DETAIL,
      }
    }
  }

  /**
   * Bind a pull request to its canonical `github:${repo}#${prNumber}` thread key.
   * @param repo - Repository slug (`owner/repo`).
   * @param prNumber - Positive integer pull request number.
   * @returns The recorded {@link GitHubPrBinding}.
   */
  bindPullRequest(repo: string, prNumber: number): GitHubPrBinding {
    const trimmedRepo = assertValidRepo(repo)
    assertValidPrNumber(prNumber)
    const thread = githubPrThreadKey(trimmedRepo, prNumber)
    const binding: GitHubPrBinding = {
      repo: trimmedRepo,
      prNumber,
      thread,
      channel: {
        source: 'github',
        thread,
        address: {
          repo: trimmedRepo,
          prNumber: String(prNumber),
        },
      },
      boundAt: utcNow(this.options.now),
    }
    this.bindings.set(thread, binding)
    return binding
  }

  /** Look up a previously bound pull request by `(repo, prNumber)`. */
  getBinding(repo: string, prNumber: number): GitHubPrBinding | undefined {
    return this.bindings.get(githubPrThreadKey(repo, prNumber))
  }

  /**
   * Ingest one GitHub PR comment through `EngineForSources.intake(...)`.
   * @param comment - Observed GitHub comment.
   * @param options - Optional idempotency and trace overrides.
   * @returns The engine's {@link Disposition}.
   */
  intakeComment(comment: GitHubComment, options: GitHubIntakeOptions = {}): Disposition {
    const repo = assertValidRepo(comment.repo)
    assertValidPrNumber(comment.prNumber)
    const commentId = comment.id.trim()
    if (commentId === '') {
      throw new ApiError('invalid-params', 'GitHub comment id must not be empty', { field: 'id' })
    }
    if (comment.body.trim() === '') {
      throw new ApiError('invalid-params', 'GitHub comment body must not be empty', {
        field: 'body',
      })
    }
    const author = comment.author.trim()
    if (author === '') {
      throw new ApiError('invalid-params', 'GitHub comment author must not be empty', {
        field: 'author',
      })
    }

    const thread = githubPrThreadKey(repo, comment.prNumber)
    const binding = this.bindings.get(thread) ?? this.bindPullRequest(repo, comment.prNumber)
    const actor = { source: 'github', id: author }
    const commandId = options.commandId ?? newId()
    const traceId = options.traceId ?? newId()
    const causationId = options.causationId ?? commandId
    const idempotencyKey =
      options.idempotencyKey !== undefined && options.idempotencyKey.trim() !== ''
        ? options.idempotencyKey.trim()
        : deriveIdempotencyKey('github', thread, commentId)

    const trigger: TriggerInput = {
      source: 'github',
      thread,
      externalId: commentId,
      text: comment.body,
      actor,
      human: comment.isBot !== true,
      ...(comment.addressed === undefined ? {} : { addressed: comment.addressed }),
      channel: binding.channel,
      ...(comment.url === undefined ? {} : { url: comment.url }),
      meta: {
        repo,
        prNumber: comment.prNumber,
        ...(comment.threadLanguage === undefined
          ? {}
          : { threadLanguage: comment.threadLanguage }),
      },
      at: comment.createdAt,
    }
    const command: CommandContext = {
      commandId,
      traceId,
      causationId,
      actor,
      idempotencyKey,
      principal: 'root_user',
    }
    return this.engine.intake(trigger, command)
  }

  /**
   * Poll comments for a pull request with graceful CLI degradation and backoff (`§5.1`, `§11.4`).
   *
   * Never throws when `gh` is missing or unauthenticated so local tickets continue unimpeded.
   * @param repo - Repository slug (`owner/repo`).
   * @param prNumber - Pull request number.
   * @returns Poll outcome including degradation/backoff state and ingested dispositions.
   */
  async pollComments(repo: string, prNumber: number): Promise<GitHubPollResult> {
    const trimmedRepo = assertValidRepo(repo)
    assertValidPrNumber(prNumber)

    const nowMs = this.now()
    if (this.degraded && this.nextPollAtMs !== undefined && nowMs < this.nextPollAtMs) {
      return {
        degraded: true,
        backedOff: true,
        nextPollAt: new Date(this.nextPollAtMs).toISOString(),
        dispositions: [],
      }
    }

    const probe = await this.checkHealth()
    if (!probe.available || !probe.authenticated) {
      return {
        degraded: true,
        backedOff: false,
        ...(this.nextPollAtMs === undefined
          ? {}
          : { nextPollAt: new Date(this.nextPollAtMs).toISOString() }),
        dispositions: [],
      }
    }

    let comments: readonly GitHubComment[]
    try {
      comments = await this.cli.listComments(trimmedRepo, prNumber)
    } catch {
      this.markDegraded()
      return {
        degraded: true,
        backedOff: false,
        ...(this.nextPollAtMs === undefined
          ? {}
          : { nextPollAt: new Date(this.nextPollAtMs).toISOString() }),
        dispositions: [],
      }
    }
    this.markHealthy()
    const dispositions = comments.map(comment => this.intakeComment(comment))
    return {
      degraded: false,
      backedOff: false,
      dispositions,
    }
  }

  /**
   * Check whether a bound pull request has reached a terminal GitHub outcome (`merged` or `closed`).
   *
   * Degrades gracefully on `HealthBoard` instead of throwing when `gh` is unavailable.
   * @param repo - Repository slug (`owner/repo`).
   * @param prNumber - Pull request number.
   * @returns Terminal status and detected `TicketOutcome` when done.
   */
  async checkFollowsDone(repo: string, prNumber: number): Promise<GitHubFollowsDoneResult> {
    const trimmedRepo = assertValidRepo(repo)
    assertValidPrNumber(prNumber)
    try {
      const pr = await this.cli.getPullRequest(trimmedRepo, prNumber)
      this.markHealthy()
      if (pr === undefined) {
        return { done: false, degraded: false }
      }
      if (pr.state === 'merged' || pr.merged === true) {
        return { done: true, outcome: 'merged', pr, degraded: false }
      }
      if (pr.state === 'closed') {
        return { done: true, outcome: 'closed', pr, degraded: false }
      }
      return { done: false, pr, degraded: false }
    } catch {
      this.markDegraded()
      return { done: false, degraded: true }
    }
  }

  /**
   * Create or reconcile a pull request by `(head, base)` (`§11.4`, Sample H).
   *
   * Queries existing PRs matching `(head, base)` before creating:
   * - `1` match: claims and binds the existing PR without creating a duplicate.
   * - `>1` matches: throws `ApiError('conflict', ...)` for operator review.
   * - `0` matches: creates the PR, binds it, and returns `{ action: 'created', pr, thread }`.
   * @param repo - Repository slug (`owner/repo`).
   * @param params - Pull request creation parameters (`head`, `base`, `title`, optional `body`/`draft`).
   * @returns Whether an existing PR was claimed or a new PR was created.
   * @throws ApiError `conflict` when multiple existing PRs match `(head, base)`.
   */
  async reconcilePullRequest(
    repo: string,
    params: GitHubCreatePrParams,
  ): Promise<GitHubPrReconcileResult> {
    const trimmedRepo = assertValidRepo(repo)
    const head = params.head.trim()
    const base = params.base.trim()
    const title = params.title.trim()
    if (head === '') {
      throw new ApiError('invalid-params', 'Pull request head branch must not be empty', {
        field: 'head',
      })
    }
    if (base === '') {
      throw new ApiError('invalid-params', 'Pull request base branch must not be empty', {
        field: 'base',
      })
    }
    if (title === '') {
      throw new ApiError('invalid-params', 'Pull request title must not be empty', {
        field: 'title',
      })
    }

    let candidates: readonly GitHubPullRequest[]
    try {
      candidates = await this.cli.listPullRequests(trimmedRepo, { head, base })
    } catch (error: unknown) {
      if (isMissingCliError(error) || isUnauthenticatedCliError(error)) {
        this.markDegraded()
      }
      throw error
    }
    const matches = candidates.filter(pr => pr.head === head && pr.base === base)

    if (matches.length === 1) {
      const existing = matches[0]!
      const binding = this.bindPullRequest(trimmedRepo, existing.number)
      this.markHealthy()
      return { action: 'claimed', pr: existing, thread: binding.thread }
    }

    if (matches.length > 1) {
      throw new ApiError(
        'conflict',
        `Multiple pull requests (${String(matches.length)}) already match ${head} -> ${base} in ${trimmedRepo}; operator review required`,
        {
          repo: trimmedRepo,
          head,
          base,
          pullRequestNumbers: matches.map(pr => pr.number),
        },
      )
    }

    let created: GitHubPullRequest
    try {
      created = await this.cli.createPullRequest(trimmedRepo, {
        ...params,
        head,
        base,
        title,
      })
    } catch (error: unknown) {
      if (isMissingCliError(error) || isUnauthenticatedCliError(error)) {
        this.markDegraded()
      }
      throw error
    }
    const binding = this.bindPullRequest(trimmedRepo, created.number)
    this.markHealthy()
    return { action: 'created', pr: created, thread: binding.thread }
  }

  /**
   * Post an outbound comment to a pull request via the configured {@link GhCliPort}.
   * @param repo - Repository slug (`owner/repo`).
   * @param prNumber - Pull request number.
   * @param body - Comment text (in the thread's language per `Line 8`).
   * @returns Comment receipt from GitHub.
   */
  async postComment(
    repo: string,
    prNumber: number,
    body: string,
  ): Promise<GitHubCommentReceipt> {
    const trimmedRepo = assertValidRepo(repo)
    assertValidPrNumber(prNumber)
    if (body.trim() === '') {
      throw new ApiError('invalid-params', 'GitHub comment body must not be empty', {
        field: 'body',
      })
    }
    let receipt: GitHubCommentReceipt
    try {
      receipt = await this.cli.postComment(trimmedRepo, prNumber, body)
    } catch (error: unknown) {
      if (isMissingCliError(error) || isUnauthenticatedCliError(error)) {
        this.markDegraded()
      }
      throw error
    }
    this.markHealthy()
    return receipt
  }

  private markHealthy(): void {
    this.degraded = false
    this.consecutiveFailures = 0
    this.nextPollAtMs = undefined
    this.detail = undefined
    this.options.healthBoard?.report(GITHUB_HEALTH_CHECK, 'ok', undefined, this.iso())
  }

  private markDegraded(): void {
    this.degraded = true
    this.consecutiveFailures += 1
    const exponent = Math.min(this.consecutiveFailures - 1, 10)
    const delayMs = Math.min(this.backoffBaseMs * 2 ** exponent, this.backoffMaxMs)
    this.nextPollAtMs = this.now() + delayMs
    this.detail = GITHUB_DEGRADED_DETAIL
    this.options.healthBoard?.report(
      GITHUB_HEALTH_CHECK,
      'degraded',
      GITHUB_DEGRADED_DETAIL,
      this.iso(),
    )
  }

  private now(): number {
    return this.options.now?.() ?? Date.now()
  }

  private iso(): string {
    return new Date(this.now()).toISOString()
  }
}

function assertValidRepo(repo: string): string {
  const trimmed = repo.trim()
  if (trimmed === '' || !trimmed.includes('/')) {
    throw new ApiError('invalid-params', 'GitHub repository must be in owner/repo format', {
      field: 'repo',
    })
  }
  return trimmed
}

function assertValidPrNumber(prNumber: number): void {
  if (!Number.isInteger(prNumber) || prNumber < 1) {
    throw new ApiError('invalid-params', 'Pull request number must be a positive integer', {
      field: 'prNumber',
    })
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isMissingCliError(error: unknown): boolean {
  if (error instanceof SourceCliError && error.code === 'CLI_MISSING') return true
  if (error instanceof Error && 'code' in error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return true
  }
  return false
}

function isUnauthenticatedCliError(error: unknown): boolean {
  if (error instanceof SourceCliError && error.code === 'CLI_UNAUTHENTICATED') return true
  const text = extractCliOutput(error)
  return /not logged|gh auth login|authentication|http 401|bad credentials/iu.test(text)
}

function isNotFoundCliError(error: unknown): boolean {
  const text = extractCliOutput(error)
  return /could not resolve to a pullrequest|no pull requests found|http 404/iu.test(text)
}

function classifyCliFailure(error: unknown): 'missing' | 'unauthenticated' | 'error' {
  if (isMissingCliError(error)) return 'missing'
  if (isUnauthenticatedCliError(error)) return 'unauthenticated'
  return 'error'
}

function extractCliOutput(error: unknown): string {
  if (!(error instanceof Error)) return String(error)
  const parts = [error.message]
  if ('stderr' in error && typeof error.stderr === 'string') parts.push(error.stderr)
  if ('stdout' in error && typeof error.stdout === 'string') parts.push(error.stdout)
  return parts.join('\n')
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function parseGhPullRequest(repo: string, raw: unknown): GitHubPullRequest {
  if (!isRecord(raw) || typeof raw.number !== 'number') {
    throw new SourceCliError('gh returned a malformed pull request object', 'CLI_FAILED')
  }
  const rawState = typeof raw.state === 'string' ? raw.state.toLowerCase() : 'open'
  const merged = raw.mergedAt !== null && raw.mergedAt !== undefined && raw.mergedAt !== ''
  const state: GitHubPullRequest['state'] =
    merged || rawState === 'merged' ? 'merged' : rawState === 'closed' ? 'closed' : 'open'
  return {
    number: raw.number,
    repo,
    title: typeof raw.title === 'string' ? raw.title : '',
    head: typeof raw.headRefName === 'string' ? raw.headRefName : '',
    base: typeof raw.baseRefName === 'string' ? raw.baseRefName : '',
    state,
    merged,
    url: typeof raw.url === 'string' ? raw.url : '',
  }
}

function parseGhComment(repo: string, prNumber: number, raw: unknown): GitHubComment {
  if (!isRecord(raw) || typeof raw.id !== 'string' || typeof raw.body !== 'string') {
    throw new SourceCliError('gh returned a malformed pull request comment', 'CLI_FAILED')
  }
  const authorObj = isRecord(raw.author) ? raw.author : undefined
  const author = typeof authorObj?.login === 'string' ? authorObj.login : 'unknown'
  const createdAt = typeof raw.createdAt === 'string' ? raw.createdAt : new Date().toISOString()
  const url = typeof raw.url === 'string' ? raw.url : undefined
  return {
    id: raw.id,
    repo,
    prNumber,
    body: raw.body,
    author,
    createdAt,
    ...(url === undefined ? {} : { url }),
  }
}
