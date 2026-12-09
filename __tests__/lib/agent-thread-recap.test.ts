import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  DEFAULT_IDLE_RECAP_THRESHOLD_MS,
  MIN_RECAP_MESSAGE_COUNT,
  RECAP_BODY_MAX_CHARS,
  deriveThreadRecap,
  formatIdleDuration,
  idleThreadRecapEnabled,
  parseManagerNotesForRecap,
  resolveIdleRecapThresholdMs,
  resolveRecapReferenceTime,
  type DeriveThreadRecapInput,
} from "@/lib/agent-thread-recap"
import {
  dismissThreadRecap,
  getThreadRecap,
  recordThreadView,
} from "@/lib/agent-thread-recap-server"

const mockAuth = vi.fn()
const mockResolveAccess = vi.fn()
const mockGetPrisma = vi.fn()

vi.mock("@/auth", () => ({
  auth: () => mockAuth(),
}))

vi.mock("@/lib/agent-conversation-access", () => ({
  resolveConversationAccess: (...args: unknown[]) => mockResolveAccess(...args),
}))

vi.mock("@/lib/db", () => ({
  default: () => mockGetPrisma(),
}))

const WORKSPACE_ID = "11111111-1111-4111-8111-111111111111"
const CONVERSATION_ID = "22222222-2222-4222-8222-222222222222"
const USER_ID = "33333333-3333-4333-8333-333333333333"
const MSG_1 = "44444444-4444-4444-8444-444444444441"
const MSG_2 = "44444444-4444-4444-8444-444444444442"
const MSG_3 = "44444444-4444-4444-8444-444444444443"
const MSG_4 = "44444444-4444-4444-8444-444444444444"

function baseInput(overrides: Partial<DeriveThreadRecapInput> = {}): DeriveThreadRecapInput {
  const now = new Date("2026-12-09T12:00:00.000Z")
  return {
    now,
    thresholdMs: DEFAULT_IDLE_RECAP_THRESHOLD_MS,
    isRunning: false,
    hasPendingWakeup: false,
    archived: false,
    messageCount: 6,
    conversationUpdatedAt: new Date("2026-12-08T10:00:00.000Z"),
    lastViewedAt: new Date("2026-12-07T10:00:00.000Z"),
    reviewedAt: new Date("2026-12-07T10:00:00.000Z"),
    lastUserMessageAt: new Date("2026-12-07T09:30:00.000Z"),
    recapDismissedForUpdatedAt: null,
    managerNotes: [
      "v2 | state=awaiting_user | cursor=2026-12-08T10:00:00.000Z | verified=no",
      "Goal: Spec the idle-thread recap card (OPP-93 / SOL-157)",
      "Status: Added the dismiss-state section and posted a pending decision on the idle threshold.",
    ].join("\n"),
    managerNotesUpdatedAt: new Date("2026-12-08T10:00:00.000Z"),
    summary: "Fallback assistant excerpt",
    unreadMessageCount: 2,
    lastViewedMessageId: MSG_2,
    pendingDecisionCount: 1,
    hasProposedReply: false,
    prUrl: "https://github.com/rbcodelabs/compass/pull/752",
    ...overrides,
  }
}

describe("parseManagerNotesForRecap", () => {
  it("strips the v2 machine header and splits Goal + Status into clean plain text while preserving snake_case identifiers", () => {
    const parsed = parseManagerNotesForRecap(
      [
        "v2 | state=awaiting_user | cursor=2026-12-08T10:00:00.000Z | verified=no",
        "Goal: Ship **idle-thread recap** card",
        "Status: Implemented _migration_ 134_agent_thread_recap on agent_conversation_reviews and opened [PR #752](https://github.com/rbcodelabs/compass/pull/752).",
      ].join("\n"),
    )
    expect(parsed).toEqual({
      headline: "Ship idle-thread recap card",
      body: "Implemented migration 134_agent_thread_recap on agent_conversation_reviews and opened PR #752.",
    })
  })

  it("handles Goal-only, Status-only, freeform, and header-only notes", () => {
    expect(parseManagerNotesForRecap("v2 | state=done | cursor=123 | verified=yes\nGoal: Only goal")).toEqual({
      headline: null,
      body: "Only goal",
    })
    expect(parseManagerNotesForRecap("Status: Waiting for review")).toEqual({
      headline: null,
      body: "Waiting for review",
    })
    expect(parseManagerNotesForRecap("Freeform note line 1\nLine 2")).toEqual({
      headline: null,
      body: "Freeform note line 1 Line 2",
    })
    expect(parseManagerNotesForRecap("v2 | state=active | cursor=123 | verified=n/a")).toEqual({
      headline: null,
      body: null,
    })
    expect(parseManagerNotesForRecap(null)).toEqual({ headline: null, body: null })
  })
})

describe("formatIdleDuration & config helpers", () => {
  it("formats minutes, hours, and days cleanly", () => {
    expect(formatIdleDuration(30 * 60_000)).toBe("30 min")
    expect(formatIdleDuration(60 * 60_000)).toBe("1 hour")
    expect(formatIdleDuration(6 * 60 * 60_000)).toBe("6 hours")
    expect(formatIdleDuration(24 * 60 * 60_000)).toBe("1 day")
    expect(formatIdleDuration(50 * 60 * 60_000)).toBe("2 days")
  })

  it("parses COMPASS_IDLE_RECAP_THRESHOLD_HOURS and kill-switch safely", () => {
    expect(resolveIdleRecapThresholdMs({})).toBe(DEFAULT_IDLE_RECAP_THRESHOLD_MS)
    expect(resolveIdleRecapThresholdMs({ COMPASS_IDLE_RECAP_THRESHOLD_HOURS: "4" })).toBe(4 * 3600_000)
    expect(resolveIdleRecapThresholdMs({ COMPASS_IDLE_RECAP_THRESHOLD_HOURS: "-5" })).toBe(DEFAULT_IDLE_RECAP_THRESHOLD_MS)
    expect(resolveIdleRecapThresholdMs({ COMPASS_IDLE_RECAP_THRESHOLD_HOURS: "not-a-number" })).toBe(
      DEFAULT_IDLE_RECAP_THRESHOLD_MS,
    )
    expect(idleThreadRecapEnabled({})).toBe(true)
    expect(idleThreadRecapEnabled({ COMPASS_IDLE_THREAD_RECAP: "0" })).toBe(false)
    expect(idleThreadRecapEnabled({ COMPASS_IDLE_THREAD_RECAP: "1" })).toBe(true)
  })
})

describe("deriveThreadRecap", () => {
  it("returns a manager_notes recap with structured facts when eligible", () => {
    const recap = deriveThreadRecap(baseInput())
    expect(recap).toEqual({
      eligible: true,
      source: "manager_notes",
      headline: "Spec the idle-thread recap card (OPP-93 / SOL-157)",
      body: "Added the dismiss-state section and posted a pending decision on the idle threshold.",
      fullBody: null,
      isStaleNotes: false,
      idleSince: "2026-12-07T10:00:00.000Z",
      idleDurationLabel: "2 days",
      unreadMessageCount: 2,
      lastViewedMessageId: MSG_2,
      pendingDecisionCount: 1,
      hasProposedReply: false,
      prUrl: "https://github.com/rbcodelabs/compass/pull/752",
      watermarkUpdatedAt: "2026-12-08T10:00:00.000Z",
    })
  })

  it("suppresses recap when running, scheduled wakeup, archived, or below message floor", () => {
    expect(deriveThreadRecap(baseInput({ isRunning: true }))).toBeNull()
    expect(deriveThreadRecap(baseInput({ hasPendingWakeup: true }))).toBeNull()
    expect(deriveThreadRecap(baseInput({ archived: true }))).toBeNull()
    expect(deriveThreadRecap(baseInput({ messageCount: MIN_RECAP_MESSAGE_COUNT - 1 }))).toBeNull()
  })

  it("suppresses recap below the idle threshold and when already dismissed for current updatedAt", () => {
    expect(
      deriveThreadRecap(
        baseInput({
          lastViewedAt: new Date("2026-12-09T08:00:00.000Z"), // 4h ago vs 24h threshold
        }),
      ),
    ).toBeNull()

    expect(
      deriveThreadRecap(
        baseInput({
          recapDismissedForUpdatedAt: new Date("2026-12-08T10:00:00.000Z"),
        }),
      ),
    ).toBeNull()

    // Reappears once newer activity advances conversationUpdatedAt past the dismissed watermark.
    const reopened = deriveThreadRecap(
      baseInput({
        conversationUpdatedAt: new Date("2026-12-08T12:00:00.000Z"),
        recapDismissedForUpdatedAt: new Date("2026-12-08T10:00:00.000Z"),
      }),
    )
    expect(reopened).not.toBeNull()
    expect(reopened?.watermarkUpdatedAt).toBe("2026-12-08T12:00:00.000Z")
  })

  it("flags stale managerNotes when conversationUpdatedAt is newer than managerNotesUpdatedAt beyond grace", () => {
    const recap = deriveThreadRecap(
      baseInput({
        conversationUpdatedAt: new Date("2026-12-08T12:00:00.000Z"),
        managerNotesUpdatedAt: new Date("2026-12-08T10:00:00.000Z"),
      }),
    )
    expect(recap?.source).toBe("manager_notes")
    expect(recap?.isStaleNotes).toBe(true)
  })

  it("falls back to summary, then activity_only, and suppresses when there is zero signal", () => {
    const summaryRecap = deriveThreadRecap(baseInput({ managerNotes: null }))
    expect(summaryRecap?.source).toBe("summary")
    expect(summaryRecap?.headline).toBeNull()
    expect(summaryRecap?.body).toBe("Fallback assistant excerpt")

    const activityRecap = deriveThreadRecap(
      baseInput({ managerNotes: null, summary: null, unreadMessageCount: 3, pendingDecisionCount: 0 }),
    )
    expect(activityRecap?.source).toBe("activity_only")
    expect(activityRecap?.body).toBe("")
    expect(activityRecap?.unreadMessageCount).toBe(3)

    const emptyRecap = deriveThreadRecap(
      baseInput({
        managerNotes: null,
        summary: null,
        unreadMessageCount: 0,
        pendingDecisionCount: 0,
        hasProposedReply: false,
      }),
    )
    expect(emptyRecap).toBeNull()
  })

  it("ignores an immediate board-click reviewedAt when lastViewedAt is not yet recorded", () => {
    const now = new Date("2026-12-09T12:00:00.000Z")
    const ref = resolveRecapReferenceTime({
      now,
      lastViewedAt: null,
      reviewedAt: new Date("2026-12-09T11:59:55.000Z"), // 5s ago from clicking a board card
      lastUserMessageAt: new Date("2026-12-07T09:00:00.000Z"),
      conversationUpdatedAt: new Date("2026-12-08T10:00:00.000Z"),
    })
    expect(ref.toISOString()).toBe("2026-12-07T09:00:00.000Z")
  })

  it("clips long recap bodies to RECAP_BODY_MAX_CHARS and preserves fullBody for expand-in-place", () => {
    const longStatus = "A".repeat(RECAP_BODY_MAX_CHARS + 50)
    const recap = deriveThreadRecap(baseInput({ managerNotes: `Status: ${longStatus}` }))
    expect(recap?.body.length).toBeLessThanOrEqual(RECAP_BODY_MAX_CHARS)
    expect(recap?.body.endsWith("…")).toBe(true)
    expect(recap?.fullBody).toBe(longStatus)
  })
})

describe("server data layer (getThreadRecap, recordThreadView, dismissThreadRecap)", () => {
  function makeMockPrisma(overrides: Record<string, unknown> = {}) {
    return {
      agentConversation: {
        findFirst: vi.fn().mockResolvedValue({
          id: CONVERSATION_ID,
          updatedAt: new Date("2026-12-08T10:00:00.000Z"),
          archivedAt: null,
          summary: "Implemented the first draft.",
          prUrl: null,
          _count: { messages: 4 },
          runs: [{ status: "SUCCEEDED" }],
        }),
      },
      agentConversationReview: {
        findUnique: vi.fn().mockResolvedValue({
          reviewedAt: new Date("2026-12-07T10:00:00.000Z"),
          lastViewedAt: new Date("2026-12-07T10:00:00.000Z"),
          lastViewedMessageId: MSG_2,
          recapDismissedForUpdatedAt: null,
        }),
        upsert: vi.fn().mockResolvedValue({}),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      agentConversationSupervision: {
        findUnique: vi.fn().mockResolvedValue({
          managerNotes: "v2 | state=awaiting_user | cursor=2026-12-08T10:00:00.000Z | verified=no\nGoal: Build recap\nStatus: Ready for review.",
          managerNotesUpdatedAt: new Date("2026-12-08T10:00:00.000Z"),
          proposedReplyText: null,
        }),
      },
      agentInboxItem: {
        count: vi.fn().mockResolvedValue(1),
      },
      agentScheduledWakeup: {
        findFirst: vi.fn().mockResolvedValue(null),
      },
      agentMessage: {
        findMany: vi.fn().mockResolvedValue([
          { id: MSG_1, role: "user", createdAt: new Date("2026-12-07T09:00:00.000Z"), authorUserId: USER_ID },
          { id: MSG_2, role: "assistant", createdAt: new Date("2026-12-07T09:30:00.000Z"), authorUserId: null },
          { id: MSG_3, role: "user", createdAt: new Date("2026-12-08T09:00:00.000Z"), authorUserId: USER_ID },
          { id: MSG_4, role: "assistant", createdAt: new Date("2026-12-08T10:00:00.000Z"), authorUserId: null },
        ]),
        findFirst: vi.fn().mockResolvedValue({ id: MSG_4, content: "Latest assistant reply" }),
      },
      ...overrides,
    }
  }

  beforeEach(() => {
    vi.clearAllMocks()
    mockResolveAccess.mockResolvedValue({ ownerUserId: USER_ID })
  })

  afterEach(() => {
    delete process.env.COMPASS_IDLE_THREAD_RECAP
  })

  it("refuses unauthorized callers without leaking existence", async () => {
    mockResolveAccess.mockResolvedValue(null)
    const prisma = makeMockPrisma()

    expect(
      await getThreadRecap(prisma as never, {
        conversationId: CONVERSATION_ID,
        workspaceId: WORKSPACE_ID,
        userId: USER_ID,
      }),
    ).toBeNull()

    expect(
      await recordThreadView(prisma as never, {
        conversationId: CONVERSATION_ID,
        workspaceId: WORKSPACE_ID,
        userId: USER_ID,
      }),
    ).toEqual({ ok: false, reason: "not_found" })

    expect(
      await dismissThreadRecap(prisma as never, {
        conversationId: CONVERSATION_ID,
        workspaceId: WORKSPACE_ID,
        userId: USER_ID,
        watermarkUpdatedAt: new Date("2026-12-08T10:00:00.000Z"),
      }),
    ).toEqual({ ok: false, reason: "not_found" })
  })

  it("anchors unread count to lastViewedMessageId and degrades cleanly when migration 134 is unapplied (P2022)", async () => {
    const prisma = makeMockPrisma()
    const result = await getThreadRecap(prisma as never, {
      conversationId: CONVERSATION_ID,
      workspaceId: WORKSPACE_ID,
      userId: USER_ID,
      now: new Date("2026-12-09T12:00:00.000Z"),
    })
    expect(result?.recap?.unreadMessageCount).toBe(2)
    expect(result?.recap?.lastViewedMessageId).toBe(MSG_2)
    expect(result?.recap?.source).toBe("manager_notes")

    // Simulate migration 134 not yet applied: first select throws P2022, legacy select returns reviewedAt.
    prisma.agentConversationReview.findUnique
      .mockRejectedValueOnce({ code: "P2022" })
      .mockResolvedValueOnce({ reviewedAt: new Date("2026-12-07T10:00:00.000Z") })

    const fallbackResult = await getThreadRecap(prisma as never, {
      conversationId: CONVERSATION_ID,
      workspaceId: WORKSPACE_ID,
      userId: USER_ID,
      now: new Date("2026-12-09T12:00:00.000Z"),
    })
    expect(fallbackResult?.recap?.unreadMessageCount).toBe(2)
    expect(fallbackResult?.recap?.lastViewedMessageId).toBe(MSG_2)
  })

  it("records view watermark and handles P2002 race and P2022 unavailability", async () => {
    const prisma = makeMockPrisma()
    const ok = await recordThreadView(prisma as never, {
      conversationId: CONVERSATION_ID,
      workspaceId: WORKSPACE_ID,
      userId: USER_ID,
      lastViewedMessageId: MSG_4,
    })
    expect(ok).toEqual({ ok: true })
    expect(prisma.agentConversationReview.upsert).toHaveBeenCalledTimes(1)

    prisma.agentConversationReview.upsert.mockRejectedValueOnce({ code: "P2002" })
    const raced = await recordThreadView(prisma as never, {
      conversationId: CONVERSATION_ID,
      workspaceId: WORKSPACE_ID,
      userId: USER_ID,
    })
    expect(raced).toEqual({ ok: true })
    expect(prisma.agentConversationReview.updateMany).toHaveBeenCalledTimes(1)

    prisma.agentConversationReview.upsert.mockRejectedValueOnce({ code: "P2022" })
    const preMigration = await recordThreadView(prisma as never, {
      conversationId: CONVERSATION_ID,
      workspaceId: WORKSPACE_ID,
      userId: USER_ID,
    })
    expect(preMigration).toEqual({ ok: false, reason: "unavailable" })
  })

  it("persists monotonic recap dismissal watermarks", async () => {
    const prisma = makeMockPrisma()
    prisma.agentConversationReview.findUnique.mockResolvedValueOnce({
      recapDismissedForUpdatedAt: new Date("2026-12-08T12:00:00.000Z"),
    })
    const olderWatermark = new Date("2026-12-08T10:00:00.000Z")
    await dismissThreadRecap(prisma as never, {
      conversationId: CONVERSATION_ID,
      workspaceId: WORKSPACE_ID,
      userId: USER_ID,
      watermarkUpdatedAt: olderWatermark,
    })
    expect(prisma.agentConversationReview.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        update: expect.objectContaining({
          recapDismissedForUpdatedAt: new Date("2026-12-08T12:00:00.000Z"),
        }),
      }),
    )
  })
})

describe("recap API route (/api/agent/conversations/[conversationId]/recap)", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockAuth.mockResolvedValue({ user: { id: USER_ID } })
    mockResolveAccess.mockResolvedValue({ ownerUserId: USER_ID })
  })

  it("enforces auth, UUID validation, and 404 on unauthorized access", async () => {
    const { GET, POST } = await import("@/app/api/agent/conversations/[conversationId]/recap/route")

    mockAuth.mockResolvedValueOnce(null)
    const unauth = await GET(new Request(`http://localhost/api/agent/conversations/${CONVERSATION_ID}/recap?workspaceId=${WORKSPACE_ID}`), {
      params: Promise.resolve({ conversationId: CONVERSATION_ID }),
    })
    expect(unauth.status).toBe(401)

    const badWs = await GET(new Request(`http://localhost/api/agent/conversations/${CONVERSATION_ID}/recap`), {
      params: Promise.resolve({ conversationId: CONVERSATION_ID }),
    })
    expect(badWs.status).toBe(400)

    const badConv = await GET(new Request(`http://localhost/api/agent/conversations/not-a-uuid/recap?workspaceId=${WORKSPACE_ID}`), {
      params: Promise.resolve({ conversationId: "not-a-uuid" }),
    })
    expect(badConv.status).toBe(404)

    mockResolveAccess.mockResolvedValueOnce(null)
    mockGetPrisma.mockReturnValue({})
    const denied = await POST(
      new Request(`http://localhost/api/agent/conversations/${CONVERSATION_ID}/recap`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "view", workspaceId: WORKSPACE_ID }),
      }),
      { params: Promise.resolve({ conversationId: CONVERSATION_ID }) },
    )
    expect(denied.status).toBe(404)

    const badPayload = await POST(
      new Request(`http://localhost/api/agent/conversations/${CONVERSATION_ID}/recap`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "unknown", workspaceId: WORKSPACE_ID }),
      }),
      { params: Promise.resolve({ conversationId: CONVERSATION_ID }) },
    )
    expect(badPayload.status).toBe(400)
  })
})
