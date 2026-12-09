// @vitest-environment jsdom
import React from "react"
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import "@testing-library/jest-dom/vitest"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const routerPush = vi.fn()
const openPanelMock = vi.fn()
const closePanelMock = vi.fn()

const navState = vi.hoisted(() => ({
  pathname: "/test/compass/roadmap",
  search: "",
  cache: null as { key: string; params: URLSearchParams } | null,
}))

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: routerPush, replace: vi.fn(), refresh: vi.fn() }),
  usePathname: () => navState.pathname,
  useSearchParams: () => {
    if (navState.cache?.key !== navState.search) {
      navState.cache = { key: navState.search, params: new URLSearchParams(navState.search) }
    }
    return navState.cache.params
  },
}))

vi.mock("next/link", () => ({
  default: ({
    href,
    children,
    onClick,
    ...rest
  }: {
    href: string
    children: React.ReactNode
    onClick?: (e: React.MouseEvent<HTMLAnchorElement>) => void
  }) => (
    <a
      href={href}
      onClick={(e) => {
        // Like the real next/link: the handler runs first; unless it prevented default, plain left-clicks are
        // intercepted for client navigation, modified clicks fall through to the browser.
        onClick?.(e)
        if (e.defaultPrevented) return
        if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
        e.preventDefault()
        routerPush(href)
      }}
      {...rest}
    >
      {children}
    </a>
  ),
}))

vi.mock("@/app/[orgSlug]/[workspaceSlug]/docs/actions", () => ({
  createDoc: vi.fn(),
  createCanvasDoc: vi.fn(),
}))

const panelCtxValue = {
  panel: { type: "conversation" as const, id: "conv-current" },
  openPanel: openPanelMock,
  closePanel: closePanelMock,
  orgSlug: "test",
  workspaceSlug: "compass",
  notifyEntityMutated: vi.fn(),
  subscribeEntityMutated: () => () => undefined,
  detailPanelDock: { docked: false, width: 0 },
}

vi.mock("@/components/panels/panel-context", () => ({
  usePanelContext: () => panelCtxValue,
  useOptionalPanelContext: () => panelCtxValue,
}))

vi.mock("@/components/thinking-model/thinking-model-provider", () => {
  const entity = { singular: "Item", lower: "item" }
  const labels = { objective: entity, keyResult: entity, opportunity: entity, solution: entity }
  return { useLabels: () => labels }
})

// Minimal AgentChat stub that renders initialMessages through the real <Markdown> component,
// exercising the exact ThreadLinkNavigationProvider -> Markdown -> ThreadChipLink click path.
vi.mock("@/components/agent/agent-chat", async () => {
  const { Markdown } = await import("@/components/agent/markdown")
  return {
    AgentChat: ({
      activeConversationId,
      initialMessages = [],
    }: {
      activeConversationId?: string | null
      initialMessages?: Array<{ id: string; role: string; content: string }>
    }) => (
      <div data-testid="stub-agent-chat" data-active-conversation={activeConversationId ?? ""}>
        {initialMessages.map((m) => (
          <div key={m.id}>
            <Markdown>{m.content}</Markdown>
          </div>
        ))}
      </div>
    ),
  }
})

import { AgentPageShell } from "@/components/agent/agent-page-shell"
import { AgentRail } from "@/components/agent/agent-rail"
import { AgentRailProvider, useAgentRail } from "@/components/agent/agent-rail-context"
import { Markdown, ThreadLinkNavigationProvider } from "@/components/agent/markdown"
import { ConversationPanel, ConversationPanelProvider } from "@/components/panels/conversation-panel"
import { WorkItemLinkScopeProvider } from "@/components/work-item-link-scope"

const TARGET_ID = "c4f8a1e0-1234-4567-89ab-cdef01234567"
const CURRENT_ID = "11111111-1111-4111-8111-111111111111"
const WORKSPACE_ID = "e2d20145-7fbc-4cc6-a2dd-7b9c02990c37"

beforeEach(() => {
  routerPush.mockReset()
  openPanelMock.mockReset()
  closePanelMock.mockReset()
  navState.pathname = "/test/compass/roadmap"
  navState.search = ""
  window.matchMedia = ((query: string) => ({
    matches: query.includes("768"),
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    onchange: null,
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe("Conversation link pill ([[thread:<id>|Label]]) click navigation (FB-19)", () => {
  it("navigates to the linked conversation when clicked in full-page /agent chat", () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 })))

    render(
      <AgentPageShell
        workspaceId={WORKSPACE_ID}
        basePath="/test/compass"
        routeSegment="agent"
        conversations={[{ id: CURRENT_ID, title: "Orchestrator" }]}
        activeConversationId={CURRENT_ID}
        initialMessages={[
          {
            id: "msg-1",
            role: "assistant",
            content: `Reviewed [[thread:${TARGET_ID}|Auth middleware refactor]].`,
          },
        ]}
        userInitials="RB"
        userId="user-1"
        initialListOpen={true}
        initialView="chat"
        initialBoardCards={null}
      />,
    )

    const pill = screen.getByTestId("thread-link-chip")
    expect(pill).toHaveTextContent("Auth middleware refactor")
    expect(pill).toHaveAttribute("href", `/test/compass/agent?c=${TARGET_ID}`)

    fireEvent.click(pill)
    expect(routerPush).toHaveBeenCalledTimes(1)
    expect(routerPush).toHaveBeenCalledWith(`/test/compass/agent?c=${TARGET_ID}`)
  })

  it("preserves /conversations routeSegment and allows modified click to open in new tab", () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 })))

    render(
      <AgentPageShell
        workspaceId={WORKSPACE_ID}
        basePath="/test/compass"
        routeSegment="conversations"
        conversations={[{ id: CURRENT_ID, title: "Orchestrator" }]}
        activeConversationId={CURRENT_ID}
        initialMessages={[
          {
            id: "msg-1",
            role: "assistant",
            content: `See [[thread:${TARGET_ID}|Release checklist]].`,
          },
        ]}
        userInitials="RB"
        userId="user-1"
        initialListOpen={true}
        initialView="chat"
        initialBoardCards={null}
      />,
    )

    const pill = screen.getByTestId("thread-link-chip")
    expect(pill).toHaveAttribute("href", `/test/compass/conversations?c=${TARGET_ID}`)

    // Cmd+click must not hijack browser open-in-new-tab behavior
    fireEvent.click(pill, { metaKey: true })
    expect(routerPush).not.toHaveBeenCalled()

    // Plain left-click navigates to the target conversation on /conversations
    fireEvent.click(pill)
    expect(routerPush).toHaveBeenCalledTimes(1)
    expect(routerPush).toHaveBeenCalledWith(`/test/compass/conversations?c=${TARGET_ID}`)
  })

  it("navigates to the linked conversation when clicked in OrchestratorDock on the Agent Board", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (String(url).includes("/api/agent/orchestrator/dock")) {
          return new Response(
            JSON.stringify({
              orchestratorId: "orch-1",
              conversationId: CURRENT_ID,
              title: "Workspace Orchestrator",
              enabled: true,
              runStatus: "SUCCEEDED",
              currentActivity: null,
              messages: [
                {
                  id: "dock-msg-1",
                  role: "assistant",
                  content: `Needs review: [[thread:${TARGET_ID}|API Rate Limiter]].`,
                  createdAt: "2026-12-04T15:00:00.000Z",
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          )
        }
        return new Response(JSON.stringify({ cards: [] }), { status: 200 })
      }),
    )

    render(
      <AgentPageShell
        workspaceId={WORKSPACE_ID}
        basePath="/test/compass"
        routeSegment="agent"
        conversations={[]}
        activeConversationId={null}
        initialMessages={[]}
        userInitials="RB"
        userId="user-1"
        initialListOpen={true}
        initialView="board"
        initialBoardCards={[]}
      />,
    )

    fireEvent.click(screen.getByTestId("orchestrator-dock-orb"))
    const sheet = await screen.findByTestId("orchestrator-dock-sheet")
    const pill = await within(sheet).findByTestId("thread-link-chip")
    expect(pill).toHaveTextContent("API Rate Limiter")

    fireEvent.click(pill)
    expect(routerPush).toHaveBeenCalledTimes(1)
    expect(routerPush).toHaveBeenCalledWith(`/test/compass/agent?c=${TARGET_ID}`)
  })

  it("opens the linked conversation inside ConversationPanel (side drawer)", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (String(url).includes(`/conversations/${CURRENT_ID}/messages`)) {
          return Response.json({
            messages: [
              {
                id: "m1",
                role: "assistant",
                content: `Follow up in [[thread:${TARGET_ID}|Drawer thread]].`,
                createdAt: "2026-12-04T15:00:00.000Z",
              },
            ],
            taskCards: {},
          })
        }
        if (String(url).includes("/settings")) {
          return Response.json({ title: "Current chat" })
        }
        return Response.json({ conversations: [] })
      }),
    )

    render(
      <ConversationPanelProvider
        workspaceId={WORKSPACE_ID}
        userId="user-1"
        userInitials="RB"
        orgSlug="test"
        workspaceSlug="compass"
      >
        <ConversationPanel conversationId={CURRENT_ID} />
      </ConversationPanelProvider>,
    )

    const pill = await screen.findByTestId("thread-link-chip")
    expect(pill).toHaveTextContent("Drawer thread")
    expect(pill).toHaveAttribute("href", `/test/compass/conversations?c=${TARGET_ID}`)

    fireEvent.click(pill)
    expect(openPanelMock).toHaveBeenCalledWith("conversation", TARGET_ID)
  })

  it("switches the active conversation inside AgentRail when a conversation link pill is clicked", async () => {
    const fetchMock = vi.fn(async (url: string) => {
      const s = String(url)
      if (s.includes(`/conversations/${CURRENT_ID}/messages`)) {
        return Response.json({
          messages: [
            {
              id: "rail-m1",
              role: "assistant",
              content: `Check [[thread:${TARGET_ID}|Rail target thread]].`,
              createdAt: "2026-12-04T15:00:00.000Z",
            },
          ],
        })
      }
      if (s.includes(`/conversations/${TARGET_ID}/messages`)) {
        return Response.json({
          messages: [
            {
              id: "rail-m2",
              role: "assistant",
              content: "Loaded target thread transcript.",
              createdAt: "2026-12-04T15:01:00.000Z",
            },
          ],
        })
      }
      return Response.json({ conversations: [] })
    })
    vi.stubGlobal("fetch", fetchMock)

    function SeedRailThread() {
      const { openRail } = useAgentRail()
      React.useEffect(() => {
        openRail({ conversationId: CURRENT_ID })
      }, [openRail])
      return null
    }

    render(
      <AgentRailProvider initialPin={{ pinned: true, width: 420 }} workspaceId={WORKSPACE_ID}>
        <SeedRailThread />
        <AgentRail
          workspaceId={WORKSPACE_ID}
          basePath="/test/compass"
          userInitials="RB"
          userId="user-1"
        />
      </AgentRailProvider>,
    )

    const pill = await screen.findByTestId("thread-link-chip")
    expect(pill).toHaveTextContent("Rail target thread")
    expect(pill).toHaveAttribute("href", `/test/compass/agent?c=${TARGET_ID}`)

    fireEvent.click(pill)

    await waitFor(() => {
      expect(screen.getByTestId("stub-agent-chat")).toHaveAttribute("data-active-conversation", TARGET_ID)
    })
    expect(fetchMock).toHaveBeenCalledWith(
      `/api/agent/conversations/${TARGET_ID}/messages?workspaceId=${encodeURIComponent(WORKSPACE_ID)}`,
    )
    expect(routerPush).not.toHaveBeenCalled()
  })

  it("uses WorkItemLinkScope fallback href and stops click propagation when onOpenThread handles the click", () => {
    const parentClick = vi.fn()
    const onOpenThread = vi.fn()

    const { rerender } = render(
      <WorkItemLinkScopeProvider orgSlug="test" workspaceSlug="compass">
        <Markdown>{`Jump to [[thread:${TARGET_ID}|Scoped thread]].`}</Markdown>
      </WorkItemLinkScopeProvider>,
    )

    expect(screen.getByTestId("thread-link-chip")).toHaveAttribute("href", `/test/compass/agent?c=${TARGET_ID}`)

    rerender(
      <div onClick={parentClick}>
        <ThreadLinkNavigationProvider basePath="/test/compass" onOpenThread={onOpenThread}>
          <Markdown>{`Jump to [[thread:${TARGET_ID}|Scoped thread]].`}</Markdown>
        </ThreadLinkNavigationProvider>
      </div>,
    )

    fireEvent.click(screen.getByTestId("thread-link-chip"))
    expect(onOpenThread).toHaveBeenCalledWith(TARGET_ID)
    expect(parentClick).not.toHaveBeenCalled()
  })

  it("renders a non-link chip (never a bare ?c= href) when no provider or scope is present", () => {
    render(<Markdown>{`Jump to [[thread:${TARGET_ID}|Orphan thread]].`}</Markdown>)

    const chip = screen.getByTestId("thread-link-chip")
    expect(chip).toHaveTextContent("Orphan thread")
    expect(chip.tagName).toBe("SPAN")
    expect(chip).not.toHaveAttribute("href")
    fireEvent.click(chip)
    expect(routerPush).not.toHaveBeenCalled()
  })

  it("falls back to an absolute /agent href from the WorkItemLinkScope", () => {
    render(
      <WorkItemLinkScopeProvider orgSlug="test" workspaceSlug="compass">
        <Markdown>{`Jump to [[thread:${TARGET_ID}|Scoped]].`}</Markdown>
      </WorkItemLinkScopeProvider>,
    )
    const chip = screen.getByTestId("thread-link-chip")
    expect(chip).toHaveAttribute("href", `/test/compass/agent?c=${TARGET_ID}`)
    expect(chip.getAttribute("href")).not.toMatch(/^\?/)
  })

  describe("board card and dock navigation", () => {
    const card = {
      id: TARGET_ID,
      title: "Board target",
      messageCount: 2,
      runStatus: "SUCCEEDED",
      lastActivityAt: "2026-12-04T15:00:00.000Z",
      reviewedAt: null,
    }

    function renderBoardShell(fetchImpl?: (url: string) => Response | Promise<Response>) {
      const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
        void init
        if (fetchImpl) return fetchImpl(String(url))
        return new Response(JSON.stringify({ cards: [card] }), { status: 200 })
      })
      vi.stubGlobal("fetch", fetchMock)
      render(
        <AgentPageShell
          workspaceId={WORKSPACE_ID}
          basePath="/test/compass"
          routeSegment="agent"
          conversations={[]}
          activeConversationId={null}
          initialMessages={[]}
          userInitials="RB"
          userId="user-1"
          initialListOpen={true}
          initialView="board"
          initialBoardCards={[card]}
        />,
      )
      return fetchMock
    }

    it("navigates once via router.push when a board card title is clicked, without marking it reviewed early", () => {
      const fetchMock = renderBoardShell()
      const link = screen.getByRole("link", { name: "Board target" })
      expect(link).toHaveAttribute("href", `/test/compass/agent?c=${TARGET_ID}`)

      fireEvent.click(link)
      expect(routerPush).toHaveBeenCalledTimes(1)
      expect(routerPush).toHaveBeenCalledWith(`/test/compass/agent?c=${TARGET_ID}`)
      // The review is deferred until the target is the active conversation, not fired on click.
      expect(fetchMock.mock.calls.some(([u]) => String(u).includes("/review"))).toBe(false)
    })

    it("leaves modified clicks on a board card to the browser", () => {
      renderBoardShell()
      fireEvent.click(screen.getByRole("link", { name: "Board target" }), { metaKey: true })
      expect(routerPush).not.toHaveBeenCalled()
    })

    it("marks the target reviewed once the navigation lands on it", async () => {
      const reviewCalls: string[] = []
      const fetchImpl = (url: string) => {
        if (url.includes("/review")) reviewCalls.push(url)
        return new Response(JSON.stringify({ cards: [card] }), { status: 200 })
      }
      const baseProps = {
        workspaceId: WORKSPACE_ID,
        basePath: "/test/compass",
        routeSegment: "agent" as const,
        conversations: [],
        initialMessages: [],
        userInitials: "RB",
        userId: "user-1",
        initialListOpen: true,
        initialView: "board" as const,
        initialBoardCards: [card],
      }
      vi.stubGlobal("fetch", vi.fn(async (url: string) => fetchImpl(String(url))))
      const { rerender } = render(<AgentPageShell {...baseProps} activeConversationId={null} />)
      fireEvent.click(screen.getByRole("link", { name: "Board target" }))
      expect(reviewCalls).toHaveLength(0)

      // The RSC payload arrives: the page re-renders with the target active.
      rerender(<AgentPageShell {...baseProps} activeConversationId={TARGET_ID} />)
      await waitFor(() => expect(reviewCalls.length).toBeGreaterThan(0))
      expect(reviewCalls[0]).toContain(`/conversations/${TARGET_ID}/review`)
    })

    it("opens the conversation from the dock tray 'Open chat' button", async () => {
      renderBoardShell((url) => {
        if (url.includes("/api/agent/orchestrator/dock")) {
          return Response.json({
            orchestratorId: "orch-1",
            conversationId: CURRENT_ID,
            title: "Workspace Orchestrator",
            enabled: true,
            runStatus: "SUCCEEDED",
            currentActivity: null,
            messages: [],
          })
        }
        return Response.json({ cards: [card] })
      })
      fireEvent.click(screen.getByTestId("orchestrator-dock-orb"))
      const open = await screen.findByTestId("orchestrator-dock-open-thread")
      expect(open).toHaveAttribute("href", `/test/compass/agent?c=${CURRENT_ID}`)

      fireEvent.click(open, { metaKey: true })
      expect(routerPush).not.toHaveBeenCalled()

      fireEvent.click(open)
      expect(routerPush).toHaveBeenCalledWith(`/test/compass/agent?c=${CURRENT_ID}`)
    })
  })

  it("on /conversations, ConversationPanel pills use the real openConversationInPanel router branch", async () => {
    navState.pathname = "/test/compass/conversations"
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (String(url).includes(`/conversations/${CURRENT_ID}/messages`)) {
          return Response.json({
            messages: [
              {
                id: "m1",
                role: "assistant",
                content: `Follow up in [[thread:${TARGET_ID}|Drawer thread]].`,
                createdAt: "2026-12-04T15:00:00.000Z",
              },
            ],
            taskCards: {},
          })
        }
        if (String(url).includes("/settings")) return Response.json({ title: "Current chat" })
        return Response.json({ conversations: [] })
      }),
    )
    render(
      <ConversationPanelProvider workspaceId={WORKSPACE_ID} userId="user-1" userInitials="RB" orgSlug="test" workspaceSlug="compass">
        <ConversationPanel conversationId={CURRENT_ID} />
      </ConversationPanelProvider>,
    )
    const pill = await screen.findByTestId("thread-link-chip")

    // Modifier-click on a non-/conversations-bound handler must stay with the browser.
    fireEvent.click(pill, { metaKey: true })
    expect(routerPush).not.toHaveBeenCalled()
    expect(openPanelMock).not.toHaveBeenCalled()

    fireEvent.click(pill)
    expect(routerPush).toHaveBeenCalledWith(`/test/compass/conversations?c=${TARGET_ID}`)
    expect(openPanelMock).not.toHaveBeenCalled()
  })

  it("modifier-click on a pill outside /conversations never calls the handler (panel drawer on /roadmap)", async () => {
    // pathname is /test/compass/roadmap (default); same ConversationPanel, modified click.
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (String(url).includes(`/conversations/${CURRENT_ID}/messages`)) {
          return Response.json({
            messages: [
              { id: "m1", role: "assistant", content: `See [[thread:${TARGET_ID}|Roadmap drawer]].`, createdAt: "2026-12-04T15:00:00.000Z" },
            ],
            taskCards: {},
          })
        }
        if (String(url).includes("/settings")) return Response.json({ title: "Current chat" })
        return Response.json({ conversations: [] })
      }),
    )
    render(
      <ConversationPanelProvider workspaceId={WORKSPACE_ID} userId="user-1" userInitials="RB" orgSlug="test" workspaceSlug="compass">
        <ConversationPanel conversationId={CURRENT_ID} />
      </ConversationPanelProvider>,
    )
    const pill = await screen.findByTestId("thread-link-chip")
    // The href is absolute, so a new-tab open from /roadmap lands on the conversations route, not /roadmap?c=.
    expect(pill).toHaveAttribute("href", `/test/compass/conversations?c=${TARGET_ID}`)
    fireEvent.click(pill, { metaKey: true })
    expect(openPanelMock).not.toHaveBeenCalled()
    expect(routerPush).not.toHaveBeenCalled()
  })
})
