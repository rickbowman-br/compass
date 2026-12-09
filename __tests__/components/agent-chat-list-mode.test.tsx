// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react"
import "@testing-library/jest-dom/vitest"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("next/navigation", () => ({ useRouter: () => ({ replace: vi.fn(), refresh: vi.fn(), push: vi.fn() }) }))

import { AgentChat } from "@/components/agent/agent-chat"
import type { AgentListConversation } from "@/lib/agent-board"
import { AGENT_LIST_MODE_COOKIE } from "@/lib/agent-list-pref"

const THREADS: AgentListConversation[] = [
  {
    id: "t-old-running",
    title: "Audit MCP bridge error handling",
    createdAt: "2026-12-08T09:00:00.000Z",
    lastActivityAt: "2026-12-09T03:15:00.000Z",
    reviewedAt: "2026-12-09T03:00:00.000Z",
    messageCount: 4,
    runStatus: "RUNNING",
    currentActivity: "Running integration suite",
    prUrl: "https://github.com/rbcodelabs/compass/pull/718",
  },
  {
    id: "t-newest-idle",
    title: "Chat list view UX research",
    createdAt: "2026-12-09T03:10:00.000Z",
    lastActivityAt: "2026-12-09T03:12:00.000Z",
    reviewedAt: "2026-12-09T03:13:00.000Z",
    messageCount: 2,
    runStatus: null,
    summary: "Benchmarked ChatGPT, Claude, Cursor, Codex.",
  },
  {
    id: "t-mid-needs-you",
    title: "Mobile PWA conversation routing fix",
    createdAt: "2026-12-09T01:00:00.000Z",
    lastActivityAt: "2026-12-09T02:30:00.000Z",
    reviewedAt: null,
    messageCount: 5,
    runStatus: null,
    proposedReply: {
      text: "Approve bottom sheet route?",
      generatedAt: "2026-12-09T02:30:00.000Z",
      authorOrchestratorId: null,
    },
    prUrl: "https://github.com/rbcodelabs/compass/pull/712",
  },
  {
    id: "t-unread",
    title: "Draft Q4 OKR check-in summary",
    createdAt: "2026-12-08T18:00:00.000Z",
    lastActivityAt: "2026-12-09T02:00:00.000Z",
    reviewedAt: null,
    messageCount: 3,
    runStatus: null,
    summary: "Draft ready with linked evidence.",
  },
]

function chatProps(over: Partial<Parameters<typeof AgentChat>[0]> = {}): Parameters<typeof AgentChat>[0] {
  return {
    workspaceId: "ws-1",
    basePath: "/acme/product",
    routeSegment: "conversations",
    conversations: THREADS,
    activeConversationId: "t-newest-idle",
    initialMessages: [
      { id: "m1", role: "user", content: "Compare chat list sorting", authorUserId: "user-1", authorName: "Rick" },
    ],
    userInitials: "RB",
    userId: "user-1",
    listOpen: true,
    ...over,
  }
}

function rowIds(aside: HTMLElement): string[] {
  return within(aside)
    .getAllByTestId("chat-list-row")
    .map((el) => el.getAttribute("data-conversation-id") ?? "")
}

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn()
  document.cookie = `${AGENT_LIST_MODE_COOKIE}=; path=/; max-age=0`
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) =>
      String(url).includes("/processing")
        ? new Response(null, { status: 404 })
        : Response.json({ agents: [], defaultAgentId: null, run: null, available: false }),
    ),
  )
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe("AgentChat list view: Created default, spatial stability, toggle, and active selection", () => {
  it("defaults to Created (flat, newest createdAt first) with inline status badges and no section headers", () => {
    render(<AgentChat {...chatProps()} />)
    const aside = screen.getByLabelText("Chat history")

    expect(within(aside).getByTestId("chat-list-mode-created")).toHaveAttribute("aria-pressed", "true")
    expect(within(aside).getByTestId("chat-list-mode-status")).toHaveAttribute("aria-pressed", "false")

    // Flat order strictly by createdAt descending: newest -> mid -> unread -> old-running
    expect(rowIds(aside)).toEqual(["t-newest-idle", "t-mid-needs-you", "t-unread", "t-old-running"])

    // Crisp inline status badges directly on rows in flat Created mode
    const runningRow = within(aside).getAllByTestId("chat-list-row")[3]!
    expect(within(runningRow).getByText("Running")).toBeInTheDocument()
    expect(within(runningRow).getByText("#718")).toBeInTheDocument()

    const needsYouRow = within(aside).getAllByTestId("chat-list-row")[1]!
    expect(within(needsYouRow).getByText("Needs you")).toBeInTheDocument()
    expect(within(needsYouRow).getByText("#712")).toBeInTheDocument()

    const unreadRow = within(aside).getAllByTestId("chat-list-row")[2]!
    expect(within(unreadRow).getByText("Unread")).toBeInTheDocument()
  })

  it("keeps row order completely anchored in Created mode when live status/activity updates arrive", () => {
    const { rerender } = render(<AgentChat {...chatProps()} />)
    const aside = screen.getByLabelText("Chat history")
    expect(rowIds(aside)).toEqual(["t-newest-idle", "t-mid-needs-you", "t-unread", "t-old-running"])

    // Simulate live updates: oldest transitions RUNNING -> Needs you, unread starts RUNNING, mid settles to Done.
    const updated: AgentListConversation[] = [
      {
        ...THREADS[0],
        runStatus: null,
        lastActivityAt: "2026-12-09T03:35:00.000Z",
        proposedReply: { text: "Ready to merge PR #718?", generatedAt: "2026-12-09T03:35:00.000Z", authorOrchestratorId: null },
      },
      THREADS[1],
      {
        ...THREADS[2],
        proposedReply: null,
        reviewedAt: "2026-12-09T03:34:00.000Z",
      },
      {
        ...THREADS[3],
        runStatus: "RUNNING",
        lastActivityAt: "2026-12-09T03:36:00.000Z",
      },
    ]

    rerender(<AgentChat {...chatProps({ conversations: updated })} />)

    // Order is identical — zero rows jumped
    expect(rowIds(aside)).toEqual(["t-newest-idle", "t-mid-needs-you", "t-unread", "t-old-running"])

    // Inline badges reflect the live update in place
    expect(within(within(aside).getAllByTestId("chat-list-row")[3]!).getByText("Needs you")).toBeInTheDocument()
    expect(within(within(aside).getAllByTestId("chat-list-row")[2]!).getByText("Running")).toBeInTheDocument()
  })

  it("toggles to Status-grouped mode, groups rows by status, persists preference cookie, and toggles back to Created", () => {
    render(<AgentChat {...chatProps()} />)
    const aside = screen.getByLabelText("Chat history")

    fireEvent.click(within(aside).getByTestId("chat-list-mode-status"))

    expect(within(aside).getByTestId("chat-list-mode-status")).toHaveAttribute("aria-pressed", "true")
    expect(within(aside).getByTestId("chat-list-mode-created")).toHaveAttribute("aria-pressed", "false")
    expect(document.cookie).toContain(`${AGENT_LIST_MODE_COOKIE}=status`)

    // Status-grouped order: Needs you -> Working -> New -> Done
    expect(rowIds(aside)).toEqual(["t-mid-needs-you", "t-old-running", "t-unread", "t-newest-idle"])
    expect(within(aside).getByText("Working")).toBeInTheDocument()
    expect(within(aside).getByText("Done")).toBeInTheDocument()

    // Toggle back to Created restores flat created order
    fireEvent.click(within(aside).getByTestId("chat-list-mode-created"))
    expect(document.cookie).toContain(`${AGENT_LIST_MODE_COOKIE}=created`)
    expect(rowIds(aside)).toEqual(["t-newest-idle", "t-mid-needs-you", "t-unread", "t-old-running"])
  })

  it("renders an unmistakable active-row selection with left accent rail, distinct tint, and aria-current, separate from unread", () => {
    render(<AgentChat {...chatProps({ activeConversationId: "t-newest-idle" })} />)
    const aside = screen.getByLabelText("Chat history")
    const rows = within(aside).getAllByTestId("chat-list-row")

    const activeRow = rows[0]!
    const activeBox = activeRow.querySelector("[data-active='true']")
    expect(activeBox).not.toBeNull()
    expect(activeBox?.className).toContain("bg-primary/10")
    expect(activeBox?.className).toContain("border-primary/25")
    expect(within(activeRow).getByTestId("chat-row-active-rail")).toBeInTheDocument()
    const activeLink = within(activeRow).getByRole("link", { name: "Chat list view UX research" })
    expect(activeLink).toHaveAttribute("aria-current", "page")
    expect(activeLink.className).toContain("font-semibold")

    // Unread row is visually distinct from selected: marked data-unread, no active rail or active tint
    const unreadRow = rows[2]!
    expect(unreadRow.querySelector("[data-active='true']")).toBeNull()
    expect(unreadRow.querySelector("[data-unread='true']")).not.toBeNull()
    expect(within(unreadRow).queryByTestId("chat-row-active-rail")).toBeNull()
    expect(within(unreadRow).getByRole("link", { name: "Draft Q4 OKR check-in summary" })).not.toHaveAttribute("aria-current")

    // Status dot and status pill sit on the right side so every row keeps uniform left alignment
    const dot = within(unreadRow).getByTestId("chat-row-status-dot")
    expect(dot.className).toContain("right-3")
    const badge = within(unreadRow).getByTestId("chat-row-status-badge")
    expect(badge.className).toContain("ml-auto")
    expect(unreadRow.querySelector(".pl-4")).toBeNull()
  })
})
