// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, within } from "@testing-library/react"
import "@testing-library/jest-dom/vitest"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("next/navigation", () => ({
  usePathname: () => "/acme/compass/conversations",
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}))

import { AgentPageShell } from "@/components/agent/agent-page-shell"

describe("AgentPageShell mobile thread switcher", () => {
  beforeEach(() => {
    Element.prototype.scrollIntoView = vi.fn()
    globalThis.fetch = vi.fn(() => Promise.resolve(new Response(JSON.stringify({}), { status: 200 }))) as typeof fetch
  })

  afterEach(() => {
    cleanup()
    vi.clearAllMocks()
  })

  it("opens a mobile threads sheet from the header button and closes when a thread is selected", async () => {
    render(
      <AgentPageShell
        title="Conversations"
        routeSegment="conversations"
        workspaceId="ws-1"
        basePath="/acme/compass"
        conversations={[
          { id: "conv-1", title: "Mobile nav redesign" },
          { id: "conv-2", title: "Q4 OKR review" },
        ]}
        activeConversationId="conv-1"
        initialMessages={[]}
        userId="user-1"
        userInitials="RB"
        initialListOpen={true}
        initialView="chat"
        initialBoardCards={null}
      />,
    )

    const trigger = screen.getByTestId("mobile-threads-trigger")
    expect(trigger).toHaveAttribute("aria-label", "Show threads")
    expect(trigger).toHaveAttribute("aria-expanded", "false")

    fireEvent.click(trigger)
    expect(trigger).toHaveAttribute("aria-expanded", "true")

    const sheet = await screen.findByRole("dialog", { name: "Threads" })
    const secondThread = within(sheet).getByRole("link", { name: "Q4 OKR review" })
    expect(secondThread).toHaveAttribute("href", "/acme/compass/conversations?c=conv-2")

    fireEvent.click(secondThread)
    expect(trigger).toHaveAttribute("aria-expanded", "false")
  })
})
