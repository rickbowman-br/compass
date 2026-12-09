// @vitest-environment jsdom
// Regression test for FB-8 / TASK-232: AskUserQuestion cards used to render in
// the pinned composer footer with unconstrained height inside an overflow-hidden
// ancestor, clipping lower options and the Submit button off-screen on both
// mobile and desktop. QuestionPromptCard now lives inside the main transcript
// ScrollArea so it scrolls naturally with the conversation while the composer
// stays pinned and reachable below it.
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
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

/** Minimal IntersectionObserver: tests drive visibility of observed elements explicitly. */
let observers: { cb: IntersectionObserverCallback; targets: Element[] }[] = []
class FakeIntersectionObserver {
  private rec: { cb: IntersectionObserverCallback; targets: Element[] }
  constructor(cb: IntersectionObserverCallback) {
    this.rec = { cb, targets: [] }
    observers.push(this.rec)
  }
  observe(el: Element) { this.rec.targets.push(el) }
  unobserve() {}
  disconnect() { observers = observers.filter((o) => o !== this.rec) }
  takeRecords() { return [] }
}
function setCardVisible(visible: boolean) {
  for (const o of observers) {
    for (const el of o.targets) {
      if (el.getAttribute("data-testid") === "chat-question-prompt-host") {
        act(() => o.cb([{ isIntersecting: visible, target: el } as IntersectionObserverEntry], {} as IntersectionObserver))
      }
    }
  }
}

const CHILD_RUN = {
  id: "child-1", conversationId: CONV, runId: "run-1", nativeAgentId: "native-1", parentChildRunId: null, parentNativeAgentId: null,
  role: "Explore", description: "Look around", status: "RUNNING", currentActivity: null, stepCount: 0, steps: [], resultSummary: null,
  startedAt: "2026-11-14T12:00:00.000Z", finishedAt: null, updatedAt: "2026-11-14T12:00:00.000Z",
}

function stubFetch(extra: { childRuns?: unknown[] } = {}) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (url.includes("/questions?")) return new Response(JSON.stringify({ questions: manyQuestions }), { status: 200 })
      if (url.includes("/child-runs?")) return new Response(JSON.stringify({ childRuns: extra.childRuns ?? [] }), { status: 200 })
      return new Response(JSON.stringify({}), { status: 200 })
    }),
  )
}

/** scrollIntoView calls whose target is the question card host. */
const cardScrolls = () => scrollIntoViewSpy.mock.contexts.filter((el) => (el as HTMLElement)?.getAttribute?.("data-testid") === "chat-question-prompt-host")

beforeEach(() => {
  observers = []
  scrollIntoViewSpy = vi.fn()
  Element.prototype.scrollIntoView = scrollIntoViewSpy as unknown as typeof Element.prototype.scrollIntoView
  vi.stubGlobal("IntersectionObserver", FakeIntersectionObserver)
  stubFetch()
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

  it("moves focus to a labelled question group and announces it when the question appears", async () => {
    render(<AgentChat {...props()} />)
    const host = await screen.findByTestId("chat-question-prompt-host")
    expect(host).toHaveAccessibleName("Question waiting for your answer")
    await waitFor(() => expect(host).toHaveFocus())
    expect(screen.getByText(/4 questions are waiting for your answer/i)).toBeInTheDocument()
    // The card sits before the composer in DOM order, so Tab from the card reaches its own controls, then the composer.
    const composer = screen.getByRole("textbox")
    expect(host.compareDocumentPosition(composer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it("does not steal focus from a half-typed message", async () => {
    render(<AgentChat {...props()} />)
    const composer = screen.getByRole("textbox")
    fireEvent.change(composer, { target: { value: "draft reply" } })
    const host = await screen.findByTestId("chat-question-prompt-host")
    await waitFor(() => expect(cardScrolls().length).toBeGreaterThan(0))
    expect(host).not.toHaveFocus()
  })

  it("shows a footer chip only when the card is off-screen, and the chip scrolls back to it", async () => {
    render(<AgentChat {...props()} />)
    await screen.findByTestId("chat-question-prompt-host")
    expect(screen.queryByTestId("chat-question-waiting-chip")).toBeNull()
    setCardVisible(false)
    const chip = await screen.findByTestId("chat-question-waiting-chip")
    const before = cardScrolls().length
    fireEvent.click(chip)
    expect(cardScrolls().length).toBe(before + 1)
    setCardVisible(true)
    await waitFor(() => expect(screen.queryByTestId("chat-question-waiting-chip")).toBeNull())
  })

  it("keeps the card reachable when a child run hides the transcript: no scroll while hidden, chip returns to the card", async () => {
    stubFetch({ childRuns: [CHILD_RUN] })
    render(<AgentChat {...props({ initialChildRunId: "child-1" })} />)
    const chip = await screen.findByTestId("chat-question-waiting-chip")
    const mainPane = screen.getByTestId("main-conversation-pane")
    expect(mainPane).toHaveClass("hidden")
    expect(cardScrolls()).toHaveLength(0)

    fireEvent.click(chip)
    await waitFor(() => expect(mainPane).not.toHaveClass("hidden"))
    await waitFor(() => expect(cardScrolls().length).toBeGreaterThan(0))
    await waitFor(() => expect(screen.getByTestId("chat-question-prompt-host")).toHaveFocus())
  })

  it("does not re-scroll the card, or yank a tall card to its end, on later transcript updates once the reader has moved", async () => {
    const view = render(<AgentChat {...props()} />)
    await screen.findByTestId("chat-question-prompt-host")
    await waitFor(() => expect(cardScrolls()).toHaveLength(1))

    // The reader scrolls up inside the transcript viewport.
    const viewport = screen.getByTestId("main-conversation-pane").querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]')!
    Object.defineProperty(viewport, "scrollHeight", { configurable: true, value: 2000 })
    Object.defineProperty(viewport, "clientHeight", { configurable: true, value: 500 })
    Object.defineProperty(viewport, "scrollTop", { configurable: true, value: 300 })
    fireEvent.scroll(viewport)

    const total = scrollIntoViewSpy.mock.calls.length
    view.rerender(<AgentChat {...props({ initialMessages: [{ id: "m-new", role: "user" as const, content: "later", authorUserId: "user-2", authorName: "Lee" }] })} />)
    await screen.findByText("later")
    expect(scrollIntoViewSpy.mock.calls.length).toBe(total)
    expect(cardScrolls()).toHaveLength(1)
  })

  it("still follows the end of the transcript on updates while the reader is pinned to the bottom", async () => {
    const view = render(<AgentChat {...props()} />)
    await screen.findByTestId("chat-question-prompt-host")
    await waitFor(() => expect(cardScrolls()).toHaveLength(1))
    const total = scrollIntoViewSpy.mock.calls.length
    view.rerender(<AgentChat {...props({ initialMessages: [{ id: "m-new", role: "user" as const, content: "later", authorUserId: "user-2", authorName: "Lee" }] })} />)
    await screen.findByText("later")
    expect(scrollIntoViewSpy.mock.calls.length).toBeGreaterThan(total)
  })

  it("honors a deep-linked message: a pending question does not scroll the page away from it", async () => {
    const messages = [
      { id: "m-root", role: "user" as const, content: "first", authorUserId: "user-2", authorName: "Lee" },
      { id: "m-reply", role: "user" as const, content: "second", authorUserId: "user-1", authorName: "Rick" },
    ]
    render(<AgentChat {...props({ initialMessages: messages, focusMessageId: "m-root" })} />)
    await screen.findByTestId("chat-question-prompt-host")
    await screen.findAllByTestId("conversation-message")
    expect(cardScrolls()).toHaveLength(0)
    expect(screen.getByTestId("chat-question-prompt-host")).not.toHaveFocus()
    // The signal is the chip once the card is known to be off-screen.
    setCardVisible(false)
    expect(await screen.findByTestId("chat-question-waiting-chip")).toBeInTheDocument()
  })
})
