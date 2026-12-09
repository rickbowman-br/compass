// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { ThreadRecapCard } from "@/components/agent/thread-recap-card"
import type { ThreadRecapDTO } from "@/lib/agent-thread-recap"

function makeRecap(overrides: Partial<ThreadRecapDTO> = {}): ThreadRecapDTO {
  return {
    eligible: true,
    source: "manager_notes",
    headline: "Spec the idle-thread recap card (OPP-93 / SOL-157)",
    body: "Added the dismiss-state section and posted a pending decision on the idle threshold.",
    fullBody: null,
    isStaleNotes: false,
    idleSince: "2026-12-07T10:00:00.000Z",
    idleDurationLabel: "2 days",
    unreadMessageCount: 3,
    lastViewedMessageId: "44444444-4444-4444-8444-444444444442",
    pendingDecisionCount: 1,
    hasProposedReply: true,
    prUrl: "https://github.com/rbcodelabs/compass/pull/752",
    watermarkUpdatedAt: "2026-12-08T10:00:00.000Z",
    ...overrides,
  }
}

describe("ThreadRecapCard interaction and composer coexistence", () => {
  afterEach(() => {
    cleanup()
  })

  it("collapses to a single-line Show recap chip when collapsedByDefault is true and expands on click", () => {
    const onEngage = vi.fn()
    const onDismiss = vi.fn()

    render(
      <ThreadRecapCard
        recap={makeRecap()}
        collapsedByDefault
        onDismiss={onDismiss}
        onEngage={onEngage}
      />,
    )

    expect(screen.getByTestId("thread-recap-collapsed-chip")).toBeTruthy()
    expect(screen.queryByTestId("thread-recap-card")).toBeNull()

    fireEvent.click(screen.getByTestId("thread-recap-expand-chip"))
    expect(screen.getByTestId("thread-recap-card")).toBeTruthy()
    expect(onEngage).toHaveBeenCalledWith("expand")

    fireEvent.click(screen.getByTestId("thread-recap-dismiss"))
    expect(onDismiss).toHaveBeenCalledTimes(1)
  })

  it("toggles long truncated recap bodies in place and wires unread jump + duplicate-pill suppression", () => {
    const onJumpToUnread = vi.fn()
    const onEngage = vi.fn()
    const fullText = "Full expanded status text with all details preserved."

    render(
      <ThreadRecapCard
        recap={makeRecap({ body: "Short truncated preview…", fullBody: fullText, isStaleNotes: true })}
        hideDecisionPill
        hideProposedReplyPill
        onDismiss={vi.fn()}
        onJumpToUnread={onJumpToUnread}
        onEngage={onEngage}
      />,
    )

    expect(screen.getByTestId("thread-recap-body").textContent).toBe("Short truncated preview…")
    expect(screen.getByTestId("thread-recap-stale-note")).toBeTruthy()
    expect(screen.queryByTestId("thread-recap-decision-pill")).toBeNull()
    expect(screen.queryByTestId("thread-recap-proposed-reply-pill")).toBeNull()

    fireEvent.click(screen.getByTestId("thread-recap-toggle-more"))
    expect(screen.getByTestId("thread-recap-body").textContent).toBe(fullText)
    expect(onEngage).toHaveBeenCalledWith("expand")

    fireEvent.click(screen.getByTestId("thread-recap-unread-pill"))
    expect(onJumpToUnread).toHaveBeenCalledTimes(1)
    expect(onEngage).toHaveBeenCalledWith("jump_unread")
  })
})
