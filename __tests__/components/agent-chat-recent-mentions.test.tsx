// @vitest-environment jsdom
//
// Option C (SOL-163): assistant-linked entities and external URLs surface in the single 42px
// ConversationHeader jump popover instead of a permanent bottom bar above the composer.
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import "@testing-library/jest-dom/vitest"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("next/navigation", () => ({ useRouter: () => ({ replace: vi.fn(), refresh: vi.fn() }) }))

import { AgentChat } from "@/components/agent/agent-chat"

const OPP = "11111111-1111-4111-8111-111111111111"

function props(initialMessages: Array<{ id: string; role: "user" | "assistant"; content: string }>) {
  return {
    workspaceId: "ws-1",
    basePath: "/acme/product",
    conversations: [],
    activeConversationId: null,
    initialMessages,
    userInitials: "RB",
    userId: "user-1",
  }
}

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn()
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (String(url).includes("/api/panels/entity-summary")) {
        return new Response(
          JSON.stringify({ type: "opportunity", id: OPP, title: "Onboarding drop-off", typeLabel: "Opportunity", status: "EXPLORING", meta: null, description: null }),
          { status: 200 },
        )
      }
      return new Response("{}", { status: 200 })
    }),
  )
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe("AgentChat referenced links & artifacts header jump chip", () => {
  it("surfaces a compact header chip for assistant-linked entities and external hosts, opening them in a popover", async () => {
    render(
      <AgentChat
        {...props([
          { id: "m1", role: "user", content: "what is blocking activation?" },
          { id: "m2", role: "assistant", content: "See [Onboarding drop-off](/acme/product/discovery/" + OPP + ") and https://github.com/a/b/pull/1" },
        ])}
      />,
    )
    const chip = await screen.findByTestId("conversation-artifacts-chip")
    expect(chip).toHaveTextContent("2 links")
    await act(async () => { fireEvent.click(chip) })
    const popover = await screen.findByTestId("agent-recent-mentions")
    await waitFor(() => expect(popover).toHaveTextContent("Onboarding drop-off"))
    expect(popover).toHaveTextContent("github.com")
  })

  it("renders no header jump chip when the assistant has linked nothing", () => {
    render(<AgentChat {...props([{ id: "m1", role: "assistant", content: "Nothing to link here." }])} />)
    expect(screen.queryByTestId("conversation-artifacts-chip")).toBeNull()
  })
})
