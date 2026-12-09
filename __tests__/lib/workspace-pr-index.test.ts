import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  ACTIVE_TTL_MS,
  MANUAL_REFRESH_DEBOUNCE_MS,
  buildPrIndexCacheKey,
  getWorkspacePullRequestIndex,
  resetWorkspacePrIndexCache,
  resolveAuthScopeKey,
  resolveCompassLinksForPulls,
  summarizeReviews,
  type RepoTokenMinter,
  type WorkspacePrIndexPrisma,
} from "@/lib/github/workspace-pr-index"
import {
  UNLINKED_INITIATIVE_GROUP,
  classifyPrBucket,
  extractCompassDisplayIds,
  filterWorkspacePrs,
  resolvePrStacks,
  type WorkspacePrItem,
} from "@/lib/github/workspace-pr-types"

const WS_A = "11111111-1111-4111-8111-111111111111"
const WS_B = "22222222-2222-4222-8222-222222222222"
const NOW = Date.UTC(2026, 11, 9, 18, 0, 0)

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  })
}

function makeFakePrisma(repos: string[] = ["rbcodelabs/compass"]): WorkspacePrIndexPrisma {
  return {
    workspace: {
      findUnique: vi.fn(async () => ({ agentGithubRepos: repos.length ? JSON.stringify(repos) : null })),
    } as never,
    agentConversation: { findMany: vi.fn(async () => []) } as never,
    externalLink: { findMany: vi.fn(async () => []) } as never,
    task: { findMany: vi.fn(async () => []) } as never,
    roadmapItem: { findMany: vi.fn(async () => []) } as never,
    solution: { findMany: vi.fn(async () => []) } as never,
    opportunity: { findMany: vi.fn(async () => []) } as never,
    feedbackItem: { findMany: vi.fn(async () => []) } as never,
  }
}

const mockMinter: RepoTokenMinter = vi.fn(async () => ({
  token: "ghs_test_token_never_logged",
  expiresAt: NOW + 600_000,
}))

function sampleGhPull(overrides: Record<string, unknown> = {}) {
  return {
    number: 756,
    html_url: "https://github.com/rbcodelabs/compass/pull/756",
    title: "feat: Phase 2 scoped export (TASK-249)",
    state: "open",
    draft: false,
    merged_at: null,
    created_at: new Date(NOW - 3_600_000).toISOString(),
    updated_at: new Date(NOW - 60_000).toISOString(),
    body: "Implements TASK-249 for SOL-186.",
    user: { login: "compass-agent", type: "User" },
    requested_reviewers: [{ login: "richard" }],
    head: { ref: "agent/pr-dashboard", sha: "a".repeat(40) },
    base: { ref: "main" },
    additions: 120,
    deletions: 14,
    changed_files: 5,
    comments: 2,
    review_comments: 1,
    mergeable: true,
    ...overrides,
  }
}

beforeEach(() => {
  resetWorkspacePrIndexCache()
  vi.clearAllMocks()
})

describe("deterministic PR state machine (classifyPrBucket)", () => {
  it("classifies MERGED, DRAFT, CI_BLOCKED, READY_TO_MERGE, and NEEDS_REVIEW deterministically", () => {
    expect(classifyPrBucket({ state: "merged", checks: "failing", reviewState: "CHANGES_REQUESTED" })).toBe("MERGED")
    expect(classifyPrBucket({ state: "open", mergedAt: "2026-12-08T00:00:00Z", checks: "passing", reviewState: "NONE" })).toBe("MERGED")
    expect(classifyPrBucket({ state: "draft", draft: true, checks: "failing", reviewState: "NONE" })).toBe("DRAFT")

    // CI_BLOCKED: failing checks, conflicts, or changes requested
    expect(classifyPrBucket({ state: "open", checks: "failing", reviewState: "APPROVED" })).toBe("CI_BLOCKED")
    expect(classifyPrBucket({ state: "open", checks: "passing", reviewState: "APPROVED", mergeable: false })).toBe("CI_BLOCKED")
    expect(classifyPrBucket({ state: "open", checks: "passing", reviewState: "APPROVED", hasConflicts: true })).toBe("CI_BLOCKED")
    expect(classifyPrBucket({ state: "open", checks: "passing", reviewState: "CHANGES_REQUESTED" })).toBe("CI_BLOCKED")

    // READY_TO_MERGE: approved + passing/none checks + no conflicts
    expect(classifyPrBucket({ state: "open", checks: "passing", reviewState: "APPROVED", mergeable: true })).toBe("READY_TO_MERGE")
    expect(classifyPrBucket({ state: "open", checks: "none", reviewState: "APPROVED" })).toBe("READY_TO_MERGE")

    // NEEDS_REVIEW: pending checks even if approved, or awaiting review
    expect(classifyPrBucket({ state: "open", checks: "pending", reviewState: "APPROVED" })).toBe("NEEDS_REVIEW")
    expect(classifyPrBucket({ state: "open", checks: "unknown", reviewState: "APPROVED" })).toBe("NEEDS_REVIEW")
    expect(classifyPrBucket({ state: "open", checks: "passing", reviewState: "NONE" })).toBe("NEEDS_REVIEW")
    expect(classifyPrBucket({ state: "open", checks: "passing", reviewState: "COMMENTED" })).toBe("NEEDS_REVIEW")
  })

  it("folds GitHub reviews using each reviewer's latest decisive state", () => {
    expect(
      summarizeReviews([
        { user: { login: "alice" }, state: "CHANGES_REQUESTED" },
        { user: { login: "alice" }, state: "APPROVED" },
      ]),
    ).toEqual({ reviewState: "APPROVED", approvedBy: ["alice"] })

    expect(
      summarizeReviews([
        { user: { login: "alice" }, state: "APPROVED" },
        { user: { login: "bob" }, state: "CHANGES_REQUESTED" },
      ]),
    ).toEqual({ reviewState: "CHANGES_REQUESTED", approvedBy: ["alice"] })

    expect(
      summarizeReviews([
        { user: { login: "alice" }, state: "APPROVED" },
        { user: { login: "alice" }, state: "DISMISSED" },
      ]),
    ).toEqual({ reviewState: "NONE", approvedBy: [] })
  })
})

describe("stacked-PR chain resolver (resolvePrStacks)", () => {
  it("resolves multi-level stacks inside the same repo and isolates across repos", () => {
    const stacks = resolvePrStacks([
      { repoFullName: "rbcodelabs/compass", number: 704, headRef: "feat/base", baseRef: "main", state: "open" },
      { repoFullName: "rbcodelabs/compass", number: 756, headRef: "feat/mid", baseRef: "feat/base", state: "open" },
      { repoFullName: "rbcodelabs/compass", number: 760, headRef: "feat/top", baseRef: "feat/mid", state: "open" },
      // Different repo with matching branch name must never cross-link
      { repoFullName: "rbcodelabs/geode", number: 12, headRef: "feat/other", baseRef: "feat/base", state: "open" },
    ])

    expect(stacks.get("rbcodelabs/compass#704")).toEqual({ parentPrNumber: null, childPrNumbers: [756], depth: 0, hasCycle: false })
    expect(stacks.get("rbcodelabs/compass#756")).toEqual({ parentPrNumber: 704, childPrNumbers: [760], depth: 1, hasCycle: false })
    expect(stacks.get("rbcodelabs/compass#760")).toEqual({ parentPrNumber: 756, childPrNumbers: [], depth: 2, hasCycle: false })
    expect(stacks.get("rbcodelabs/geode#12")).toEqual({ parentPrNumber: null, childPrNumbers: [], depth: 0, hasCycle: false })
  })

  it("handles branch cycles safely without infinite recursion", () => {
    const stacks = resolvePrStacks([
      { repoFullName: "rbcodelabs/compass", number: 10, headRef: "branch-a", baseRef: "branch-b", state: "open" },
      { repoFullName: "rbcodelabs/compass", number: 11, headRef: "branch-b", baseRef: "branch-a", state: "open" },
    ])

    expect(stacks.get("rbcodelabs/compass#10")).toEqual({ parentPrNumber: null, childPrNumbers: [], depth: 0, hasCycle: true })
    expect(stacks.get("rbcodelabs/compass#11")).toEqual({ parentPrNumber: null, childPrNumbers: [], depth: 0, hasCycle: true })
  })
})

describe("Compass Loop auto-linker & cross-tenant rejection", () => {
  it("extracts supported display IDs without duplicates", () => {
    const ids = extractCompassDisplayIds([
      "feat: TASK-249 + SOL-186 (TASK-249)",
      "Refs RM-23, OPP-102, FB-19, UNKNOWN-5",
    ])
    expect(ids.map((d) => `${d.prefix}-${d.number}`)).toEqual(["TASK-249", "SOL-186", "RM-23", "OPP-102", "FB-19"])
  })

  it("resolves AgentConversation.prUrl -> ExternalLink -> workspace-verified display IDs -> transitive Loop chain and rejects foreign IDs", async () => {
    const prisma = makeFakePrisma()
    const taskId = "00000000-0000-4000-8000-000000000249"
    const solId = "00000000-0000-4000-8000-000000000186"
    const oppId = "00000000-0000-4000-8000-000000000102"
    const convId = "00000000-0000-4000-8000-000000000901"

    vi.mocked(prisma.agentConversation!.findMany).mockResolvedValueOnce([
      { id: convId, title: "Build PR Dashboard", prUrl: "https://github.com/rbcodelabs/compass/pull/756", targetType: null, targetId: null },
    ] as never)

    vi.mocked(prisma.externalLink!.findMany).mockResolvedValueOnce([
      { externalKey: "rbcodelabs/compass#756", subjectType: "TASK", subjectId: taskId },
    ] as never)

    // Only WS_A's TASK-249 exists in this workspace; TASK-999 belongs to another workspace so the workspace-scoped query omits it
    vi.mocked(prisma.task!.findMany).mockResolvedValueOnce([
      { id: taskId, title: "Shared Workspace PR Index", seqPrefix: "TASK", seqNumber: 249 },
    ] as never)

    const readTaskReferenceLinks = vi.fn(async () => [
      { fromId: taskId, toType: "SOLUTION", toId: solId },
    ])

    vi.mocked(prisma.solution!.findMany).mockResolvedValueOnce([
      { id: solId, title: "Composable Home PR Widget", seqPrefix: "SOL", seqNumber: 186, opportunityId: oppId },
    ] as never)

    vi.mocked(prisma.opportunity!.findMany).mockResolvedValueOnce([
      { id: oppId, title: "Track PR review progress", seqPrefix: "OPP", seqNumber: 102 },
    ] as never)

    const { linksByPrKey, hasThreadByPrKey } = await resolveCompassLinksForPulls({
      prisma,
      workspaceId: WS_A,
      orgSlug: "rbcodelabs-homelab",
      workspaceSlug: "compass",
      readTaskReferenceLinks,
      pulls: [
        {
          key: "rbcodelabs/compass#756",
          owner: "rbcodelabs",
          repo: "compass",
          number: 756,
          title: "feat: PR index (TASK-249, TASK-999)",
          body: "Mentions foreign TASK-999",
          headRef: "agent/pr-dashboard",
        },
        {
          key: "rbcodelabs/compass#800",
          owner: "rbcodelabs",
          repo: "compass",
          number: 800,
          title: "chore: bump deps",
          body: null,
          headRef: "dependabot/npm",
        },
      ],
    })

    // Verify every Prisma query and link reader enforced workspaceId: WS_A
    expect(prisma.agentConversation!.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ workspaceId: WS_A }) }))
    expect(prisma.externalLink!.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ workspaceId: WS_A }) }))
    expect(prisma.task!.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ workspaceId: WS_A }) }))
    expect(readTaskReferenceLinks).toHaveBeenCalledWith(WS_A, [taskId])

    expect(hasThreadByPrKey.has("rbcodelabs/compass#756")).toBe(true)
    const linked = linksByPrKey.get("rbcodelabs/compass#756")!
    expect(linked.map((l) => `${l.type}:${l.displayId ?? l.id}`)).toEqual([
      `AGENT_THREAD:${convId}`,
      "TASK:TASK-249",
      "SOLUTION:SOL-186",
      "OPPORTUNITY:OPP-102",
    ])
    // Foreign TASK-999 must not appear
    expect(linked.some((l) => l.displayId === "TASK-999")).toBe(false)
    // Unlinked PR gets zero links
    expect(linksByPrKey.get("rbcodelabs/compass#800")).toEqual([])
  })
})

describe("cache partitioning, SWR coalescing, ETag 304, debounce, and 403/429 backoff", () => {
  it("enforces strict personal-connector cache partitioning per viewerUserId and rejects missing viewerUserId", () => {
    expect(resolveAuthScopeKey({ tokenKind: "app" })).toBe("app")
    expect(resolveAuthScopeKey({ tokenKind: "personal", viewerUserId: "user-1" })).toBe("user:user-1")
    expect(() => resolveAuthScopeKey({ tokenKind: "personal", viewerUserId: "" })).toThrow()

    const keyUser1 = buildPrIndexCacheKey({ workspaceId: WS_A, repoFullName: "rbcodelabs/compass", authScopeKey: "user:user-1" })
    const keyUser2 = buildPrIndexCacheKey({ workspaceId: WS_A, repoFullName: "rbcodelabs/compass", authScopeKey: "user:user-2" })
    const keyWsB = buildPrIndexCacheKey({ workspaceId: WS_B, repoFullName: "rbcodelabs/compass", authScopeKey: "user:user-1" })
    expect(keyUser1).not.toBe(keyUser2)
    expect(keyUser1).not.toBe(keyWsB)
  })

  it("never shares personal-connector cache entries between two different users in the same workspace", async () => {
    const prisma = makeFakePrisma()
    let openCalls = 0
    const fetcher = vi.fn(async (url: string | URL | Request) => {
      const s = String(url)
      if (s.includes("/pulls?state=open")) {
        openCalls++
        return jsonResponse([sampleGhPull({ number: openCalls === 1 ? 101 : 202 })])
      }
      if (s.includes("/pulls?state=closed")) return jsonResponse([])
      if (s.includes("/check-runs")) return jsonResponse({ check_runs: [] })
      if (s.includes("/status")) return jsonResponse({ statuses: [] })
      if (s.includes("/reviews")) return jsonResponse([])
      return jsonResponse({})
    })

    const snap1 = await getWorkspacePullRequestIndex({
      prisma,
      workspaceId: WS_A,
      orgSlug: "rbcodelabs",
      workspaceSlug: "compass",
      viewerUserId: "user-alice",
      tokenKind: "personal",
      now: NOW,
      fetcher: fetcher as typeof fetch,
      tokenMinter: mockMinter,
    })
    const snap2 = await getWorkspacePullRequestIndex({
      prisma,
      workspaceId: WS_A,
      orgSlug: "rbcodelabs",
      workspaceSlug: "compass",
      viewerUserId: "user-bob",
      tokenKind: "personal",
      now: NOW + 1_000,
      fetcher: fetcher as typeof fetch,
      tokenMinter: mockMinter,
    })

    expect(openCalls).toBe(2)
    expect(snap1.items[0]?.number).toBe(101)
    expect(snap2.items[0]?.number).toBe(202)
  })

  it("coalesces concurrent single-flight fetches, serves SWR cache within 30s, uses ETag 304 after TTL, and debounces manual refresh", async () => {
    const prisma = makeFakePrisma()
    let openCalls = 0
    const seenIfNoneMatch: Array<string | null> = []

    const fetcher = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const s = String(url)
      if (s.includes("/pulls?state=open")) {
        openCalls++
        const headers = init?.headers as Record<string, string> | undefined
        seenIfNoneMatch.push(headers?.["If-None-Match"] ?? null)
        if (headers?.["If-None-Match"] === '"etag-v1"') {
          return new Response(null, { status: 304, headers: { etag: '"etag-v1"' } })
        }
        return jsonResponse([sampleGhPull()], 200, { etag: '"etag-v1"' })
      }
      if (s.includes("/pulls?state=closed")) return jsonResponse([])
      if (s.includes("/check-runs")) return jsonResponse({ check_runs: [{ name: "ci", status: "completed", conclusion: "success" }] })
      if (s.includes("/status")) return jsonResponse({ statuses: [] })
      if (s.includes("/reviews")) return jsonResponse([{ user: { login: "richard" }, state: "APPROVED" }])
      return jsonResponse({})
    })

    // 1. Two concurrent callers coalesce into 1 upstream fetch
    const [a, b] = await Promise.all([
      getWorkspacePullRequestIndex({ prisma, workspaceId: WS_A, orgSlug: "o", workspaceSlug: "w", viewerUserId: "u1", now: NOW, fetcher: fetcher as typeof fetch, tokenMinter: mockMinter }),
      getWorkspacePullRequestIndex({ prisma, workspaceId: WS_A, orgSlug: "o", workspaceSlug: "w", viewerUserId: "u1", now: NOW, fetcher: fetcher as typeof fetch, tokenMinter: mockMinter }),
    ])
    expect(openCalls).toBe(1)
    expect(a.items[0]?.bucket).toBe("READY_TO_MERGE")
    expect(a.items[0]?.initiativeGroup).toBe(UNLINKED_INITIATIVE_GROUP)
    expect(b.items[0]?.number).toBe(756)

    // 2. Within 30s TTL -> zero upstream calls
    await getWorkspacePullRequestIndex({ prisma, workspaceId: WS_A, orgSlug: "o", workspaceSlug: "w", viewerUserId: "u1", now: NOW + ACTIVE_TTL_MS - 1_000, fetcher: fetcher as typeof fetch, tokenMinter: mockMinter })
    expect(openCalls).toBe(1)

    // 3. After TTL -> sends If-None-Match and handles 304 Not Modified
    const afterTtl = await getWorkspacePullRequestIndex({ prisma, workspaceId: WS_A, orgSlug: "o", workspaceSlug: "w", viewerUserId: "u1", now: NOW + ACTIVE_TTL_MS + 1_000, fetcher: fetcher as typeof fetch, tokenMinter: mockMinter })
    expect(openCalls).toBe(2)
    expect(seenIfNoneMatch[1]).toBe('"etag-v1"')
    expect(afterTtl.isStale).toBe(false)
    expect(afterTtl.items).toHaveLength(1)

    // 4. Manual refresh runs once, then second manual refresh within 10s is debounced
    await getWorkspacePullRequestIndex({ prisma, workspaceId: WS_A, orgSlug: "o", workspaceSlug: "w", viewerUserId: "u1", forceRefresh: true, now: NOW + ACTIVE_TTL_MS + 2_000, fetcher: fetcher as typeof fetch, tokenMinter: mockMinter })
    expect(openCalls).toBe(3)
    await getWorkspacePullRequestIndex({ prisma, workspaceId: WS_A, orgSlug: "o", workspaceSlug: "w", viewerUserId: "u1", forceRefresh: true, now: NOW + ACTIVE_TTL_MS + 2_000 + MANUAL_REFRESH_DEBOUNCE_MS - 500, fetcher: fetcher as typeof fetch, tokenMinter: mockMinter })
    expect(openCalls).toBe(3)
  })

  it("handles 429/403 rate limits with exponential backoff and serves last cached snapshot marked stale", async () => {
    const prisma = makeFakePrisma()
    let mode: "ok" | "rate_limited" = "ok"
    let openCalls = 0

    const fetcher = vi.fn(async (url: string | URL | Request) => {
      const s = String(url)
      if (s.includes("/pulls?state=open")) {
        openCalls++
        if (mode === "rate_limited") {
          return new Response(JSON.stringify({ message: "API rate limit exceeded" }), {
            status: 429,
            headers: { "retry-after": "60" },
          })
        }
        return jsonResponse([sampleGhPull()])
      }
      if (s.includes("/pulls?state=closed")) return jsonResponse([])
      if (s.includes("/check-runs")) return jsonResponse({ check_runs: [] })
      if (s.includes("/status")) return jsonResponse({ statuses: [] })
      if (s.includes("/reviews")) return jsonResponse([])
      return jsonResponse({})
    })

    // Seed cache
    const initial = await getWorkspacePullRequestIndex({ prisma, workspaceId: WS_A, orgSlug: "o", workspaceSlug: "w", viewerUserId: "u1", now: NOW, fetcher: fetcher as typeof fetch, tokenMinter: mockMinter })
    expect(initial.status).toBe("ok")
    expect(initial.isStale).toBe(false)

    // Hit 429 after TTL -> returns cached PRs marked stale with rateLimitResetAt
    mode = "rate_limited"
    const stale = await getWorkspacePullRequestIndex({ prisma, workspaceId: WS_A, orgSlug: "o", workspaceSlug: "w", viewerUserId: "u1", now: NOW + ACTIVE_TTL_MS + 1_000, fetcher: fetcher as typeof fetch, tokenMinter: mockMinter })
    expect(openCalls).toBe(2)
    expect(stale.status).toBe("rate_limited")
    expect(stale.isStale).toBe(true)
    expect(stale.items).toHaveLength(1)
    expect(stale.lastSyncedAt).toBe(new Date(NOW).toISOString())
    expect(stale.rateLimitResetAt).toBe(new Date(NOW + ACTIVE_TTL_MS + 1_000 + 60_000).toISOString())

    // During active backoff window -> zero upstream requests
    const duringBackoff = await getWorkspacePullRequestIndex({ prisma, workspaceId: WS_A, orgSlug: "o", workspaceSlug: "w", viewerUserId: "u1", forceRefresh: true, now: NOW + ACTIVE_TTL_MS + 10_000, fetcher: fetcher as typeof fetch, tokenMinter: mockMinter })
    expect(openCalls).toBe(2)
    expect(duringBackoff.isStale).toBe(true)
    expect(duringBackoff.status).toBe("rate_limited")
  })

  it("returns unconnected with zero upstream calls when workspace has no approved repos", async () => {
    const prisma = makeFakePrisma([])
    const fetcher = vi.fn()
    const snap = await getWorkspacePullRequestIndex({
      prisma,
      workspaceId: WS_A,
      orgSlug: "o",
      workspaceSlug: "w",
      viewerUserId: "u1",
      now: NOW,
      fetcher: fetcher as typeof fetch,
      tokenMinter: mockMinter,
    })
    expect(snap.status).toBe("unconnected")
    expect(snap.items).toEqual([])
    expect(fetcher).not.toHaveBeenCalled()
    expect(mockMinter).not.toHaveBeenCalled()
  })
})

describe("filterWorkspacePrs", () => {
  const mk = (number: number, over: Partial<WorkspacePrItem>): WorkspacePrItem => ({
    id: `rbcodelabs/compass#${number}`,
    panelId: `rbcodelabs/compass/${number}`,
    owner: "rbcodelabs",
    repo: "compass",
    repoFullName: "rbcodelabs/compass",
    number,
    url: `https://github.com/rbcodelabs/compass/pull/${number}`,
    title: `PR #${number}`,
    author: "dev",
    isAgentPr: false,
    headRef: `feat/${number}`,
    baseRef: "main",
    state: "open",
    bucket: "NEEDS_REVIEW",
    checks: "passing",
    failingChecks: [],
    reviewState: "NONE",
    requestedReviewers: [],
    approvedBy: [],
    mergeable: true,
    hasConflicts: false,
    additions: 10,
    deletions: 2,
    changedFiles: 1,
    comments: 0,
    createdAt: new Date(NOW).toISOString(),
    updatedAt: new Date(NOW).toISOString(),
    mergedAt: null,
    compassLinks: [],
    initiativeGroup: UNLINKED_INITIATIVE_GROUP,
    stack: { parentPrNumber: null, childPrNumbers: [], depth: 0, hasCycle: false },
    ...over,
  })

  it("filters cleanly across tabs and clickable bucket counters", () => {
    const items = [
      mk(1, { bucket: "NEEDS_REVIEW", isAgentPr: true, requestedReviewers: ["richard"] }),
      mk(2, { bucket: "READY_TO_MERGE", author: "richard" }),
      mk(3, { bucket: "CI_BLOCKED", isAgentPr: true }),
      mk(4, { bucket: "MERGED", state: "merged", mergedAt: new Date(NOW).toISOString() }),
    ]

    expect(filterWorkspacePrs(items, { tab: "all", bucketFilter: null }).map((p) => p.number)).toEqual([1, 2, 3])
    expect(filterWorkspacePrs(items, { tab: "all", bucketFilter: "CI_BLOCKED" }).map((p) => p.number)).toEqual([3])
    expect(filterWorkspacePrs(items, { tab: "agent_prs", bucketFilter: null }).map((p) => p.number)).toEqual([1, 3])
    expect(filterWorkspacePrs(items, { tab: "merged", bucketFilter: null }).map((p) => p.number)).toEqual([4])
    expect(filterWorkspacePrs(items, { tab: "waiting_on_me", bucketFilter: null, viewerGithubLogin: "richard" }).map((p) => p.number)).toEqual([1, 2, 3])
  })
})

const authMock = vi.fn<() => Promise<{ user?: { id?: string } } | null>>(async () => null)
const getWorkspaceMock = vi.fn<(o: string, w: string, u: string) => Promise<{ id: string } | null>>(async () => null)
const routePrisma = makeFakePrisma([])

vi.mock("@/auth", () => ({ auth: () => authMock() }))
vi.mock("@/lib/workspace", () => ({ getWorkspace: (o: string, w: string, u: string) => getWorkspaceMock(o, w, u) }))
vi.mock("@/lib/db", () => ({ default: () => routePrisma }))

describe("GET /api/github/pull-requests authZ boundary", () => {
  it("returns 401 when unauthenticated, 400 when params missing, 404 for non-members, and 200 private/no-store for members", async () => {
    const { GET } = await import("@/app/api/github/pull-requests/route")

    authMock.mockResolvedValueOnce(null)
    expect((await GET(new Request("http://localhost/api/github/pull-requests?orgSlug=o&workspaceSlug=w"))).status).toBe(401)

    authMock.mockResolvedValueOnce({ user: { id: "u1" } })
    expect((await GET(new Request("http://localhost/api/github/pull-requests"))).status).toBe(400)

    authMock.mockResolvedValueOnce({ user: { id: "u1" } })
    getWorkspaceMock.mockResolvedValueOnce(null)
    expect((await GET(new Request("http://localhost/api/github/pull-requests?orgSlug=o&workspaceSlug=w"))).status).toBe(404)

    authMock.mockResolvedValueOnce({ user: { id: "u1" } })
    getWorkspaceMock.mockResolvedValueOnce({ id: WS_A })
    const okRes = await GET(new Request("http://localhost/api/github/pull-requests?orgSlug=o&workspaceSlug=w"))
    expect(okRes.status).toBe(200)
    expect(okRes.headers.get("cache-control")).toBe("private, no-store")
    const body = (await okRes.json()) as { status: string }
    expect(body.status).toBe("unconnected")
  })
})
