"use client"
// Agent board: columns by status or squad for the Agent page, with live SSE updates and rich card anatomy.

import Link from "next/link"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import {
  AlertCircle,
  Bot,
  CheckCircle2,
  Circle,
  Clock,
  GitPullRequest,
  HelpCircle,
  Layers,
  Loader2,
  Search,
  Sparkles,
  X,
} from "lucide-react"
import {
  Board,
  BoardColumn,
  BoardDock,
  BOARD_FADE_END_TRACK_CLASS,
  EmptyState,
  PINNED_COLUMN_BODY_CLASS,
  PINNED_COLUMN_CLASS,
} from "@/components/patterns"
import { useBoardDock } from "@/components/patterns/use-board-dock"
import { useAgentBoardColumnLayout } from "@/components/agent/agent-board-column-layout"
import { DecisionCard } from "@/components/agent/decision-card"
import { ManagerNotesDisclosure } from "@/components/agent/manager-notes-disclosure"
import { ThreadLinkNavigationProvider } from "@/components/agent/markdown"
import { OrchestratorDock } from "@/components/agent/orchestrator-dock"
import { ProposedReplyCard } from "@/components/agent/proposed-reply-card"
import { QuestionPromptCard } from "@/components/agent/question-prompt-card"
import {
  applyAgentBoardPatch,
  BOARD_COLUMN_LABELS,
  bucketizeBoard,
  bucketizeBoardBySquad,
  cardNeedsYou,
  classifyBoardCard,
  filterBoardCards,
  formatRelativeTime,
  formatWakeupCountdown,
  isRunHeartbeatStale,
  type AgentBoardCard,
  type AgentBoardCardLinkedObject,
  type AgentBoardCardSquad,
  type AgentBoardColumn,
  type AgentBoardPatchEvent,
  type AgentBoardSnapshotEvent,
  type BoardColumnId,
  type BoardGroupBy,
  type SquadBoardColumn,
} from "@/lib/agent-board"
import { formatPrBadge } from "@/lib/agent-card-derive"
import { cn } from "@/lib/utils"

/** Matches the chat's own poll for shared conversations (agent-chat.tsx SHARED_POLL_MS). */
const BOARD_POLL_MS = 4_000
/** Card ages and stale-heartbeat cues are coarse, so re-rendering every 15s is plenty. */
const CLOCK_TICK_MS = 15_000

const COLUMN_ACCENT: Record<BoardColumnId, "neutral" | "info" | "success" | "warning" | "danger"> = {
  needs_you: "warning",
  working: "info",
  awaiting: "warning",
  waiting: "info",
  new: "warning",
  done: "success",
  failed: "danger",
  ready: "neutral",
}

const EMPTY_COPY: Record<BoardColumnId, string> = {
  needs_you: "Nothing needing your attention.",
  working: "Nothing running right now.",
  awaiting: "No threads awaiting input.",
  waiting: "No scheduled wake-ups.",
  new: "Nothing new to review.",
  done: "Nothing reviewed yet.",
  failed: "Nothing failed.",
  ready: "No empty chats.",
}

const ENTITY_PREFIX: Record<AgentBoardCardLinkedObject["entityType"], string> = {
  OPPORTUNITY: "OPP",
  SOLUTION: "SOL",
  TASK: "TASK",
}

/** The status indicator on a card: spinner pauses and shifts to amber if worker heartbeats go stale. */
function StatusIcon({ column, staleHeartbeat = false }: { column: BoardColumnId; staleHeartbeat?: boolean }) {
  const common = "mt-0.5 size-4 shrink-0"
  switch (column) {
    case "needs_you":
      return <Sparkles aria-hidden="true" className={cn(common, "text-status-warning")} />
    case "working":
      return (
        <Loader2
          aria-hidden="true"
          data-stale={staleHeartbeat ? "true" : undefined}
          className={cn(
            common,
            staleHeartbeat ? "text-status-warning" : "text-status-info motion-safe:animate-spin",
          )}
        />
      )
    case "awaiting":
      return <HelpCircle aria-hidden="true" className={cn(common, "text-status-warning")} />
    case "waiting":
      return <Clock aria-hidden="true" className={cn(common, "text-status-info")} />
    case "failed":
      return <AlertCircle aria-hidden="true" className={cn(common, "text-status-danger")} />
    case "new":
      return <Sparkles aria-hidden="true" className={cn(common, "text-status-warning")} />
    case "done":
      return <CheckCircle2 aria-hidden="true" className={cn(common, "text-status-success")} />
    case "ready":
      return <Circle aria-hidden="true" className={cn(common, "text-text-disabled")} />
  }
}

type AgentBoardProps = {
  workspaceId: string
  basePath: string
  /** The server-painted cards when the board is the first view; null when it is opened later. */
  initialCards: AgentBoardCard[] | null
  /** Workspace squads for the Group by: Squad mode. */
  squads?: AgentBoardCardSquad[]
  /** Called as a card is clicked, before navigation, so the shell can switch to the chat. */
  onOpenConversation: (conversationId: string, options?: { openTeam?: boolean }) => void
  /** Optional live-card callback so the sibling Chat sidebar stays in sync when switching views. */
  onCardsChange?: (cards: AgentBoardCard[]) => void
  /** Route segment for card links ("agent" or "conversations"). */
  routeSegment?: "agent" | "conversations"
}

/**
 * Geode's agent board, in Compass's board pattern: live SSE updates with automatic fallback to polling,
 * search across threads/subtasks/activity/linked objects, Status vs. Squad grouping, and rich cards
 * displaying inline subtask checklists, live activity or idle summaries, PR badges, and linked objects.
 */
export function AgentBoard({ workspaceId, basePath, initialCards, squads = [], onOpenConversation, onCardsChange, routeSegment = "agent" }: AgentBoardProps) {
  const [cards, setCards] = useState<AgentBoardCard[] | null>(initialCards)
  const cardsRef = useRef<AgentBoardCard[]>(initialCards ?? [])
  const [liveSquads, setLiveSquads] = useState<AgentBoardCardSquad[]>(squads)
  const [failed, setFailed] = useState(false)
  const [sseFallback, setSseFallback] = useState(() => typeof EventSource === "undefined")
  const [searchQuery, setSearchQuery] = useState("")
  const [onlyNeedsYou, setOnlyNeedsYou] = useState(false)
  const [groupBy, setGroupBy] = useState<BoardGroupBy>("status")
  const [now, setNow] = useState(() => Date.now())
  const lastBody = useRef<string | null>(initialCards ? JSON.stringify({ cards: initialCards }) : null)
  // Polls can overlap on a slow connection; only the newest request may write, so an older answer never overwrites a newer one.
  const latestRequest = useRef(0)

  const refresh = useCallback(async (withSquads = false) => {
    const request = ++latestRequest.current
    try {
      const qs = new URLSearchParams({ workspaceId })
      if (withSquads) qs.set("includeSquads", "1")
      const res = await fetch(`/api/agent/board?${qs.toString()}`)
      if (request !== latestRequest.current) return
      if (!res.ok) {
        setFailed(true)
        return
      }
      const text = await res.text()
      if (request !== latestRequest.current) return
      setFailed(false)
      // An unchanged poll must not re-render the whole board (and reset a column's scroll position).
      if (text === lastBody.current) return
      lastBody.current = text
      const body = JSON.parse(text) as { cards?: AgentBoardCard[]; squads?: AgentBoardCardSquad[] }
      const nextCards = body.cards ?? []
      cardsRef.current = nextCards
      setCards(nextCards)
      onCardsChange?.(nextCards)
      if (body.squads) setLiveSquads(body.squads)
    } catch {
      // A missed tick costs a few seconds; the next one catches up.
      setFailed(true)
    }
  }, [workspaceId, onCardsChange])

  // Primary transport: workspace-scoped SSE stream (`/api/agent/board/stream`) when EventSource is available.
  useEffect(() => {
    if (typeof EventSource === "undefined") return

    let closed = false
    let source: EventSource | null = null

    const connect = () => {
      if (closed) return
      const es = new EventSource(`/api/agent/board/stream?workspaceId=${encodeURIComponent(workspaceId)}`)
      source = es

      es.addEventListener("snapshot", (ev: MessageEvent) => {
        try {
          const data = JSON.parse(ev.data) as AgentBoardSnapshotEvent
          setFailed(false)
          setSseFallback(false)
          cardsRef.current = data.cards
          lastBody.current = JSON.stringify({ cards: data.cards })
          setCards(data.cards)
          onCardsChange?.(data.cards)
        } catch {
          /* ignore malformed frame */
        }
      })

      es.addEventListener("patch", (ev: MessageEvent) => {
        try {
          const patch = JSON.parse(ev.data) as AgentBoardPatchEvent
          setFailed(false)
          const next = applyAgentBoardPatch(cardsRef.current, patch)
          cardsRef.current = next
          lastBody.current = JSON.stringify({ cards: next })
          setCards(next)
          onCardsChange?.(next)
        } catch {
          /* ignore malformed frame */
        }
      })

      es.addEventListener("reconnect", () => {
        es.close()
        if (!closed) connect()
      })

      es.onerror = () => {
        es.close()
        if (!closed) {
          setSseFallback(true)
        }
      }
    }

    connect()
    return () => {
      closed = true
      source?.close()
    }
  }, [workspaceId, onCardsChange])

  // Fallback polling (or tab-visibility catch-up) + coarse clock tick for relative ages & stale-heartbeat cue.
  useEffect(() => {
    const clock = setInterval(() => setNow(Date.now()), CLOCK_TICK_MS)
    const onVisible = () => {
      if (document.visibilityState === "visible") void refresh()
    }
    document.addEventListener("visibilitychange", onVisible)

    let first: ReturnType<typeof setTimeout> | undefined
    let poll: ReturnType<typeof setInterval> | undefined
    if (sseFallback) {
      first = setTimeout(() => void refresh(), 0)
      poll = setInterval(() => {
        if (document.visibilityState === "visible") void refresh()
      }, BOARD_POLL_MS)
    }

    return () => {
      if (first) clearTimeout(first)
      if (poll) clearInterval(poll)
      clearInterval(clock)
      document.removeEventListener("visibilitychange", onVisible)
    }
  }, [refresh, sseFallback])

  const totalNeedsYouCount = useMemo(
    () => (cards ?? []).filter((c) => cardNeedsYou(c)).length,
    [cards],
  )
  const filteredCards = useMemo(() => {
    const searched = filterBoardCards(cards ?? [], searchQuery)
    return onlyNeedsYou ? searched.filter((c) => cardNeedsYou(c)) : searched
  }, [cards, onlyNeedsYou, searchQuery])
  const columns = useMemo(() => bucketizeBoard(filteredCards), [filteredCards])
  const squadColumns = useMemo(
    () => bucketizeBoardBySquad(filteredCards, liveSquads),
    [filteredCards, liveSquads],
  )
  const columnById = useMemo(
    () => new Map<string, AgentBoardColumn>(columns.map((column) => [column.id, column])),
    [columns],
  )

  const containerRef = useRef<HTMLDivElement>(null)
  const dock = useBoardDock({
    controller: useAgentBoardColumnLayout(workspaceId),
    renderedIds: columns.map((column) => column.id),
    labelOf: (id) => BOARD_COLUMN_LABELS[id as BoardColumnId],
    containerRef,
  })

  if (cards === null) {
    return (
      <div className="flex flex-1 items-center justify-center p-6 text-sm text-text-subtle" role="status">
        {failed ? "Couldn't load the board. Retrying…" : "Loading board…"}
      </div>
    )
  }

  function renderStatusColumn(column: AgentBoardColumn, placement: "scroller" | "pinned") {
    const pinned = placement === "pinned"
    return (
      <BoardColumn
        key={column.id}
        data-board-column={column.id}
        title={column.label}
        count={column.cards.length}
        accent={COLUMN_ACCENT[column.id]}
        layoutControls={dock.layoutControlsFor(column.id)}
        className={pinned ? PINNED_COLUMN_CLASS : "w-[calc(100cqw-3.5rem)] min-w-0 flex-none sm:w-[calc(100cqw-4rem)] md:h-full md:w-72 md:min-w-[280px] md:flex-1"}
        bodyClassName={pinned ? `${PINNED_COLUMN_BODY_CLASS} py-1` : "min-h-44 py-1 md:min-h-0 md:max-h-none md:flex-1 md:overflow-y-auto"}
      >
        {column.cards.length === 0 ? (
          <EmptyState compact title={searchQuery.trim() ? "No matching chats." : EMPTY_COPY[column.id]} />
        ) : (
          column.cards.map((card) => (
            <BoardCard
              key={card.id}
              workspaceId={workspaceId}
              card={card}
              column={column.id}
              showSquadBadge
              now={now}
              href={`${basePath}/${routeSegment}?c=${card.id}`}
              teamHref={`${basePath}/${routeSegment}?c=${card.id}&team=1`}
              onOpen={() => onOpenConversation(card.id)}
              onOpenTeam={() => onOpenConversation(card.id, { openTeam: true })}
              onMutated={() => void refresh()}
            />
          ))
        )}
      </BoardColumn>
    )
  }

  function renderSquadColumn(column: SquadBoardColumn) {
    return (
      <BoardColumn
        key={column.id}
        data-board-column={`squad:${column.id}`}
        title={column.label}
        count={column.cards.length}
        accent="neutral"
        className="w-[calc(100cqw-3.5rem)] min-w-0 flex-none sm:w-[calc(100cqw-4rem)] md:h-full md:w-72 md:min-w-[280px] md:flex-1"
        bodyClassName="min-h-44 py-1 md:min-h-0 md:max-h-none md:flex-1 md:overflow-y-auto"
      >
        {column.cards.length === 0 ? (
          <EmptyState compact title={searchQuery.trim() ? "No matching chats." : "No chats in this squad."} />
        ) : (
          column.cards.map((card) => (
            <BoardCard
              key={card.id}
              workspaceId={workspaceId}
              card={card}
              column={classifyBoardCard(card)}
              showSquadBadge={false}
              now={now}
              href={`${basePath}/${routeSegment}?c=${card.id}`}
              teamHref={`${basePath}/${routeSegment}?c=${card.id}&team=1`}
              onOpen={() => onOpenConversation(card.id)}
              onOpenTeam={() => onOpenConversation(card.id, { openTeam: true })}
              onMutated={() => void refresh()}
            />
          ))
        )}
      </BoardColumn>
    )
  }

  const dockTabs = groupBy === "status" ? dock.dockTabsFor((id) => columnById.get(id)?.cards.length ?? 0) : []
  const activeColumn = groupBy === "status" && dock.dockOpen && dock.activeDockId ? columnById.get(dock.activeDockId) : undefined

  return (
    <div ref={containerRef} data-testid="agent-board" className="flex min-h-0 flex-1 flex-col bg-surface-panel">
      {/* Search + Group by toolbar */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border-default bg-surface-panel px-3 py-2 sm:px-4">
        <div className="relative flex min-w-[200px] max-w-sm flex-1 items-center">
          <Search aria-hidden="true" className="pointer-events-none absolute left-2.5 size-3.5 text-text-subtle" />
          <input
            type="search"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            aria-label="Search agent threads"
            placeholder="Search threads, tasks, activity…"
            className="h-8 w-full rounded-lg border border-border-default bg-surface-card pl-8 pr-7 text-xs text-text-primary placeholder:text-text-subtle focus-visible:border-border-focus focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/30 [&::-webkit-search-cancel-button]:hidden"
          />
          {searchQuery && (
            <button
              type="button"
              onClick={() => setSearchQuery("")}
              aria-label="Clear search"
              className="absolute right-2 rounded p-0.5 text-text-subtle hover:text-text-primary"
            >
              <X aria-hidden="true" className="size-3.5" />
            </button>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            data-testid="agent-board-only-needs-you"
            aria-pressed={onlyNeedsYou}
            onClick={() => setOnlyNeedsYou((prev) => !prev)}
            className={cn(
              "inline-flex h-8 items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
              onlyNeedsYou
                ? "border-status-warning/50 bg-status-warning-surface text-status-warning shadow-2xs"
                : "border-border-default bg-surface-card text-text-secondary hover:border-border-strong hover:text-text-primary",
            )}
          >
            <Sparkles aria-hidden="true" className="size-3.5 shrink-0" />
            <span>Only needs you</span>
            {totalNeedsYouCount > 0 && (
              <span
                className={cn(
                  "rounded-full px-1.5 py-0.5 text-[10px] font-semibold tabular-nums",
                  onlyNeedsYou
                    ? "bg-surface-card text-status-warning"
                    : "bg-status-warning-surface text-status-warning",
                )}
              >
                {totalNeedsYouCount}
              </span>
            )}
          </button>

          <div className="flex items-center gap-1.5" role="group" aria-label="Group board by">
            <span className="hidden items-center gap-1 text-xs text-text-subtle sm:inline-flex">
              <Layers aria-hidden="true" className="size-3.5" />
              Group:
            </span>
            <div className="inline-flex rounded-lg border border-border-default bg-surface-inset p-0.5 text-xs">
              <button
                type="button"
                aria-pressed={groupBy === "status"}
                onClick={() => setGroupBy("status")}
                className={cn(
                  "rounded-md px-2.5 py-1 font-medium",
                  groupBy === "status"
                    ? "bg-surface-card text-text-primary shadow-xs"
                    : "text-text-subtle hover:text-text-primary",
                )}
              >
                Status
              </button>
              <button
                type="button"
                aria-pressed={groupBy === "squad"}
                onClick={() => {
                  setGroupBy("squad")
                  if (liveSquads.length === 0) void refresh(true)
                }}
                className={cn(
                  "rounded-md px-2.5 py-1 font-medium",
                  groupBy === "squad"
                    ? "bg-surface-card text-text-primary shadow-xs"
                    : "text-text-subtle hover:text-text-primary",
                )}
              >
                Squad
              </button>
            </div>
          </div>
        </div>
      </div>

      {failed && (
        <p role="status" className="shrink-0 px-4 pt-2 text-xs text-status-warning">
          Couldn&apos;t refresh just now. Showing the last update.
        </p>
      )}

      <div className="flex min-h-0 min-w-0 flex-1 flex-col md:flex-row">
        {groupBy === "status" ? (
          <>
            <Board
              label="Agent conversations by status"
              fadeEnd={dock.dockedIds.length > 0}
              className="block min-h-[24rem] flex-1 scroll-px-3 overflow-x-auto p-0 pb-20 sm:scroll-px-4 md:overflow-y-hidden"
            >
              <div
                className={cn(
                  "flex h-full w-max min-w-full items-stretch gap-3 px-3 pt-3 pb-3 sm:px-4 sm:pt-4 md:px-4 md:pt-3",
                  dock.dockedIds.length > 0 && BOARD_FADE_END_TRACK_CLASS,
                )}
              >
                {dock.scrollerIds
                  .map((id) => columnById.get(id))
                  .filter((column): column is AgentBoardColumn => Boolean(column))
                  .map((column) => renderStatusColumn(column, "scroller"))}
              </div>
            </Board>
            {dockTabs.length > 0 ? (
              <BoardDock
                tabs={dockTabs}
                activeId={dock.activeDockId}
                collapsed={!dock.dockOpen}
                onSelectTab={dock.selectDockTab}
                panel={activeColumn ? renderStatusColumn(activeColumn, "pinned") : null}
              />
            ) : null}
          </>
        ) : (
          <Board
            label="Agent conversations by squad"
            className="block min-h-[24rem] flex-1 scroll-px-3 overflow-x-auto p-0 pb-20 sm:scroll-px-4 md:overflow-y-hidden"
          >
            <div className="flex h-full w-max min-w-full items-stretch gap-3 px-3 pt-3 pb-3 sm:px-4 sm:pt-4 md:px-4 md:pt-3">
              {squadColumns.map((column) => renderSquadColumn(column))}
            </div>
          </Board>
        )}
      </div>

      <ThreadLinkNavigationProvider
        basePath={basePath}
        routeSegment={routeSegment}
        onOpenThread={(threadId) => onOpenConversation(threadId)}
      >
        <OrchestratorDock
          workspaceId={workspaceId}
          basePath={basePath}
          routeSegment={routeSegment}
          cards={cards ?? []}
          onOpenConversation={(id) => onOpenConversation(id)}
          onMutated={() => void refresh()}
        />
      </ThreadLinkNavigationProvider>
    </div>
  )
}

function BoardCard({
  workspaceId,
  card,
  column,
  showSquadBadge,
  now,
  href,
  teamHref,
  onOpen,
  onOpenTeam,
  onMutated,
}: {
  workspaceId: string
  card: AgentBoardCard
  column: BoardColumnId
  showSquadBadge: boolean
  now: number
  href: string
  teamHref: string
  onOpen: () => void
  onOpenTeam: () => void
  onMutated: () => void
}) {
  const [cancelingWakeup, setCancelingWakeup] = useState(false)
  const [wakeupOptimisticallyCanceledId, setWakeupOptimisticallyCanceledId] = useState<string | null>(null)

  const label = BOARD_COLUMN_LABELS[column]
  const staleHeartbeat = isRunHeartbeatStale(card, now)
  const prBadge = formatPrBadge(card.prUrl)
  const subtasks = card.subtasks && card.subtasks.total > 0 ? card.subtasks : null
  const linkedObjects = card.linkedObjects && card.linkedObjects.length > 0 ? card.linkedObjects : null
  const extraLinkedCount = Math.max(0, (card.linkedObjectCount ?? 0) - (linkedObjects?.length ?? 0))
  const childAgents = card.childAgents && card.childAgents.total > 0 ? card.childAgents : null
  const pendingQuestions = card.pendingQuestions && card.pendingQuestions.length > 0 ? card.pendingQuestions : null
  const pendingDecisions = card.pendingDecisions && card.pendingDecisions.length > 0 ? card.pendingDecisions : null
  const proposedReply = card.proposedReply?.text?.trim() ? card.proposedReply : null
  const managerNotes = card.managerNotes?.text?.trim() ? card.managerNotes : null
  const orchestratorRole = card.orchestratorRole ?? null
  const activeWakeup =
    card.scheduledWakeup && card.scheduledWakeup.id !== wakeupOptimisticallyCanceledId ? card.scheduledWakeup : null

  const liveLine =
    column === "working"
      ? card.currentActivity || (staleHeartbeat ? "Heartbeat delayed · awaiting worker…" : null)
      : null
  const idleSummary =
    column !== "working" && !pendingQuestions && !pendingDecisions && !proposedReply ? (card.summary ?? null) : null

  const handleCancelWakeup = async (e: React.MouseEvent) => {
    e.preventDefault()
    e.stopPropagation()
    if (!activeWakeup || cancelingWakeup) return
    setCancelingWakeup(true)
    try {
      const qs = new URLSearchParams({ workspaceId, wakeupId: activeWakeup.id })
      const res = await fetch(`/api/agent/conversations/${card.id}/wakeups?${qs.toString()}`, {
        method: "DELETE",
      })
      if (res.ok) {
        setWakeupOptimisticallyCanceledId(activeWakeup.id)
        onMutated()
      }
    } catch {
      /* next board poll/SSE reconciles */
    } finally {
      setCancelingWakeup(false)
    }
  }

  const childBadgeLabel = childAgents
    ? `${childAgents.total} ${childAgents.total === 1 ? "sub-agent" : "sub-agents"}${
        childAgents.active > 0
          ? ` (${childAgents.active} working)`
          : childAgents.failed > 0
            ? ` (${childAgents.failed} failed)`
            : ""
      }`
    : null

  return (
    <article
      data-board-card={card.id}
      data-column={column}
      className={cn(
        "group/card relative flex items-start gap-2.5 rounded-xl border border-border-default bg-surface-card p-3 shadow-[var(--shadow-card)] transition",
        "hover:border-border-strong hover:shadow-[var(--shadow-panel)] has-[a:focus-visible]:border-border-focus has-[a:focus-visible]:ring-2 has-[a:focus-visible]:ring-ring/30",
        (column === "needs_you" || column === "new" || column === "awaiting") && "border-l-[3px] border-l-status-warning",
      )}
    >
      <StatusIcon column={column} staleHeartbeat={staleHeartbeat} />
      <span className="min-w-0 flex-1">
        {/* Title + optional Orchestrator / Squad pills */}
        <span className="flex items-start justify-between gap-2">
          <Link
            href={href}
            onClick={(e) => {
              if (e && (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey)) return
              e?.preventDefault()
              onOpen()
            }}
            className="line-clamp-2 text-sm font-medium leading-5 text-text-primary focus-visible:outline-none after:absolute after:inset-0 after:rounded-xl"
          >
            {card.title || "Untitled chat"}
          </Link>
          <span className="flex shrink-0 items-center gap-1">
            {orchestratorRole && (
              <span
                data-testid="board-card-orchestrator-badge"
                className="inline-flex items-center gap-1 rounded-full border border-status-info/40 bg-status-info-surface px-1.5 py-0.5 text-[10px] font-semibold text-status-info"
              >
                <Bot aria-hidden="true" className="size-2.5 shrink-0" />
                <span>{orchestratorRole.scopeType === "SQUAD" ? "Squad Orchestrator" : "Orchestrator"}</span>
              </span>
            )}
            {showSquadBadge && card.squad && (
              <span
                data-testid="board-card-squad-badge"
                className="inline-flex max-w-[96px] shrink-0 items-center gap-1 rounded-full border border-border-default bg-surface-inset px-1.5 py-0.5 text-[10px] font-medium text-text-secondary"
              >
                <span
                  aria-hidden="true"
                  className="size-1.5 shrink-0 rounded-full"
                  style={{ backgroundColor: card.squad.color }}
                />
                <span className="truncate">{card.squad.name}</span>
              </span>
            )}
          </span>
        </span>

        {/* Live activity line (working) or 1-2 line outcome excerpt (idle) */}
        {liveLine && (
          <span
            data-testid="board-card-live-activity"
            className={cn(
              "mt-1 block truncate text-xs",
              staleHeartbeat ? "text-status-warning" : "text-text-secondary",
            )}
          >
            {liveLine}
          </span>
        )}
        {idleSummary && (
          <span
            data-testid="board-card-summary"
            className="mt-1 line-clamp-2 block text-xs leading-relaxed text-text-secondary"
          >
            {idleSummary}
          </span>
        )}

        {/* Inline ProposedReplyCard (Needs you) */}
        {proposedReply && (
          <ProposedReplyCard
            workspaceId={workspaceId}
            conversationId={card.id}
            proposedReply={proposedReply}
            compact
            now={now}
            onApproved={() => onMutated()}
            onDiscarded={() => onMutated()}
            className="mt-2"
          />
        )}

        {/* Inline Orchestrator DecisionCard (Needs you) */}
        {pendingDecisions && (
          <DecisionCard
            conversationId={card.id}
            decisions={pendingDecisions}
            compact
            onAnswered={() => onMutated()}
            onDismissed={() => onMutated()}
            className="mt-2"
          />
        )}

        {/* Inline AskUserQuestion prompt (Awaiting / Needs you) */}
        {pendingQuestions && (
          <QuestionPromptCard
            questions={pendingQuestions}
            compact
            onAnswered={() => onMutated()}
            className="mt-2"
          />
        )}

        {/* Read-only Manager Notes v2 collapsible disclosure */}
        {managerNotes && (
          <ManagerNotesDisclosure
            notes={managerNotes}
            now={now}
            className="mt-2"
          />
        )}

        {/* Scheduled wake-up countdown + 1-click Cancel (Waiting) */}
        {column === "waiting" && activeWakeup && (
          <span
            data-testid="board-card-wakeup"
            onClick={(e) => e.stopPropagation()}
            className="relative z-10 mt-2 flex items-center justify-between gap-2 rounded-lg border border-border-default bg-surface-inset px-2.5 py-1.5 text-xs"
          >
            <span className="flex min-w-0 items-center gap-1.5 text-text-secondary">
              <Clock aria-hidden="true" className="size-3.5 shrink-0 text-status-info" />
              <span className="min-w-0 truncate">
                <span className="font-medium text-text-primary tabular-nums">
                  Resumes in {formatWakeupCountdown(activeWakeup.fireAt, now)}
                </span>
                {activeWakeup.reason ? ` — ${activeWakeup.reason}` : ""}
              </span>
            </span>
            <button
              type="button"
              data-testid="board-card-wakeup-cancel"
              disabled={cancelingWakeup}
              onClick={(e) => void handleCancelWakeup(e)}
              className="shrink-0 rounded-md border border-border-default bg-surface-card px-2 py-0.5 text-[11px] font-medium text-text-secondary transition-colors hover:border-border-strong hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-50"
            >
              {cancelingWakeup ? "Canceling…" : "Cancel"}
            </button>
          </span>
        )}

        {/* Inline Subtask Progress Checklist */}
        {subtasks && (
          <span
            data-testid="board-card-subtasks"
            className="mt-2 block rounded-lg border border-border-default/70 bg-surface-inset/70 p-2"
          >
            <span className="flex items-center justify-between gap-2 text-[11px] font-medium text-text-subtle">
              <span>Subtasks</span>
              <span className="tabular-nums">
                {subtasks.completed}/{subtasks.total}
              </span>
            </span>
            <span className="mt-1 block h-1 w-full overflow-hidden rounded-full bg-border-default/60">
              <span
                className={cn(
                  "block h-full rounded-full transition-all",
                  subtasks.completed === subtasks.total ? "bg-status-success" : "bg-status-info",
                )}
                style={{ width: `${Math.round((subtasks.completed / subtasks.total) * 100)}%` }}
              />
            </span>
            <span className="mt-1.5 flex flex-col gap-1">
              {subtasks.items.map((item) => (
                <span key={item.id} className="flex items-center gap-1.5 text-[11px] leading-4">
                  {item.status === "completed" ? (
                    <CheckCircle2 aria-hidden="true" className="size-3 shrink-0 text-status-success" />
                  ) : item.status === "in_progress" ? (
                    <Loader2 aria-hidden="true" className="size-3 shrink-0 text-status-info motion-safe:animate-spin" />
                  ) : (
                    <Circle aria-hidden="true" className="size-3 shrink-0 text-text-disabled" />
                  )}
                  <span
                    className={cn(
                      "min-w-0 flex-1 truncate",
                      item.status === "completed"
                        ? "text-text-subtle line-through"
                        : item.status === "in_progress"
                          ? "font-medium text-text-primary"
                          : "text-text-secondary",
                    )}
                  >
                    {item.title}
                  </span>
                </span>
              ))}
              {subtasks.total > subtasks.items.length && (
                <span className="pl-4 text-[10px] text-text-subtle">
                  +{subtasks.total - subtasks.items.length} more
                </span>
              )}
            </span>
          </span>
        )}

        {/* Linked Compass objects + GitHub PR chips */}
        {(prBadge || linkedObjects) && (
          <span className="mt-2 flex flex-wrap items-center gap-1">
            {prBadge && (
              <span
                data-testid="board-card-pr-badge"
                title={prBadge.repo}
                className="inline-flex items-center gap-1 rounded-md border border-border-default bg-surface-inset px-1.5 py-0.5 text-[11px] font-medium text-text-primary"
              >
                <GitPullRequest aria-hidden="true" className="size-3 text-status-info" />
                <span>{prBadge.label}</span>
              </span>
            )}
            {linkedObjects?.map((obj) => (
              <span
                key={`${obj.entityType}:${obj.entityId}`}
                data-testid="board-card-linked-chip"
                className="inline-flex max-w-[160px] items-center gap-1 rounded-md border border-border-default bg-surface-inset px-1.5 py-0.5 text-[11px] text-text-secondary"
              >
                <span className="font-semibold text-[10px] text-text-subtle">{ENTITY_PREFIX[obj.entityType]}</span>
                <span className="truncate">{obj.title}</span>
              </span>
            ))}
            {extraLinkedCount > 0 && (
              <span className="rounded-md bg-surface-inset px-1.5 py-0.5 text-[10px] font-medium text-text-subtle">
                +{extraLinkedCount}
              </span>
            )}
          </span>
        )}

        {/* Footer metadata */}
        <span className="mt-1.5 flex items-center gap-1.5 text-xs text-text-subtle">
          <span>{staleHeartbeat ? "Delayed" : label}</span>
          <span aria-hidden="true">·</span>
          <time dateTime={card.lastActivityAt} suppressHydrationWarning>
            {formatRelativeTime(card.lastActivityAt, now)}
          </time>
          {card.messageCount > 0 && (
            <>
              <span aria-hidden="true">·</span>
              <span>
                {card.messageCount} {card.messageCount === 1 ? "msg" : "msgs"}
              </span>
            </>
          )}
          {childAgents && childBadgeLabel && (
            <Link
              href={teamHref}
              onClick={(e) => {
                if (e && (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey)) return
                e?.preventDefault()
                onOpenTeam()
              }}
              data-testid="board-card-child-agents"
              aria-label={childBadgeLabel}
              title={childBadgeLabel}
              className={cn(
                "relative z-10 ml-auto inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[11px] font-medium tabular-nums transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
                childAgents.active > 0
                  ? "border-status-info/30 bg-status-info-surface text-status-info hover:border-status-info/60"
                  : childAgents.failed > 0
                    ? "border-status-danger/30 bg-status-danger-surface text-status-danger hover:border-status-danger/60"
                    : "border-border-default bg-surface-inset text-text-secondary hover:border-border-strong hover:text-text-primary",
              )}
            >
              <span aria-hidden="true">◉</span>
              <span>{childAgents.total}</span>
            </Link>
          )}
        </span>
      </span>
    </article>
  )
}
