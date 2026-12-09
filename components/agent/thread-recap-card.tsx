"use client"

import { useState } from "react"
import { ChevronDown, ChevronUp, ExternalLink, GitPullRequest, History, X } from "lucide-react"
import { formatPrBadge } from "@/lib/agent-card-derive"
import type { ThreadRecapDTO } from "@/lib/agent-thread-recap"
import { cn } from "@/lib/utils"

export type ThreadRecapCardProps = {
  recap: ThreadRecapDTO
  /**
   * When an interactive `QuestionPromptCard` is mounted above the composer, collapse the recap to a
   * single-line `"Show recap"` chip by default so question inputs are never pushed off-screen.
   */
  collapsedByDefault?: boolean
  /** Compact mode when `ProposedReplyCard` or `DecisionCard` is visible directly below the recap. */
  compact?: boolean
  /** Omit the pending-decision pill when `DecisionCard` is already rendered directly below. */
  hideDecisionPill?: boolean
  /** Omit the proposed-reply pill when `ProposedReplyCard` is already rendered directly below. */
  hideProposedReplyPill?: boolean
  /** Called when the user clicks the dismiss `✕` button. */
  onDismiss: () => void
  /** Called when the user clicks the unread-messages pill to jump to the inline timeline divider. */
  onJumpToUnread?: () => void
  /** Called when the user interacts with the card (expands body or clicks a fact pill). */
  onEngage?: (kind: "expand" | "jump_unread" | "pr_link") => void
  className?: string
}

/**
 * Dismissible idle-thread Recap card rendered above the `AgentChat` composer (OPP-93 / SOL-157).
 *
 * Renders strictly plain text (never raw HTML) derived deterministically on the server from
 * `managerNotes`, `summary`, and thread activity primitives.
 */
export function ThreadRecapCard({
  recap,
  collapsedByDefault = false,
  compact = false,
  hideDecisionPill = false,
  hideProposedReplyPill = false,
  onDismiss,
  onJumpToUnread,
  onEngage,
  className,
}: ThreadRecapCardProps) {
  const [expandedFromChip, setExpandedFromChip] = useState(false)
  const [bodyExpanded, setBodyExpanded] = useState(false)

  if (collapsedByDefault && !expandedFromChip) {
    return (
      <div
        data-testid="thread-recap-collapsed-chip"
        className={cn("mx-auto flex w-full max-w-3xl items-center justify-between gap-2", className)}
      >
        <button
          type="button"
          data-testid="thread-recap-expand-chip"
          onClick={() => {
            setExpandedFromChip(true)
            onEngage?.("expand")
          }}
          className="inline-flex items-center gap-1.5 rounded-full border border-border-default bg-surface-inset px-2.5 py-1 text-xs font-medium text-text-secondary transition-colors hover:border-border-strong hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
        >
          <History aria-hidden="true" className="size-3.5 shrink-0 text-primary" />
          <span>Show recap</span>
          <span className="text-text-subtle">· Idle {recap.idleDurationLabel}</span>
          {recap.unreadMessageCount > 0 && (
            <span className="text-text-subtle">
              · {recap.unreadMessageCount} new {recap.unreadMessageCount === 1 ? "message" : "messages"}
            </span>
          )}
        </button>
        <button
          type="button"
          data-testid="thread-recap-dismiss"
          aria-label="Dismiss recap"
          title="Dismiss recap"
          onClick={onDismiss}
          className="inline-flex size-6 items-center justify-center rounded-md text-text-subtle transition-colors hover:bg-surface-interactive hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
        >
          <X aria-hidden="true" className="size-3.5" />
        </button>
      </div>
    )
  }

  const prBadge = formatPrBadge(recap.prUrl)
  const displayedBody = bodyExpanded && recap.fullBody ? recap.fullBody : recap.body
  const showDecisionPill = recap.pendingDecisionCount > 0 && !hideDecisionPill
  const showProposedReplyPill = recap.hasProposedReply && !hideProposedReplyPill

  return (
    <section
      aria-label="Thread recap"
      data-testid="thread-recap-card"
      data-recap-source={recap.source}
      className={cn(
        "relative mx-auto w-full max-w-3xl rounded-xl border border-border-default bg-surface-inset/90 text-left",
        compact ? "px-3 py-2" : "px-3.5 py-3",
        className,
      )}
    >
      <div className="flex items-start gap-2.5">
        <div
          aria-hidden="true"
          className="mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-md bg-primary/10 text-primary"
        >
          <History className="size-3.5" />
        </div>

        <div className="min-w-0 flex-1 pr-6">
          <div className="flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5">
            <span className="text-xs font-semibold text-text-primary">Recap</span>
            {recap.source === "summary" && (
              <span className="text-[11px] text-text-subtle">· Where this left off</span>
            )}
            {recap.isStaleNotes && (
              <span
                data-testid="thread-recap-stale-note"
                className="text-[11px] text-text-subtle"
              >
                · Summary predates latest messages
              </span>
            )}
          </div>

          {recap.headline && (
            <p
              data-testid="thread-recap-headline"
              className="mt-0.5 text-xs font-medium leading-snug text-text-primary"
            >
              {recap.headline}
            </p>
          )}

          {displayedBody && (
            <p
              data-testid="thread-recap-body"
              className={cn(
                "mt-0.5 text-xs leading-relaxed text-text-secondary",
                compact && !bodyExpanded && "line-clamp-2",
              )}
            >
              {displayedBody}
            </p>
          )}

          {recap.fullBody && (
            <button
              type="button"
              data-testid="thread-recap-toggle-more"
              onClick={() => {
                setBodyExpanded((prev) => !prev)
                onEngage?.("expand")
              }}
              className="mt-1 inline-flex items-center gap-0.5 text-[11px] font-medium text-text-subtle transition-colors hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
            >
              {bodyExpanded ? (
                <>
                  <span>Show less</span>
                  <ChevronUp aria-hidden="true" className="size-3" />
                </>
              ) : (
                <>
                  <span>Show more</span>
                  <ChevronDown aria-hidden="true" className="size-3" />
                </>
              )}
            </button>
          )}

          <div
            data-testid="thread-recap-facts"
            className="mt-2 flex flex-wrap items-center gap-1.5"
          >
            {recap.unreadMessageCount > 0 &&
              (onJumpToUnread && recap.lastViewedMessageId ? (
                <button
                  type="button"
                  data-testid="thread-recap-unread-pill"
                  onClick={() => {
                    onEngage?.("jump_unread")
                    onJumpToUnread()
                  }}
                  className="inline-flex items-center rounded-full border border-border-default bg-surface-card px-2 py-0.5 text-[11px] font-medium text-text-secondary transition-colors hover:border-border-strong hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                >
                  {recap.unreadMessageCount} new {recap.unreadMessageCount === 1 ? "message" : "messages"}
                </button>
              ) : (
                <span
                  data-testid="thread-recap-unread-pill"
                  className="inline-flex items-center rounded-full border border-border-default bg-surface-card px-2 py-0.5 text-[11px] font-medium text-text-secondary"
                >
                  {recap.unreadMessageCount} new {recap.unreadMessageCount === 1 ? "message" : "messages"}
                </span>
              ))}

            {showDecisionPill && (
              <span
                data-testid="thread-recap-decision-pill"
                className="inline-flex items-center rounded-full border border-status-warning/35 bg-status-warning/10 px-2 py-0.5 text-[11px] font-medium text-status-warning"
              >
                {recap.pendingDecisionCount === 1
                  ? "1 pending decision"
                  : `${recap.pendingDecisionCount} pending decisions`}
              </span>
            )}

            {showProposedReplyPill && (
              <span
                data-testid="thread-recap-proposed-reply-pill"
                className="inline-flex items-center rounded-full border border-status-info/35 bg-status-info/10 px-2 py-0.5 text-[11px] font-medium text-status-info"
              >
                Proposed reply waiting
              </span>
            )}

            {prBadge && recap.prUrl && (
              <a
                href={recap.prUrl}
                target="_blank"
                rel="noopener noreferrer"
                data-testid="thread-recap-pr-pill"
                onClick={() => onEngage?.("pr_link")}
                className="inline-flex items-center gap-1 rounded-full border border-border-default bg-surface-card px-2 py-0.5 text-[11px] font-medium text-text-secondary transition-colors hover:border-border-strong hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
              >
                <GitPullRequest aria-hidden="true" className="size-3 shrink-0" />
                <span>{prBadge.label}</span>
                <ExternalLink aria-hidden="true" className="size-2.5 shrink-0 opacity-70" />
              </a>
            )}

            <span
              data-testid="thread-recap-idle-pill"
              className="inline-flex items-center rounded-full border border-border-default bg-surface-card px-2 py-0.5 text-[11px] text-text-subtle"
            >
              Idle {recap.idleDurationLabel}
            </span>
          </div>
        </div>
      </div>

      <button
        type="button"
        data-testid="thread-recap-dismiss"
        aria-label="Dismiss recap"
        title="Dismiss recap"
        onClick={onDismiss}
        className="absolute top-2.5 right-2.5 inline-flex size-6 items-center justify-center rounded-md text-text-subtle transition-colors hover:bg-surface-interactive hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
      >
        <X aria-hidden="true" className="size-3.5" />
      </button>
    </section>
  )
}

/**
 * Lightweight inline chronological separator rendered inside the `AgentChat` transcript at the
 * pre-visit `lastViewedMessageId` boundary when new messages arrived while the user was away.
 */
export function ThreadRecapDivider({
  idleDurationLabel,
  unreadMessageCount,
}: {
  idleDurationLabel: string
  unreadMessageCount: number
}) {
  return (
    <div
      role="separator"
      data-testid="recap-timeline-divider"
      className="my-1 flex items-center gap-3 text-[11px] text-text-subtle"
    >
      <div className="h-px flex-1 bg-border-default" />
      <span className="shrink-0 rounded-full border border-border-default bg-surface-inset px-2.5 py-0.5 font-medium">
        {unreadMessageCount > 0
          ? `${idleDurationLabel} away · ${unreadMessageCount} new ${unreadMessageCount === 1 ? "message" : "messages"}`
          : `${idleDurationLabel} with no activity`}
      </span>
      <div className="h-px flex-1 bg-border-default" />
    </div>
  )
}
