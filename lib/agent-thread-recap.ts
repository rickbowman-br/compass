/**
 * Pure derivation helpers and types for the idle-thread Recap card above the AgentChat composer
 * (OPP-93 / SOL-157). Client-safe: zero database or Node imports.
 *
 * Content is assembled deterministically (zero LLM calls) from existing thread primitives:
 *   1. `managerNotes` (orchestrator tracking notes v2 — machine header stripped, Goal + Status rendered)
 *   2. `summary` (1-line markdown-stripped thread outcome excerpt)
 *   3. Structured fact pills (unread count, pending decisions, proposed reply, PR link, idle duration)
 *
 * UI-only: recap payloads are never injected into any agent prompt or session context.
 */

/** Default idle duration before a returning user sees a Recap card (24 hours). */
export const DEFAULT_IDLE_RECAP_THRESHOLD_HOURS = 24
export const DEFAULT_IDLE_RECAP_THRESHOLD_MS = DEFAULT_IDLE_RECAP_THRESHOLD_HOURS * 60 * 60 * 1000

/** Minimum total messages in a thread before showing a recap (avoids recapping a 1-turn stub). */
export const MIN_RECAP_MESSAGE_COUNT = 4

/** Maximum characters shown before collapsing behind an inline "Show more" toggle. */
export const RECAP_BODY_MAX_CHARS = 280

/** Grace window for `managerNotesUpdatedAt` vs `conversation.updatedAt` before flagging notes stale. */
export const STALE_NOTES_GRACE_MS = 60_000

/**
 * Grace window to ignore a `reviewedAt` timestamp written moments ago (e.g. clicking a Board card
 * calls `/review` immediately, before the first recap read on a pre-migration row that lacks `lastViewedAt`).
 */
export const RECENT_REVIEW_GRACE_MS = 60_000

export type ThreadRecapSource = "manager_notes" | "summary" | "activity_only"

export type ThreadRecapDTO = {
  eligible: true
  source: ThreadRecapSource
  /** Parsed `Goal:` line when `source === "manager_notes"`, else null. */
  headline: string | null
  /** Concise plain-text body (clamped to `RECAP_BODY_MAX_CHARS`). */
  body: string
  /** Full unclipped plain-text body when `body` was truncated, else null. */
  fullBody: string | null
  /** True when the thread updated after `managerNotesUpdatedAt` beyond the grace window. */
  isStaleNotes: boolean
  /** ISO timestamp marking when the user was last active or last viewed the thread. */
  idleSince: string
  /** Human-readable idle duration label, e.g. `"2 days"` or `"6 hours"`. */
  idleDurationLabel: string
  /** Number of messages created after the user's pre-visit watermark. */
  unreadMessageCount: number
  /**
   * ID of the last message seen prior to unread messages, anchoring the inline timeline divider.
   * Null when there are no unread messages after a prior message.
   */
  lastViewedMessageId: string | null
  /** Count of pending orchestrator decisions waiting on the caller. */
  pendingDecisionCount: number
  /** True when an orchestrator-staged proposed reply is waiting for the caller. */
  hasProposedReply: boolean
  /** Latest GitHub pull request URL mentioned in the thread, if any. */
  prUrl: string | null
  /** Snapshot of `AgentConversation.updatedAt` used as the per-user dismissal watermark. */
  watermarkUpdatedAt: string
}

export type ParsedManagerNotes = {
  headline: string | null
  body: string | null
}

/**
 * Resolves the idle threshold from `COMPASS_IDLE_RECAP_THRESHOLD_HOURS` (positive number of hours,
 * up to 30 days) or falls back to `DEFAULT_IDLE_RECAP_THRESHOLD_MS` (24 hours).
 */
export function resolveIdleRecapThresholdMs(
  env: Record<string, string | undefined> = typeof process !== "undefined" ? process.env : {},
): number {
  const raw = env.COMPASS_IDLE_RECAP_THRESHOLD_HOURS?.trim()
  if (!raw) return DEFAULT_IDLE_RECAP_THRESHOLD_MS
  const parsed = Number(raw)
  if (!Number.isFinite(parsed) || parsed <= 0 || parsed > 24 * 30) {
    return DEFAULT_IDLE_RECAP_THRESHOLD_MS
  }
  return Math.round(parsed * 60 * 60 * 1000)
}

/**
 * Runtime kill-switch for the idle-thread recap capability. Enabled by default; set
 * `COMPASS_IDLE_THREAD_RECAP=0` to disable without a code deploy.
 */
export function idleThreadRecapEnabled(
  env: Record<string, string | undefined> = typeof process !== "undefined" ? process.env : {},
): boolean {
  return env.COMPASS_IDLE_THREAD_RECAP !== "0"
}

/**
 * Strips Markdown chrome down to clean plain text while preserving underscores inside
 * snake_case identifiers (e.g. `agent_conversation_reviews`, `134_agent_thread_recap`).
 */
function stripMarkdownUnbounded(text: string): string {
  if (!text.trim()) return ""
  return text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^\s{0,3}(?:#{1,6}\s+|>\s+|[-*+]\s+|\d+\.\s+|---+|\*\*\*+)/gm, "")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/(\*\*|~~)([\s\S]*?)\1/g, "$2")
    .replace(/(^|[^\w])__([^_\n]+)__(?=[^\w]|$)/g, "$1$2")
    .replace(/(^|[^\w])\*([^*\n]+)\*(?=[^\w]|$)/g, "$1$2")
    .replace(/(^|[^\w])_([^_\n]+)_(?=[^\w]|$)/g, "$1$2")
    .replace(/\s+/g, " ")
    .trim()
}

function clipText(text: string, maxChars: number): { clipped: string; full: string | null } {
  const clean = text.replace(/\s+/g, " ").trim()
  if (clean.length <= maxChars) return { clipped: clean, full: null }
  return {
    clipped: `${clean.slice(0, maxChars - 1).trimEnd()}…`,
    full: clean,
  }
}

/**
 * Parses orchestrator Manager Notes v2 (`v2 | state=... | cursor=... | verified=...\nGoal: ...\nStatus: ...`)
 * into clean plain-text `headline` (`Goal`) and `body` (`Status`) fields with the machine header stripped.
 * Also handles freeform/legacy notes gracefully.
 */
export function parseManagerNotesForRecap(raw: string | null | undefined): ParsedManagerNotes {
  if (typeof raw !== "string" || !raw.trim()) {
    return { headline: null, body: null }
  }

  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !/^v\d+\s*\|/i.test(line))

  if (lines.length === 0) return { headline: null, body: null }

  const goalParts: string[] = []
  const statusParts: string[] = []
  const otherParts: string[] = []
  let activeSection: "goal" | "status" | "other" = "other"

  for (const line of lines) {
    const goalMatch = /^goal\s*:\s*(.*)$/i.exec(line)
    if (goalMatch) {
      activeSection = "goal"
      if (goalMatch[1].trim()) goalParts.push(goalMatch[1].trim())
      continue
    }
    const statusMatch = /^status\s*:\s*(.*)$/i.exec(line)
    if (statusMatch) {
      activeSection = "status"
      if (statusMatch[1].trim()) statusParts.push(statusMatch[1].trim())
      continue
    }
    if (activeSection === "goal") goalParts.push(line)
    else if (activeSection === "status") statusParts.push(line)
    else otherParts.push(line)
  }

  const goalText = stripMarkdownUnbounded(goalParts.join(" "))
  const statusText = stripMarkdownUnbounded(statusParts.join(" "))
  const otherText = stripMarkdownUnbounded(otherParts.join(" "))

  if (goalText && statusText) {
    const mergedBody = otherText ? `${statusText} ${otherText}` : statusText
    return { headline: goalText, body: mergedBody }
  }
  if (goalText) {
    return { headline: null, body: otherText ? `${goalText} ${otherText}` : goalText }
  }
  if (statusText) {
    return { headline: null, body: otherText ? `${statusText} ${otherText}` : statusText }
  }
  return { headline: null, body: otherText || null }
}

/** Formats an elapsed idle duration in ms as a readable label (e.g. `"2 days"`, `"6 hours"`, `"45 min"`). */
export function formatIdleDuration(idleMs: number): string {
  const safeMs = Math.max(0, idleMs)
  const minutes = Math.floor(safeMs / 60_000)
  if (minutes < 60) {
    const m = Math.max(1, minutes)
    return `${m} min`
  }
  const hours = Math.floor(minutes / 60)
  if (hours < 24) {
    return hours === 1 ? "1 hour" : `${hours} hours`
  }
  const days = Math.floor(hours / 24)
  return days === 1 ? "1 day" : `${days} days`
}

export type DeriveThreadRecapInput = {
  now: Date
  thresholdMs?: number
  isRunning: boolean
  hasPendingWakeup: boolean
  archived: boolean
  messageCount: number
  conversationUpdatedAt: Date
  lastViewedAt: Date | null
  reviewedAt: Date | null
  lastUserMessageAt: Date | null
  recapDismissedForUpdatedAt: Date | null
  managerNotes: string | null
  managerNotesUpdatedAt: Date | null
  summary: string | null
  unreadMessageCount: number
  lastViewedMessageId: string | null
  pendingDecisionCount: number
  hasProposedReply: boolean
  prUrl: string | null
}

/**
 * Resolves the pre-visit timestamp used to decide how long the caller has been away from the thread.
 * Prefers `lastViewedAt` (never clobbered by board click), falls back to a non-immediate `reviewedAt`,
 * then the caller's last message timestamp, then `conversationUpdatedAt`.
 */
export function resolveRecapReferenceTime(input: {
  now: Date
  lastViewedAt: Date | null
  reviewedAt: Date | null
  lastUserMessageAt: Date | null
  conversationUpdatedAt: Date
}): Date {
  if (input.lastViewedAt) return input.lastViewedAt
  if (input.reviewedAt && input.now.getTime() - input.reviewedAt.getTime() >= RECENT_REVIEW_GRACE_MS) {
    return input.reviewedAt
  }
  if (input.lastUserMessageAt) return input.lastUserMessageAt
  return input.conversationUpdatedAt
}

/**
 * Deterministically derives a `ThreadRecapDTO` if the thread meets all eligibility criteria, or `null`
 * if the recap card should not be shown.
 */
export function deriveThreadRecap(input: DeriveThreadRecapInput): ThreadRecapDTO | null {
  const thresholdMs = input.thresholdMs ?? DEFAULT_IDLE_RECAP_THRESHOLD_MS

  if (input.isRunning || input.hasPendingWakeup || input.archived) return null
  if (input.messageCount < MIN_RECAP_MESSAGE_COUNT) return null

  if (
    input.recapDismissedForUpdatedAt &&
    input.recapDismissedForUpdatedAt.getTime() >= input.conversationUpdatedAt.getTime()
  ) {
    return null
  }

  const referenceTime = resolveRecapReferenceTime({
    now: input.now,
    lastViewedAt: input.lastViewedAt,
    reviewedAt: input.reviewedAt,
    lastUserMessageAt: input.lastUserMessageAt,
    conversationUpdatedAt: input.conversationUpdatedAt,
  })

  const idleMs = input.now.getTime() - referenceTime.getTime()
  if (idleMs < thresholdMs) return null

  const unreadMessageCount = Math.max(0, input.unreadMessageCount)
  const pendingDecisionCount = Math.max(0, input.pendingDecisionCount)

  const parsedNotes = parseManagerNotesForRecap(input.managerNotes)
  const summaryText = input.summary ? stripMarkdownUnbounded(input.summary) : ""

  let source: ThreadRecapSource
  let headline: string | null = null
  let rawBody = ""
  let isStaleNotes = false

  if (parsedNotes.body) {
    source = "manager_notes"
    headline = parsedNotes.headline ? clipText(parsedNotes.headline, 140).clipped : null
    rawBody = parsedNotes.body
    if (input.managerNotesUpdatedAt) {
      isStaleNotes =
        input.conversationUpdatedAt.getTime() - input.managerNotesUpdatedAt.getTime() > STALE_NOTES_GRACE_MS
    }
  } else if (summaryText) {
    source = "summary"
    rawBody = summaryText
  } else if (unreadMessageCount > 0 || pendingDecisionCount > 0 || input.hasProposedReply) {
    source = "activity_only"
    rawBody = ""
  } else {
    return null
  }

  const { clipped, full } = rawBody ? clipText(rawBody, RECAP_BODY_MAX_CHARS) : { clipped: "", full: null }

  return {
    eligible: true,
    source,
    headline,
    body: clipped,
    fullBody: full,
    isStaleNotes,
    idleSince: referenceTime.toISOString(),
    idleDurationLabel: formatIdleDuration(idleMs),
    unreadMessageCount,
    lastViewedMessageId: unreadMessageCount > 0 ? input.lastViewedMessageId : null,
    pendingDecisionCount,
    hasProposedReply: input.hasProposedReply,
    prUrl: input.prUrl,
    watermarkUpdatedAt: input.conversationUpdatedAt.toISOString(),
  }
}

const LOCAL_DISMISS_PREFIX = "compass:recap-dismissed:"

/** Client-side fallback dismissal watermark for environments where migration 134 has not been applied yet. */
export function readLocalRecapDismissal(workspaceId: string, conversationId: string): string | null {
  if (typeof window === "undefined") return null
  try {
    return window.localStorage.getItem(`${LOCAL_DISMISS_PREFIX}${workspaceId}:${conversationId}`)
  } catch {
    return null
  }
}

export function writeLocalRecapDismissal(workspaceId: string, conversationId: string, watermarkUpdatedAt: string): void {
  if (typeof window === "undefined") return
  try {
    window.localStorage.setItem(`${LOCAL_DISMISS_PREFIX}${workspaceId}:${conversationId}`, watermarkUpdatedAt)
  } catch {
    /* ignore quota / private mode errors */
  }
}

export function isDismissedLocally(
  workspaceId: string,
  conversationId: string,
  watermarkUpdatedAt: string,
): boolean {
  const stored = readLocalRecapDismissal(workspaceId, conversationId)
  if (!stored) return false
  const storedMs = Date.parse(stored)
  const watermarkMs = Date.parse(watermarkUpdatedAt)
  if (Number.isNaN(storedMs) || Number.isNaN(watermarkMs)) return false
  return storedMs >= watermarkMs
}
