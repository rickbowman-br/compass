// @vitest-environment jsdom
// Regression test for FB-8 / TASK-232: AskUserQuestion cards used to render in
// the pinned composer footer with unconstrained height inside an overflow-hidden
// ancestor, clipping lower options and the Submit button off-screen on both
// mobile and desktop. QuestionPromptCard now lives inside the main transcript
// ScrollArea so it scrolls naturally with the conversation while the composer
// stays pinned and reachable below it.
import { cleanup, render, screen, waitFor } from "@testing-library/react"
import "@testing-library/jest-dom/vitest"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("next/navigation", () => ({ useRouter: () => ({ replace: vi.fn(), refresh: vi.fn() }) }))

import { AgentChat } from "@/components/agent/agent-chat"
import type { AgentBoardCardPendingQuestion } from "@/lib/agent-board"

const CONV = "5d2a7e14-3b9c-4f60-8a21-c7e9d0f4b312"

function props(over: Record<string, unknown> = {}) {
  return {
    workspaceId: "ws-1",
    basePath: "/acme/product",
    conversations: [{ id: CONV, title: "Thread" }],
    activeConversationId: CONV,
    initialMessages: [],
    userInitials: "RB",
    userId: "user-1",
    initialVisibility: "WORKSPACE" as const,
    ...over,
  }
}

// Several questions, each with several options, is the shape that pushed the
// Submit button off the bottom of the screen when rendered in the footer.
const manyQuestions: AgentBoardCardPendingQuestion[] = Array.from({ length: 4 }, (_, qi) => ({
  id: `question-${qi}`,
  conversationId: CONV,
  runId: "run-1",
  header: `Topic ${qi}`,
  question: `Question number ${qi}?`,
  options: Array.from({ length: 4 }, (_, oi) => ({
    label: `Option ${qi}-${oi}`,
    description: `Description for option ${qi}-${oi}`,
  })),
  multiSelect: false,
  allowOther: true,
  status: "PENDING" as const,
  answerText: null,
  createdAt: "2026-11-14T12:00:00.000Z",
}))

let scrollIntoViewSpy: ReturnType<typeof vi.fn>

beforeEach(() => {
  scrollIntoViewSpy = vi.fn()
  Element.prototype.scrollIntoView = scrollIntoViewSpy as unknown as typeof Element.prototype.scrollIntoView
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (url.includes("/questions?")) {
        return new Response(JSON.stringify({ questions: manyQuestions }), { status: 200 })
      }
      return new Response(JSON.stringify({}), { status: 200 })
    }),
  )
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe("AgentChat AskUserQuestion transcript scroll placement", () => {
  it("renders a tall AskUserQuestion inside the main transcript scroll viewport, outside the pinned composer footer", async () => {
    render(<AgentChat {...props()} />)

    const prompt = await screen.findByTestId("chat-question-prompt")
    // All 4 questions and the Submit button render without compact truncation.
    expect(screen.getAllByText(/^Question number \d\?$/)).toHaveLength(4)
    expect(screen.getByRole("button", { name: "Submit answers" })).toBeVisible()

    // The question prompt must live inside the main conversation ScrollArea viewport.
    const mainPane = screen.getByTestId("main-conversation-pane")
    const scrollViewport = mainPane.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]')
    expect(scrollViewport).not.toBeNull()
    expect(scrollViewport?.contains(prompt)).toBe(true)

    // The composer textbox stays outside the scroll viewport (pinned in the footer).
    const composerTextbox = screen.getByRole("textbox")
    expect(scrollViewport?.contains(composerTextbox)).toBe(false)

    // The question card host scrolls into view when pending questions arrive.
    await waitFor(() => {
      expect(scrollIntoViewSpy).toHaveBeenCalledWith({ behavior: "smooth", block: "start" })
    })
  })

  it("still renders a short, single question cleanly inside the transcript scroll area", async () => {
    const oneQuestion: AgentBoardCardPendingQuestion[] = [
      {
        id: "q-solo",
        conversationId: CONV,
        runId: "run-1",
        header: null as unknown as string,
        question: "Proceed?",
        options: [{ label: "Yes" }, { label: "No" }],
        multiSelect: false,
        allowOther: false,
        status: "PENDING",
        answerText: null,
        createdAt: "2026-11-14T12:00:00.000Z",
      },
    ]
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.includes("/questions?")) {
          return new Response(JSON.stringify({ questions: oneQuestion }), { status: 200 })
        }
        return new Response(JSON.stringify({}), { status: 200 })
      }),
    )

    render(<AgentChat {...props()} />)
    await waitFor(() => expect(screen.getByText("Proceed?")).toBeVisible())
    const prompt = screen.getByTestId("chat-question-prompt")
    const mainPane = screen.getByTestId("main-conversation-pane")
    const scrollViewport = mainPane.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]')
    expect(scrollViewport?.contains(prompt)).toBe(true)
    expect(screen.getByRole("button", { name: "Yes" })).toBeVisible()
    expect(screen.getByRole("button", { name: "No" })).toBeVisible()
  })
})
