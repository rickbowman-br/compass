// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import "@testing-library/jest-dom/vitest"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("next/navigation", () => ({ useRouter: () => ({ replace: vi.fn(), refresh: vi.fn(), push: vi.fn() }) }))

import { AgentChat } from "@/components/agent/agent-chat"

const CONV = "5d2a7e14-3b9c-4f60-8a21-c7e9d0f4b312"
const ART1 = "11111111-1111-4111-8111-111111111111"
const ART2 = "22222222-2222-4222-8222-222222222222"
const ART3 = "33333333-3333-4333-8333-333333333333"

const CHOICES = {
  agents: [
    { id: "a-eng", name: "Engineer", shared: true, model: "claude-sonnet-5" },
    { id: "a-pm", name: "PM Coach", shared: false, model: null },
  ],
  defaultAgentId: "a-eng",
  connectors: [{ slug: "github", name: "GitHub", access: "read" }],
  models: [
    { value: "claude-sonnet-5", label: "Claude Sonnet 5", provider: "Anthropic" },
    { value: "claude-opus-4-6", label: "Claude Opus 4.6", provider: "Anthropic" },
    { value: "gemini-3-1-pro", label: "Gemini 3.1 Pro", provider: "AI Gateway" },
  ],
  deploymentModel: "claude-sonnet-5",
  modelLabels: {
    "claude-sonnet-5": "Claude Sonnet 5",
    "claude-opus-4-6": "Claude Opus 4.6",
    "gemini-3-1-pro": "Gemini 3.1 Pro",
  },
}

const SHARED_ROSTER = {
  available: true,
  viewerRole: "OWNER",
  shareable: true,
  participants: [
    { userId: "u1", role: "OWNER", name: "Rick", addedByUserId: null },
    { userId: "u2", role: "PARTICIPANT", name: "Maya", addedByUserId: "u1" },
    { userId: "u3", role: "PARTICIPANT", name: "Devon", addedByUserId: "u1" },
  ],
  candidates: [],
}

function stubApi(roster = SHARED_ROSTER) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const u = String(url)
      if (u.startsWith("/api/agent/choices")) return Response.json(CHOICES)
      if (u.includes("/participants")) return Response.json(roster)
      if (u.includes("/processing")) return new Response(null, { status: 404 })
      if (u.includes("/api/panels/entity-summary")) {
        return Response.json({ type: "artifact", id: ART1, title: "Option C Prototype", typeLabel: "Artifact", status: "ACTIVE", meta: null, description: null })
      }
      return Response.json({ run: null, available: true })
    }),
  )
}

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn()
  window.localStorage.clear()
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe("Option C adaptive chat chrome (SOL-163)", () => {
  it("renders private 1:1 with quiet Share ghost, hidden model override pill, and direct agent composer", async () => {
    stubApi({ ...SHARED_ROSTER, participants: [SHARED_ROSTER.participants[0]!] })
    render(
      <AgentChat
        workspaceId="ws-1"
        basePath="/acme/product"
        conversations={[{ id: CONV, title: "Q4 notes" }]}
        activeConversationId={CONV}
        initialMessages={[]}
        userInitials="RB"
        userId="u1"
        initialVisibility="PRIVATE"
        initialAgentMode="AUTO"
      />,
    )

    expect(await screen.findByTestId("conversation-share-chip")).toHaveTextContent("Share")
    expect(screen.queryByTestId("conversation-artifacts-chip")).toBeNull()
    expect(screen.queryByTestId("composer-model-override-pill")).toBeNull()
    expect(screen.getByRole("textbox")).toHaveAttribute("placeholder", "Message Engineer…")
  })

  it("adapts composer placeholder, send tone, and live @mention detection in On @mention mode", async () => {
    stubApi()
    render(
      <AgentChat
        workspaceId="ws-1"
        basePath="/acme/product"
        conversations={[{ id: CONV, title: "Chat chrome cleanup" }]}
        activeConversationId={CONV}
        initialMessages={[]}
        userInitials="RB"
        userId="u1"
        initialVisibility="WORKSPACE"
        initialAgentMode="MENTION_ONLY"
      />,
    )

    await waitFor(() =>
      expect(screen.getByRole("textbox")).toHaveAttribute(
        "placeholder",
        "Reply to Maya & Devon… (type @Engineer to invoke agent)",
      ),
    )
    expect(screen.getByTestId("agent-quick-mention-pill")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Send message to team" })).toHaveAttribute("data-send-tone", "team")

    // Clicking the quick-mention pill inserts @Engineer and illuminates agent mode for this turn.
    fireEvent.click(screen.getByTestId("agent-quick-mention-pill"))
    expect(screen.getByTestId("composer-agent-invoked-badge")).toHaveTextContent("Engineer will reply")
    expect(screen.getByRole("button", { name: "Send message and ask Engineer" })).toHaveAttribute("data-send-tone", "agent")
  })

  it("shows a removable model override pill only when overridden from default", async () => {
    stubApi({ ...SHARED_ROSTER, participants: [SHARED_ROSTER.participants[0]!] })
    render(
      <AgentChat
        workspaceId="ws-1"
        basePath="/acme/product"
        conversations={[]}
        activeConversationId={null}
        initialMessages={[]}
        userInitials="RB"
        userId="u1"
      />,
    )

    const trigger = await screen.findByTestId("composer-agent-trigger")
    expect(screen.queryByTestId("composer-model-override-pill")).toBeNull()

    await act(async () => { fireEvent.click(trigger) })
    const opus = await screen.findByRole("option", { name: "Claude Opus 4.6" })
    await act(async () => { fireEvent.click(opus) })

    const pill = await screen.findByTestId("composer-model-override-pill")
    expect(pill).toHaveTextContent("Claude Opus 4.6")

    fireEvent.click(within(pill).getByRole("button", { name: /Reset model override/i }))
    expect(screen.queryByTestId("composer-model-override-pill")).toBeNull()
  })

  it("renders up to 2 inline artifact cards per turn with disclosure for 3+, plus header jump chip", async () => {
    stubApi()
    render(
      <AgentChat
        workspaceId="ws-1"
        basePath="/acme/product"
        conversations={[{ id: CONV, title: "Mockups" }]}
        activeConversationId={CONV}
        initialMessages={[
          {
            id: "m-art",
            role: "assistant",
            content: `Published [A](/acme/product/docs/artifacts/${ART1}), [B](/acme/product/docs/artifacts/${ART2}), and [C](/acme/product/docs/artifacts/${ART3}).`,
          },
        ]}
        userInitials="RB"
        userId="u1"
        initialVisibility="WORKSPACE"
      />,
    )

    expect(await screen.findByTestId("conversation-artifacts-chip")).toHaveTextContent("3 artifacts")
    expect(screen.getAllByTestId("inline-turn-artifact-card")).toHaveLength(2)
    const moreBtn = screen.getByTestId("inline-turn-artifacts-more")
    expect(moreBtn).toHaveTextContent("+ 1 more from this turn")

    fireEvent.click(moreBtn)
    expect(screen.getAllByTestId("inline-turn-artifact-card")).toHaveLength(3)
  })
})
