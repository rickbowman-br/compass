/**
 * Server-side data access for the idle-thread Recap card (OPP-93 / SOL-157).
 *
 * Security & tenancy invariants:
 *   - Every read and write authorizes via `resolveConversationAccess(prisma, { conversationId, workspaceId, userId })`.
 *     Unauthorized or missing threads return `null` / `"not_found"` (routes respond 404, never leaking existence).
 *   - Every view/dismissal watermark is strictly scoped per `(conversationId, userId)` in `agent_conversation_reviews`.
 *   - Gracefully tolerates migrations `109`, `121`, `122`, or `134` being unapplied (`P2021` / `P2022`).
 *   - UI-only: never called from or injected into any agent prompt or run context.
 */

import type { AppPrismaClient } from "@/lib/db"
import { isMissingTable } from "@/lib/batched-delete"
import { resolveConversationAccess } from "@/lib/agent-conversation-access"
import { deriveConversationSummary, extractLatestPrUrl } from "@/lib/agent-card-derive"
import {
  deriveThreadRecap,
  idleThreadRecapEnabled,
  resolveIdleRecapThresholdMs,
  resolveRecapReferenceTime,
  type ThreadRecapDTO,
} from "@/lib/agent-thread-recap"

function isMissingSchemaObject(error: unknown): boolean {
  if (isMissingTable(error)) return true
  if (typeof error !== "object" || error === null) return false
  const code = (error as { code?: unknown }).code
  return code === "P2022" || code === "42703"
}

function isUniqueViolation(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && (error as { code?: unknown }).code === "P2002"
}

type ReviewWatermark = {
  reviewedAt: Date | null
  lastViewedAt: Date | null
  lastViewedMessageId: string | null
  recapDismissedForUpdatedAt: Date | null
}

async function loadReviewWatermark(
  prisma: AppPrismaClient,
  conversationId: string,
  userId: string,
): Promise<ReviewWatermark> {
  try {
    const row = await prisma.agentConversationReview.findUnique({
      where: { conversationId_userId: { conversationId, userId } },
      select: {
        reviewedAt: true,
        lastViewedAt: true,
        lastViewedMessageId: true,
        recapDismissedForUpdatedAt: true,
      },
    })
    return {
      reviewedAt: row?.reviewedAt ?? null,
      lastViewedAt: row?.lastViewedAt ?? null,
      lastViewedMessageId: row?.lastViewedMessageId ?? null,
      recapDismissedForUpdatedAt: row?.recapDismissedForUpdatedAt ?? null,
    }
  } catch (error) {
    if (!isMissingSchemaObject(error)) throw error
    // Pre-134 fallback: migration 109 may exist without the three new nullable recap columns.
    try {
      const legacy = await prisma.agentConversationReview.findUnique({
        where: { conversationId_userId: { conversationId, userId } },
        select: { reviewedAt: true },
      })
      return {
        reviewedAt: legacy?.reviewedAt ?? null,
        lastViewedAt: null,
        lastViewedMessageId: null,
        recapDismissedForUpdatedAt: null,
      }
    } catch (legacyError) {
      if (!isMissingSchemaObject(legacyError)) throw legacyError
      return {
        reviewedAt: null,
        lastViewedAt: null,
        lastViewedMessageId: null,
        recapDismissedForUpdatedAt: null,
      }
    }
  }
}

export type GetThreadRecapResult = {
  recap: ThreadRecapDTO | null
}

/**
 * Computes the pre-visit `ThreadRecapDTO` for `(conversationId, workspaceId, userId)`.
 * Returns `null` when the caller cannot access the conversation (route should return 404).
 */
export async function getThreadRecap(
  prisma: AppPrismaClient,
  input: {
    conversationId: string
    workspaceId: string
    userId: string
    now?: Date
    thresholdMs?: number
  },
): Promise<GetThreadRecapResult | null> {
  const access = await resolveConversationAccess(prisma, {
    conversationId: input.conversationId,
    workspaceId: input.workspaceId,
    userId: input.userId,
  })
  if (!access) return null

  if (!idleThreadRecapEnabled()) {
    return { recap: null }
  }

  const now = input.now ?? new Date()
  const thresholdMs = input.thresholdMs ?? resolveIdleRecapThresholdMs()

  const [conversation, review, supervision, pendingDecisionCount, pendingWakeup, messageRows] = await Promise.all([
    prisma.agentConversation.findFirst({
      where: { id: input.conversationId, workspaceId: input.workspaceId },
      select: {
        id: true,
        updatedAt: true,
        archivedAt: true,
        summary: true,
        prUrl: true,
        _count: { select: { messages: true } },
        runs: {
          orderBy: { createdAt: "desc" },
          take: 1,
          select: { status: true },
        },
      },
    }),
    loadReviewWatermark(prisma, input.conversationId, input.userId),
    (async () => {
      try {
        return await prisma.agentConversationSupervision.findUnique({
          where: {
            conversationId_supervisorUserId: {
              conversationId: input.conversationId,
              supervisorUserId: input.userId,
            },
          },
          select: {
            managerNotes: true,
            managerNotesUpdatedAt: true,
            proposedReplyText: true,
          },
        })
      } catch (error) {
        if (!isMissingSchemaObject(error)) throw error
        return null
      }
    })(),
    (async () => {
      try {
        return await prisma.agentInboxItem.count({
          where: {
            workspaceId: input.workspaceId,
            conversationId: input.conversationId,
            recipientUserId: input.userId,
            kind: "DECISION",
            status: "PENDING",
          },
        })
      } catch (error) {
        if (!isMissingSchemaObject(error)) throw error
        return 0
      }
    })(),
    (async () => {
      try {
        const row = await prisma.agentScheduledWakeup.findFirst({
          where: {
            workspaceId: input.workspaceId,
            conversationId: input.conversationId,
            status: "PENDING",
          },
          select: { id: true },
        })
        return Boolean(row)
      } catch (error) {
        if (!isMissingSchemaObject(error)) throw error
        return false
      }
    })(),
    prisma.agentMessage.findMany({
      where: { conversationId: input.conversationId },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      select: {
        id: true,
        role: true,
        createdAt: true,
        authorUserId: true,
      },
    }),
  ])

  if (!conversation) return null

  const latestRunStatus = conversation.runs[0]?.status ?? null
  const isRunning = latestRunStatus === "QUEUED" || latestRunStatus === "RUNNING"

  let lastUserMessageAt: Date | null = null
  for (let i = messageRows.length - 1; i >= 0; i--) {
    const row = messageRows[i]
    if (row.role === "user" && (row.authorUserId === input.userId || row.authorUserId === null)) {
      lastUserMessageAt = row.createdAt
      break
    }
  }

  const referenceTime = resolveRecapReferenceTime({
    now,
    lastViewedAt: review.lastViewedAt,
    reviewedAt: review.reviewedAt,
    lastUserMessageAt,
    conversationUpdatedAt: conversation.updatedAt,
  })

  // Anchor unread count and timeline divider to the caller's last viewed message when present;
  // otherwise derive them from messages created after `referenceTime`.
  let unreadMessageCount = 0
  let anchorMessageId: string | null = null
  let anchoredById = false
  if (review.lastViewedMessageId) {
    const idx = messageRows.findIndex((m) => m.id === review.lastViewedMessageId)
    if (idx >= 0) {
      anchoredById = true
      unreadMessageCount = messageRows.length - 1 - idx
      anchorMessageId = unreadMessageCount > 0 ? messageRows[idx].id : null
    }
  }
  if (!anchoredById) {
    let lastSeenIdx = -1
    for (let i = 0; i < messageRows.length; i++) {
      if (messageRows[i].createdAt.getTime() <= referenceTime.getTime()) {
        lastSeenIdx = i
      } else {
        break
      }
    }
    if (lastSeenIdx < messageRows.length - 1) {
      unreadMessageCount = messageRows.length - 1 - lastSeenIdx
      anchorMessageId = lastSeenIdx >= 0 ? messageRows[lastSeenIdx].id : null
    }
  }

  let summary = conversation.summary ?? null
  let prUrl = conversation.prUrl ?? null

  if (!summary && !supervision?.managerNotes?.trim()) {
    const latestAssistant = await prisma.agentMessage.findFirst({
      where: { conversationId: input.conversationId, role: "assistant" },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      select: { content: true },
    })
    if (latestAssistant?.content) {
      summary = deriveConversationSummary(latestAssistant.content)
      if (!prUrl) prUrl = extractLatestPrUrl(latestAssistant.content)
    }
  }

  const recap = deriveThreadRecap({
    now,
    thresholdMs,
    isRunning,
    hasPendingWakeup: pendingWakeup,
    archived: conversation.archivedAt != null,
    messageCount: conversation._count.messages,
    conversationUpdatedAt: conversation.updatedAt,
    lastViewedAt: review.lastViewedAt,
    reviewedAt: review.reviewedAt,
    lastUserMessageAt,
    recapDismissedForUpdatedAt: review.recapDismissedForUpdatedAt,
    managerNotes: supervision?.managerNotes ?? null,
    managerNotesUpdatedAt: supervision?.managerNotesUpdatedAt ?? null,
    summary,
    unreadMessageCount,
    lastViewedMessageId: anchorMessageId,
    pendingDecisionCount,
    hasProposedReply: Boolean(supervision?.proposedReplyText?.trim()),
    prUrl,
  })

  return { recap }
}

export type ThreadRecapMutationResult = { ok: true } | { ok: false; reason: "not_found" | "unavailable" }

/**
 * Records the caller's dwell/view watermark (`lastViewedAt`, `lastViewedMessageId`) for an agent
 * conversation without disturbing any existing `recapDismissedForUpdatedAt` watermark.
 */
export async function recordThreadView(
  prisma: AppPrismaClient,
  input: {
    conversationId: string
    workspaceId: string
    userId: string
    lastViewedMessageId?: string | null
    now?: Date
  },
): Promise<ThreadRecapMutationResult> {
  const access = await resolveConversationAccess(prisma, {
    conversationId: input.conversationId,
    workspaceId: input.workspaceId,
    userId: input.userId,
  })
  if (!access) return { ok: false, reason: "not_found" }

  const now = input.now ?? new Date()

  // Resolve the latest message ID on the server if none was supplied (or verify a supplied ID belongs to this thread).
  let verifiedMessageId: string | null = null
  if (input.lastViewedMessageId) {
    const found = await prisma.agentMessage.findFirst({
      where: { id: input.lastViewedMessageId, conversationId: input.conversationId },
      select: { id: true },
    })
    verifiedMessageId = found?.id ?? null
  }
  if (!verifiedMessageId) {
    const latest = await prisma.agentMessage.findFirst({
      where: { conversationId: input.conversationId },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      select: { id: true },
    })
    verifiedMessageId = latest?.id ?? null
  }

  try {
    await prisma.agentConversationReview.upsert({
      where: {
        conversationId_userId: {
          conversationId: input.conversationId,
          userId: input.userId,
        },
      },
      create: {
        conversationId: input.conversationId,
        workspaceId: input.workspaceId,
        userId: input.userId,
        reviewedAt: now,
        lastViewedAt: now,
        lastViewedMessageId: verifiedMessageId,
        createdAt: now,
        updatedAt: now,
      },
      update: {
        lastViewedAt: now,
        ...(verifiedMessageId ? { lastViewedMessageId: verifiedMessageId } : {}),
        updatedAt: now,
      },
    })
    return { ok: true }
  } catch (error) {
    if (isUniqueViolation(error)) {
      await prisma.agentConversationReview.updateMany({
        where: {
          conversationId: input.conversationId,
          workspaceId: input.workspaceId,
          userId: input.userId,
        },
        data: {
          lastViewedAt: now,
          ...(verifiedMessageId ? { lastViewedMessageId: verifiedMessageId } : {}),
          updatedAt: now,
        },
      })
      return { ok: true }
    }
    if (isMissingSchemaObject(error)) return { ok: false, reason: "unavailable" }
    throw error
  }
}

/**
 * Persists a per-user recap dismissal watermark (`recapDismissedForUpdatedAt`) so the recap card
 * stays hidden until subsequent thread activity advances `conversation.updatedAt`.
 */
export async function dismissThreadRecap(
  prisma: AppPrismaClient,
  input: {
    conversationId: string
    workspaceId: string
    userId: string
    watermarkUpdatedAt: Date
    now?: Date
  },
): Promise<ThreadRecapMutationResult> {
  const access = await resolveConversationAccess(prisma, {
    conversationId: input.conversationId,
    workspaceId: input.workspaceId,
    userId: input.userId,
  })
  if (!access) return { ok: false, reason: "not_found" }

  const now = input.now ?? new Date()

  try {
    const existing = await prisma.agentConversationReview.findUnique({
      where: {
        conversationId_userId: {
          conversationId: input.conversationId,
          userId: input.userId,
        },
      },
      select: { recapDismissedForUpdatedAt: true },
    })

    const nextWatermark =
      existing?.recapDismissedForUpdatedAt && existing.recapDismissedForUpdatedAt > input.watermarkUpdatedAt
        ? existing.recapDismissedForUpdatedAt
        : input.watermarkUpdatedAt

    await prisma.agentConversationReview.upsert({
      where: {
        conversationId_userId: {
          conversationId: input.conversationId,
          userId: input.userId,
        },
      },
      create: {
        conversationId: input.conversationId,
        workspaceId: input.workspaceId,
        userId: input.userId,
        reviewedAt: now,
        recapDismissedForUpdatedAt: nextWatermark,
        createdAt: now,
        updatedAt: now,
      },
      update: {
        recapDismissedForUpdatedAt: nextWatermark,
        updatedAt: now,
      },
    })
    return { ok: true }
  } catch (error) {
    if (isUniqueViolation(error)) {
      await prisma.agentConversationReview.updateMany({
        where: {
          conversationId: input.conversationId,
          workspaceId: input.workspaceId,
          userId: input.userId,
        },
        data: {
          recapDismissedForUpdatedAt: input.watermarkUpdatedAt,
          updatedAt: now,
        },
      })
      return { ok: true }
    }
    if (isMissingSchemaObject(error)) return { ok: false, reason: "unavailable" }
    throw error
  }
}
