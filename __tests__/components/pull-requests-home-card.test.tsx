// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { PullRequestsHomeCard } from "@/components/github/pull-requests-home-card"
import {
  UNLINKED_INITIATIVE_GROUP,
  type WorkspacePrItem,
  type WorkspacePrSnapshot,
} from "@/lib/github/workspace-pr-types"

const openPanelMock = vi.fn()
let mockPanelContext: { openPanel: typeof openPanelMock } | null = null

vi.mock("@/components/panels/panel-context", () => ({
  useOptionalPanelContext: () => mockPanelContext,
}))

vi.mock("@/components/panels/pull-request-panel", () => ({
  PullRequestPanel: ({ id, initialLinks }: { id: string; initialLinks?: Array<{ displayId: string | null; title: string }> }) => (
    <div data-testid="mock-rm23-panel">
      <span>RM-23 Panel: {id}</span>
      {initialLinks?.map((l) => (
        <span key={l.title}>{l.displayId ?? l.title}</span>
      ))}
    </div>
  ),
}))

afterEach(() => {
  cleanup()
  mockPanelContext = null
  openPanelMock.mockReset()
})

const NOW = "2026-12-09T18:00:00.000Z"

function makeItem(number: number, over: Partial<WorkspacePrItem> = {}): WorkspacePrItem {
  return {
    id: `rbcodelabs/compass#${number}`,
    panelId: `rbcodelabs/compass/${number}`,
    owner: "rbcodelabs",
    repo: "compass",
    repoFullName: "rbcodelabs/compass",
    number,
    url: `https://github.com/rbcodelabs/compass/pull/${number}`,
    title: `PR title #${number}`,
    author: "richard",
    isAgentPr: false,
    headRef: `feat/pr-${number}`,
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
    additions: 42,
    deletions: 7,
    changedFiles: 3,
    comments: 2,
    createdAt: NOW,
    updatedAt: NOW,
    mergedAt: null,
    compassLinks: [],
    initiativeGroup: UNLINKED_INITIATIVE_GROUP,
    stack: { parentPrNumber: null, childPrNumbers: [], depth: 0, hasCycle: false },
    ...over,
  }
}

const sampleSnapshot: WorkspacePrSnapshot = {
  status: "ok",
  repos: ["rbcodelabs/compass"],
  items: [
    makeItem(756, {
      title: "Phase 2 scoped export <script>alert(1)</script>",
      bucket: "NEEDS_REVIEW",
      isAgentPr: true,
      stack: { parentPrNumber: 704, childPrNumbers: [], depth: 1, hasCycle: false },
      compassLinks: [
        {
          type: "AGENT_THREAD",
          id: "thread-1",
          displayId: null,
          title: "PR Dashboard thread",
          href: "/rbcodelabs/compass/conversations?c=thread-1",
          source: "thread_pr_url",
        },
        {
          type: "TASK",
          id: "task-249",
          displayId: "TASK-249",
          title: "Shared Workspace PR Index",
          href: "/rbcodelabs/compass/tasks/task-249",
          source: "display_id",
        },
      ],
    }),
    makeItem(755, {
      title: "Ready to ship widget",
      bucket: "READY_TO_MERGE",
      reviewState: "APPROVED",
    }),
    makeItem(754, {
      title: "Failing CI check PR",
      bucket: "CI_BLOCKED",
      checks: "failing",
      failingChecks: ["typecheck"],
    }),
    makeItem(750, {
      title: "Recently merged PR",
      bucket: "MERGED",
      state: "merged",
      mergedAt: NOW,
    }),
  ],
  counts: {
    needsReview: 1,
    readyToMerge: 1,
    ciBlocked: 1,
    draft: 0,
    merged7d: 1,
    totalOpen: 3,
  },
  isStale: false,
  lastSyncedAt: NOW,
  rateLimitResetAt: null,
  errorMessage: null,
  viewerGithubLogin: "richard",
}

describe("PullRequestsHomeCard (SOL-186 / TASK-250)", () => {
  it("filters via clickable summary counters, scope tabs, and toggles Comfortable/Compact density", () => {
    render(
      <PullRequestsHomeCard
        orgSlug="rbcodelabs"
        workspaceSlug="compass"
        initialSnapshot={sampleSnapshot}
      />,
    )

    // Default tab "All" shows the 3 open PRs (excludes merged 7d until Merged tab/counter is clicked)
    expect(screen.getByTestId("pr-row-756")).toBeTruthy()
    expect(screen.getByTestId("pr-row-755")).toBeTruthy()
    expect(screen.getByTestId("pr-row-754")).toBeTruthy()
    expect(screen.queryByTestId("pr-row-750")).toBeNull()

    // Untrusted HTML/script in PR title is escaped as plain text, never injected as an element
    expect(screen.getByText(/Phase 2 scoped export <script>alert\(1\)<\/script>/)).toBeTruthy()
    expect(document.querySelector("script")).toBeNull()

    // Stacked indicator + quick jump links render
    expect(screen.getByText("Stacked on #704")).toBeTruthy()
    expect(screen.getByRole("link", { name: "Open Agent Thread for PR #756" }).getAttribute("href")).toBe(
      "/rbcodelabs/compass/conversations?c=thread-1",
    )
    expect(screen.getByRole("link", { name: "Open TASK-249 for PR #756" }).getAttribute("href")).toBe(
      "/rbcodelabs/compass/tasks/task-249",
    )

    // Click CI Blocked counter -> filters to #754 only; click again -> clears filter
    const ciCounter = screen.getByTestId("pr-counter-ci_blocked")
    fireEvent.click(ciCounter)
    expect(ciCounter.getAttribute("aria-pressed")).toBe("true")
    expect(screen.getByTestId("pr-row-754")).toBeTruthy()
    expect(screen.queryByTestId("pr-row-756")).toBeNull()

    fireEvent.click(ciCounter)
    expect(ciCounter.getAttribute("aria-pressed")).toBe("false")
    expect(screen.getByTestId("pr-row-756")).toBeTruthy()

    // Switch to Agent PRs tab -> only #756
    fireEvent.click(screen.getByTestId("pr-tab-agent_prs"))
    expect(screen.getByTestId("pr-row-756")).toBeTruthy()
    expect(screen.queryByTestId("pr-row-755")).toBeNull()

    // Switch to Merged tab -> only #750
    fireEvent.click(screen.getByTestId("pr-tab-merged"))
    expect(screen.getByTestId("pr-row-750")).toBeTruthy()
    expect(screen.queryByTestId("pr-row-756")).toBeNull()

    // Toggle Comfortable / Compact density
    const list = screen.getByTestId("pr-list")
    expect(list.getAttribute("data-density")).toBe("comfortable")
    fireEvent.click(screen.getByRole("button", { name: "Compact" }))
    expect(list.getAttribute("data-density")).toBe("compact")
    fireEvent.click(screen.getByRole("button", { name: "Comfortable" }))
    expect(list.getAttribute("data-density")).toBe("comfortable")
  })

  it("opens the shipped RM-23 panel via PanelContext when inside workspace layout", () => {
    mockPanelContext = { openPanel: openPanelMock }
    render(
      <PullRequestsHomeCard
        orgSlug="rbcodelabs"
        workspaceSlug="compass"
        initialSnapshot={sampleSnapshot}
      />,
    )

    fireEvent.click(screen.getByText(/Ready to ship widget/))
    expect(openPanelMock).toHaveBeenCalledWith("pullRequest", "rbcodelabs/compass/755")
  })

  it("opens the in-place Sheet Review Tray with PullRequestPanel when rendered outside PanelProvider", () => {
    mockPanelContext = null
    render(
      <PullRequestsHomeCard
        orgSlug="rbcodelabs"
        workspaceSlug="compass"
        initialSnapshot={sampleSnapshot}
      />,
    )

    fireEvent.click(screen.getByText(/Phase 2 scoped export/))
    expect(screen.getByTestId("mock-rm23-panel").textContent).toContain("RM-23 Panel: rbcodelabs/compass/756")
    expect(screen.getByTestId("mock-rm23-panel").textContent).toContain("TASK-249")
  })

  it("renders stale/rate-limited warning banner while still surfacing cached PRs", () => {
    render(
      <PullRequestsHomeCard
        orgSlug="rbcodelabs"
        workspaceSlug="compass"
        initialSnapshot={{
          ...sampleSnapshot,
          status: "rate_limited",
          isStale: true,
          rateLimitResetAt: "2026-12-09T18:05:00.000Z",
        }}
      />,
    )

    expect(screen.getByTestId("pr-stale-badge")).toBeTruthy()
    expect(screen.getByTestId("pr-stale-banner")).toBeTruthy()
    expect(screen.getByTestId("pr-row-756")).toBeTruthy()
  })

  it("renders clean unconnected-GitHub and empty states", () => {
    const { rerender } = render(
      <PullRequestsHomeCard
        orgSlug="rbcodelabs"
        workspaceSlug="compass"
        initialSnapshot={{
          status: "unconnected",
          repos: [],
          items: [],
          counts: { needsReview: 0, readyToMerge: 0, ciBlocked: 0, draft: 0, merged7d: 0, totalOpen: 0 },
          isStale: false,
          lastSyncedAt: null,
          rateLimitResetAt: null,
          errorMessage: null,
          viewerGithubLogin: null,
        }}
      />,
    )

    expect(screen.getByTestId("pr-unconnected-state")).toBeTruthy()
    expect(screen.getByRole("link", { name: /Workspace Settings/i }).getAttribute("href")).toBe(
      "/rbcodelabs/compass/settings",
    )

    rerender(
      <PullRequestsHomeCard
        orgSlug="rbcodelabs"
        workspaceSlug="compass"
        initialSnapshot={{
          status: "ok",
          repos: ["rbcodelabs/compass"],
          items: [],
          counts: { needsReview: 0, readyToMerge: 0, ciBlocked: 0, draft: 0, merged7d: 0, totalOpen: 0 },
          isStale: false,
          lastSyncedAt: NOW,
          rateLimitResetAt: null,
          errorMessage: null,
          viewerGithubLogin: null,
        }}
      />,
    )

    expect(screen.getByTestId("pr-empty-state")).toBeTruthy()
  })
})
