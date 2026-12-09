/**
 * Client-safe types, deterministic PR triage state machine, stacked-PR resolver,
 * and filter helpers for the Shared Workspace PR Index (ADR b8e2a6fa / TASK-249).
 *
 * Pure module: no Prisma, no Node built-ins, no server imports.
 */
import type { PullRequestChecks, PullRequestState } from "@/lib/github-pull-request-summary"
import { parseDisplayId, type ParsedDisplayId, type WorkItemType } from "@/lib/work-item-ids"

export type WorkspacePrBucket = "DRAFT" | "NEEDS_REVIEW" | "CI_BLOCKED" | "READY_TO_MERGE" | "MERGED"

export type WorkspacePrReviewState = "APPROVED" | "CHANGES_REQUESTED" | "COMMENTED" | "PENDING" | "NONE"

export type WorkspacePrScopeTab = "all" | "waiting_on_me" | "agent_prs" | "merged"

export type WorkspacePrDensity = "comfortable" | "compact"

export type WorkspacePrLinkType = "AGENT_THREAD" | "TASK" | "ROADMAP_ITEM" | "SOLUTION" | "OPPORTUNITY" | "FEEDBACK_ITEM"

export type WorkspacePrLinkSource = "thread_pr_url" | "external_link" | "entity_link" | "display_id" | "loop_chain"

export interface WorkspacePrCompassLink {
  type: WorkspacePrLinkType
  id: string
  displayId: string | null
  title: string
  /** Workspace-scoped internal path (always starts with `/<org>/<workspace>/`). */
  href: string
  source: WorkspacePrLinkSource
}

export interface WorkspacePrStackInfo {
  parentPrNumber: number | null
  childPrNumbers: number[]
  depth: number
  hasCycle: boolean
}

export interface WorkspacePrItem {
  /** Canonical key: `owner/repo#number`. */
  id: string
  /** Panel id for RM-23 PullRequestPanel: `owner/repo/number`. */
  panelId: string
  owner: string
  repo: string
  repoFullName: string
  number: number
  url: string
  title: string
  author: string | null
  isAgentPr: boolean
  headRef: string
  baseRef: string
  state: PullRequestState
  bucket: WorkspacePrBucket
  checks: PullRequestChecks
  failingChecks: string[]
  reviewState: WorkspacePrReviewState
  requestedReviewers: string[]
  approvedBy: string[]
  mergeable: boolean | null
  hasConflicts: boolean
  additions: number
  deletions: number
  changedFiles: number
  comments: number
  createdAt: string
  updatedAt: string
  mergedAt: string | null
  compassLinks: WorkspacePrCompassLink[]
  initiativeGroup: string
  stack: WorkspacePrStackInfo
}

export interface WorkspacePrCounts {
  needsReview: number
  readyToMerge: number
  ciBlocked: number
  draft: number
  merged7d: number
  totalOpen: number
}

export type WorkspacePrSnapshotStatus = "ok" | "unconnected" | "not_configured" | "rate_limited" | "error"

export interface WorkspacePrSnapshot {
  status: WorkspacePrSnapshotStatus
  repos: string[]
  items: WorkspacePrItem[]
  counts: WorkspacePrCounts
  isStale: boolean
  lastSyncedAt: string | null
  rateLimitResetAt: string | null
  errorMessage: string | null
  viewerGithubLogin: string | null
}

export const UNLINKED_INITIATIVE_GROUP = "Unlinked / Maintenance"

export const EMPTY_PR_COUNTS: WorkspacePrCounts = {
  needsReview: 0,
  readyToMerge: 0,
  ciBlocked: 0,
  draft: 0,
  merged7d: 0,
  totalOpen: 0,
}

export interface ClassifyPrBucketInput {
  state: PullRequestState
  draft?: boolean
  merged?: boolean
  mergedAt?: string | null
  checks: PullRequestChecks
  reviewState: WorkspacePrReviewState
  mergeable?: boolean | null
  hasConflicts?: boolean
}

/**
 * Deterministic PR triage state machine:
 * - Merged PRs -> MERGED
 * - Draft PRs -> DRAFT
 * - Failing checks, merge conflicts, or CHANGES_REQUESTED -> CI_BLOCKED
 * - Approved with passing/no checks and no conflicts -> READY_TO_MERGE
 * - All other open PRs -> NEEDS_REVIEW
 */
export function classifyPrBucket(input: ClassifyPrBucketInput): WorkspacePrBucket {
  if (input.state === "merged" || input.merged === true || Boolean(input.mergedAt)) {
    return "MERGED"
  }
  if (input.state === "draft" || input.draft === true) {
    return "DRAFT"
  }
  if (
    input.checks === "failing" ||
    input.hasConflicts === true ||
    input.mergeable === false ||
    input.reviewState === "CHANGES_REQUESTED"
  ) {
    return "CI_BLOCKED"
  }
  if (
    input.reviewState === "APPROVED" &&
    (input.checks === "passing" || input.checks === "none")
  ) {
    return "READY_TO_MERGE"
  }
  return "NEEDS_REVIEW"
}

export function computeWorkspacePrCounts(items: readonly WorkspacePrItem[]): WorkspacePrCounts {
  const counts: WorkspacePrCounts = { ...EMPTY_PR_COUNTS }
  for (const item of items) {
    switch (item.bucket) {
      case "NEEDS_REVIEW":
        counts.needsReview++
        counts.totalOpen++
        break
      case "READY_TO_MERGE":
        counts.readyToMerge++
        counts.totalOpen++
        break
      case "CI_BLOCKED":
        counts.ciBlocked++
        counts.totalOpen++
        break
      case "DRAFT":
        counts.draft++
        counts.totalOpen++
        break
      case "MERGED":
        counts.merged7d++
        break
    }
  }
  return counts
}

/**
 * Cycle-safe stacked-PR chain resolver.
 * Links a PR whose `baseRef` matches another PR's `headRef` inside the same repository.
 * Open PRs take priority when mapping `headRef -> number` so stale merged branch names do not hijack open stacks.
 */
export function resolvePrStacks<T extends { repoFullName: string; number: number; headRef: string; baseRef: string; state: PullRequestState }>(
  items: readonly T[],
): Map<string, WorkspacePrStackInfo> {
  const result = new Map<string, WorkspacePrStackInfo>()
  const byRepo = new Map<string, T[]>()

  for (const item of items) {
    const repoKey = item.repoFullName.toLowerCase()
    const list = byRepo.get(repoKey)
    if (list) list.push(item)
    else byRepo.set(repoKey, [item])
  }

  for (const [repoKey, repoItems] of byRepo.entries()) {
    const headToNumber = new Map<string, number>()
    // Pass 1: open/draft PRs win headRef ownership
    for (const pr of repoItems) {
      if (pr.state !== "merged" && pr.state !== "closed" && pr.headRef) {
        if (!headToNumber.has(pr.headRef)) headToNumber.set(pr.headRef, pr.number)
      }
    }
    // Pass 2: merged PRs fill remaining branch heads (e.g. an open PR stacked on a recently merged base)
    for (const pr of repoItems) {
      if (pr.headRef && !headToNumber.has(pr.headRef)) {
        headToNumber.set(pr.headRef, pr.number)
      }
    }

    const parentOf = new Map<number, number | null>()
    const childrenOf = new Map<number, number[]>()

    for (const pr of repoItems) {
      const candidate = pr.baseRef ? headToNumber.get(pr.baseRef) : undefined
      const parent = candidate !== undefined && candidate !== pr.number ? candidate : null
      parentOf.set(pr.number, parent)
      if (!childrenOf.has(pr.number)) childrenOf.set(pr.number, [])
    }

    for (const [num, parent] of parentOf.entries()) {
      if (parent !== null) {
        const list = childrenOf.get(parent)
        if (list) list.push(num)
      }
    }

    for (const pr of repoItems) {
      const visited = new Set<number>([pr.number])
      let cursor = parentOf.get(pr.number) ?? null
      let depth = 0
      let hasCycle = false

      while (cursor !== null) {
        if (visited.has(cursor)) {
          hasCycle = true
          break
        }
        visited.add(cursor)
        depth++
        cursor = parentOf.get(cursor) ?? null
      }

      const rawChildren = childrenOf.get(pr.number) ?? []
      const childPrNumbers = [...new Set(rawChildren)].sort((a, b) => a - b)

      result.set(`${repoKey}#${pr.number}`, {
        parentPrNumber: hasCycle ? null : (parentOf.get(pr.number) ?? null),
        childPrNumbers: hasCycle ? childPrNumbers.filter((n) => !visited.has(n)) : childPrNumbers,
        depth: hasCycle ? 0 : depth,
        hasCycle,
      })
    }
  }

  return result
}

const DISPLAY_ID_CANDIDATE = /\b(TASK|RM|SOL|OPP|FB)-(\d+)\b/gi
const SUPPORTED_LINK_WORK_ITEM_TYPES = new Set<WorkItemType>(["task", "roadmapItem", "solution", "opportunity", "feedback"])

/**
 * Extracts deduplicated Compass display IDs (`TASK-n`, `RM-n`, `SOL-n`, `OPP-n`, `FB-n`)
 * from untrusted PR text (title, body, branch name) in order of appearance.
 * Every returned ID MUST still be verified against the active workspace in the database.
 */
export function extractCompassDisplayIds(texts: ReadonlyArray<string | null | undefined>, limit = 20): ParsedDisplayId[] {
  const seen = new Set<string>()
  const parsed: ParsedDisplayId[] = []
  for (const text of texts) {
    if (!text) continue
    DISPLAY_ID_CANDIDATE.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = DISPLAY_ID_CANDIDATE.exec(text)) !== null) {
      const candidate = parseDisplayId(`${match[1]}-${match[2]}`)
      if (!candidate || !SUPPORTED_LINK_WORK_ITEM_TYPES.has(candidate.type)) continue
      const key = `${candidate.prefix}-${candidate.number}`
      if (seen.has(key)) continue
      seen.add(key)
      parsed.push(candidate)
      if (parsed.length >= limit) return parsed
    }
  }
  return parsed
}

const BUCKET_SORT_ORDER: Record<WorkspacePrBucket, number> = {
  CI_BLOCKED: 0,
  READY_TO_MERGE: 1,
  NEEDS_REVIEW: 2,
  DRAFT: 3,
  MERGED: 4,
}

export function sortWorkspacePrs(items: readonly WorkspacePrItem[]): WorkspacePrItem[] {
  return [...items].sort((a, b) => {
    const bucketDiff = BUCKET_SORT_ORDER[a.bucket] - BUCKET_SORT_ORDER[b.bucket]
    if (bucketDiff !== 0) return bucketDiff
    const timeA = Date.parse(a.mergedAt ?? a.updatedAt) || 0
    const timeB = Date.parse(b.mergedAt ?? b.updatedAt) || 0
    if (timeB !== timeA) return timeB - timeA
    return b.number - a.number
  })
}

export function isWaitingOnViewer(item: WorkspacePrItem, viewerGithubLogin: string | null): boolean {
  if (item.bucket === "MERGED" || item.bucket === "DRAFT") return false
  if (!viewerGithubLogin) {
    return item.bucket === "NEEDS_REVIEW" || item.bucket === "READY_TO_MERGE" || item.bucket === "CI_BLOCKED"
  }
  const viewer = viewerGithubLogin.toLowerCase()
  const isAuthor = item.author?.toLowerCase() === viewer
  const isRequested = item.requestedReviewers.some((login) => login.toLowerCase() === viewer)
  if (isRequested) return true
  if (isAuthor) return item.bucket === "READY_TO_MERGE" || item.bucket === "CI_BLOCKED"
  return item.bucket === "NEEDS_REVIEW" || item.isAgentPr
}

export function filterWorkspacePrs(
  items: readonly WorkspacePrItem[],
  opts: {
    tab: WorkspacePrScopeTab
    bucketFilter: WorkspacePrBucket | null
    viewerGithubLogin?: string | null
  },
): WorkspacePrItem[] {
  const { tab, bucketFilter, viewerGithubLogin = null } = opts
  return items.filter((item) => {
    if (bucketFilter && item.bucket !== bucketFilter) return false
    switch (tab) {
      case "all":
        return bucketFilter === "MERGED" ? item.bucket === "MERGED" : item.bucket !== "MERGED"
      case "waiting_on_me":
        return isWaitingOnViewer(item, viewerGithubLogin)
      case "agent_prs":
        return item.isAgentPr
      case "merged":
        return item.bucket === "MERGED"
    }
  })
}

export function countByScopeTab(
  items: readonly WorkspacePrItem[],
  viewerGithubLogin: string | null = null,
): Record<WorkspacePrScopeTab, number> {
  return {
    all: items.filter((i) => i.bucket !== "MERGED").length,
    waiting_on_me: items.filter((i) => isWaitingOnViewer(i, viewerGithubLogin)).length,
    agent_prs: items.filter((i) => i.isAgentPr).length,
    merged: items.filter((i) => i.bucket === "MERGED").length,
  }
}

export function formatRelativeTime(iso: string | null | undefined, nowMs: number = Date.now()): string {
  if (!iso) return ""
  const parsed = Date.parse(iso)
  if (Number.isNaN(parsed)) return ""
  const diffSec = Math.max(0, Math.floor((nowMs - parsed) / 1000))
  if (diffSec < 15) return "just now"
  if (diffSec < 60) return `${diffSec}s ago`
  const diffMin = Math.floor(diffSec / 60)
  if (diffMin < 60) return `${diffMin}m ago`
  const diffHr = Math.floor(diffMin / 60)
  if (diffHr < 24) return `${diffHr}h ago`
  const diffDays = Math.floor(diffHr / 24)
  return `${diffDays}d ago`
}
