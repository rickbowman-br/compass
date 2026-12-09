/**
 * Server-only Shared Workspace PR Index (ADR b8e2a6fa / TASK-249).
 *
 * Tenant-isolated GitHub PR query + SWR cache reusing RM-23's GitHub App auth
 * (`lib/github-app-token.ts` + `lib/github-pull-request-summary.ts`), with:
 * - Strict workspace membership + approved repo allowlist enforcement
 * - Partitioned cache keys `(workspaceId, repoFullName, authScopeKey)` so personal
 *   GitHub tokens strictly isolate to `user:<viewerUserId>` (never cross-user shared)
 * - 30s active / 5m idle SWR cache, conditional ETag (`If-None-Match` / 304),
 *   single-flight coalescing, and debounced manual refresh (>=10s)
 * - Graceful 403/429 exponential backoff serving last cached snapshot with explicit
 *   `isStale: true`, `lastSyncedAt`, and `rateLimitResetAt`
 * - Deterministic Compass Loop auto-linker (`AgentConversation.prUrl` -> `ExternalLink`
 *   -> `EntityLink` -> workspace-verified display IDs -> transitive Loop hydration)
 * - Cycle-safe stacked-PR chain resolver
 */
import type { AppPrismaClient } from "@/lib/db"
import { readWorkspaceAgentRepos } from "@/lib/agent-github-repos"
import { githubAppConfigured, mintRepoInstallationToken } from "@/lib/github-app-token"
import { parsePullRequestUrl, pullRequestPanelId, pullRequestUrl, type PullRequestRef } from "@/lib/github-pull-request-links"
import {
  PR_BASIC_PERMISSIONS,
  PR_READ_PERMISSIONS,
  prState,
  summarizeChecks,
  type PullRequestChecks,
} from "@/lib/github-pull-request-summary"
import { readEntityLinksTaskReferences } from "@/lib/links/readers"
import { displayIdFromRow } from "@/lib/work-item-ids"
import {
  UNLINKED_INITIATIVE_GROUP,
  classifyPrBucket,
  computeWorkspacePrCounts,
  extractCompassDisplayIds,
  resolvePrStacks,
  sortWorkspacePrs,
  type WorkspacePrCompassLink,
  type WorkspacePrItem,
  type WorkspacePrLinkSource,
  type WorkspacePrLinkType,
  type WorkspacePrReviewState,
  type WorkspacePrSnapshot,
} from "./workspace-pr-types"

export const ACTIVE_TTL_MS = 30_000
export const IDLE_TTL_MS = 300_000
export const MANUAL_REFRESH_DEBOUNCE_MS = 10_000
export const MERGED_WINDOW_MS = 7 * 24 * 60 * 60 * 1000
export const RATE_LIMIT_BASE_BACKOFF_MS = 30_000
export const RATE_LIMIT_MAX_BACKOFF_MS = 300_000
const MAX_OPEN_ENRICH = 20
const MAX_CACHE_ENTRIES = 200

const SHA_PATTERN = /^[a-f0-9]{40}$/i
const AGENT_BRANCH_PREFIXES = ["agent/", "compass/", "codex/", "claude/"]
const AGENT_AUTHOR_PATTERNS = [/\[bot\]$/i, /^compass-agent$/i, /^dependabot/i, /^renovate/i]

export type AuthScopeInput =
  | { tokenKind: "app"; viewerUserId?: string | null }
  | { tokenKind: "personal"; viewerUserId: string }

/**
 * Computes the cache partition scope. Personal GitHub tokens MUST always partition
 * per user (`user:<viewerUserId>`) and never share cache entries across users.
 */
export function resolveAuthScopeKey(input: AuthScopeInput): string {
  if (input.tokenKind === "personal") {
    const uid = input.viewerUserId?.trim()
    if (!uid) throw new Error("viewerUserId is required for personal GitHub token cache partitioning")
    return `user:${uid}`
  }
  return "app"
}

export function buildPrIndexCacheKey(params: {
  workspaceId: string
  repoFullName: string
  authScopeKey: string
}): string {
  return `${params.workspaceId}::${params.repoFullName.toLowerCase()}::${params.authScopeKey}`
}

type GhPullListItem = {
  number?: number
  html_url?: string
  title?: string
  state?: string
  draft?: boolean
  merged_at?: string | null
  created_at?: string
  updated_at?: string
  body?: string | null
  user?: { login?: string; type?: string } | null
  requested_reviewers?: Array<{ login?: string }>
  head?: { ref?: string; sha?: string }
  base?: { ref?: string }
  additions?: number
  deletions?: number
  changed_files?: number
  comments?: number
  review_comments?: number
  mergeable?: boolean | null
  mergeable_state?: string | null
}

type GhReview = {
  user?: { login?: string } | null
  state?: string
  submitted_at?: string
}

type GhRun = { name?: string; status?: string; conclusion?: string | null }
type GhStatus = { context?: string; state?: string }

interface RawRepoPull {
  owner: string
  repo: string
  repoFullName: string
  number: number
  url: string
  title: string
  body: string | null
  author: string | null
  authorIsBot: boolean
  headRef: string
  baseRef: string
  state: ReturnType<typeof prState>
  draft: boolean
  mergedAt: string | null
  createdAt: string
  updatedAt: string
  requestedReviewers: string[]
  checks: PullRequestChecks
  failingChecks: string[]
  reviewState: WorkspacePrReviewState
  approvedBy: string[]
  mergeable: boolean | null
  hasConflicts: boolean
  additions: number
  deletions: number
  changedFiles: number
  comments: number
}

interface RepoCacheEntry {
  pulls: RawRepoPull[]
  openEtag: string | null
  lastSyncedAt: number
  lastAccessedAt: number
  lastManualRefreshAt: number | null
  consecutiveRateLimits: number
  backoffUntil: number | null
  rateLimitResetAt: number | null
}

interface RepoFetchResult {
  pulls: RawRepoPull[]
  isStale: boolean
  rateLimited: boolean
  lastSyncedAt: number | null
  rateLimitResetAt: number | null
  errorMessage: string | null
}

const repoCache = new Map<string, RepoCacheEntry>()
const inflightFetches = new Map<string, Promise<RepoFetchResult>>()

/** Test helper: clear module-level SWR cache and in-flight coalescing map. */
export function resetWorkspacePrIndexCache(): void {
  repoCache.clear()
  inflightFetches.clear()
}

function evictStaleCacheEntries(now: number): void {
  if (repoCache.size <= MAX_CACHE_ENTRIES) return
  for (const [key, entry] of repoCache.entries()) {
    if (now - entry.lastAccessedAt > IDLE_TTL_MS * 2) {
      repoCache.delete(key)
    }
  }
  while (repoCache.size > MAX_CACHE_ENTRIES) {
    const oldestKey = repoCache.keys().next().value
    if (!oldestKey) break
    repoCache.delete(oldestKey)
  }
}

function isRateLimitResponse(res: Response): boolean {
  if (res.status === 429) return true
  if (res.status !== 403) return false
  const remaining = res.headers.get("x-ratelimit-remaining")
  const retryAfter = res.headers.get("retry-after")
  return remaining === "0" || retryAfter !== null
}

function parseRateLimitResetMs(res: Response, now: number, consecutive: number): number {
  const retryAfter = res.headers.get("retry-after")
  if (retryAfter) {
    const seconds = Number(retryAfter)
    if (Number.isFinite(seconds) && seconds > 0) {
      return now + Math.min(seconds * 1000, RATE_LIMIT_MAX_BACKOFF_MS)
    }
  }
  const resetHeader = res.headers.get("x-ratelimit-reset")
  if (resetHeader) {
    const epochSeconds = Number(resetHeader)
    if (Number.isFinite(epochSeconds) && epochSeconds * 1000 > now) {
      return Math.min(epochSeconds * 1000, now + RATE_LIMIT_MAX_BACKOFF_MS)
    }
  }
  const backoff = Math.min(
    RATE_LIMIT_BASE_BACKOFF_MS * Math.pow(2, Math.max(0, consecutive - 1)),
    RATE_LIMIT_MAX_BACKOFF_MS,
  )
  return now + backoff
}

/**
 * Folds GitHub pull request reviews per reviewer (latest decisive review wins).
 */
export function summarizeReviews(reviews: readonly GhReview[] | undefined): {
  reviewState: WorkspacePrReviewState
  approvedBy: string[]
} {
  if (!reviews || reviews.length === 0) return { reviewState: "NONE", approvedBy: [] }
  const latestByUser = new Map<string, string>()
  let hasCommented = false
  let hasPending = false

  for (const review of reviews) {
    const state = (review.state ?? "").toUpperCase()
    const login = review.user?.login
    if (state === "APPROVED" || state === "CHANGES_REQUESTED" || state === "DISMISSED") {
      if (login) {
        if (state === "DISMISSED") latestByUser.delete(login)
        else latestByUser.set(login, state)
      }
    } else if (state === "COMMENTED") {
      hasCommented = true
    } else if (state === "PENDING") {
      hasPending = true
    }
  }

  const approvedBy: string[] = []
  let hasChangesRequested = false
  for (const [login, state] of latestByUser.entries()) {
    if (state === "CHANGES_REQUESTED") hasChangesRequested = true
    else if (state === "APPROVED") approvedBy.push(login)
  }

  if (hasChangesRequested) return { reviewState: "CHANGES_REQUESTED", approvedBy }
  if (approvedBy.length > 0) return { reviewState: "APPROVED", approvedBy }
  if (hasCommented) return { reviewState: "COMMENTED", approvedBy }
  if (hasPending) return { reviewState: "PENDING", approvedBy }
  return { reviewState: "NONE", approvedBy }
}

function githubHeaders(token: string, etag?: string | null): Record<string, string> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
  }
  if (etag) headers["If-None-Match"] = etag
  return headers
}

export type RepoTokenMinter = (args: {
  owner: string
  names: string[]
  permissions: readonly string[]
}) => Promise<{ token: string; expiresAt: number }>

async function mintReadTokenForRepo(
  owner: string,
  repo: string,
  tokenMinter: RepoTokenMinter,
): Promise<{ token: string; canReadChecks: boolean }> {
  try {
    const minted = await tokenMinter({ owner, names: [repo], permissions: PR_READ_PERMISSIONS })
    return { token: minted.token, canReadChecks: true }
  } catch {
    const minted = await tokenMinter({ owner, names: [repo], permissions: PR_BASIC_PERMISSIONS })
    return { token: minted.token, canReadChecks: false }
  }
}

async function fetchRepoPullsLive(params: {
  owner: string
  repo: string
  now: number
  existing: RepoCacheEntry | undefined
  fetcher: typeof fetch
  tokenMinter: RepoTokenMinter
}): Promise<{
  outcome: "updated" | "not_modified" | "rate_limited" | "error"
  pulls?: RawRepoPull[]
  etag?: string | null
  rateLimitResetAt?: number | null
  errorMessage?: string
}> {
  const { owner, repo, now, existing, fetcher, tokenMinter } = params
  let token: string
  let canReadChecks: boolean
  try {
    const minted = await mintReadTokenForRepo(owner, repo, tokenMinter)
    token = minted.token
    canReadChecks = minted.canReadChecks
  } catch {
    return { outcome: "error", errorMessage: "Unable to authorize GitHub repository access." }
  }

  const root = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`
  const repoFullName = `${owner}/${repo}`

  let openRes: Response
  try {
    openRes = await fetcher(`${root}/pulls?state=open&sort=updated&direction=desc&per_page=50`, {
      headers: githubHeaders(token, existing?.openEtag),
      cache: "no-store",
    })
  } catch {
    return { outcome: "error", errorMessage: "GitHub API request failed." }
  }

  if (isRateLimitResponse(openRes)) {
    const nextConsecutive = (existing?.consecutiveRateLimits ?? 0) + 1
    return {
      outcome: "rate_limited",
      rateLimitResetAt: parseRateLimitResetMs(openRes, now, nextConsecutive),
      errorMessage: "GitHub API rate limit reached.",
    }
  }

  if (openRes.status === 304 && existing) {
    return { outcome: "not_modified", etag: openRes.headers.get("etag") ?? existing.openEtag }
  }

  if (!openRes.ok) {
    return { outcome: "error", errorMessage: `GitHub API returned status ${openRes.status}.` }
  }

  const openEtag = openRes.headers.get("etag")
  const openRaw = (await openRes.json()) as GhPullListItem[]

  // Fetch recently closed PRs to extract trailing 7-day merged PRs (best-effort)
  let mergedRaw: GhPullListItem[] = []
  try {
    const closedRes = await fetcher(`${root}/pulls?state=closed&sort=updated&direction=desc&per_page=30`, {
      headers: githubHeaders(token),
      cache: "no-store",
    })
    if (isRateLimitResponse(closedRes)) {
      const nextConsecutive = (existing?.consecutiveRateLimits ?? 0) + 1
      return {
        outcome: "rate_limited",
        rateLimitResetAt: parseRateLimitResetMs(closedRes, now, nextConsecutive),
        errorMessage: "GitHub API rate limit reached.",
      }
    }
    if (closedRes.ok) {
      const closedList = (await closedRes.json()) as GhPullListItem[]
      const cutoff = now - MERGED_WINDOW_MS
      mergedRaw = closedList.filter((pr) => {
        if (!pr.merged_at) return false
        const mergedMs = Date.parse(pr.merged_at)
        return Number.isFinite(mergedMs) && mergedMs >= cutoff
      })
    }
  } catch {
    // Non-fatal: keep open PRs even if merged list fails
  }

  const openEnriched = await Promise.all(
    openRaw.map(async (pr, index): Promise<RawRepoPull | null> => {
      const num = pr.number
      if (!num || num <= 0) return null

      let checks: PullRequestChecks = "unknown"
      let failingChecks: string[] = []
      let reviewState: WorkspacePrReviewState = "NONE"
      let approvedBy: string[] = []
      let mergeable: boolean | null = pr.mergeable ?? null
      let hasConflicts = pr.mergeable === false || pr.mergeable_state === "dirty"
      let additions = pr.additions ?? 0
      let deletions = pr.deletions ?? 0
      let changedFiles = pr.changed_files ?? 0
      let comments = (pr.comments ?? 0) + (pr.review_comments ?? 0)

      if (index < MAX_OPEN_ENRICH) {
        const sha = pr.head?.sha
        const headers = githubHeaders(token)
        const shouldFetchChecks = canReadChecks && Boolean(sha && SHA_PATTERN.test(sha))
        const [runsRes, statusRes, reviewsRes, detailRes] = await Promise.all([
          shouldFetchChecks
            ? fetcher(`${root}/commits/${sha}/check-runs?per_page=100`, { headers, cache: "no-store" }).catch(() => null)
            : Promise.resolve(null),
          shouldFetchChecks
            ? fetcher(`${root}/commits/${sha}/status`, { headers, cache: "no-store" }).catch(() => null)
            : Promise.resolve(null),
          fetcher(`${root}/pulls/${num}/reviews?per_page=50`, { headers, cache: "no-store" }).catch(() => null),
          pr.mergeable === undefined || pr.changed_files === undefined
            ? fetcher(`${root}/pulls/${num}`, { headers, cache: "no-store" }).catch(() => null)
            : Promise.resolve(null),
        ])

        if (runsRes?.ok && statusRes?.ok) {
          const runsBody = (await runsRes.json().catch(() => ({}))) as { check_runs?: GhRun[] }
          const statusBody = (await statusRes.json().catch(() => ({}))) as { statuses?: GhStatus[] }
          const folded = summarizeChecks(runsBody.check_runs, statusBody.statuses)
          checks = folded.checks
          failingChecks = folded.failing.slice(0, 10)
        }

        if (reviewsRes?.ok) {
          const reviewsBody = (await reviewsRes.json().catch(() => [])) as GhReview[]
          const folded = summarizeReviews(reviewsBody)
          reviewState = folded.reviewState
          approvedBy = folded.approvedBy
        }

        if (detailRes?.ok) {
          const detail = (await detailRes.json().catch(() => ({}))) as GhPullListItem
          if (detail.mergeable !== undefined) mergeable = detail.mergeable
          if (detail.mergeable === false || detail.mergeable_state === "dirty") hasConflicts = true
          if (typeof detail.additions === "number") additions = detail.additions
          if (typeof detail.deletions === "number") deletions = detail.deletions
          if (typeof detail.changed_files === "number") changedFiles = detail.changed_files
          if (typeof detail.comments === "number" || typeof detail.review_comments === "number") {
            comments = (detail.comments ?? 0) + (detail.review_comments ?? 0)
          }
        }
      }

      const ref: PullRequestRef = { owner, repo, number: num }
      return {
        owner,
        repo,
        repoFullName,
        number: num,
        url: pr.html_url ?? pullRequestUrl(ref),
        title: pr.title ?? `#${num}`,
        body: pr.body ?? null,
        author: pr.user?.login ?? null,
        authorIsBot: pr.user?.type === "Bot",
        headRef: pr.head?.ref ?? "",
        baseRef: pr.base?.ref ?? "",
        state: prState({ state: pr.state, draft: pr.draft, merged: false }),
        draft: Boolean(pr.draft),
        mergedAt: null,
        createdAt: pr.created_at ?? new Date(now).toISOString(),
        updatedAt: pr.updated_at ?? new Date(now).toISOString(),
        requestedReviewers: (pr.requested_reviewers ?? [])
          .map((r) => r.login)
          .filter((login): login is string => Boolean(login)),
        checks,
        failingChecks,
        reviewState,
        approvedBy,
        mergeable,
        hasConflicts,
        additions,
        deletions,
        changedFiles,
        comments,
      }
    }),
  )

  const mergedNormalized: RawRepoPull[] = []
  const seenNumbers = new Set(openEnriched.filter((p): p is RawRepoPull => p !== null).map((p) => p.number))
  for (const pr of mergedRaw) {
    const num = pr.number
    if (!num || num <= 0 || seenNumbers.has(num)) continue
    seenNumbers.add(num)
    const ref: PullRequestRef = { owner, repo, number: num }
    mergedNormalized.push({
      owner,
      repo,
      repoFullName,
      number: num,
      url: pr.html_url ?? pullRequestUrl(ref),
      title: pr.title ?? `#${num}`,
      body: pr.body ?? null,
      author: pr.user?.login ?? null,
      authorIsBot: pr.user?.type === "Bot",
      headRef: pr.head?.ref ?? "",
      baseRef: pr.base?.ref ?? "",
      state: "merged",
      draft: false,
      mergedAt: pr.merged_at ?? null,
      createdAt: pr.created_at ?? new Date(now).toISOString(),
      updatedAt: pr.updated_at ?? pr.merged_at ?? new Date(now).toISOString(),
      requestedReviewers: [],
      checks: "passing",
      failingChecks: [],
      reviewState: "APPROVED",
      approvedBy: [],
      mergeable: null,
      hasConflicts: false,
      additions: pr.additions ?? 0,
      deletions: pr.deletions ?? 0,
      changedFiles: pr.changed_files ?? 0,
      comments: (pr.comments ?? 0) + (pr.review_comments ?? 0),
    })
  }

  return {
    outcome: "updated",
    pulls: [...openEnriched.filter((p): p is RawRepoPull => p !== null), ...mergedNormalized],
    etag: openEtag,
  }
}

async function fetchRepoPullsCached(params: {
  workspaceId: string
  repoFullName: string
  authScopeKey: string
  forceRefresh: boolean
  now: number
  fetcher: typeof fetch
  tokenMinter: RepoTokenMinter
}): Promise<RepoFetchResult> {
  const { workspaceId, repoFullName, authScopeKey, forceRefresh, now, fetcher, tokenMinter } = params
  const parts = repoFullName.split("/")
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    return { pulls: [], isStale: false, rateLimited: false, lastSyncedAt: null, rateLimitResetAt: null, errorMessage: null }
  }
  const [owner, repo] = parts
  const cacheKey = buildPrIndexCacheKey({ workspaceId, repoFullName, authScopeKey })
  const existing = repoCache.get(cacheKey)

  if (existing) {
    existing.lastAccessedAt = now

    // Respect active rate-limit backoff window
    if (existing.backoffUntil !== null && now < existing.backoffUntil) {
      return {
        pulls: existing.pulls,
        isStale: true,
        rateLimited: true,
        lastSyncedAt: existing.lastSyncedAt,
        rateLimitResetAt: existing.rateLimitResetAt,
        errorMessage: "GitHub API rate limit reached; showing cached snapshot.",
      }
    }

    const age = now - existing.lastSyncedAt
    // Debounce manual refreshes (>= 10s)
    if (forceRefresh && existing.lastManualRefreshAt !== null && now - existing.lastManualRefreshAt < MANUAL_REFRESH_DEBOUNCE_MS) {
      return {
        pulls: existing.pulls,
        isStale: age > ACTIVE_TTL_MS,
        rateLimited: false,
        lastSyncedAt: existing.lastSyncedAt,
        rateLimitResetAt: null,
        errorMessage: null,
      }
    }

    // Fresh SWR hit
    if (!forceRefresh && age < ACTIVE_TTL_MS) {
      return {
        pulls: existing.pulls,
        isStale: false,
        rateLimited: false,
        lastSyncedAt: existing.lastSyncedAt,
        rateLimitResetAt: null,
        errorMessage: null,
      }
    }
  }

  // Single-flight coalescing
  const inflight = inflightFetches.get(cacheKey)
  if (inflight) return inflight

  const request = (async (): Promise<RepoFetchResult> => {
    const live = await fetchRepoPullsLive({ owner, repo, now, existing, fetcher, tokenMinter })

    if (live.outcome === "updated" && live.pulls) {
      const next: RepoCacheEntry = {
        pulls: live.pulls,
        openEtag: live.etag ?? null,
        lastSyncedAt: now,
        lastAccessedAt: now,
        lastManualRefreshAt: forceRefresh ? now : (existing?.lastManualRefreshAt ?? null),
        consecutiveRateLimits: 0,
        backoffUntil: null,
        rateLimitResetAt: null,
      }
      repoCache.set(cacheKey, next)
      evictStaleCacheEntries(now)
      return {
        pulls: next.pulls,
        isStale: false,
        rateLimited: false,
        lastSyncedAt: now,
        rateLimitResetAt: null,
        errorMessage: null,
      }
    }

    if (live.outcome === "not_modified" && existing) {
      existing.openEtag = live.etag ?? existing.openEtag
      existing.lastSyncedAt = now
      existing.lastAccessedAt = now
      if (forceRefresh) existing.lastManualRefreshAt = now
      existing.consecutiveRateLimits = 0
      existing.backoffUntil = null
      existing.rateLimitResetAt = null
      return {
        pulls: existing.pulls,
        isStale: false,
        rateLimited: false,
        lastSyncedAt: now,
        rateLimitResetAt: null,
        errorMessage: null,
      }
    }

    if (live.outcome === "rate_limited") {
      const nextConsecutive = (existing?.consecutiveRateLimits ?? 0) + 1
      const resetAt = live.rateLimitResetAt ?? now + RATE_LIMIT_BASE_BACKOFF_MS
      if (existing) {
        existing.consecutiveRateLimits = nextConsecutive
        existing.backoffUntil = resetAt
        existing.rateLimitResetAt = resetAt
        return {
          pulls: existing.pulls,
          isStale: true,
          rateLimited: true,
          lastSyncedAt: existing.lastSyncedAt,
          rateLimitResetAt: resetAt,
          errorMessage: live.errorMessage ?? "GitHub API rate limit reached.",
        }
      }
      repoCache.set(cacheKey, {
        pulls: [],
        openEtag: null,
        lastSyncedAt: 0,
        lastAccessedAt: now,
        lastManualRefreshAt: null,
        consecutiveRateLimits: nextConsecutive,
        backoffUntil: resetAt,
        rateLimitResetAt: resetAt,
      })
      return {
        pulls: [],
        isStale: true,
        rateLimited: true,
        lastSyncedAt: null,
        rateLimitResetAt: resetAt,
        errorMessage: live.errorMessage ?? "GitHub API rate limit reached.",
      }
    }

    // Error fallback: serve cached snapshot as stale if available
    if (existing) {
      return {
        pulls: existing.pulls,
        isStale: true,
        rateLimited: false,
        lastSyncedAt: existing.lastSyncedAt,
        rateLimitResetAt: null,
        errorMessage: live.errorMessage ?? "Unable to refresh GitHub pull requests.",
      }
    }

    return {
      pulls: [],
      isStale: false,
      rateLimited: false,
      lastSyncedAt: null,
      rateLimitResetAt: null,
      errorMessage: live.errorMessage ?? "Unable to load GitHub pull requests.",
    }
  })().finally(() => {
    inflightFetches.delete(cacheKey)
  })

  inflightFetches.set(cacheKey, request)
  return request
}

export type WorkspacePrLinkerPrisma = Pick<
  AppPrismaClient,
  "agentConversation" | "externalLink" | "task" | "roadmapItem" | "solution" | "opportunity" | "feedbackItem"
>

export type TaskReferenceLinkReader = (
  workspaceId: string,
  taskIds: readonly string[],
) => Promise<Array<{ fromId: string; toType: string; toId: string }>>

export type WorkspacePrIndexPrisma = Pick<AppPrismaClient, "workspace"> & Partial<WorkspacePrLinkerPrisma>

interface PrLinkInput {
  key: string // owner/repo#number lowercased
  owner: string
  repo: string
  number: number
  title: string
  body: string | null
  headRef: string
}

function internalHref(orgSlug: string, workspaceSlug: string, type: WorkspacePrLinkType, id: string): string {
  const base = `/${orgSlug}/${workspaceSlug}`
  switch (type) {
    case "AGENT_THREAD":
      return `${base}/conversations?c=${encodeURIComponent(id)}`
    case "TASK":
      return `${base}/tasks/${encodeURIComponent(id)}`
    case "ROADMAP_ITEM":
      return `${base}/roadmap/${encodeURIComponent(id)}`
    case "SOLUTION":
      return `${base}/discovery?detail=${encodeURIComponent(`solution:${id}`)}`
    case "OPPORTUNITY":
      return `${base}/discovery/${encodeURIComponent(id)}`
    case "FEEDBACK_ITEM":
      return `${base}/feedback?detail=${encodeURIComponent(`feedback:${id}`)}`
  }
}

function addDedupedLink(
  bucket: WorkspacePrCompassLink[],
  seen: Set<string>,
  link: WorkspacePrCompassLink,
): void {
  const k = `${link.type}:${link.id}`
  if (seen.has(k)) return
  seen.add(k)
  bucket.push(link)
}

function isAgentPrByHeuristics(pull: Pick<RawRepoPull, "author" | "authorIsBot" | "headRef">, hasAgentThread: boolean): boolean {
  if (hasAgentThread) return true
  if (pull.authorIsBot) return true
  const branch = pull.headRef.toLowerCase()
  if (AGENT_BRANCH_PREFIXES.some((prefix) => branch.startsWith(prefix))) return true
  if (pull.author && AGENT_AUTHOR_PATTERNS.some((pattern) => pattern.test(pull.author!))) return true
  return false
}

/**
 * Resolves workspace-verified Compass Loop links for a batch of PRs with deterministic precedence:
 *   1. AgentConversation.prUrl (scoped to workspaceId)
 *   2. ExternalLink (provider: GITHUB_PR, scoped to workspaceId)
 *   3. Display IDs in PR title/body/branch (TASK-n, RM-n, SOL-n, OPP-n, FB-n) verified strictly against workspaceId
 *   4. Transitive EntityLink + Loop chain hydration (Task -> RoadmapItem / Solution -> Opportunity), all scoped to workspaceId
 */
export async function resolveCompassLinksForPulls(params: {
  prisma: Partial<WorkspacePrLinkerPrisma>
  workspaceId: string
  orgSlug: string
  workspaceSlug: string
  pulls: readonly PrLinkInput[]
  readTaskReferenceLinks?: TaskReferenceLinkReader
}): Promise<{
  linksByPrKey: Map<string, WorkspacePrCompassLink[]>
  hasThreadByPrKey: Set<string>
}> {
  const { prisma, workspaceId, orgSlug, workspaceSlug, pulls, readTaskReferenceLinks } = params
  const linksByPrKey = new Map<string, WorkspacePrCompassLink[]>()
  const seenByPrKey = new Map<string, Set<string>>()
  const hasThreadByPrKey = new Set<string>()

  for (const pr of pulls) {
    linksByPrKey.set(pr.key, [])
    seenByPrKey.set(pr.key, new Set())
  }
  if (pulls.length === 0) return { linksByPrKey, hasThreadByPrKey }

  const prKeySet = new Set(pulls.map((p) => p.key))

  const taskIdsToHydrate = new Map<string, Set<string>>() // prKey -> taskIds
  const solutionIdsToHydrate = new Map<string, Set<string>>() // prKey -> solutionIds
  const roadmapIdsToHydrate = new Map<string, Set<string>>() // prKey -> roadmapIds
  const oppIdsToHydrate = new Map<string, Set<string>>() // prKey -> oppIds
  const fbIdsToHydrate = new Map<string, Set<string>>() // prKey -> feedbackIds

  const enqueueId = (map: Map<string, Set<string>>, prKey: string, id: string) => {
    let set = map.get(prKey)
    if (!set) {
      set = new Set()
      map.set(prKey, set)
    }
    set.add(id)
  }

  // 1. AgentConversation.prUrl
  if (prisma.agentConversation?.findMany) {
    try {
      const conversations = await prisma.agentConversation.findMany({
        where: { workspaceId, prUrl: { not: null } },
        select: { id: true, title: true, prUrl: true, targetType: true, targetId: true },
        take: 250,
      })
      for (const conv of conversations) {
        if (!conv.prUrl) continue
        const parsed = parsePullRequestUrl(conv.prUrl)
        if (!parsed) continue
        const key = `${parsed.owner}/${parsed.repo}#${parsed.number}`.toLowerCase()
        if (!prKeySet.has(key)) continue
        hasThreadByPrKey.add(key)
        addDedupedLink(linksByPrKey.get(key)!, seenByPrKey.get(key)!, {
          type: "AGENT_THREAD",
          id: conv.id,
          displayId: null,
          title: conv.title?.trim() || "Agent thread",
          href: internalHref(orgSlug, workspaceSlug, "AGENT_THREAD", conv.id),
          source: "thread_pr_url",
        })
        if (conv.targetId && conv.targetType) {
          if (conv.targetType === "TASK") enqueueId(taskIdsToHydrate, key, conv.targetId)
          else if (conv.targetType === "SOLUTION") enqueueId(solutionIdsToHydrate, key, conv.targetId)
          else if (conv.targetType === "ROADMAP_ITEM") enqueueId(roadmapIdsToHydrate, key, conv.targetId)
          else if (conv.targetType === "OPPORTUNITY") enqueueId(oppIdsToHydrate, key, conv.targetId)
          else if (conv.targetType === "FEEDBACK_ITEM") enqueueId(fbIdsToHydrate, key, conv.targetId)
        }
      }
    } catch {
      // Best-effort linking; never fail the PR index on optional tables
    }
  }

  // 2. ExternalLink (provider: GITHUB_PR)
  const externalSubjectSources = new Map<string, WorkspacePrLinkSource>() // `${prKey}:${type}:${id}` -> source
  if (prisma.externalLink?.findMany) {
    try {
      const extRows = await prisma.externalLink.findMany({
        where: {
          workspaceId,
          provider: "GITHUB_PR",
          externalKey: { in: [...prKeySet] },
        },
        select: { externalKey: true, subjectType: true, subjectId: true },
      })
      for (const row of extRows) {
        const key = row.externalKey.toLowerCase()
        if (!prKeySet.has(key)) continue
        if (row.subjectType === "TASK") {
          enqueueId(taskIdsToHydrate, key, row.subjectId)
          externalSubjectSources.set(`${key}:TASK:${row.subjectId}`, "external_link")
        } else if (row.subjectType === "SOLUTION") {
          enqueueId(solutionIdsToHydrate, key, row.subjectId)
          externalSubjectSources.set(`${key}:SOLUTION:${row.subjectId}`, "external_link")
        }
      }
    } catch {
      // Best-effort
    }
  }

  // 3. Display IDs extracted from title/body/branch, strictly verified against workspaceId
  const displayNumbersByType = {
    task: new Set<number>(),
    roadmapItem: new Set<number>(),
    solution: new Set<number>(),
    opportunity: new Set<number>(),
    feedback: new Set<number>(),
  }
  const extractedByPrKey = new Map<string, ReturnType<typeof extractCompassDisplayIds>>()
  for (const pr of pulls) {
    const ids = extractCompassDisplayIds([pr.title, pr.headRef, pr.body])
    extractedByPrKey.set(pr.key, ids)
    for (const item of ids) {
      if (item.type === "task") displayNumbersByType.task.add(item.number)
      else if (item.type === "roadmapItem") displayNumbersByType.roadmapItem.add(item.number)
      else if (item.type === "solution") displayNumbersByType.solution.add(item.number)
      else if (item.type === "opportunity") displayNumbersByType.opportunity.add(item.number)
      else if (item.type === "feedback") displayNumbersByType.feedback.add(item.number)
    }
  }

  // Batch lookup display IDs + direct IDs strictly scoped to workspaceId
  const allDirectTaskIds = new Set<string>([...taskIdsToHydrate.values()].flatMap((s) => [...s]))
  const allDirectRoadmapIds = new Set<string>([...roadmapIdsToHydrate.values()].flatMap((s) => [...s]))
  const allDirectSolutionIds = new Set<string>([...solutionIdsToHydrate.values()].flatMap((s) => [...s]))
  const allDirectOppIds = new Set<string>([...oppIdsToHydrate.values()].flatMap((s) => [...s]))
  const allDirectFbIds = new Set<string>([...fbIdsToHydrate.values()].flatMap((s) => [...s]))

  const [tasksByQuery, roadmapsByQuery, solutionsByQuery, oppsByQuery, fbsByQuery] = await Promise.all([
    prisma.task?.findMany && (allDirectTaskIds.size > 0 || displayNumbersByType.task.size > 0)
      ? prisma.task
          .findMany({
            where: {
              workspaceId,
              OR: [
                ...(allDirectTaskIds.size > 0 ? [{ id: { in: [...allDirectTaskIds] } }] : []),
                ...(displayNumbersByType.task.size > 0 ? [{ seqNumber: { in: [...displayNumbersByType.task] } }] : []),
              ],
            },
            select: { id: true, title: true, seqPrefix: true, seqNumber: true },
          })
          .catch(() => [])
      : Promise.resolve([]),
    prisma.roadmapItem?.findMany && (allDirectRoadmapIds.size > 0 || displayNumbersByType.roadmapItem.size > 0)
      ? prisma.roadmapItem
          .findMany({
            where: {
              workspaceId,
              OR: [
                ...(allDirectRoadmapIds.size > 0 ? [{ id: { in: [...allDirectRoadmapIds] } }] : []),
                ...(displayNumbersByType.roadmapItem.size > 0 ? [{ seqNumber: { in: [...displayNumbersByType.roadmapItem] } }] : []),
              ],
            },
            select: { id: true, title: true, seqPrefix: true, seqNumber: true, solutionId: true, opportunityId: true },
          })
          .catch(() => [])
      : Promise.resolve([]),
    prisma.solution?.findMany && (allDirectSolutionIds.size > 0 || displayNumbersByType.solution.size > 0)
      ? prisma.solution
          .findMany({
            where: {
              workspaceId,
              OR: [
                ...(allDirectSolutionIds.size > 0 ? [{ id: { in: [...allDirectSolutionIds] } }] : []),
                ...(displayNumbersByType.solution.size > 0 ? [{ seqNumber: { in: [...displayNumbersByType.solution] } }] : []),
              ],
            },
            select: { id: true, title: true, seqPrefix: true, seqNumber: true, opportunityId: true },
          })
          .catch(() => [])
      : Promise.resolve([]),
    prisma.opportunity?.findMany && (allDirectOppIds.size > 0 || displayNumbersByType.opportunity.size > 0)
      ? prisma.opportunity
          .findMany({
            where: {
              workspaceId,
              OR: [
                ...(allDirectOppIds.size > 0 ? [{ id: { in: [...allDirectOppIds] } }] : []),
                ...(displayNumbersByType.opportunity.size > 0 ? [{ seqNumber: { in: [...displayNumbersByType.opportunity] } }] : []),
              ],
            },
            select: { id: true, title: true, seqPrefix: true, seqNumber: true },
          })
          .catch(() => [])
      : Promise.resolve([]),
    prisma.feedbackItem?.findMany && (allDirectFbIds.size > 0 || displayNumbersByType.feedback.size > 0)
      ? prisma.feedbackItem
          .findMany({
            where: {
              workspaceId,
              OR: [
                ...(allDirectFbIds.size > 0 ? [{ id: { in: [...allDirectFbIds] } }] : []),
                ...(displayNumbersByType.feedback.size > 0 ? [{ seqNumber: { in: [...displayNumbersByType.feedback] } }] : []),
              ],
            },
            select: { id: true, title: true, seqPrefix: true, seqNumber: true, opportunityId: true },
          })
          .catch(() => [])
      : Promise.resolve([]),
  ])

  const taskById = new Map(tasksByQuery.map((r) => [r.id, r]))
  const taskByNum = new Map(tasksByQuery.filter((r) => r.seqNumber != null).map((r) => [r.seqNumber!, r]))
  const roadmapById = new Map(roadmapsByQuery.map((r) => [r.id, r]))
  const roadmapByNum = new Map(roadmapsByQuery.filter((r) => r.seqNumber != null).map((r) => [r.seqNumber!, r]))
  const solutionById = new Map(solutionsByQuery.map((r) => [r.id, r]))
  const solutionByNum = new Map(solutionsByQuery.filter((r) => r.seqNumber != null).map((r) => [r.seqNumber!, r]))
  const oppById = new Map(oppsByQuery.map((r) => [r.id, r]))
  const oppByNum = new Map(oppsByQuery.filter((r) => r.seqNumber != null).map((r) => [r.seqNumber!, r]))
  const fbById = new Map(fbsByQuery.map((r) => [r.id, r]))
  const fbByNum = new Map(fbsByQuery.filter((r) => r.seqNumber != null).map((r) => [r.seqNumber!, r]))

  // Attach direct links (ExternalLink / Thread target / Display IDs)
  const resolvedTaskIdsByPr = new Map<string, Set<string>>()
  const transitiveSolutionIds = new Set<string>()
  const transitiveRoadmapIds = new Set<string>()
  const transitiveOppIds = new Set<string>()

  for (const pr of pulls) {
    const list = linksByPrKey.get(pr.key)!
    const seen = seenByPrKey.get(pr.key)!

    const attachTask = (row: (typeof tasksByQuery)[number], source: WorkspacePrLinkSource) => {
      addDedupedLink(list, seen, {
        type: "TASK",
        id: row.id,
        displayId: displayIdFromRow("task", row),
        title: row.title,
        href: internalHref(orgSlug, workspaceSlug, "TASK", row.id),
        source,
      })
      enqueueId(resolvedTaskIdsByPr, pr.key, row.id)
    }

    const attachRoadmap = (row: (typeof roadmapsByQuery)[number], source: WorkspacePrLinkSource) => {
      addDedupedLink(list, seen, {
        type: "ROADMAP_ITEM",
        id: row.id,
        displayId: displayIdFromRow("roadmapItem", row),
        title: row.title,
        href: internalHref(orgSlug, workspaceSlug, "ROADMAP_ITEM", row.id),
        source,
      })
      if (row.solutionId) {
        enqueueId(solutionIdsToHydrate, pr.key, row.solutionId)
        transitiveSolutionIds.add(row.solutionId)
      }
      if (row.opportunityId) {
        enqueueId(oppIdsToHydrate, pr.key, row.opportunityId)
        transitiveOppIds.add(row.opportunityId)
      }
    }

    const attachSolution = (row: (typeof solutionsByQuery)[number], source: WorkspacePrLinkSource) => {
      addDedupedLink(list, seen, {
        type: "SOLUTION",
        id: row.id,
        displayId: displayIdFromRow("solution", row),
        title: row.title,
        href: internalHref(orgSlug, workspaceSlug, "SOLUTION", row.id),
        source,
      })
      if (row.opportunityId) {
        enqueueId(oppIdsToHydrate, pr.key, row.opportunityId)
        transitiveOppIds.add(row.opportunityId)
      }
    }

    const attachOpp = (row: (typeof oppsByQuery)[number], source: WorkspacePrLinkSource) => {
      addDedupedLink(list, seen, {
        type: "OPPORTUNITY",
        id: row.id,
        displayId: displayIdFromRow("opportunity", row),
        title: row.title,
        href: internalHref(orgSlug, workspaceSlug, "OPPORTUNITY", row.id),
        source,
      })
    }

    const attachFeedback = (row: (typeof fbsByQuery)[number], source: WorkspacePrLinkSource) => {
      addDedupedLink(list, seen, {
        type: "FEEDBACK_ITEM",
        id: row.id,
        displayId: displayIdFromRow("feedback", row),
        title: row.title,
        href: internalHref(orgSlug, workspaceSlug, "FEEDBACK_ITEM", row.id),
        source,
      })
      if (row.opportunityId) {
        enqueueId(oppIdsToHydrate, pr.key, row.opportunityId)
        transitiveOppIds.add(row.opportunityId)
      }
    }

    // Precedence 2: ExternalLink & Thread targets
    for (const id of taskIdsToHydrate.get(pr.key) ?? []) {
      const row = taskById.get(id)
      if (row) attachTask(row, externalSubjectSources.get(`${pr.key}:TASK:${id}`) ?? "thread_pr_url")
    }
    for (const id of roadmapIdsToHydrate.get(pr.key) ?? []) {
      const row = roadmapById.get(id)
      if (row) attachRoadmap(row, "thread_pr_url")
    }
    for (const id of solutionIdsToHydrate.get(pr.key) ?? []) {
      const row = solutionById.get(id)
      if (row) attachSolution(row, externalSubjectSources.get(`${pr.key}:SOLUTION:${id}`) ?? "thread_pr_url")
    }
    for (const id of oppIdsToHydrate.get(pr.key) ?? []) {
      const row = oppById.get(id)
      if (row) attachOpp(row, "thread_pr_url")
    }
    for (const id of fbIdsToHydrate.get(pr.key) ?? []) {
      const row = fbById.get(id)
      if (row) attachFeedback(row, "thread_pr_url")
    }

    // Precedence 3: Workspace-verified Display IDs (foreign-workspace IDs simply don't match any map entry!)
    for (const parsed of extractedByPrKey.get(pr.key) ?? []) {
      if (parsed.type === "task") {
        const row = taskByNum.get(parsed.number)
        if (row) attachTask(row, "display_id")
      } else if (parsed.type === "roadmapItem") {
        const row = roadmapByNum.get(parsed.number)
        if (row) attachRoadmap(row, "display_id")
      } else if (parsed.type === "solution") {
        const row = solutionByNum.get(parsed.number)
        if (row) attachSolution(row, "display_id")
      } else if (parsed.type === "opportunity") {
        const row = oppByNum.get(parsed.number)
        if (row) attachOpp(row, "display_id")
      } else if (parsed.type === "feedback") {
        const row = fbByNum.get(parsed.number)
        if (row) attachFeedback(row, "display_id")
      }
    }
  }

  // Precedence 4: Task reference link hydration via lib/links/readers (workspace-scoped + liveness-verified)
  const allResolvedTaskIds = [...new Set([...resolvedTaskIdsByPr.values()].flatMap((s) => [...s]))]
  const entityLinkTargetsByTask = new Map<string, Array<{ toType: string; toId: string }>>()
  if (allResolvedTaskIds.length > 0) {
    try {
      const links = readTaskReferenceLinks
        ? await readTaskReferenceLinks(workspaceId, allResolvedTaskIds)
        : await readEntityLinksTaskReferences(prisma as AppPrismaClient, workspaceId, { taskIds: allResolvedTaskIds })
      for (const link of links) {
        const arr = entityLinkTargetsByTask.get(link.fromId) ?? []
        arr.push({ toType: link.toType, toId: link.toId })
        entityLinkTargetsByTask.set(link.fromId, arr)

        if (link.toType === "ROADMAP_ITEM" && !roadmapById.has(link.toId)) transitiveRoadmapIds.add(link.toId)
        else if (link.toType === "SOLUTION" && !solutionById.has(link.toId)) transitiveSolutionIds.add(link.toId)
        else if (link.toType === "OPPORTUNITY" && !oppById.has(link.toId)) transitiveOppIds.add(link.toId)
      }
    } catch {
      // Best-effort
    }
  }

  // Hydrate missing transitive RoadmapItems, Solutions, and Opportunities (strictly scoped to workspaceId)
  const [extraRoadmaps, extraSolutions] = await Promise.all([
    transitiveRoadmapIds.size > 0 && prisma.roadmapItem?.findMany
      ? prisma.roadmapItem
          .findMany({
            where: { workspaceId, id: { in: [...transitiveRoadmapIds] } },
            select: { id: true, title: true, seqPrefix: true, seqNumber: true, solutionId: true, opportunityId: true },
          })
          .catch(() => [])
      : Promise.resolve([]),
    transitiveSolutionIds.size > 0 && prisma.solution?.findMany
      ? prisma.solution
          .findMany({
            where: { workspaceId, id: { in: [...transitiveSolutionIds] } },
            select: { id: true, title: true, seqPrefix: true, seqNumber: true, opportunityId: true },
          })
          .catch(() => [])
      : Promise.resolve([]),
  ])

  for (const row of extraRoadmaps) {
    roadmapById.set(row.id, row)
    if (row.opportunityId && !oppById.has(row.opportunityId)) transitiveOppIds.add(row.opportunityId)
  }
  for (const row of extraSolutions) {
    solutionById.set(row.id, row)
    if (row.opportunityId && !oppById.has(row.opportunityId)) transitiveOppIds.add(row.opportunityId)
  }

  const missingOppIds = [...transitiveOppIds].filter((id) => !oppById.has(id))
  if (missingOppIds.length > 0 && prisma.opportunity?.findMany) {
    const extraOpps = await prisma.opportunity
      .findMany({
        where: { workspaceId, id: { in: missingOppIds } },
        select: { id: true, title: true, seqPrefix: true, seqNumber: true },
      })
      .catch(() => [])
    for (const row of extraOpps) oppById.set(row.id, row)
  }

  // Attach transitive EntityLink + Loop chain records per PR
  for (const pr of pulls) {
    const list = linksByPrKey.get(pr.key)!
    const seen = seenByPrKey.get(pr.key)!

    for (const taskId of resolvedTaskIdsByPr.get(pr.key) ?? []) {
      for (const target of entityLinkTargetsByTask.get(taskId) ?? []) {
        if (target.toType === "ROADMAP_ITEM") {
          const row = roadmapById.get(target.toId)
          if (row) {
            addDedupedLink(list, seen, {
              type: "ROADMAP_ITEM",
              id: row.id,
              displayId: displayIdFromRow("roadmapItem", row),
              title: row.title,
              href: internalHref(orgSlug, workspaceSlug, "ROADMAP_ITEM", row.id),
              source: "entity_link",
            })
            if (row.opportunityId) enqueueId(oppIdsToHydrate, pr.key, row.opportunityId)
          }
        } else if (target.toType === "SOLUTION") {
          const row = solutionById.get(target.toId)
          if (row) {
            addDedupedLink(list, seen, {
              type: "SOLUTION",
              id: row.id,
              displayId: displayIdFromRow("solution", row),
              title: row.title,
              href: internalHref(orgSlug, workspaceSlug, "SOLUTION", row.id),
              source: "entity_link",
            })
            if (row.opportunityId) enqueueId(oppIdsToHydrate, pr.key, row.opportunityId)
          }
        } else if (target.toType === "OPPORTUNITY") {
          const row = oppById.get(target.toId)
          if (row) {
            addDedupedLink(list, seen, {
              type: "OPPORTUNITY",
              id: row.id,
              displayId: displayIdFromRow("opportunity", row),
              title: row.title,
              href: internalHref(orgSlug, workspaceSlug, "OPPORTUNITY", row.id),
              source: "entity_link",
            })
          }
        }
      }
    }

    for (const solId of solutionIdsToHydrate.get(pr.key) ?? []) {
      const row = solutionById.get(solId)
      if (row) {
        addDedupedLink(list, seen, {
          type: "SOLUTION",
          id: row.id,
          displayId: displayIdFromRow("solution", row),
          title: row.title,
          href: internalHref(orgSlug, workspaceSlug, "SOLUTION", row.id),
          source: "loop_chain",
        })
        if (row.opportunityId) enqueueId(oppIdsToHydrate, pr.key, row.opportunityId)
      }
    }

    for (const oppId of oppIdsToHydrate.get(pr.key) ?? []) {
      const row = oppById.get(oppId)
      if (row) {
        addDedupedLink(list, seen, {
          type: "OPPORTUNITY",
          id: row.id,
          displayId: displayIdFromRow("opportunity", row),
          title: row.title,
          href: internalHref(orgSlug, workspaceSlug, "OPPORTUNITY", row.id),
          source: "loop_chain",
        })
      }
    }
  }

  return { linksByPrKey, hasThreadByPrKey }
}

/**
 * Convenience single-PR Compass Loop resolver used by RM-23's `/api/panels/github-pr` route.
 */
export async function resolvePullRequestCompassLinks(params: {
  prisma: Partial<WorkspacePrLinkerPrisma>
  workspaceId: string
  orgSlug: string
  workspaceSlug: string
  ref: PullRequestRef
  title?: string
  body?: string | null
  headRef?: string
}): Promise<WorkspacePrCompassLink[]> {
  const key = `${params.ref.owner}/${params.ref.repo}#${params.ref.number}`.toLowerCase()
  const { linksByPrKey } = await resolveCompassLinksForPulls({
    prisma: params.prisma,
    workspaceId: params.workspaceId,
    orgSlug: params.orgSlug,
    workspaceSlug: params.workspaceSlug,
    pulls: [
      {
        key,
        owner: params.ref.owner,
        repo: params.ref.repo,
        number: params.ref.number,
        title: params.title ?? "",
        body: params.body ?? null,
        headRef: params.headRef ?? "",
      },
    ],
  })
  return linksByPrKey.get(key) ?? []
}

function resolveInitiativeGroup(links: readonly WorkspacePrCompassLink[]): string {
  const roadmap = links.find((l) => l.type === "ROADMAP_ITEM")
  if (roadmap) return roadmap.title
  const solution = links.find((l) => l.type === "SOLUTION")
  if (solution) return solution.title
  const opp = links.find((l) => l.type === "OPPORTUNITY")
  if (opp) return opp.title
  return UNLINKED_INITIATIVE_GROUP
}

export interface GetWorkspacePrIndexOptions {
  prisma: WorkspacePrIndexPrisma
  workspaceId: string
  orgSlug: string
  workspaceSlug: string
  viewerUserId: string
  viewerGithubLogin?: string | null
  /** Token source kind. Personal tokens strictly isolate cache entries to `user:<viewerUserId>`. */
  tokenKind?: "app" | "personal"
  forceRefresh?: boolean
  now?: number
  fetcher?: typeof fetch
  tokenMinter?: RepoTokenMinter
}

/**
 * Main entry point for the Shared Workspace PR Index.
 * Callers MUST have already verified session + workspace membership.
 */
export async function getWorkspacePullRequestIndex(opts: GetWorkspacePrIndexOptions): Promise<WorkspacePrSnapshot> {
  const now = opts.now ?? Date.now()
  const viewerGithubLogin = opts.viewerGithubLogin ?? null
  const repos = await readWorkspaceAgentRepos(opts.prisma, opts.workspaceId)

  if (repos.length === 0) {
    return {
      status: "unconnected",
      repos: [],
      items: [],
      counts: computeWorkspacePrCounts([]),
      isStale: false,
      lastSyncedAt: null,
      rateLimitResetAt: null,
      errorMessage: null,
      viewerGithubLogin,
    }
  }

  const tokenMinter: RepoTokenMinter =
    opts.tokenMinter ??
    ((args) => mintRepoInstallationToken({ owner: args.owner, names: args.names, permissions: args.permissions }))

  if (!opts.tokenMinter && !githubAppConfigured()) {
    return {
      status: "not_configured",
      repos,
      items: [],
      counts: computeWorkspacePrCounts([]),
      isStale: false,
      lastSyncedAt: null,
      rateLimitResetAt: null,
      errorMessage: "GitHub App is not configured for this deployment.",
      viewerGithubLogin,
    }
  }

  const authScopeKey = resolveAuthScopeKey(
    opts.tokenKind === "personal"
      ? { tokenKind: "personal", viewerUserId: opts.viewerUserId }
      : { tokenKind: "app", viewerUserId: opts.viewerUserId },
  )

  const repoResults = await Promise.all(
    repos.map((repoFullName) =>
      fetchRepoPullsCached({
        workspaceId: opts.workspaceId,
        repoFullName,
        authScopeKey,
        forceRefresh: Boolean(opts.forceRefresh),
        now,
        fetcher: opts.fetcher ?? fetch,
        tokenMinter,
      }),
    ),
  )

  const rawPulls = repoResults.flatMap((r) => r.pulls)
  const anyStale = repoResults.some((r) => r.isStale)
  const anyRateLimited = repoResults.some((r) => r.rateLimited)
  const firstError = repoResults.find((r) => r.errorMessage)?.errorMessage ?? null
  const syncedTimestamps = repoResults.map((r) => r.lastSyncedAt).filter((t): t is number => typeof t === "number" && t > 0)
  const oldestSyncMs = syncedTimestamps.length > 0 ? Math.min(...syncedTimestamps) : null
  const resetTimestamps = repoResults.map((r) => r.rateLimitResetAt).filter((t): t is number => typeof t === "number" && t > 0)
  const latestResetMs = resetTimestamps.length > 0 ? Math.max(...resetTimestamps) : null

  const { linksByPrKey, hasThreadByPrKey } = await resolveCompassLinksForPulls({
    prisma: opts.prisma,
    workspaceId: opts.workspaceId,
    orgSlug: opts.orgSlug,
    workspaceSlug: opts.workspaceSlug,
    pulls: rawPulls.map((p) => ({
      key: `${p.repoFullName}#${p.number}`.toLowerCase(),
      owner: p.owner,
      repo: p.repo,
      number: p.number,
      title: p.title,
      body: p.body,
      headRef: p.headRef,
    })),
  })

  const stacks = resolvePrStacks(rawPulls)

  const items: WorkspacePrItem[] = rawPulls.map((p) => {
    const key = `${p.repoFullName}#${p.number}`.toLowerCase()
    const compassLinks = linksByPrKey.get(key) ?? []
    const isAgentPr = isAgentPrByHeuristics(p, hasThreadByPrKey.has(key))
    const bucket = classifyPrBucket({
      state: p.state,
      draft: p.draft,
      mergedAt: p.mergedAt,
      checks: p.checks,
      reviewState: p.reviewState,
      mergeable: p.mergeable,
      hasConflicts: p.hasConflicts,
    })
    const stack = stacks.get(key) ?? { parentPrNumber: null, childPrNumbers: [], depth: 0, hasCycle: false }
    return {
      id: `${p.repoFullName}#${p.number}`,
      panelId: pullRequestPanelId({ owner: p.owner, repo: p.repo, number: p.number }),
      owner: p.owner,
      repo: p.repo,
      repoFullName: p.repoFullName,
      number: p.number,
      url: p.url,
      title: p.title,
      author: p.author,
      isAgentPr,
      headRef: p.headRef,
      baseRef: p.baseRef,
      state: p.state,
      bucket,
      checks: p.checks,
      failingChecks: p.failingChecks,
      reviewState: p.reviewState,
      requestedReviewers: p.requestedReviewers,
      approvedBy: p.approvedBy,
      mergeable: p.mergeable,
      hasConflicts: p.hasConflicts,
      additions: p.additions,
      deletions: p.deletions,
      changedFiles: p.changedFiles,
      comments: p.comments,
      createdAt: p.createdAt,
      updatedAt: p.updatedAt,
      mergedAt: p.mergedAt,
      compassLinks,
      initiativeGroup: resolveInitiativeGroup(compassLinks),
      stack,
    }
  })

  const sorted = sortWorkspacePrs(items)
  const counts = computeWorkspacePrCounts(sorted)

  const status: WorkspacePrSnapshot["status"] = anyRateLimited
    ? "rate_limited"
    : firstError && sorted.length === 0
      ? "error"
      : "ok"

  return {
    status,
    repos,
    items: sorted,
    counts,
    isStale: anyStale,
    lastSyncedAt: oldestSyncMs ? new Date(oldestSyncMs).toISOString() : null,
    rateLimitResetAt: latestResetMs ? new Date(latestResetMs).toISOString() : null,
    errorMessage: firstError,
    viewerGithubLogin,
  }
}
