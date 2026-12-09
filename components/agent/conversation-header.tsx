"use client"

import { useMemo, useState, useSyncExternalStore } from "react"
import {
  Archive,
  CheckCircle2,
  ChevronDown,
  CornerDownRight,
  LayoutTemplate,
  Link2,
  Plus,
  RotateCcw,
  Search,
  Share2,
  Users,
} from "lucide-react"

import {
  ParticipantsPopoverBody,
  useConversationRoster,
  type Roster,
} from "@/components/agent/agent-participants"
import { AgentDriveSlot } from "@/components/agent/agent-drive"
import { useNarrowViewport } from "@/components/agent/composer/use-narrow-viewport"
import { AgentLink } from "@/components/agent/entity-link-card"
import { PILL } from "@/components/patterns/entity-pill"
import { Button } from "@/components/ui/button"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet"
import { useWorkItemLinkScope } from "@/components/work-item-link-scope"
import type { AgentParticipationMode, ConversationStatus } from "@/lib/agent-participation-mode"
import { extractThreadHighlights, type ThreadMentionEntry } from "@/lib/chat-composer-state"
import { initialsOf } from "@/lib/user-initials"
import { cn } from "@/lib/utils"

const subscribeNever = () => () => {}

/** Show filter input inside the Artifacts & Links popover once a thread reaches 7+ items (ADR Seam 5). */
const FILTER_THRESHOLD = 7

type Props = {
  conversationId: string | null
  workspaceId: string
  userId: string
  title?: string | null
  compact?: boolean
  shared: boolean
  agentMode: AgentParticipationMode
  onAgentModeChange: (mode: AgentParticipationMode) => void
  threadStatus: ConversationStatus
  onToggleThreadStatus: () => void
  canArchive: boolean
  archived: boolean
  onRequestArchive: () => void
  targetType: string | null
  targetId: string | null
  targetLabel: string | null
  onOpenTargetObject?: (targetType: string, targetId: string, targetLabel?: string | null) => void
  messages: ReadonlyArray<{ id: string; role: string; content: string }>
  onInsertMentionHref: (href: string) => void
  onJumpToMessage?: (messageId: string) => void
  onRoster: (roster: Roster | null) => void
  onAccessLost: (reason: "left" | "removed") => void
  /** Renders the header-inline AgentDriveSlot (used by rail / conversation panel). */
  showDriveSlot?: boolean
}

const PARTICIPATION_LABEL: Record<AgentParticipationMode, string> = {
  AUTO: "Always",
  MENTION_ONLY: "On @mention",
  NONE: "Off",
}

const PARTICIPATION_DOT: Record<AgentParticipationMode, string> = {
  AUTO: "bg-status-success",
  MENTION_ONLY: "bg-status-warning",
  NONE: "bg-status-neutral",
}

const PARTICIPATION_HINT: Record<AgentParticipationMode, string> = {
  AUTO: "Agent replies automatically to every message in this thread.",
  MENTION_ONLY: "Team talks freely; agent replies only when someone types @Agent.",
  NONE: "Humans-only thread. No agent will reply until turned back on.",
}

/**
 * Single 42px `@container/thread` adaptive header (Option C / SOL-163 / ADR 799e0591).
 *
 * Replaces stacked full-width bars (`Target/Resolve/Archive` + `Shared with` + `Let agent drive`
 * + bottom `Recent` artifact bar) with one quiet row whose pills surface only when state is active:
 *   - Private 1:1 default: bare row with quiet `Share` ghost button (when shareable).
 *   - Shared thread: `Share` morphs in-place into `[avatars · dot · Always|On @mention|Off ▾]`.
 *   - Thread with artifacts/links: `[N artifacts ▾]` / `[N links ▾]` jump popover with filter at 7+.
 *   - Desktop uses Popovers; mobile (<640px) uses Bottom Sheets aligned with Mobile Option C.
 */
export function ConversationHeader({
  conversationId,
  workspaceId,
  userId,
  title,
  compact = false,
  shared,
  agentMode,
  onAgentModeChange,
  threadStatus,
  onToggleThreadStatus,
  canArchive,
  archived,
  onRequestArchive,
  targetType,
  targetId,
  targetLabel,
  onOpenTargetObject,
  messages,
  onInsertMentionHref,
  onJumpToMessage,
  onRoster,
  onAccessLost,
  showDriveSlot = false,
}: Props) {
  const [shareOpen, setShareOpen] = useState(false)
  const [artifactsOpen, setArtifactsOpen] = useState(false)
  const [artifactQuery, setArtifactQuery] = useState("")
  const narrow = useNarrowViewport()

  const rosterController = useConversationRoster({
    conversationId,
    workspaceId,
    open: shareOpen,
    onRoster,
    onAccessLost,
  })
  const roster = rosterController.roster
  const shareable = Boolean(conversationId && roster?.available && roster.shareable)
  const participants = roster?.participants ?? []

  const origin = useSyncExternalStore(subscribeNever, () => window.location.origin, () => null)
  const scope = useWorkItemLinkScope()
  const { entries: highlights, artifactCount } = useMemo(
    () => extractThreadHighlights(messages, origin, scope),
    [messages, origin, scope],
  )
  const filteredHighlights = useMemo(() => {
    const q = artifactQuery.trim().toLowerCase()
    if (!q) return highlights
    return highlights.filter((item) => {
      if (item.kind === "external") return item.host.toLowerCase().includes(q) || item.href.toLowerCase().includes(q)
      return item.link.id.toLowerCase().includes(q) || item.link.type.toLowerCase().includes(q) || item.href.toLowerCase().includes(q)
    })
  }, [highlights, artifactQuery])

  const hasTarget = Boolean(targetType && targetId)
  const showResolveActions = Boolean(conversationId && (hasTarget || shared))
  const showHeader = Boolean(
    hasTarget ||
    shared ||
    shareable ||
    highlights.length > 0 ||
    showDriveSlot ||
    title,
  )

  if (!showHeader) return null

  const shareBody = (
    <div className="flex flex-col gap-3 text-xs">
      <div>
        <div className="mb-1.5 text-[10.5px] font-semibold tracking-wider text-text-subtle uppercase">
          Agent Participation
        </div>
        <div
          className="grid grid-cols-3 gap-1 rounded-lg border border-default bg-surface-inset p-0.5"
          role="group"
          aria-label="Thread participation mode"
        >
          {(["AUTO", "MENTION_ONLY", "NONE"] as const).map((mode) => {
            const active = agentMode === mode
            return (
              <button
                key={mode}
                type="button"
                aria-pressed={active}
                onClick={() => onAgentModeChange(mode)}
                className={cn(
                  "rounded-md px-2 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  active
                    ? "bg-surface-card text-text-primary shadow-xs"
                    : "text-text-subtle hover:text-text-primary",
                )}
              >
                {PARTICIPATION_LABEL[mode]}
              </button>
            )
          })}
        </div>
        <p className="mt-1.5 text-[11px] text-text-subtle">{PARTICIPATION_HINT[agentMode]}</p>
      </div>

      {conversationId && shareable && (
        <div className="border-t border-default pt-3">
          <div className="mb-2 text-[10.5px] font-semibold tracking-wider text-text-subtle uppercase">
            Collaborators ({participants.length})
          </div>
          <ParticipantsPopoverBody
            conversationId={conversationId}
            userId={userId}
            controller={rosterController}
          />
        </div>
      )}
    </div>
  )

  const highlightsBody = (
    <div className="flex flex-col gap-2 text-xs">
      <div className="flex items-center justify-between px-0.5">
        <span className="text-[10.5px] font-semibold tracking-wider text-text-subtle uppercase">
          {artifactCount > 0
            ? `Artifacts & links (${highlights.length})`
            : `Referenced links (${highlights.length})`}
        </span>
      </div>
      {highlights.length >= FILTER_THRESHOLD && (
        <div className="relative">
          <Search className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-text-subtle" aria-hidden="true" />
          <input
            type="search"
            value={artifactQuery}
            onChange={(e) => setArtifactQuery(e.target.value)}
            placeholder="Filter artifacts & links…"
            aria-label="Filter thread artifacts and links"
            className="h-7 w-full rounded-md border border-default bg-surface-panel pr-2 pl-7 text-xs text-text-primary placeholder:text-text-subtle focus-visible:border-border-focus focus-visible:outline-none"
          />
        </div>
      )}
      <ul
        aria-label="Thread artifacts and links"
        className="m-0 flex max-h-80 list-none flex-col gap-1 overflow-y-auto p-0"
      >
        {filteredHighlights.length === 0 ? (
          <li className="px-2 py-3 text-center text-text-subtle">No matching items</li>
        ) : (
          filteredHighlights.map((item) => (
            <HighlightRow
              key={item.key}
              item={item}
              onInsert={(href) => {
                onInsertMentionHref(href)
                setArtifactsOpen(false)
              }}
              onJump={
                item.messageId && onJumpToMessage
                  ? () => {
                      onJumpToMessage(item.messageId!)
                      setArtifactsOpen(false)
                    }
                  : undefined
              }
            />
          ))
        )}
      </ul>
    </div>
  )

  const shareTriggerAriaLabel = shared
    ? `Shared conversation (${Math.max(participants.length, 1)}), participation: ${PARTICIPATION_LABEL[agentMode]}`
    : "Share conversation"

  const artifactsChipLabel =
    artifactCount > 0
      ? `${artifactCount} ${artifactCount === 1 ? "artifact" : "artifacts"}`
      : `${highlights.length} ${highlights.length === 1 ? "link" : "links"}`

  return (
    <div
      data-testid="conversation-header"
      className={cn(
        "@container/thread flex h-[42px] shrink-0 items-center justify-between gap-2 border-b border-default/80 bg-surface-panel text-xs",
        compact ? "px-3" : "px-4",
      )}
    >
      {/* Left: anchored target chip or quiet thread title + resolved badge */}
      <div className="flex min-w-0 flex-1 items-center gap-2">
        {hasTarget ? (
          onOpenTargetObject ? (
            <button
              type="button"
              onClick={() => onOpenTargetObject(targetType!, targetId!, targetLabel)}
              className="inline-flex max-w-[240px] items-center gap-1.5 truncate rounded-md border border-default bg-surface-card px-2 py-0.5 font-medium text-text-primary transition-colors hover:border-border-strong"
              title={targetLabel ?? targetType ?? undefined}
            >
              <span className="truncate">{targetLabel ?? targetType}</span>
            </button>
          ) : (
            <span className="inline-flex max-w-[240px] items-center gap-1.5 truncate rounded-md border border-default bg-surface-card px-2 py-0.5 font-medium text-text-primary">
              <span className="truncate">{targetLabel ?? targetType}</span>
            </span>
          )
        ) : title ? (
          <span className="truncate text-[13px] font-medium text-text-primary">{title}</span>
        ) : null}

        {threadStatus === "RESOLVED" && (
          <span className="inline-flex shrink-0 items-center gap-1 rounded bg-status-success-surface px-1.5 py-0.5 text-[11px] font-medium text-status-success">
            <CheckCircle2 className="size-3" aria-hidden="true" />
            Resolved
          </span>
        )}
      </div>

      {/* Right: adaptive contextual chips — zero extra stacked rows */}
      <div className="flex shrink-0 items-center gap-1">
        {/* Contextual Artifacts / Referenced Links jump pill (replaces bottom Recent bar) */}
        {highlights.length > 0 && (
          narrow ? (
            <>
              <button
                type="button"
                data-testid="conversation-artifacts-chip"
                aria-label={`${artifactsChipLabel} in this thread`}
                aria-haspopup="dialog"
                aria-expanded={artifactsOpen}
                onClick={() => setArtifactsOpen((v) => !v)}
                className="inline-flex h-7 items-center gap-1 rounded-full border border-default bg-surface-inset px-2 text-xs font-medium text-text-secondary transition-colors hover:border-border-strong hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                {artifactCount > 0 ? (
                  <LayoutTemplate className="size-3 shrink-0" aria-hidden="true" />
                ) : (
                  <Link2 className="size-3 shrink-0" aria-hidden="true" />
                )}
                <span className="tabular-nums">{artifactCount > 0 ? artifactCount : highlights.length}</span>
              </button>
              <Sheet open={artifactsOpen} onOpenChange={setArtifactsOpen}>
                <SheetContent side="bottom" showCloseButton={false} raised className="max-h-[75dvh] gap-0 overflow-auto rounded-t-2xl p-3 pb-6">
                  <div aria-hidden="true" className="mx-auto mt-0.5 mb-2.5 h-1 w-9 rounded bg-border-strong" />
                  <SheetTitle className="sr-only">Thread artifacts and links</SheetTitle>
                  {highlightsBody}
                </SheetContent>
              </Sheet>
            </>
          ) : (
            <Popover open={artifactsOpen} onOpenChange={setArtifactsOpen}>
              <PopoverTrigger
                data-testid="conversation-artifacts-chip"
                aria-label={`${artifactsChipLabel} in this thread`}
                className="inline-flex h-7 items-center gap-1.5 rounded-full border border-default bg-surface-inset px-2.5 text-xs font-medium text-text-secondary transition-colors hover:border-border-strong hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                {artifactCount > 0 ? (
                  <LayoutTemplate className="size-3 shrink-0 text-text-subtle" aria-hidden="true" />
                ) : (
                  <Link2 className="size-3 shrink-0 text-text-subtle" aria-hidden="true" />
                )}
                <span className="hidden @md/thread:inline">{artifactsChipLabel}</span>
                <span className="tabular-nums @md/thread:hidden">{artifactCount > 0 ? artifactCount : highlights.length}</span>
                <ChevronDown className="size-3 text-text-subtle" aria-hidden="true" />
              </PopoverTrigger>
              <PopoverContent
                align="end"
                sideOffset={6}
                data-testid="agent-recent-mentions"
                className="w-80 rounded-xl border border-default bg-popover p-3 text-popover-foreground shadow-lg"
              >
                {highlightsBody}
              </PopoverContent>
            </Popover>
          )
        )}

        {/* Contextual Share / Shared + Participation chip */}
        {(shareable || shared) && (
          narrow ? (
            <>
              <button
                type="button"
                data-testid="conversation-share-chip"
                aria-label={shareTriggerAriaLabel}
                aria-haspopup="dialog"
                aria-expanded={shareOpen}
                onClick={() => setShareOpen((v) => !v)}
                className={cn(
                  "inline-flex h-7 items-center gap-1.5 rounded-full px-2 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  shared
                    ? "border border-default bg-surface-inset text-text-primary hover:border-border-strong"
                    : "text-text-subtle hover:bg-surface-interactive hover:text-text-primary",
                )}
              >
                <ShareTriggerInner shared={shared} participants={participants} agentMode={agentMode} />
              </button>
              <Sheet open={shareOpen} onOpenChange={setShareOpen}>
                <SheetContent side="bottom" showCloseButton={false} raised className="max-h-[80dvh] gap-0 overflow-auto rounded-t-2xl p-3 pb-6">
                  <div aria-hidden="true" className="mx-auto mt-0.5 mb-2.5 h-1 w-9 rounded bg-border-strong" />
                  <SheetTitle className="sr-only">Sharing and agent participation</SheetTitle>
                  {shareBody}
                </SheetContent>
              </Sheet>
            </>
          ) : (
            <Popover open={shareOpen} onOpenChange={setShareOpen}>
              <PopoverTrigger
                data-testid="conversation-share-chip"
                aria-label={shareTriggerAriaLabel}
                className={cn(
                  "inline-flex h-7 items-center gap-1.5 rounded-full px-2.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  shared
                    ? "border border-default bg-surface-inset text-text-primary hover:border-border-strong"
                    : "text-text-subtle hover:bg-surface-interactive hover:text-text-primary",
                )}
              >
                <ShareTriggerInner shared={shared} participants={participants} agentMode={agentMode} />
              </PopoverTrigger>
              <PopoverContent
                align="end"
                sideOffset={6}
                className="w-80 rounded-xl border border-default bg-popover p-3 text-popover-foreground shadow-lg"
              >
                {shareBody}
              </PopoverContent>
            </Popover>
          )
        )}

        {/* Resolve / Reopen & Archive actions (only when relevant, kept in the same 42px row) */}
        {showResolveActions && (
          <Button
            type="button"
            variant="ghost"
            size="xs"
            onClick={onToggleThreadStatus}
            aria-label={threadStatus === "RESOLVED" ? "Reopen" : "Resolve"}
            className="h-7 gap-1 px-2 text-xs text-text-secondary hover:text-text-primary"
          >
            {threadStatus === "RESOLVED" ? (
              <>
                <RotateCcw className="size-3" aria-hidden="true" />
                <span aria-hidden="true" className="hidden @sm/thread:inline">Reopen</span>
              </>
            ) : (
              <>
                <CheckCircle2 className="size-3" aria-hidden="true" />
                <span aria-hidden="true" className="hidden @sm/thread:inline">Resolve</span>
              </>
            )}
          </Button>
        )}

        {showResolveActions && canArchive && !archived && shared && (
          <Button
            type="button"
            variant="ghost"
            size="xs"
            onClick={onRequestArchive}
            aria-label="Archive conversation"
            className="h-7 gap-1 px-2 text-xs text-text-secondary hover:text-text-primary"
          >
            <Archive className="size-3" aria-hidden="true" />
            <span aria-hidden="true" className="hidden @lg/thread:inline">Archive conversation</span>
          </Button>
        )}

        {/* Inline header slot for "Let agent drive" (RM-68 / ADR Seam 2) — zero extra bar */}
        {showDriveSlot && <AgentDriveSlot variant="header" />}
      </div>
    </div>
  )
}

function ShareTriggerInner({
  shared,
  participants,
  agentMode,
}: {
  shared: boolean
  participants: Roster["participants"]
  agentMode: AgentParticipationMode
}) {
  if (!shared) {
    return (
      <>
        <Share2 className="size-3 shrink-0" aria-hidden="true" />
        <span>Share</span>
      </>
    )
  }

  const visibleAvatars = participants.slice(0, 3)
  return (
    <>
      {visibleAvatars.length > 0 ? (
        <span className="inline-flex items-center -space-x-1.5" aria-hidden="true">
          {visibleAvatars.map((p) => (
            <span
              key={p.userId}
              className="grid size-4 place-items-center rounded-full border border-surface-panel bg-primary text-[8.5px] font-bold text-primary-foreground"
            >
              {initialsOf(p.name).slice(0, 1)}
            </span>
          ))}
        </span>
      ) : (
        <Users className="size-3 shrink-0 text-text-subtle" aria-hidden="true" />
      )}
      <span className={cn("size-1.5 shrink-0 rounded-full", PARTICIPATION_DOT[agentMode])} aria-hidden="true" />
      <span className="hidden @md/thread:inline">{PARTICIPATION_LABEL[agentMode]}</span>
      <ChevronDown className="size-3 shrink-0 text-text-subtle" aria-hidden="true" />
    </>
  )
}

function HighlightRow({
  item,
  onInsert,
  onJump,
}: {
  item: ThreadMentionEntry
  onInsert: (href: string) => void
  onJump?: () => void
}) {
  const label = item.kind === "external" ? item.host : item.link.id
  return (
    <li className="flex items-center gap-1.5 rounded-lg px-1.5 py-1 hover:bg-surface-interactive">
      <div className="min-w-0 flex-1 overflow-hidden">
        {item.kind === "entity" ? (
          <AgentLink href={item.href} className="max-w-full">{label}</AgentLink>
        ) : (
          <a
            href={item.href}
            target="_blank"
            rel="noopener noreferrer"
            title={item.href}
            className={cn(PILL, "max-w-full pl-2.5 underline-offset-2")}
          >
            <span className="min-w-0 truncate">{item.host}</span>
          </a>
        )}
      </div>
      {onJump && (
        <button
          type="button"
          onClick={onJump}
          aria-label={`Jump to ${label} in conversation`}
          title="Jump to turn"
          className="grid size-6 shrink-0 place-items-center rounded-md text-text-subtle hover:bg-surface-card hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <CornerDownRight className="size-3" aria-hidden="true" />
        </button>
      )}
      <button
        type="button"
        onClick={() => onInsert(item.href)}
        aria-label={`Add ${label} to message`}
        title="Add to message"
        className="grid size-6 shrink-0 place-items-center rounded-md text-text-subtle hover:bg-surface-card hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <Plus className="size-3" aria-hidden="true" />
      </button>
    </li>
  )
}
