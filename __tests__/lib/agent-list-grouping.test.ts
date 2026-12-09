import { describe, expect, it } from "vitest"
import { groupConversationsByStatus, sortConversationsByCreated } from "@/lib/agent-board"

const row = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  title: id,
  messageCount: 2,
  runStatus: null,
  lastActivityAt: "2026-10-24T10:00:00.000Z",
  reviewedAt: "2026-10-24T11:00:00.000Z",
  ...over,
})

describe("sortConversationsByCreated", () => {
  it("sorts newest createdAt first and stays spatially stable when status or activity changes", () => {
    const initial = [
      row("oldest", { createdAt: "2026-10-20T09:00:00.000Z", lastActivityAt: "2026-10-24T12:00:00.000Z", runStatus: "RUNNING" }),
      row("newest", { createdAt: "2026-10-24T09:00:00.000Z", lastActivityAt: "2026-10-24T09:05:00.000Z", runStatus: null }),
      row("middle", { createdAt: "2026-10-22T09:00:00.000Z", lastActivityAt: "2026-10-22T09:30:00.000Z", reviewedAt: null }),
    ]
    expect(sortConversationsByCreated(initial).map((c) => c.id)).toEqual(["newest", "middle", "oldest"])

    // Simulate live updates: oldest finishes and needs attention, middle starts running, newest gets a new reply.
    const updated = [
      { ...initial[0], runStatus: null, lastActivityAt: "2026-10-24T15:00:00.000Z", reviewedAt: null },
      { ...initial[1], runStatus: "RUNNING", lastActivityAt: "2026-10-24T15:01:00.000Z" },
      { ...initial[2], runStatus: "RUNNING", lastActivityAt: "2026-10-24T15:02:00.000Z" },
    ]
    expect(sortConversationsByCreated(updated).map((c) => c.id)).toEqual(["newest", "middle", "oldest"])
  })

  it("places rows with createdAt before rows lacking it and preserves relative order when missing", () => {
    const list = [
      row("no-date-a"),
      row("dated-older", { createdAt: "2026-10-21T00:00:00.000Z" }),
      row("no-date-b"),
      row("dated-newer", { createdAt: "2026-10-23T00:00:00.000Z" }),
    ]
    expect(sortConversationsByCreated(list).map((c) => c.id)).toEqual([
      "dated-newer",
      "dated-older",
      "no-date-a",
      "no-date-b",
    ])
  })
})

describe("groupConversationsByStatus", () => {
  it("returns null without status data so the rail keeps a flat list", () => {
    expect(groupConversationsByStatus([{ id: "a", title: "a" }])).toBeNull()
    expect(groupConversationsByStatus([])).toBeNull()
  })

  it("groups working first and sorts each group by most recent activity", () => {
    const groups = groupConversationsByStatus([
      row("old-done"),
      row("failed", { runStatus: "FAILED" }),
      row("run-old", { runStatus: "RUNNING", lastActivityAt: "2026-10-24T09:00:00.000Z" }),
      row("run-new", { runStatus: "RUNNING", lastActivityAt: "2026-10-24T12:00:00.000Z" }),
      row("unread", { reviewedAt: null }),
    ])!
    expect(groups.map((g) => g.id)).toEqual(["working", "new", "done", "failed"])
    expect(groups[0].items.map((c) => c.id)).toEqual(["run-new", "run-old"])
  })
})

describe("open conversation", () => {
  it("lands in Done when its reviewedAt is set to its last activity", () => {
    const unread = row("open", { reviewedAt: null })
    const asOpened = { ...unread, reviewedAt: unread.lastActivityAt }
    expect(groupConversationsByStatus([unread])![0].id).toBe("new")
    expect(groupConversationsByStatus([asOpened])![0].id).toBe("done")
  })
})
