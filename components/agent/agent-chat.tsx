"use client"

// Agent chat surface (ADR 0001, Phase 4).
//
// Conversation selection is server-driven via the `?c=<id>` search param (the
// page server-loads that conversation's messages), so this component only owns
// the active thread + composer + live streaming of the current turn.
//
// Two transports, because the server has two paths (see app/api/agent/turn):
//
//   * `202 { runId }` — the turn is a *detached run*. The agent is no longer
//     attached to the POST at all: this component becomes a viewer that tails
//     /api/agent/runs/:runId/stream, can be closed and reopened, and reattaches
//     on mount via /api/agent/conversations/:id/run. Closing the tab no longer
//     abandons the turn, which is the whole point of detached runs.
//   * `text/event-stream` — the pre-migration fallback, where the turn lives and
//     dies with this request exactly as it used to.
//
// Both reduce through lib/agent-run-stream.ts so the two views of one turn cannot
// drift apart.

import { Fragment, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useRouter } from "next/navigation"
import Link from "next/link"
import { Archive, ArchiveRestore, CornerDownRightIcon, Clock, FileText, GitPullRequest, HelpCircle, Loader2, Search, Sparkles, X as XIcon } from "lucide-react"
import { fetchArchivedConversations, setConversationArchived, type ArchivedConversation } from "@/lib/agent-archive-client"
import { Button } from "@/components/ui/button"
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import {
  Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle,
} from "@/components/ui/sheet"
import { announceConversationArchiveChange } from "@/components/conversations/archive-events"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Avatar, AvatarFallback } from "@/components/ui/avatar"
import { APPROVAL_UPDATE_PREFIX, isApprovalUpdateMessage } from "@/lib/tool-approval/messages"
import { type PlanItem, type SerializedRun, type Subagent, type ToolStep } from "@/lib/agent-run-stream"
import { AgentActivity, PlanCard } from "@/components/agent/agent-activity"
import { TrackedDecisionChatCard } from "@/components/agent/tracked-decision-card"
import { trackedDecisionIdsFromText, trackedDecisionRequestIds } from "@/lib/tracked-decision-chat-detect"
import { LinkedObjectsCard } from "@/components/agent/linked-objects-card"
import type { ConversationObjectLink } from "@/lib/links/conversation-links"
import { useAgentTurn } from "@/components/agent/use-agent-turn"
import { useAgentChoices, type AgentChoices } from "@/components/agent/use-agent-choices"
import { harnessBadgeForModel, lastConversationModel, modelLabelFor, useModelPick } from "@/components/agent/model-picker"
import { AdaptiveAgentControl } from "@/components/agent/composer/adaptive-agent-control"
import { ConversationHeader } from "@/components/agent/conversation-header"
import { InlineTurnArtifacts } from "@/components/agent/inline-turn-artifacts"
import { resolveComposerParticipationState } from "@/lib/chat-composer-state"
import {
  defaultAgentModeForVisibility,
  normalizeAgentParticipationMode,
  type AgentParticipationMode,
  type ConversationStatus,
  type ConversationVisibility,
} from "@/lib/agent-participation-mode"
import { ComposerCard } from "@/components/agent/composer/composer-card"
import { EmptyRailSuggestions } from "@/components/agent/empty-rail-suggestions"
import { SubagentTeamPill } from "@/components/agent/composer/subagent-team-pill"
import { ChildAgentTimeline } from "@/components/agent/child-agent-timeline"
import { DecisionCard } from "@/components/agent/decision-card"
import { ManagerNotesDisclosure } from "@/components/agent/manager-notes-disclosure"
import { ProposedReplyCard } from "@/components/agent/proposed-reply-card"
import { QuestionPromptCard, type QuestionAnswerSubmissionResult } from "@/components/agent/question-prompt-card"
import { ThreadRecapCard, ThreadRecapDivider } from "@/components/agent/thread-recap-card"
import { isDismissedLocally, writeLocalRecapDismissal, type ThreadRecapDTO } from "@/lib/agent-thread-recap"
import { mergeChildAgentRuns, type SerializedChildAgentRun } from "@/lib/agent/child-agent-tree"
import { AGENT_MAX_GOOGLE_RESOURCES_PER_TURN, GOOGLE_DRIVE_CONNECTOR_SLUG, googleResourcesFromPaste, type GoogleResourceRef } from "@/lib/agent-google-resources"
import { Markdown } from "@/components/agent/markdown"
import type { MentionOptions } from "@/components/docs/mention-editor"
import { plainTextOf } from "@/lib/comment-mentions"
import { refreshEditedMessages } from "@/lib/conversation-message-merge"
import { SharedMessageContent } from "@/components/conversations/message-actions"
import { CommentTaskCard } from "@/components/docs/comment-task-card"
import type { CommentTaskCardData } from "@/lib/comment-task-card"
import { parseTaskCards } from "@/lib/conversation-panel-messages"
import { AttachMenu, uploadAgentFiles, type AttachedItem, type AttachedUpload } from "@/components/agent/composer/attach-menu"
import { SeedContextChip } from "@/components/agent/seed-context-chip"
import type { Roster } from "@/components/agent/agent-participants"
import { LivePreviewPanel } from "@/components/agent/live-preview-panel"
import { initialsOf } from "@/lib/user-initials"
import {
  classifyBoardCard,
  filterListConversations,
  formatRelativeTime,
  formatWakeupCountdown,
  groupConversationsBySquad,
  groupConversationsByStatus,
  sortConversationsByCreated,
  type AgentBoardCardManagerNotes,
  type AgentBoardCardPendingDecision,
  type AgentBoardCardPendingQuestion,
  type AgentBoardCardProposedReply,
  type AgentBoardCardScheduledWakeup,
  type AgentBoardCardSquad,
  type AgentListConversation,
  type BoardColumnId,
} from "@/lib/agent-board"
import { AGENT_LIST_MODE_COOKIE, type AgentListMode } from "@/lib/agent-list-pref"
import { formatPrBadge } from "@/lib/agent-card-derive"
import { nestSpawnedThreads } from "@/lib/agent-thread-list"
import { AgentThreadLineage } from "@/components/agent/agent-thread-lineage"
import { cn } from "@/lib/utils"

type Role = "user" | "assistant"
type Message = {
  id: string
  role: Role
  content: string
  toolCalls?: ToolStep[]
  plan?: PlanItem[]
  subagents?: Subagent[]
  /** ISO instant. Present on messages the server has stored; the polling cursor. */
  createdAt?: string
  /** Who sent a user message. Absent on a message this tab has only optimistically shown. */
  authorUserId?: string | null
  authorName?: string | null
  /** ISO instant a person last changed the text; drives the "Edited" marker. */
  editedAt?: string | null
  authorType?: string | null
  messageKind?: string | null
  /** Model id that produced an assistant message, if known (drives the per-message harness badge). */
  model?: string | null
  /** Computed by the server for the signed-in user (author or workspace admin). Never inferred here. */
  canEdit?: boolean
  /** Always false: there is no per-message removal (TASK-195 S2). The whole thread is archived instead. */
  canDelete?: boolean
}
type ConversationSummary = AgentListConversation
type SeedEntity = { entityType: string; entityId: string; label: string; summary: string; sourceUrl: string }

type Props = {
  /**
   * Server-computed (thread starter, workspace admin or org admin of a shared conversation): offer "Archive conversation"
   * in the header. Never inferred from the user id on the client.
   */
  canArchive?: boolean
  /** The conversation was archived from this header; the host leaves it (the panel goes back one crumb). */
  onConversationArchived?: () => void
  /** The conversation is archived (server-computed): read-only, with Restore for those who may. */
  initialArchived?: boolean
  /**
   * The message a comment-origin deep link points at (`?comment=<id>`, TASK-195 S3): it is highlighted, scrolled into view
   * once it is on screen, and announced politely. A message that is not in this conversation is silently ignored.
   */
  focusMessageId?: string | null
  /** Server-computed: the caller may restore this archived conversation. */
  canRestore?: boolean
  workspaceId: string
  basePath: string // `/${orgSlug}/${workspaceSlug}`
  conversations: ConversationSummary[]
  activeConversationId: string | null
  initialMessages: Message[]
  /** Task cards by message id (the comment a task was made from shares its id with the message): shown under that message. */
  initialTaskCards?: Record<string, CommentTaskCardData>
  userInitials: string
  /** The signed-in user, to tell their messages from other participants'. */
  userId: string
  /** "Send to agent" hand-off (lib/agent-context.ts) — only ever set for a brand-new chat. */
  seedEntity?: SeedEntity
  suggestedInstruction?: string
  /**
   * "Ask the agent about this" from the rail's Docs tab. Applied once per `id`:
   * shows a display-only context chip and prefills the composer (appending to
   * any draft). Never sent automatically, and never forwarded as `seedContext`
   * — a docs article is not a Compass entity the server can resolve.
   */
  composerSeed?: { id: number; label?: string; summary?: string; sourceUrl?: string; text: string } | null
  onComposerSeedApplied?: () => void
  /** From `?agentId=` (the Send to agent menu): the agent to start with. Ignored if the member cannot pick it. */
  initialAgentId?: string
  /**
   * Which surface this chat is rendered on.
   *
   * `"page"` (the default, so every existing call site is unchanged) is the
   * full-pane agent screen: it fills whatever its parent gives it and shows a
   * collapsible conversation list as an inline left column.
   *
   * `"rail"` is the docked left rail. It drops both of those: the rail supplies
   * the surrounding chrome itself, and a 320–560px column has no room for a
   * 256px conversation list beside the thread — so the rail hosts the
   * new-chat/thread-switcher controls in its own header and this component
   * renders the thread and composer only.
   */
  variant?: "page" | "rail"
  /** From `?preview=1` (the rail's Open preview button): open the live preview pane on arrival. Does nothing unless the preview feature is on and the sandbox can serve one. */
  initialPreviewOpen?: boolean
  /**
   * Whether the docked rail's Agent pane is currently visible (`open && view === "agent"`).
   * Defaults to `true` when `variant === "rail"` so standalone renders work seamlessly.
   */
  railActive?: boolean
  /**
   * Whether the page variant's conversation list is shown. Controlled by the
   * page shell, which owns the toggle in its title bar (and the cookie behind
   * it); ignored by the rail, which has no inline list.
   */
  listOpen?: boolean
  /**
   * Initial list ordering/grouping mode from `AGENT_LIST_MODE_COOKIE`. Defaults
   * to `"created"` (flat, newest created first) so rows stay spatially anchored.
   */
  initialListMode?: AgentListMode
  /** Mobile-only slide-over drawer for the conversation list below `md`. */
  mobileListOpen?: boolean
  onMobileListOpenChange?: (open: boolean) => void
  /** Conversations the shell has marked read this session (after its dwell), overriding the server-rendered status. */
  reviewedIds?: ReadonlySet<string>
  /** Optional workspace squads for Squad grouping in the sidebar. */
  squads?: AgentBoardCardSquad[]
  /** Opens the composer sub-agent team popover on initial deep-link (`?team=1`). */
  initialTeamOpen?: boolean
  /** Drills into a specific child sub-agent timeline on initial deep-link (`?child=<id>`). */
  initialChildRunId?: string
  /** Shell-dispatched request to open the sub-agent team popover for a conversation (e.g. clicking `◉ N` on a Board card). */
  teamOpenRequest?: { conversationId: string; nonce: number } | null
  /**
   * Called when turn 1 of a brand-new chat comes back with the id the server
   * assigned to it.
   *
   * The page does not need this: it learns the id from the `?c=<id>` it rewrites
   * the URL to. The rail has no URL to read — it owns the active thread in React
   * state — so this callback is the only way it finds out which conversation the
   * transcript on screen now belongs to. Without it, the next "new chat" click
   * would be indistinguishable from the current one and "expand to full page"
   * would open an empty thread.
   */
  onConversationCreated?: (conversationId: string) => void
  /**
   * Called whenever a turn starts or stops streaming.
   *
   * The rail needs it because closing the rail unmounts this component, which
   * aborts the turn: it uses it to keep Esc and "expand to full page" from
   * doing that implicitly mid-turn. The page does not pass it.
   */
  onStreamingChange?: (streaming: boolean) => void
  /** Route segment for full-page conversation links ("agent" or "conversations"). */
  routeSegment?: "agent" | "conversations"
  /** Unified conversation participation mode ("AUTO" | "MENTION_ONLY" | "NONE"). */
  initialAgentMode?: AgentParticipationMode
  /** Unified conversation visibility ("PRIVATE" | "WORKSPACE"). */
  initialVisibility?: ConversationVisibility
  /** Unified conversation status ("OPEN" | "RESOLVED" | "ARCHIVED"). */
  initialStatus?: ConversationStatus
  /** Optional polymorphic object anchor for this conversation. */
  initialTargetType?: string | null
  initialTargetId?: string | null
  initialTargetLabel?: string | null
  /** Optional handler to open the anchored object in the Right PanelShell. */
  onOpenTargetObject?: (targetType: string, targetId: string, targetLabel?: string | null) => void
}

type Processing = {
  status: "PENDING" | "RUNNING" | "SUCCEEDED" | "FAILED" | "INTERRUPTED"
  /** Absent from an older server response, which only ever meant PM_INTERVIEW. */
  kind?: "PM_INTERVIEW" | "RESEARCH_SYNTHESIS"
  interviewId?: string
  targetUrl?: string | null
  canContinue?: boolean
  receipt: { changedFields: string[]; targetUrl: string; before?: Record<string, unknown>; after?: Record<string, unknown> } | null
}

/** Ids this tab invents for messages the server has not reported back yet. */
const isLocalMessageId = (id: string) => /^(local|run|a)-/.test(id)

/** How often a shared conversation asks the server what others have said. No push in v1. */
const SHARED_POLL_MS = 4_000

export function AgentChat({
  canArchive = false,
  canRestore = false,
  initialArchived = false,
  focusMessageId,
  onConversationArchived,
  workspaceId,
  basePath,
  conversations,
  activeConversationId,
  initialMessages,
  initialTaskCards,
  userInitials,
  userId,
  seedEntity,
  suggestedInstruction,
  composerSeed,
  onComposerSeedApplied,
  initialAgentId,
  variant = "page",
  initialPreviewOpen = false,
  railActive,
  listOpen = true,
  initialListMode = "created",
  mobileListOpen = false,
  onMobileListOpenChange,
  reviewedIds,
  squads = [],
  initialTeamOpen = false,
  initialChildRunId,
  teamOpenRequest = null,
  onConversationCreated,
  onStreamingChange,
  routeSegment = "agent",
  initialAgentMode,
  initialVisibility,
  initialStatus,
  initialTargetType = null,
  initialTargetId = null,
  initialTargetLabel = null,
  onOpenTargetObject,
}: Props) {
  const isRail = variant === "rail"
  const router = useRouter()
  const activeSummary = useMemo(
    () => (activeConversationId ? conversations.find((c) => c.id === activeConversationId) ?? null : null),
    [activeConversationId, conversations],
  )
  const resolvedTargetType = initialTargetType ?? activeSummary?.targetType ?? null
  const resolvedTargetId = initialTargetId ?? activeSummary?.targetId ?? null
  const resolvedTargetLabel = initialTargetLabel ?? activeSummary?.targetLabel ?? null
  const defaultVisibility: ConversationVisibility =
    initialVisibility ??
    activeSummary?.visibility ??
    (resolvedTargetType && resolvedTargetId ? "WORKSPACE" : "PRIVATE")
  const defaultAgentMode: AgentParticipationMode = normalizeAgentParticipationMode(
    initialAgentMode ?? activeSummary?.agentMode,
    defaultAgentModeForVisibility(defaultVisibility, Boolean(resolvedTargetType && resolvedTargetId)),
  )
  const defaultThreadStatus: ConversationStatus =
    initialStatus ?? activeSummary?.threadStatus ?? "OPEN"

  const [agentModeState, setAgentModeState] = useState<{
    conversationKey: string
    mode: AgentParticipationMode
    userEdited: boolean
  }>(() => ({
    conversationKey: activeConversationId ?? "__new__",
    mode: defaultAgentMode,
    userEdited: false,
  }))
  const agentMode: AgentParticipationMode =
    agentModeState.conversationKey === (activeConversationId ?? "__new__") && agentModeState.userEdited
      ? agentModeState.mode
      : defaultAgentMode

  const [threadStatusState, setThreadStatusState] = useState<{
    conversationKey: string
    status: ConversationStatus
  }>(() => ({
    conversationKey: activeConversationId ?? "__new__",
    status: defaultThreadStatus,
  }))
  const threadStatus: ConversationStatus =
    threadStatusState.conversationKey === (activeConversationId ?? "__new__")
      ? threadStatusState.status
      : defaultThreadStatus

  const [mentionOptions, setMentionOptions] = useState<MentionOptions>(() => ({
    people: [],
    agents: [
      {
        kind: "agent",
        id: "00000000-0000-4000-8000-000000000001",
        name: "Compass Agent",
        detail: "Workspace AI assistant",
        access: "WRITE",
        agentKind: "CLOUD",
      },
    ],
    outside: [],
  }))
  const mentionLoadedWorkspaceRef = useRef<string | null>(null)

  const loadMentionOptions = useCallback(() => {
    if (!workspaceId || mentionLoadedWorkspaceRef.current === workspaceId) return
    mentionLoadedWorkspaceRef.current = workspaceId
    void fetch(`/api/agent/conversations/by-target?workspaceId=${encodeURIComponent(workspaceId)}`)
      .then(async (res) => {
        if (!res.ok) return
        const body = (await res.json()) as { mentionOptions?: MentionOptions }
        if (body.mentionOptions) {
          setMentionOptions(body.mentionOptions)
        }
      })
      .catch(() => {})
  }, [workspaceId])

  const handleAgentModeChange = useCallback(
    (nextMode: AgentParticipationMode) => {
      setAgentModeState({
        conversationKey: activeConversationId ?? "__new__",
        mode: nextMode,
        userEdited: true,
      })
      if (activeConversationId) {
        void fetch(
          `/api/agent/conversations/${activeConversationId}/settings?workspaceId=${encodeURIComponent(workspaceId)}`,
          {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ agentMode: nextMode }),
          },
        ).catch(() => {})
      }
    },
    [activeConversationId, workspaceId],
  )

  const handleToggleThreadStatus = useCallback(() => {
    const nextStatus: ConversationStatus = threadStatus === "RESOLVED" ? "OPEN" : "RESOLVED"
    setThreadStatusState({
      conversationKey: activeConversationId ?? "__new__",
      status: nextStatus,
    })
    if (activeConversationId) {
      void fetch(
        `/api/agent/conversations/${activeConversationId}/settings?workspaceId=${encodeURIComponent(workspaceId)}`,
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ status: nextStatus }),
        },
      ).catch(() => {})
    }
  }, [activeConversationId, threadStatus, workspaceId])

  // Archive the whole thread (there is no per-message delete). Reversible: it is restored from the section's Archived view.
  const [archivedOverride, setArchivedOverride] = useState<{ key: string; value: boolean } | null>(null)
  const archived = archivedOverride?.key === (activeConversationId ?? "__new__") ? archivedOverride.value : initialArchived
  const [restoring, setRestoring] = useState(false)
  const [restoreFailed, setRestoreFailed] = useState(false)
  const handleRestoreConversation = useCallback(async () => {
    if (!activeConversationId || restoring) return
    setRestoring(true)
    setRestoreFailed(false)
    try {
      const res = await fetch(`/api/agent/conversations/${activeConversationId}?workspaceId=${encodeURIComponent(workspaceId)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ archived: false }),
      })
      if (!res.ok) { setRestoreFailed(true); return }
      setArchivedOverride({ key: activeConversationId, value: false })
      announceConversationArchiveChange({ conversationId: activeConversationId, archived: false })
    } catch {
      setRestoreFailed(true)
    } finally {
      setRestoring(false)
    }
  }, [activeConversationId, restoring, workspaceId])
  const [archiveOpen, setArchiveOpen] = useState(false)
  const [archiving, setArchiving] = useState(false)
  const [archiveFailed, setArchiveFailed] = useState(false)
  const onConversationArchivedRef = useRef(onConversationArchived)
  useEffect(() => { onConversationArchivedRef.current = onConversationArchived }, [onConversationArchived])
  const handleArchiveConversation = useCallback(async () => {
    if (!activeConversationId || archiving) return
    setArchiving(true)
    setArchiveFailed(false)
    try {
      const res = await fetch(`/api/agent/conversations/${activeConversationId}?workspaceId=${encodeURIComponent(workspaceId)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ archived: true }),
      })
      if (!res.ok) { setArchiveFailed(true); return }
      setArchiveOpen(false)
      announceConversationArchiveChange({ conversationId: activeConversationId, archived: true })
      onConversationArchivedRef.current?.()
    } catch {
      setArchiveFailed(true)
    } finally {
      setArchiving(false)
    }
  }, [activeConversationId, archiving, workspaceId])

  const [listQuery, setListQuery] = useState("")
  const [listMode, setListMode] = useState<AgentListMode>(initialListMode)
  const changeListMode = useCallback((next: AgentListMode) => {
    setListMode(next)
    document.cookie = `${AGENT_LIST_MODE_COOKIE}=${next}; path=/; max-age=${60 * 60 * 24 * 365}`
  }, [])
  // Archive: the page list shows active chats; "Archived" swaps it for the archived ones.
  const [showArchived, setShowArchived] = useState(false)
  const [archivedChats, setArchivedChats] = useState<ArchivedConversation[]>([])
  const toggleArchivedList = useCallback(async () => {
    if (!showArchived) setArchivedChats(await fetchArchivedConversations(workspaceId))
    setShowArchived((v) => !v)
  }, [showArchived, workspaceId])
  const changeArchived = useCallback(
    async (id: string, archived: boolean) => {
      if (!(await setConversationArchived(workspaceId, id, archived))) return
      if (archived && id === activeConversationId) router.push(`${basePath}/${routeSegment}`)
      if (!archived) setArchivedChats((list) => list.filter((c) => c.id !== id))
      router.refresh()
    },
    [workspaceId, activeConversationId, basePath, routeSegment, router],
  )
  const [messages, setMessages] = useState<Message[]>(initialMessages)
  const [taskCards, setTaskCards] = useState<Record<string, CommentTaskCardData>>(initialTaskCards ?? {})
  // The server's cards for this conversation replace what a previously open one showed.
  useEffect(() => { setTaskCards(initialTaskCards ?? {}) }, [activeConversationId, initialTaskCards])

  // The editor captures its mention options when it mounts, so they must already be here by the first click on Edit.
  const hasEditableMessage = messages.some((m) => m.canEdit)
  useEffect(() => {
    if (hasEditableMessage) loadMentionOptions()
  }, [hasEditableMessage, loadMentionOptions])
  // Prefilled (editable) composer instruction from a "Send to agent" hand-off
  // — only for a brand-new chat. Lazy initializer so this never overwrites
  // composer text when resuming a past conversation (activeConversationId set).
  const [input, setInput] = useState(() => (!activeConversationId ? (suggestedInstruction ?? "") : ""))
  // The hand-off's context chip. Cleared on dismiss (composer text untouched)
  // and cleared the moment its seedContext is sent on the first turn, so it's
  // never resent — belt-and-suspenders alongside the server's own
  // conversationId-presence guard (app/api/agent/turn/route.ts).
  const [pendingSeedEntity, setPendingSeedEntity] = useState<SeedEntity | undefined>(seedEntity)
  const [attachedItems, setAttachedItems] = useState<AttachedItem[]>([])
  const [attachedUploads, setAttachedUploads] = useState<AttachedUpload[]>([])
  const [attachError, setAttachError] = useState<string | null>(null)
  const [googleResources, setGoogleResources] = useState<GoogleResourceRef[]>([])
  const [dragging, setDragging] = useState(false)
  const dragDepth = useRef(0)
  const [orgSlug, workspaceSlug] = basePath.split("/").filter(Boolean)
  const [docChip, setDocChip] = useState<{ label: string; summary: string; sourceUrl: string } | null>(null)
  const appliedSeedId = useRef<number | null>(null)
  const composerRef = useRef<HTMLTextAreaElement>(null)
  const onComposerSeedAppliedRef = useRef(onComposerSeedApplied)
  useEffect(() => {
    onComposerSeedAppliedRef.current = onComposerSeedApplied
  }, [onComposerSeedApplied])
  useEffect(() => {
    if (!composerSeed || appliedSeedId.current === composerSeed.id) return
    appliedSeedId.current = composerSeed.id
    if (composerSeed.label && composerSeed.sourceUrl) {
      setDocChip({ label: composerSeed.label, summary: composerSeed.summary ?? "", sourceUrl: composerSeed.sourceUrl })
    }
    setInput((prev) => (prev.trim() ? `${prev.replace(/\s+$/, "")}\n\n${composerSeed.text}` : composerSeed.text))
    onComposerSeedAppliedRef.current?.()
    requestAnimationFrame(() => composerRef.current?.focus())
  }, [composerSeed])
  // The turn lifecycle (POST, detached-run viewer, inline stream fallback) lives
  // in useAgentTurn so the Cmd+K palette's quick ask runs the very same code.
  // This component only decides what a finished reply does to *its* transcript.
  // Which agent answers: "" follows the resolved default (the server decides), "builtin" is the built-in agent on purpose.
  const agentChoices = useAgentChoices({ workspaceId })
  const [agentPick, setAgentPick] = useState(initialAgentId ?? "")
  const agentSelection = agentPick === "builtin" || agentChoices.agents.some((agent) => agent.id === agentPick) ? agentPick : ""
  const driveConnected = agentChoices.connectors.some((c) => c.slug === GOOGLE_DRIVE_CONNECTOR_SLUG)
  // A paste that is nothing but Drive links becomes chips instead of text; anything else pastes as usual.
  const addGoogleResource = useCallback((ref: GoogleResourceRef) => {
    setGoogleResources((list) => (list.some((r) => r.fileId === ref.fileId) ? list : [...list, ref].slice(0, AGENT_MAX_GOOGLE_RESOURCES_PER_TURN)))
  }, [])
  const pasteGoogleLinks = useCallback((text: string): boolean => {
    const refs = googleResourcesFromPaste(text)
    if (!refs.length) return false
    setGoogleResources((list) => {
      const known = new Set(list.map((r) => r.fileId))
      return [...list, ...refs.filter((r) => !known.has(r.fileId))].slice(0, AGENT_MAX_GOOGLE_RESOURCES_PER_TURN)
    })
    return true
  }, [])
  const defaultAgentName = agentChoices.agents.find((agent) => agent.id === agentChoices.defaultAgentId)?.name ?? "Compass Agent"
  const activeAgentName =
    agentSelection === "builtin"
      ? "Compass Agent"
      : agentSelection
        ? (agentChoices.agents.find((agent) => agent.id === agentSelection)?.name ?? defaultAgentName)
        : defaultAgentName
  const conversationLastModel = useMemo(() => lastConversationModel(messages), [messages])
  const modelPick = useModelPick({
    userId,
    workspaceId,
    choices: agentChoices,
    agentSelection,
    conversationId: activeConversationId,
    conversationLastModel,
  })
  const turn = useAgentTurn({
    workspaceId,
    // Archived while this tab was open: the next send answers 404 with an "archived" marker. Show the read-only
    // archived state, not an error banner and not the "removed" wording.
    onConversationUnavailable: () => setArchivedOverride({ key: activeConversationId ?? "__new__", value: true }),
    onConversationCreated: (createdId) => {
      selfCreated.current.add(createdId)
      onConversationCreatedRef.current?.(createdId)
      // Rewrite `?c=` immediately so a reload — or a tab closed now and
      // reopened in an hour — lands on the conversation that owns this run and
      // reattaches to it. `router.refresh()` waits until the turn is done.
      // Page-only: the rail is mounted in the workspace layout, above whichever
      // route the user is on, and `router.replace` from there would navigate
      // them to the agent screen mid-stream — the interruption the rail exists
      // to remove. The rail keeps its list current by refetching (see AgentRail).
      if (!isRail) router.replace(`${basePath}/${routeSegment}?c=${createdId}`)
    },
    onSettled: ({ assistant, detached }) => {
      if (assistant) {
        setMessages((m) => [...m, { id: assistant.id, role: "assistant", content: assistant.content, toolCalls: assistant.toolCalls, plan: assistant.plan, subagents: assistant.subagents, model: assistant.model ?? null }])
      }
      // In a shared conversation the server also stored this reply under its own id,
      // and other people's turns are in the history too, so take the stored
      // transcript instead of leaving this tab's provisional copy on screen.
      if (detached && sharedRef.current) void reconcileRef.current(true)
      // Deferred to here on purpose: `router.refresh()` re-renders the server
      // component that supplies `initialMessages`, and doing that mid-run would
      // re-seed the transcript out from under the stream the user is reading.
      if (!isRail) router.refresh()
    },
  })
  const { phase, streamingText, liveToolSteps, livePlan, planVersion, liveSubagents, error, setError, suggestion, clearSuggestion, activeRun, isStreaming, cancelRun, attachToRun, abortViewers, reset: resetTurn, sending, start: startTurn } = turn
  const bottomRef = useRef<HTMLDivElement>(null)
  const questionPromptRef = useRef<HTMLDivElement>(null)
  /** Who is in this conversation; null until loaded, or when unavailable. */
  const [roster, setRoster] = useState<Roster | null>(null)
  /** Set once the server says this conversation is no longer ours (left, or removed). */
  const [accessLost, setAccessLost] = useState<"left" | "removed" | null>(null)
  // Leaving on the full page drops the thread from the URL, which resets the thread state. The confirmation has to outlive
  // that navigation (until another thread opens or a new chat starts), so it is kept apart from the per-thread accessLost.
  const [leftNotice, setLeftNotice] = useState(false)
  const [processing, setProcessing] = useState<Processing | null>(null)
  const [processingLoading, setProcessingLoading] = useState(Boolean(activeConversationId))
  const started = useRef(new Set<string>())
  // Kept in a ref so a parent passing an inline arrow can't change `send`'s
  // identity on every render — `send` is what the handoff auto-dispatch effect
  // reads through `sendRef`, and churning it there is how you get a double
  // dispatch.
  const onConversationCreatedRef = useRef(onConversationCreated)
  useEffect(() => {
    onConversationCreatedRef.current = onConversationCreated
  }, [onConversationCreated])
  // Conversations *this* component created, awaiting one re-seed skip each. See
  // the re-seed effect below for what that is protecting.
  const selfCreated = useRef(new Set<string>())
  // The conversation the transcript was last seeded for; tells a server refresh of the same thread from a real switch.
  const seededConversationId = useRef<string | null>(activeConversationId)

  const shared = Boolean(
    (roster?.available && roster.participants.length > 1) || defaultVisibility === "WORKSPACE",
  )
  const sharedRef = useRef(shared)
  useEffect(() => {
    sharedRef.current = shared
  }, [shared])
  // When a participant is invited into a private chat, automatically switch default AUTO mode to MENTION_ONLY.
  useEffect(() => {
    if (
      roster?.available &&
      roster.participants.length > 1 &&
      !agentModeState.userEdited &&
      agentMode === "AUTO"
    ) {
      setAgentModeState({
        conversationKey: activeConversationId ?? "__new__",
        mode: "MENTION_ONLY",
        userEdited: false,
      })
    }
  }, [roster, agentMode, agentModeState.userEdited, activeConversationId])
  const messagesRef = useRef(messages)
  useEffect(() => {
    messagesRef.current = messages
  }, [messages])
  const reconcileRef = useRef<(full?: boolean) => Promise<void>>(async () => {})
  const nameOf = useCallback(
    (id: string | null | undefined) => roster?.participants.find((p) => p.userId === id)?.name ?? null,
    [roster],
  )

  // Through a ref for the same reason as onConversationCreated: an inline arrow
  // from the parent must not re-fire this on every render, only on a change.
  const onStreamingChangeRef = useRef(onStreamingChange)
  useEffect(() => {
    onStreamingChangeRef.current = onStreamingChange
  }, [onStreamingChange])
  useEffect(() => {
    onStreamingChangeRef.current?.(isStreaming)
  }, [isStreaming])
  const composerBlocked = processingLoading || Boolean(processing && (!processing.canContinue || processing.status === "RUNNING" || processing.status === "PENDING"))

  // Set by a thread switch, read once by the scroll effect below. Declared before both effects so the compiler sees it before the first mutation.
  const jumpToBottom = useRef(false)
  const transcriptHostRef = useRef<HTMLDivElement>(null)
  // True while the reader is at (or near) the end of the transcript. Updated from scroll events only, so content growing
  // below the reader (a question card arriving) does not flip it. Starts true: a freshly loaded thread jumps to the end.
  const pinnedToBottomRef = useRef(true)
  // Set to the pending-question id key once the question card has been dealt with (scrolled to, or deliberately left
  // alone because the reader is elsewhere). While set, the end-of-transcript scroll must not yank a reader who is not
  // pinned to the bottom, otherwise block:"end" would pull a tall card past its first questions.
  const questionHandledKeyRef = useRef<string | null>(null)
  // Set by the footer "Question waiting" chip when a child run is open: the next return to the main transcript lands on the card.
  const revealQuestionRef = useRef(false)

  // Comment-origin deep link: scroll the linked message into view once it is rendered, once per (conversation, message).
  const focusDoneRef = useRef<string | null>(null)
  // While the linked message is what the reader is looking at, the end-of-transcript scroll below must not pull the page
  // away from it. Holds the message count at the time of the focus scroll; any new message (the reader sends or others post)
  // releases it, and so does a different link or conversation.
  const focusHoldRef = useRef<{ key: string; count: number } | null>(null)
  const focusKeyRef = useRef<string | null>(null)
  useEffect(() => {
    focusKeyRef.current = focusMessageId && activeConversationId ? `${activeConversationId}:${focusMessageId}` : null
  })
  const [focusAnnounced, setFocusAnnounced] = useState<string | null>(null)
  const [highlightedMessageId, setHighlightedMessageId] = useState<string | null>(null)
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => () => { if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current) }, [])
  const jumpToMessage = useCallback((messageId: string) => {
    const rows = transcriptHostRef.current?.querySelectorAll("[data-message-id]")
    const target = rows ? Array.from(rows).find((row) => row.getAttribute("data-message-id") === messageId) : undefined
    target?.scrollIntoView?.({ behavior: "smooth", block: "center" })
    setHighlightedMessageId(messageId)
    if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current)
    highlightTimerRef.current = setTimeout(() => setHighlightedMessageId(null), 1600)
  }, [])
  const otherParticipantNames = useMemo(
    () => (roster?.participants ?? []).filter((p) => p.userId !== userId).map((p) => p.name),
    [roster, userId],
  )
  const participationView = useMemo(
    () =>
      resolveComposerParticipationState({
        shared,
        agentMode,
        activeAgentName,
        otherParticipantNames,
        draft: input,
      }),
    [shared, agentMode, activeAgentName, otherParticipantNames, input],
  )
  useEffect(() => {
    if (!focusMessageId || !activeConversationId) return
    const key = `${activeConversationId}:${focusMessageId}`
    if (focusDoneRef.current === key) return
    if (!messages.some((m) => m.id === focusMessageId)) return
    const rows = transcriptHostRef.current?.querySelectorAll("[data-message-id]")
    const target = rows ? Array.from(rows).find((row) => row.getAttribute("data-message-id") === focusMessageId) : undefined
    if (!target) return
    focusDoneRef.current = key
    focusHoldRef.current = { key, count: messages.length }
    target.scrollIntoView?.({ block: "center" })
    setFocusAnnounced(key)
  }, [focusMessageId, activeConversationId, messages])

  // Re-seed the transcript whenever the selected conversation changes — with one
  // exception, consumed exactly once.
  //
  // Turn 1 of a new chat ends with the server's new conversation id being
  // adopted, which changes `activeConversationId` from null to that id. On the
  // page that arrives together with the server-loaded transcript, so re-seeding
  // is a no-op swap of identical content. The rail has no server render to
  // piggyback on: it adopts the id in place and deliberately does *not* refetch
  // messages it already has on screen, so `initialMessages` is still the empty
  // array the chat started with — and re-seeding from it would erase the turn
  // the user just watched stream in.
  //
  // The flag is removed as it is used, which is the part that matters. Leaving
  // it set would mean that switching to another thread and back to this one
  // skipped the re-seed a second time, leaving the *other* thread's messages on
  // screen under this thread's id.
  useEffect(() => {
    if (activeConversationId && selfCreated.current.has(activeConversationId)) {
      selfCreated.current.delete(activeConversationId)
      seededConversationId.current = activeConversationId
      setLeftNotice(false)
      return
    }
    const sameThread = seededConversationId.current === activeConversationId
    seededConversationId.current = activeConversationId
    if (sameThread) {
      // A server refresh of the thread we are already showing. The run's reply is written just after the run is
      // marked finished, so the refreshed history can briefly lack the reply this tab already rendered; keep those
      // provisional replies instead of erasing them. They are dropped once the stored copy arrives.
      setMessages((current) => {
        const stored = new Set(initialMessages.map((m) => m.id))
        const storedAssistantCount = initialMessages.filter((m) => m.role === "assistant").length
        const renderedAssistantCount = current.filter((m) => m.role === "assistant").length
        const provisional = current.filter((m) => m.role === "assistant" && (m.id.startsWith("run-") || m.id.startsWith("a-")) && !stored.has(m.id))
        return provisional.length > 0 && renderedAssistantCount > storedAssistantCount
          ? [...initialMessages, ...provisional.slice(-(renderedAssistantCount - storedAssistantCount))]
          : initialMessages
      })
      return
    }
    // A real thread switch: stop reading the previous thread's run. The run keeps
    // going server-side, and coming back to that thread reattaches to it.
    resetTurn()
    setAccessLost(null)
    setLeftNotice((kept) => kept && !activeConversationId)
    jumpToBottom.current = true
    setMessages(initialMessages)
  }, [activeConversationId, initialMessages, resetTurn])

  // Loading a different thread replaces the whole transcript, so jump straight
  // to the end instead of animating through every message. Smooth scrolling is
  // kept for incremental updates (new messages, streaming text).
  useEffect(() => {
    const instant = jumpToBottom.current
    jumpToBottom.current = false
    if (instant) {
      pinnedToBottomRef.current = true
      questionHandledKeyRef.current = null
    }
    if (transcriptHostRef.current?.classList.contains("hidden")) return
    // A pending question has been shown and the reader is working through it (or reading elsewhere): do not scroll away.
    if (questionHandledKeyRef.current && !pinnedToBottomRef.current) return
    // Declared after the focus effect, so on the commit that scrolled to a linked message this runs second: skip it.
    const hold = focusHoldRef.current
    if (hold) {
      if (hold.key === focusKeyRef.current && messages.length <= hold.count) return
      focusHoldRef.current = null
    }
    bottomRef.current?.scrollIntoView({ behavior: instant ? "auto" : "smooth", block: "end" })
  }, [messages, streamingText, liveToolSteps, livePlan, liveSubagents, phase])

  // Idle-thread Recap card state (OPP-93 / SOL-157). Computed once per thread open against the
  // pre-visit watermark before the dwell timer advances `lastViewedAt`.
  const [recapState, setRecapState] = useState<{
    conversationId: string
    recap: ThreadRecapDTO | null
    dismissed: boolean
    suppressedByViewport: boolean
  } | null>(null)
  const recapShownAtRef = useRef<number | null>(null)

  // `handoffKind` is passed in rather than read from `processing` because the
  // auto-dispatch below fires from the same tick as its `setProcessing`, so this
  // closure would still see the previous value. Optimistic text only: the server
  // replaces a claimed turn's message with the registered per-kind instruction
  // (lib/agent-handoff-kinds.ts).
  const send = useCallback(async (handoff = false, retry = false, handoffKind?: Processing["kind"], queuedText?: string, starterOverride?: { text: string; pageUrl: string }) => {
    const text = starterOverride
      ? starterOverride.text.trim()
      : (queuedText ?? (handoff
        ? handoffKind === "RESEARCH_SYNTHESIS" ? "Synthesize my saved research for this study." : "Use my saved interview to update the item."
        : input.trim()))
    if (!text || sending.current) return
    // A queued message or 1-click starter leaves whatever draft is typed in the field untouched.
    if (queuedText === undefined && !starterOverride) setInput("")
    if (activeConversationId) {
      setRecapState((prev) =>
        prev && prev.conversationId === activeConversationId ? { ...prev, dismissed: true } : prev,
      )
    }
    setMessages((m) => [...m, { id: `local-${Date.now()}`, role: "user", content: text }])

    // Only turn 1 of a brand-new conversation carries seedContext — never a
    // resumed thread. Clear it immediately so a second send() in this same
    // session (before the server round-trip updates activeConversationId)
    // can't resend it.
    const seedContextForThisTurn =
      !activeConversationId && pendingSeedEntity
        ? { entityType: pendingSeedEntity.entityType, entityId: pendingSeedEntity.entityId }
        : undefined
    if (seedContextForThisTurn) setPendingSeedEntity(undefined)
    setDocChip(null)
    const contextItemsForThisTurn = attachedItems.map(({ type, id }) => ({ type, id }))
    const uploadsForThisTurn = attachedUploads.map((u) => u.ref)
    const googleLinksForThisTurn = googleResources.map((r) => r.url)
    setGoogleResources([])
    setAttachedItems([])
    setAttachedUploads([])
    setAttachError(null)

    await startTurn({
      message: text,
      contextItems: contextItemsForThisTurn,
      uploads: uploadsForThisTurn,
      googleLinks: googleLinksForThisTurn,
      conversationId: activeConversationId,
      seedContext: seedContextForThisTurn,
      agentId: agentSelection || undefined,
      model: modelPick.model || undefined,
      harness: modelPick.harness || undefined,
      ...(agentMode !== "AUTO" ||
      agentModeState.userEdited ||
      defaultVisibility === "WORKSPACE" ||
      Boolean(resolvedTargetType)
        ? { agentMode }
        : {}),
      ...(defaultVisibility === "WORKSPACE" ? { visibility: "WORKSPACE" as const } : {}),
      ...(resolvedTargetType && resolvedTargetId
        ? { targetType: resolvedTargetType, targetId: resolvedTargetId }
        : {}),
      // The rail floats over whatever page the user is on, so tell the server which one.
      // Read at send time (not from render state) so it is the page NOW, not when the
      // component last rendered. A 1-click starter row forwards its snapshotted pageUrl.
      pageUrl: starterOverride?.pageUrl ?? (isRail ? window.location.pathname + window.location.search : undefined),
      retry,
      continueTurn: !handoff && Boolean(processing?.canContinue),
    })
  }, [input, activeConversationId, isRail, processing?.canContinue, pendingSeedEntity, attachedItems, attachedUploads, googleResources, sending, startTurn, agentSelection, modelPick.model, modelPick.harness, agentMode, defaultVisibility, resolvedTargetType, resolvedTargetId])

  // The agent's plan is its Compass tasks for this conversation (TaskCreate/TaskUpdate), read from the server so it
  // survives a reload and reaches participants. Refetched when a task tool call finishes (planVersion) and when a turn ends.
  const [planState, setPlanState] = useState<{ conversationId: string; plan: PlanItem[] } | null>(null)
  useEffect(() => {
    if (!activeConversationId) return
    const lookup = new AbortController()
    void (async () => {
      try {
        const res = await fetch(`/api/agent/conversations/${activeConversationId}/tasks?workspaceId=${encodeURIComponent(workspaceId)}`, { signal: lookup.signal })
        if (!res.ok) return
        const body = await res.json() as { plan?: PlanItem[] }
        setPlanState({ conversationId: activeConversationId, plan: Array.isArray(body.plan) ? body.plan : [] })
      } catch {
        // Best-effort: the card simply stays as it was.
      }
    })()
    return () => lookup.abort()
  }, [activeConversationId, workspaceId, planVersion, isStreaming])
  const conversationPlan = planState && planState.conversationId === activeConversationId ? planState.plan : []

  // The Opportunities, Solutions and Tasks this conversation created or touched (entity links the agent's tools write automatically).
  // Read from the server so it survives a reload and reaches participants; refetched as tool steps land and when a turn ends.
  const [linkedState, setLinkedState] = useState<{ conversationId: string; items: ConversationObjectLink[] } | null>(null)
  useEffect(() => {
    if (!activeConversationId) return
    const lookup = new AbortController()
    void (async () => {
      try {
        const res = await fetch(`/api/agent/conversations/${activeConversationId}/links?workspaceId=${encodeURIComponent(workspaceId)}`, { signal: lookup.signal })
        if (!res.ok) return
        const body = await res.json() as { items?: ConversationObjectLink[] }
        setLinkedState({ conversationId: activeConversationId, items: Array.isArray(body.items) ? body.items : [] })
      } catch {
        // Best-effort: the card simply stays as it was.
      }
    })()
    return () => lookup.abort()
  }, [activeConversationId, workspaceId, liveToolSteps.length, isStreaming])
  const linkedObjects = linkedState && linkedState.conversationId === activeConversationId ? linkedState.items : []

  // Durable child sub-agent runs (`Task` / `Agent` SDK spawns) for this conversation, merged with the active turn's
  // live `Subagent` stream so the composer team pill and drill-down timeline stay live mid-turn and survive reloads.
  const [durableChildState, setDurableChildState] = useState<{ conversationId: string; runs: SerializedChildAgentRun[] } | null>(null)
  useEffect(() => {
    if (!activeConversationId) return
    const lookup = new AbortController()
    void (async () => {
      try {
        const res = await fetch(
          `/api/agent/conversations/${activeConversationId}/child-runs?workspaceId=${encodeURIComponent(workspaceId)}`,
          { signal: lookup.signal },
        )
        if (!res.ok) return
        const body = (await res.json()) as { childRuns?: SerializedChildAgentRun[] }
        setDurableChildState({
          conversationId: activeConversationId,
          runs: Array.isArray(body.childRuns) ? body.childRuns : [],
        })
      } catch {
        // Best-effort: live subagents still populate the current turn.
      }
    })()
    return () => lookup.abort()
  }, [activeConversationId, workspaceId, liveSubagents.length, liveToolSteps.length, isStreaming])

  const durableChildRuns = useMemo(
    () => (durableChildState && durableChildState.conversationId === activeConversationId ? durableChildState.runs : []),
    [durableChildState, activeConversationId],
  )

  // Interactive human-in-the-loop `AskUserQuestion` prompts + durable `ScheduleWakeup` countdown for this thread.
  const [questionState, setQuestionState] = useState<{
    conversationId: string
    questions: AgentBoardCardPendingQuestion[]
  } | null>(null)
  const [wakeupState, setWakeupState] = useState<{
    conversationId: string
    wakeup: AgentBoardCardScheduledWakeup | null
  } | null>(null)
  const [supervisionState, setSupervisionState] = useState<{
    conversationId: string
    managerNotes: AgentBoardCardManagerNotes | null
    proposedReply: AgentBoardCardProposedReply | null
    pendingDecisions: AgentBoardCardPendingDecision[]
  } | null>(null)
  const [cancelingWakeup, setCancelingWakeup] = useState(false)
  const [wakeupNow, setWakeupNow] = useState(() => Date.now())

  const emitRecapTelemetry = useCallback((event: string, detail: Record<string, unknown>) => {
    if (typeof window === "undefined") return
    try {
      window.dispatchEvent(new CustomEvent("compass:recap", { detail: { event, ...detail } }))
    } catch {
      /* ignore telemetry dispatch failures */
    }
  }, [])

  useEffect(() => {
    if (!activeConversationId || accessLost || (isRail && railActive === false)) return
    const controller = new AbortController()
    const qs = `workspaceId=${encodeURIComponent(workspaceId)}`
    fetch(`/api/agent/conversations/${activeConversationId}/recap?${qs}`, { signal: controller.signal })
      .then(async (res) => {
        if (!res.ok) return
        const body = (await res.json()) as { recap?: ThreadRecapDTO | null }
        const recap = body.recap ?? null
        const dismissedLocally = recap
          ? isDismissedLocally(workspaceId, activeConversationId, recap.watermarkUpdatedAt)
          : false
        setRecapState({
          conversationId: activeConversationId,
          recap,
          dismissed: dismissedLocally,
          suppressedByViewport: false,
        })
        if (recap && !dismissedLocally) {
          recapShownAtRef.current = Date.now()
          emitRecapTelemetry("recap_shown", {
            conversationId: activeConversationId,
            source: recap.source,
            unreadCount: recap.unreadMessageCount,
            isStaleNotes: recap.isStaleNotes,
          })
        }
      })
      .catch(() => {})
    return () => controller.abort()
  }, [activeConversationId, workspaceId, accessLost, isRail, railActive, emitRecapTelemetry])

  // Record the caller's view watermark (`lastViewedAt` + `lastViewedMessageId`) after a short dwell
  // and again on unmount/switch, preserving the pre-visit recap already loaded for this session.
  useEffect(() => {
    if (!activeConversationId || accessLost || (isRail && railActive === false)) return
    let dwelled = false
    const recordView = () => {
      const latestServerMessageId =
        [...messagesRef.current].reverse().find((m) => !isLocalMessageId(m.id))?.id ?? null
      void fetch(`/api/agent/conversations/${activeConversationId}/recap`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          action: "view",
          workspaceId,
          lastViewedMessageId: latestServerMessageId,
        }),
        keepalive: true,
      }).catch(() => {})
    }
    const timer = setTimeout(() => {
      dwelled = true
      recordView()
    }, 2_000)
    return () => {
      clearTimeout(timer)
      if (dwelled) recordView()
    }
  }, [activeConversationId, workspaceId, accessLost, isRail, railActive])

  const refreshInteractiveControls = useCallback(
    async (signal?: AbortSignal) => {
      if (!activeConversationId) return
      const qs = `workspaceId=${encodeURIComponent(workspaceId)}`
      await Promise.all([
        fetch(`/api/agent/conversations/${activeConversationId}/questions?${qs}`, { signal })
          .then(async (res) => {
            if (!res.ok) return
            const body = (await res.json()) as { questions?: AgentBoardCardPendingQuestion[] }
            setQuestionState({
              conversationId: activeConversationId,
              questions: Array.isArray(body.questions) ? body.questions : [],
            })
          })
          .catch(() => {}),
        fetch(`/api/agent/conversations/${activeConversationId}/wakeups?${qs}`, { signal })
          .then(async (res) => {
            if (!res.ok) return
            const body = (await res.json()) as { wakeup?: AgentBoardCardScheduledWakeup | null }
            setWakeupState({
              conversationId: activeConversationId,
              wakeup: body.wakeup ?? null,
            })
          })
          .catch(() => {}),
        fetch(`/api/agent/conversations/${activeConversationId}/supervision?${qs}`, { signal })
          .then(async (res) => {
            if (!res.ok) return
            const body = (await res.json()) as {
              managerNotes?: AgentBoardCardManagerNotes | null
              proposedReply?: AgentBoardCardProposedReply | null
              pendingDecisions?: AgentBoardCardPendingDecision[]
            }
            setSupervisionState({
              conversationId: activeConversationId,
              managerNotes: body.managerNotes ?? null,
              proposedReply: body.proposedReply ?? null,
              pendingDecisions: Array.isArray(body.pendingDecisions) ? body.pendingDecisions : [],
            })
          })
          .catch(() => {}),
      ])
    },
    [activeConversationId, workspaceId],
  )

  useEffect(() => {
    if (!activeConversationId) return
    const lookup = new AbortController()
    void refreshInteractiveControls(lookup.signal)
    return () => lookup.abort()
  }, [activeConversationId, liveToolSteps.length, isStreaming, refreshInteractiveControls])

  const pendingQuestions = useMemo(
    () =>
      questionState && questionState.conversationId === activeConversationId
        ? questionState.questions.filter((q) => q.status === "PENDING")
        : [],
    [questionState, activeConversationId],
  )
  const pendingQuestionIdsKey = useMemo(
    () => pendingQuestions.map((q) => q.id).join(","),
    [pendingQuestions],
  )
  const pendingWakeup = useMemo(
    () => (wakeupState && wakeupState.conversationId === activeConversationId ? wakeupState.wakeup : null),
    [wakeupState, activeConversationId],
  )
  const activeSupervision = useMemo(
    () => (supervisionState && supervisionState.conversationId === activeConversationId ? supervisionState : null),
    [supervisionState, activeConversationId],
  )

  const activeRecap = useMemo(() => {
    if (!recapState || recapState.conversationId !== activeConversationId) return null
    if (!recapState.recap || recapState.dismissed || recapState.suppressedByViewport) return null
    if (isStreaming || pendingWakeup || archived || accessLost) return null
    return recapState.recap
  }, [recapState, activeConversationId, isStreaming, pendingWakeup, archived, accessLost])

  // Client-side viewport guard: suppress a zero-unread, zero-action recap if the entire transcript
  // already fits cleanly in the viewport without scrolling.
  useEffect(() => {
    if (!activeRecap || !activeConversationId) return
    if (activeRecap.unreadMessageCount > 0 || activeRecap.pendingDecisionCount > 0 || activeRecap.hasProposedReply) {
      return
    }
    const frame = requestAnimationFrame(() => {
      const viewport = transcriptHostRef.current?.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]')
      if (!viewport || viewport.clientHeight <= 0) return
      if (viewport.scrollHeight <= viewport.clientHeight + 24) {
        setRecapState((prev) =>
          prev && prev.conversationId === activeConversationId ? { ...prev, suppressedByViewport: true } : prev,
        )
      }
    })
    return () => cancelAnimationFrame(frame)
  }, [activeRecap, activeConversationId, messages.length])

  const handleDismissRecap = useCallback(() => {
    if (!activeConversationId || !activeRecap) return
    setRecapState((prev) =>
      prev && prev.conversationId === activeConversationId ? { ...prev, dismissed: true } : prev,
    )
    writeLocalRecapDismissal(workspaceId, activeConversationId, activeRecap.watermarkUpdatedAt)
    emitRecapTelemetry("recap_dismissed", {
      conversationId: activeConversationId,
      msSinceShown: recapShownAtRef.current ? Date.now() - recapShownAtRef.current : null,
    })
    void fetch(`/api/agent/conversations/${activeConversationId}/recap`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        action: "dismiss",
        workspaceId,
        watermarkUpdatedAt: activeRecap.watermarkUpdatedAt,
      }),
      keepalive: true,
    }).catch(() => {})
  }, [activeConversationId, activeRecap, workspaceId, emitRecapTelemetry])

  const handleJumpToRecapDivider = useCallback(() => {
    const divider = transcriptHostRef.current?.querySelector<HTMLElement>('[data-testid="recap-timeline-divider"]')
    divider?.scrollIntoView({ behavior: "smooth", block: "center" })
  }, [])

  // Poll gently while streaming (so a hold-open AskUserQuestion surfaces within ~2-3s) or while a wake-up
  // timer is active (so countdown labels tick and a fired continuation run auto-attaches).
  useEffect(() => {
    if (!activeConversationId) return
    if (!isStreaming && !pendingWakeup) return
    const intervalMs = isStreaming ? 3_000 : 10_000
    const timer = setInterval(() => {
      setWakeupNow(Date.now())
      if (document.visibilityState !== "visible") return
      void refreshInteractiveControls()
      if (!isStreaming && pendingWakeup) {
        void (async () => {
          try {
            const res = await fetch(
              `/api/agent/conversations/${activeConversationId}/run?workspaceId=${encodeURIComponent(workspaceId)}`,
            )
            if (!res.ok) return
            const body = (await res.json()) as { run: SerializedRun | null }
            if (body.run && !body.run.done) {
              setWakeupState({ conversationId: activeConversationId, wakeup: null })
              void attachToRun(body.run)
            }
          } catch {
            /* next tick catches up */
          }
        })()
      }
    }, intervalMs)
    return () => clearInterval(timer)
  }, [activeConversationId, workspaceId, isStreaming, pendingWakeup, refreshInteractiveControls, attachToRun])
  const childAgentRuns = useMemo(
    () =>
      mergeChildAgentRuns({
        durableRuns: durableChildRuns,
        conversationId: activeConversationId,
        activeRunId: activeRun?.id ?? null,
        liveSubagents,
      }),
    [durableChildRuns, activeConversationId, activeRun?.id, liveSubagents],
  )

  const savedMainScrollRef = useRef<{ conversationId: string | null; scrollTop: number; atBottom: boolean } | null>(null)
  const [selectedChildState, setSelectedChildState] = useState<{ conversationId: string | null; childRunId: string | null }>(
    () => ({ conversationId: activeConversationId, childRunId: initialChildRunId ?? null }),
  )
  const rawSelectedChildId =
    selectedChildState.conversationId === activeConversationId ? selectedChildState.childRunId : null
  const selectedChildRun = useMemo(
    () =>
      rawSelectedChildId
        ? childAgentRuns.find((run) => run.id === rawSelectedChildId || run.nativeAgentId === rawSelectedChildId) ?? null
        : null,
    [childAgentRuns, rawSelectedChildId],
  )

  /**
   * Scroll the question card to the top of the transcript and, unless the reader has a half-typed message, move focus onto
   * it so it is announced and keyboard-reachable.
   */
  const revealQuestionCard = useCallback((behavior: ScrollBehavior) => {
    const el = questionPromptRef.current
    if (!el) return
    el.scrollIntoView?.({ behavior, block: "start" })
    if (!composerRef.current?.value.trim()) el.focus({ preventScroll: true })
  }, [])

  const selectChildRun = useCallback(
    (nextId: string | null) => {
      const resolvedId = nextId
        ? childAgentRuns.find((run) => run.id === nextId || run.nativeAgentId === nextId)?.id ?? nextId
        : null
      if (!rawSelectedChildId && resolvedId) {
        const viewport = transcriptHostRef.current?.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]')
        if (viewport) {
          savedMainScrollRef.current = {
            conversationId: activeConversationId,
            scrollTop: viewport.scrollTop,
            atBottom: viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight <= 24,
          }
        }
      }
      setSelectedChildState({ conversationId: activeConversationId, childRunId: resolvedId })
      if (resolvedId === null) {
        const saved = savedMainScrollRef.current
        requestAnimationFrame(() => {
          // Returning because of the "Question waiting" chip: land on the card instead of the old scroll position.
          if (revealQuestionRef.current) {
            revealQuestionRef.current = false
            revealQuestionCard("auto")
            return
          }
          if (!saved || saved.conversationId !== activeConversationId) return
          const viewport = transcriptHostRef.current?.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]')
          if (!viewport) return
          viewport.scrollTop = saved.atBottom ? viewport.scrollHeight : saved.scrollTop
        })
      }
    },
    [activeConversationId, childAgentRuns, rawSelectedChildId, revealQuestionCard],
  )

  // A blocking question needs the reader. Bring the card into view once per set of pending questions, but cooperate with
  // the other scrollers: never while a child run hides the transcript (the footer chip covers that), never on top of a
  // deep-linked message the reader is looking at, and only when the reader is pinned to the bottom (otherwise the chip
  // below is the signal and we leave their scroll position alone).
  useEffect(() => {
    if (!pendingQuestionIdsKey) {
      questionHandledKeyRef.current = null
      return
    }
    if (selectedChildRun) return
    if (questionHandledKeyRef.current === pendingQuestionIdsKey) return
    questionHandledKeyRef.current = pendingQuestionIdsKey
    const hold = focusHoldRef.current
    if (hold && hold.key === focusKeyRef.current) return
    if (!pinnedToBottomRef.current) return
    revealQuestionCard("smooth")
  }, [pendingQuestionIdsKey, selectedChildRun, revealQuestionCard])

  // Whether the question card currently intersects the transcript viewport; drives the footer chip.
  const [questionInView, setQuestionInView] = useState(true)
  useEffect(() => {
    // Without an observer (or a question) questionInView just keeps its last value; the chip is only rendered while a
    // question is pending, and the observer reports the card's real state as soon as it attaches.
    if (!pendingQuestionIdsKey || typeof IntersectionObserver === "undefined") return
    const card = questionPromptRef.current
    const root = transcriptHostRef.current?.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]') ?? null
    if (!card) return
    const observer = new IntersectionObserver(([entry]) => setQuestionInView(entry.isIntersecting), { root })
    observer.observe(card)
    return () => observer.disconnect()
  }, [pendingQuestionIdsKey, selectedChildRun])

  const jumpToQuestion = useCallback(() => {
    if (selectedChildRun) {
      revealQuestionRef.current = true
      selectChildRun(null)
      return
    }
    revealQuestionCard("smooth")
  }, [selectedChildRun, selectChildRun, revealQuestionCard])

  const [sidebarTeamRequest, setSidebarTeamRequest] = useState<{ conversationId: string; nonce: number } | null>(null)
  const effectiveTeamRequest = useMemo(() => {
    if (sidebarTeamRequest && (!teamOpenRequest || sidebarTeamRequest.nonce >= teamOpenRequest.nonce)) {
      return sidebarTeamRequest
    }
    return teamOpenRequest
  }, [sidebarTeamRequest, teamOpenRequest])

  const [teamPopoverState, setTeamPopoverState] = useState<{
    conversationId: string | null
    open: boolean
    consumedNonce: number
  }>(() => ({
    conversationId: activeConversationId,
    open: Boolean(initialTeamOpen),
    consumedNonce: 0,
  }))

  const hasPendingTeamRequest = Boolean(
    effectiveTeamRequest &&
      effectiveTeamRequest.conversationId === activeConversationId &&
      effectiveTeamRequest.nonce > teamPopoverState.consumedNonce,
  )
  const teamPopoverOpen =
    hasPendingTeamRequest || (teamPopoverState.conversationId === activeConversationId && teamPopoverState.open)

  const handleTeamOpenChange = useCallback(
    (nextOpen: boolean) => {
      setTeamPopoverState((prev) => ({
        conversationId: activeConversationId,
        open: nextOpen,
        consumedNonce: Math.max(prev.consumedNonce, effectiveTeamRequest?.nonce ?? 0),
      }))
    },
    [activeConversationId, effectiveTeamRequest?.nonce],
  )

  const openConversationTeam = useCallback(
    (conversationId: string) => {
      if (conversationId === activeConversationId) {
        handleTeamOpenChange(true)
        return
      }
      setSidebarTeamRequest((prev) => ({
        conversationId,
        nonce: Math.max(prev?.nonce ?? 0, teamOpenRequest?.nonce ?? 0) + 1,
      }))
    },
    [activeConversationId, handleTeamOpenChange, teamOpenRequest?.nonce],
  )

  // Reattach to a run already in flight for this conversation.
  //
  // This is the payoff for making runs durable: a reopened tab asks the
  // conversation what is running, then replays the event log from seq 0 to rebuild
  // the live view. It is also harmless in the tab that started the run — watchRun's
  // own guard means the second reader is never opened.
  useEffect(() => {
    if (!activeConversationId) return
    let cancelled = false
    const lookup = new AbortController()
    void (async () => {
      try {
        const res = await fetch(
          `/api/agent/conversations/${activeConversationId}/run?workspaceId=${encodeURIComponent(workspaceId)}`,
          { signal: lookup.signal },
        )
        if (cancelled || !res.ok) return
        const body = await res.json() as { run: SerializedRun | null; available: boolean }
        if (cancelled || !body.run || body.run.done) return
        await attachToRun(body.run)
      } catch {
        // Best-effort: failing to reattach leaves a normal, idle chat on screen,
        // and the run carries on regardless.
      }
    })()
    return () => {
      cancelled = true
      lookup.abort()
    }
  }, [activeConversationId, workspaceId, attachToRun])

  // A saved edit replaces the text in place. Order, ids and everything else about the row are untouched.
  const applyMessageEdit = useCallback((edit: { id: string; content: string; editedAt: string }) => {
    setMessages((current) =>
      current.map((m) => (m.id === edit.id ? { ...m, content: edit.content, editedAt: edit.editedAt } : m)),
    )
  }, [])

  // Shared conversations: what other participants say, and the runs
  // they start, arrive by polling. There is no server push in v1, so this is the
  // whole of "live" — a few seconds behind, by design.
  //
  // It only acts while this tab is idle. A tab that is sending or watching a run
  // already has that turn's state in hand, and a poll landing in the middle would
  // race it; the run's end reconciles the transcript instead (see watchRun).
  const reconcile = useCallback(async (full = false) => {
    if (!activeConversationId) return
    const after = full
      ? null
      : messagesRef.current.reduce<string | null>(
          (latest, m) => (m.createdAt && (!latest || m.createdAt > latest) ? m.createdAt : latest),
          null,
        )
    const url = `/api/agent/conversations/${activeConversationId}/messages?workspaceId=${encodeURIComponent(workspaceId)}${
      after ? `&after=${encodeURIComponent(after)}&includeEdited=1` : ""
    }`
    const res = await fetch(url)
    if (res.status === 404) {
      setAccessLost("removed")
      return
    }
    if (!res.ok) return
    const body = await res.json() as { messages?: Message[]; taskCards?: unknown }
    // Cards ride along with every read; a poll only returns new (and edited) messages, so cards are replaced per returned message.
    const polledCards = parseTaskCards(body.taskCards)
    const returnedIds = (body.messages ?? []).flatMap((m) => (m && typeof m.id === "string" ? [m.id] : []))
    if (returnedIds.length > 0 || Object.keys(polledCards).length > 0) {
      // For every message the server just returned, its card is whatever the server says now (changed, or gone). Messages
      // the poll did not return keep the card they have.
      setTaskCards((current) => {
        const next = { ...current }
        for (const id of returnedIds) delete next[id]
        return { ...next, ...polledCards }
      })
    }
    const incoming = (body.messages ?? []).flatMap((m) =>
      m && typeof m.id === "string" && typeof m.content === "string"
        ? [{ ...m, role: m.role === "assistant" ? ("assistant" as const) : ("user" as const) }]
        : [],
    )
    if (!after) {
      // No cursor: this is the whole transcript, so it replaces what is on screen.
      if (incoming.length === 0) return
      setMessages((current) => {
        // The tool steps live only in this tab (the server stores the reply text),
        // so carry them onto the stored copy of the reply they belong to.
        const carried = current.find((m) => (m.id.startsWith("run-") || m.id.startsWith("a-")) && (m.toolCalls?.length || m.plan?.length || m.subagents?.length))
        if (!carried) return incoming
        const lastAssistant = incoming.map((m) => m.role).lastIndexOf("assistant")
        return incoming.map((m, i) =>
          i === lastAssistant && !m.toolCalls && !m.plan && !m.subagents
            ? { ...m, toolCalls: carried.toolCalls, plan: carried.plan, subagents: carried.subagents }
            : m,
        )
      })
      return
    }
    if (incoming.length === 0) return
    setMessages((current) => {
      const known = new Set(current.map((m) => m.id))
      // `includeEdited=1` makes the server also send every edited message, which is how somebody else's edit to an
      // older message reaches this tab.
      const base = refreshEditedMessages(current, incoming)
      const fresh = incoming.filter((m) => !known.has(m.id))
      if (fresh.length === 0) return base
      // The cursor is inclusive, so the last message comes back every time and is
      // skipped above. A provisional copy of a message the server now reports is
      // dropped rather than shown twice.
      const kept = base.filter(
        (m) => !(isLocalMessageId(m.id) && fresh.some((f) => f.role === m.role && f.content === m.content)),
      )
      return [...kept, ...fresh]
    })
  }, [activeConversationId, workspaceId])
  useEffect(() => {
    reconcileRef.current = (full) => reconcile(full).catch(() => {})
  }, [reconcile])

  useEffect(() => {
    if (!activeConversationId || !shared || accessLost) return
    let cancelled = false
    const tick = async () => {
      if (cancelled || document.visibilityState !== "visible") return
      if (sending.current || phase !== "idle") return
      try {
        // Messages first: the sender's message is stored before its run starts, so
        // when a run is found below its prompt is already on screen.
        await reconcile()
        if (cancelled || sending.current) return
        const res = await fetch(
          `/api/agent/conversations/${activeConversationId}/run?workspaceId=${encodeURIComponent(workspaceId)}`,
        )
        if (cancelled || !res.ok || sending.current) return
        const body = await res.json() as { run: SerializedRun | null }
        if (body.run && !body.run.done) void attachToRun(body.run)
      } catch {
        // A missed tick costs a few seconds; the next one catches up.
      }
    }
    const timer = setInterval(() => void tick(), SHARED_POLL_MS)
    return () => {
      cancelled = true
      clearInterval(timer)
    }
  }, [activeConversationId, workspaceId, shared, accessLost, phase, reconcile, attachToRun, sending])

  const handleAccessLost = useCallback(
    (reason: "left" | "removed") => {
      abortViewers()
      // The roster read that follows a leave answers 404, which is "removed" for anyone else but must not rewrite "left".
      setAccessLost((current) => (reason === "removed" && current === "left" ? current : reason))
      if (reason === "left") setLeftNotice(true)
      // Leaving on the full page drops the now-inaccessible thread from the URL.
      if (reason === "left" && !isRail) router.replace(`${basePath}/${routeSegment}`)
    },
    [isRail, router, basePath, routeSegment, abortViewers],
  )

  const sendRef = useRef(send)
  useEffect(() => { sendRef.current = send }, [send])
  useEffect(() => {
    setProcessing(null)
    setProcessingLoading(Boolean(activeConversationId))
    if (!activeConversationId) return
    let cancelled = false
    let timer: ReturnType<typeof setTimeout>
    async function refreshProcessing() {
      try {
        const response = await fetch(`/api/agent/conversations/${activeConversationId}/processing?workspaceId=${encodeURIComponent(workspaceId)}`)
        if (cancelled) return
        if (response.status === 404) { setProcessingLoading(false); return }
        // A 401 cannot recover by polling: the session is gone. Say so and stop, rather than hammering the endpoint every 5s behind a misleading error.
        if (response.status === 401) { setError("Your session expired — reload and sign in."); return }
        if (!response.ok) throw new Error("Unable to check processing status. Reload before retrying.")
        const state = await response.json() as Processing
        if (cancelled) return
        setProcessing(state)
        setProcessingLoading(false)
        if (state.status === "PENDING" && !started.current.has(activeConversationId!)) {
          started.current.add(activeConversationId!)
          void sendRef.current(true, false, state.kind)
        }
        if (state.status === "PENDING" || state.status === "RUNNING") timer = setTimeout(() => void refreshProcessing(), 2000)
      } catch (caught) {
        if (!cancelled) { setError(caught instanceof Error ? caught.message : "Unable to check processing status."); timer = setTimeout(() => void refreshProcessing(), 5000) }
      }
    }
    void refreshProcessing()
    return () => { cancelled = true; clearTimeout(timer) }
  }, [activeConversationId, workspaceId, phase, setError])

  const phaseLabel = useMemo(() => {
    if (phase === "booting") return "Starting the agent…"
    if (phase === "running" && !streamingText && liveToolSteps.length === 0 && livePlan.length === 0 && liveSubagents.length === 0) return "Thinking…"
    return null
  }, [phase, streamingText, liveToolSteps.length, livePlan.length, liveSubagents.length])

  // Stop is for whoever started the run, and for the owner (enforced server-side too).
  const runStarterId = activeRun?.startedByUserId ?? null
  const runStartedByOther = Boolean(runStarterId && runStarterId !== userId)
  const canCancelRun = !runStartedByOther || roster?.viewerRole === "OWNER"
  const composerDisabled = isStreaming || composerBlocked || Boolean(accessLost) || archived
  const showEmptyRailSuggestions =
    isRail &&
    (railActive ?? true) &&
    !activeConversationId &&
    messages.length === 0 &&
    !isStreaming &&
    !processing &&
    !processingLoading &&
    !pendingSeedEntity &&
    !docChip &&
    !accessLost
  // While a turn streams the user can still write a follow-up; it is held here and sent when the turn settles.
  const canQueue = isStreaming && !composerBlocked && !accessLost
  const [queued, setQueued] = useState<string | null>(null)
  const queueFollowUp = () => {
    const text = input.trim()
    if (!text) return
    setQueued((q) => (q ? q + "\n\n" + text : text))
    setInput("")
  }
  const sendRef2 = useRef(send)
  useEffect(() => { sendRef2.current = send }, [send])
  useEffect(() => {
    if (!queued || isStreaming || composerBlocked || accessLost || sending.current) return
    const text = queued
    setQueued(null)
    void sendRef2.current(false, false, undefined, text)
  }, [queued, isStreaming, composerBlocked, accessLost, sending])
  // Who is answering and on what, shown in the composer card while a detached run is live.
  // A chat counts as read only after the shell dwell, so the list follows reviewedIds rather than merely being open.
  const effectiveConversations = useMemo(
    () =>
      filterListConversations(
        conversations.map((c) => (reviewedIds?.has(c.id) && c.lastActivityAt ? { ...c, reviewedAt: c.lastActivityAt } : c)),
        listQuery,
      ),
    [conversations, reviewedIds, listQuery],
  )
  const hasAnySquads = useMemo(
    () => squads.length > 0 || conversations.some((c) => Boolean(c.squad)),
    [squads.length, conversations],
  )
  const effectiveListMode: AgentListMode = listMode === "squad" && !hasAnySquads ? "created" : listMode
  const groups = useMemo(
    () => (effectiveListMode === "status" ? groupConversationsByStatus(effectiveConversations) : null),
    [effectiveConversations, effectiveListMode],
  )
  const squadGroups = useMemo(
    () => (effectiveListMode === "squad" ? groupConversationsBySquad(effectiveConversations, squads) : null),
    [effectiveConversations, effectiveListMode, squads],
  )
  const createdConversations = useMemo(
    () => sortConversationsByCreated(effectiveConversations),
    [effectiveConversations],
  )
  const runStatusLine =
    activeRun && !activeRun.done
      ? activeRun.agentName
        ? `${activeRun.agentName} is answering${activeRun.model ? ` on ${modelLabelFor(agentChoices, activeRun.model)}` : ""}.`
        : activeRun.model
          ? `Answering on ${modelLabelFor(agentChoices, activeRun.model)}.`
          : null
      : null

  const hasFiles = (e: React.DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes("Files")
  const canDrop = !composerDisabled && !accessLost
  const dropHandlers = {
    onDragEnter: (e: React.DragEvent) => { if (!canDrop || !hasFiles(e)) return; e.preventDefault(); dragDepth.current++; setDragging(true) },
    onDragOver: (e: React.DragEvent) => { if (!canDrop || !hasFiles(e)) return; e.preventDefault(); e.dataTransfer.dropEffect = "copy" },
    onDragLeave: (e: React.DragEvent) => { if (!hasFiles(e)) return; dragDepth.current = Math.max(0, dragDepth.current - 1); if (dragDepth.current === 0) setDragging(false) },
    onDrop: (e: React.DragEvent) => {
      if (!hasFiles(e)) return
      e.preventDefault()
      dragDepth.current = 0
      setDragging(false)
      if (!canDrop) return
      setAttachError(null)
      void uploadAgentFiles({ files: Array.from(e.dataTransfer.files), workspaceId, uploadCount: attachedUploads.length, onUploaded: (u) => setAttachedUploads((l) => [...l, u]), onError: setAttachError })
    },
  }

  const renderChatListBody = (onSelectThread?: () => void) => (
    <>
      {!showArchived && (
        <div className="flex flex-col gap-1.5 border-b border-default p-2">
          <div className="relative flex items-center">
            <Search aria-hidden="true" className="pointer-events-none absolute left-2 size-3.5 text-text-subtle" />
            <input
              type="search"
              value={listQuery}
              onChange={(e) => setListQuery(e.target.value)}
              aria-label="Filter chats"
              placeholder="Filter chats…"
              className="h-7 w-full rounded-md border border-default bg-surface-card pl-7 pr-6 text-xs text-text-primary placeholder:text-text-subtle focus-visible:border-border-focus focus-visible:outline-none [&::-webkit-search-cancel-button]:hidden"
            />
            {listQuery && (
              <button
                type="button"
                onClick={() => setListQuery("")}
                aria-label="Clear chat filter"
                className="absolute right-1.5 text-text-subtle hover:text-text-primary"
              >
                <XIcon aria-hidden="true" className="size-3" />
              </button>
            )}
          </div>
          <div
            className={cn(
              "grid rounded-md border border-border-default bg-surface-navigation-active p-0.5 text-[11px]",
              hasAnySquads ? "grid-cols-3" : "grid-cols-2",
            )}
            role="group"
            aria-label="Sort and group chats"
          >
            <button
              type="button"
              data-testid="chat-list-mode-created"
              aria-pressed={effectiveListMode === "created"}
              onClick={() => changeListMode("created")}
              className={cn(
                "rounded py-0.5 font-medium transition-colors",
                effectiveListMode === "created" ? "bg-surface-card text-text-primary shadow-xs" : "text-text-subtle hover:text-text-primary",
              )}
            >
              Created
            </button>
            <button
              type="button"
              data-testid="chat-list-mode-status"
              aria-pressed={effectiveListMode === "status"}
              onClick={() => changeListMode("status")}
              className={cn(
                "rounded py-0.5 font-medium transition-colors",
                effectiveListMode === "status" ? "bg-surface-card text-text-primary shadow-xs" : "text-text-subtle hover:text-text-primary",
              )}
            >
              Status
            </button>
            {hasAnySquads && (
              <button
                type="button"
                data-testid="chat-list-mode-squad"
                aria-pressed={effectiveListMode === "squad"}
                onClick={() => changeListMode("squad")}
                className={cn(
                  "rounded py-0.5 font-medium transition-colors",
                  effectiveListMode === "squad" ? "bg-surface-card text-text-primary shadow-xs" : "text-text-subtle hover:text-text-primary",
                )}
              >
                Squad
              </button>
            )}
          </div>
        </div>
      )}
      <ScrollArea className="min-h-0 flex-1 p-2">
        <ul className="flex flex-col gap-1">
          {(showArchived ? archivedChats : effectiveConversations).length === 0 && (
            <li className="px-2 py-6 text-center text-sm text-text-subtle">
              {showArchived ? "No archived chats" : listQuery.trim() ? "No matching chats" : "No conversations yet"}
            </li>
          )}
          {groups && !showArchived
            ? groups.map((group) => (
                <li key={group.id} className="flex flex-col gap-1">
                  <p className="flex items-center justify-between px-3 pt-3 text-[11px] font-semibold uppercase tracking-wide text-text-subtle">
                    <span>{group.label}</span>
                    <span>{group.items.length}</span>
                  </p>
                  <ul className="flex flex-col gap-1">
                    {nestSpawnedThreads(group.items).map((c) => (
                      <ConversationRow
                        key={c.id}
                        c={c}
                        depth={c.depth}
                        status={group.id}
                        timestampMode="activity"
                        active={c.id === activeConversationId}
                        basePath={basePath}
                        routeSegment={routeSegment}
                        archived={false}
                        onSelect={onSelectThread}
                        onToggleArchived={() => void changeArchived(c.id, true)}
                        onOpenTeam={() => {
                          onSelectThread?.()
                          openConversationTeam(c.id)
                        }}
                      />
                    ))}
                  </ul>
                </li>
              ))
            : squadGroups && !showArchived
              ? squadGroups.map((group) => (
                  <li key={group.id} className="flex flex-col gap-1">
                    <p className="flex items-center justify-between px-3 pt-3 text-[11px] font-semibold uppercase tracking-wide text-text-subtle">
                      <span className="flex min-w-0 items-center gap-1.5">
                        {group.color && (
                          <span aria-hidden="true" className="size-2 shrink-0 rounded-full" style={{ backgroundColor: group.color }} />
                        )}
                        <span className="truncate">{group.label}</span>
                      </span>
                      <span>{group.items.length}</span>
                    </p>
                    <ul className="flex flex-col gap-1">
                      {nestSpawnedThreads(group.items).map((c) => (
                        <ConversationRow
                          key={c.id}
                          c={c}
                          depth={c.depth}
                          status={statusOfConversation(c)}
                          timestampMode="activity"
                          active={c.id === activeConversationId}
                          basePath={basePath}
                          routeSegment={routeSegment}
                          archived={false}
                          onSelect={onSelectThread}
                          onToggleArchived={() => void changeArchived(c.id, true)}
                          onOpenTeam={() => {
                            onSelectThread?.()
                            openConversationTeam(c.id)
                          }}
                        />
                      ))}
                    </ul>
                  </li>
                ))
              : nestSpawnedThreads(showArchived ? archivedChats : createdConversations).map((c) => (
                  <ConversationRow
                    key={c.id}
                    c={c}
                    depth={c.depth}
                    status={showArchived ? null : statusOfConversation(c)}
                    timestampMode={showArchived ? "activity" : "created"}
                    active={c.id === activeConversationId}
                    basePath={basePath}
                    routeSegment={routeSegment}
                    archived={showArchived}
                    onSelect={onSelectThread}
                    onToggleArchived={() => void changeArchived(c.id, !showArchived)}
                    onOpenTeam={
                      showArchived
                        ? undefined
                        : () => {
                            onSelectThread?.()
                            openConversationTeam(c.id)
                          }
                    }
                  />
                ))}
        </ul>
      </ScrollArea>
      <div className="border-t border-default p-2">
        <Button variant="ghost" size="sm" className="w-full justify-start" onClick={() => void toggleArchivedList()}>
          {showArchived ? "Back to chats" : "Archived chats"}
        </Button>
      </div>
    </>
  )

  return (
    <div
      {...dropHandlers}
      // No card chrome in either variant: the page sits under WorkspacePage's
      // header and fills the pane edge to edge, and the rail draws its own
      // border and header.
      className="relative flex min-h-0 flex-1 overflow-hidden bg-surface-panel"
    >
      {dragging && (
        <div data-testid="agent-drop-overlay" className="pointer-events-none absolute inset-2 z-50 grid place-items-center rounded-lg border-2 border-dashed border-primary bg-popover/90 text-sm font-medium text-foreground">
          Drop files to attach them to your message
        </div>
      )}
      {/* Conversation list — page only; desktop renders inline, mobile opens in a slide-over sheet. */}
      {!isRail && listOpen && (
        <aside aria-label="Chat history" className="hidden w-64 shrink-0 flex-col border-r border-default bg-surface-inset md:flex">
          {renderChatListBody()}
        </aside>
      )}
      {!isRail && (
        <Sheet open={mobileListOpen} onOpenChange={(next) => onMobileListOpenChange?.(next)}>
          <SheetContent
            side="left"
            className="flex w-[min(20rem,86vw)] flex-col gap-0 border-r border-default bg-surface-inset p-0 md:hidden"
            aria-label="Chat history"
          >
            <SheetHeader className="border-b border-default px-3 py-2.5">
              <SheetTitle className="text-sm font-semibold text-text-primary">Threads</SheetTitle>
              <SheetDescription className="sr-only">Switch between workspace conversations</SheetDescription>
            </SheetHeader>
            {renderChatListBody(() => onMobileListOpenChange?.(false))}
          </SheetContent>
        </Sheet>
      )}

      {/* Thread + composer.
          min-w-0 is load-bearing: as a flex item this column defaults to
          min-width:auto, so it refuses to shrink below its content's
          min-content width. The seed context chip's summary line is
          `truncate` (white-space:nowrap), whose min-content width is the
          full untruncated string — that propagated up and inflated this
          column past the viewport inside the overflow-hidden root, pushing
          the Send button and the chip's own dismiss control off-screen on
          any width below ~1000px. */}
      <LivePreviewPanel
        conversationId={activeConversationId}
        workspaceId={workspaceId}
        busy={isStreaming}
        compact={isRail}
        initialOpen={initialPreviewOpen}
        openFullScreen={activeConversationId ? () => router.push(`${basePath}/agent?c=${activeConversationId}&preview=1`) : undefined}
      >
        {!accessLost && (
          <ConversationHeader
            conversationId={activeConversationId}
            workspaceId={workspaceId}
            userId={userId}
            title={activeSummary?.title ?? null}
            compact={isRail}
            shared={shared}
            agentMode={agentMode}
            onAgentModeChange={handleAgentModeChange}
            threadStatus={threadStatus}
            onToggleThreadStatus={handleToggleThreadStatus}
            canArchive={canArchive || canRestore}
            archived={archived}
            onRequestArchive={() => { setArchiveFailed(false); setArchiveOpen(true) }}
            targetType={resolvedTargetType}
            targetId={resolvedTargetId}
            targetLabel={resolvedTargetLabel}
            onOpenTargetObject={onOpenTargetObject}
            messages={messages}
            onInsertMentionHref={(text) => {
              setInput((prev) => (prev.trim() ? prev.trimEnd() + " " + text : text))
              composerRef.current?.focus()
            }}
            onJumpToMessage={jumpToMessage}
            onRoster={setRoster}
            onAccessLost={handleAccessLost}
            showDriveSlot={isRail}
          />
        )}
        <AlertDialog open={archiveOpen} onOpenChange={(open) => { if (!archiving) setArchiveOpen(open) }}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Archive this conversation?</AlertDialogTitle>
              <AlertDialogDescription>
                It leaves the list for everyone and takes no new replies while archived. Every message is kept, and you can restore it from Archived.
              </AlertDialogDescription>
            </AlertDialogHeader>
            {archiveFailed && (
              <p role="alert" className="text-sm text-status-danger">We couldn’t archive this conversation. Please try again.</p>
            )}
            <AlertDialogFooter>
              <AlertDialogCancel disabled={archiving}>Cancel</AlertDialogCancel>
              <AlertDialogAction type="button" disabled={archiving} onClick={() => void handleArchiveConversation()}>
                {archiving ? "Archiving…" : "Archive"}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
        <div
          ref={transcriptHostRef}
          data-testid="main-conversation-pane"
          className={cn("flex min-h-0 flex-1 flex-col", selectedChildRun && "hidden")}
          onScrollCapture={(e) => {
            const el = e.target as HTMLElement
            if (el.dataset?.slot !== "scroll-area-viewport") return
            pinnedToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 80
          }}
        >
        {activeConversationId && !accessLost && (
          <AgentThreadLineage
            conversationId={activeConversationId}
            workspaceId={workspaceId}
            basePath={basePath}
            routeSegment={routeSegment}
            refreshKey={isStreaming}
            compact={isRail}
          />
        )}
        <ScrollArea className="min-h-0 flex-1">
          {/* `sm:p-6` is dropped in the rail: the breakpoint tracks the
              viewport, not this column, so a 360px rail on a wide screen would
              otherwise spend 48px of its width on padding. */}
          <div className={`mx-auto flex w-full max-w-3xl flex-col gap-4 ${isRail ? "p-3" : "p-4 sm:p-6"}`}>
            {processing && (processing.kind === "RESEARCH_SYNTHESIS"
              // ADR-0012 step 4. This handoff has no target item and no field
              // receipt — its durable artifact is the ResearchSynthesis snapshot
              // on the study page, so the PM panel's copy and links do not apply.
              ? <section aria-live="polite" className="space-y-2 rounded-lg border p-4 text-sm">
                {/* "Turn finished" rather than "Synthesis stored": the claim is
                    marked SUCCEEDED whenever the turn completes without throwing,
                    which does not by itself prove the agent called the storage
                    tool or that its citations passed validation. The study page
                    is the authority on whether a snapshot exists. */}
                <p className="font-medium">{processing.status === "SUCCEEDED" ? "Synthesis turn finished" : processing.status === "RUNNING" || processing.status === "PENDING" ? "Synthesizing your saved research…" : "The synthesis did not finish"}</p>
                <p>Your saved research is unchanged. {processing.status === "SUCCEEDED" ? "Check the study page for the stored snapshot, and read the agent’s reply above for what it found." : "Follow the agent’s progress here."}</p>
                {processing.targetUrl && <Link className="block underline" href={processing.targetUrl}>View study and synthesis history</Link>}
                {(processing.status === "FAILED" || processing.status === "INTERRUPTED") && <Button disabled={isStreaming} onClick={() => void send(true, true, processing.kind)}>Retry synthesis</Button>}
              </section>
              : <section aria-live="polite" className="space-y-2 rounded-lg border p-4 text-sm">
                <p className="font-medium">{processing.receipt ? (processing.receipt.changedFields.length ? "Item updated" : "No changes saved") : processing.status === "RUNNING" || processing.status === "PENDING" ? "Updating your item…" : "The update did not finish"}</p>
                {processing.receipt ? <><dl className="space-y-3">{processing.receipt.changedFields.map(field => <div key={field}><dt className="font-medium">{field}</dt>{processing.receipt?.before && processing.receipt?.after && <dd className="grid gap-2 sm:grid-cols-2"><div><span className="text-text-subtle">Before</span><p className="whitespace-pre-wrap">{String(processing.receipt.before[field] ?? "empty")}</p></div><div><span className="text-text-subtle">After</span><p className="whitespace-pre-wrap">{String(processing.receipt.after[field] ?? "empty")}</p></div></dd>}</div>)}</dl><Link className="underline" href={processing.receipt.targetUrl}>Open updated item</Link></> : <p>Your transcript is saved. {processing.status === "RUNNING" ? "An update is already running; no additional request is needed." : "Follow the agent’s progress here."}</p>}
                <Link className="block underline" href={`${basePath}/capture/pm/${processing.interviewId}`}>View saved interview</Link>
                {!processing.receipt && (processing.status === "FAILED" || processing.status === "INTERRUPTED") && <Button disabled={isStreaming} onClick={() => void send(true, true)}>Retry update</Button>}
              </section>)}
            {messages.length === 0 && !isStreaming && !processing && !processingLoading && (
              <div className="flex flex-col items-center gap-3 py-16 text-center">
                <div className="flex size-12 items-center justify-center rounded-full bg-surface-interactive text-text-secondary">
                  <Sparkles className="size-6" aria-hidden="true" />
                </div>
                <p className="text-base font-medium text-text-primary">Ask the Compass agent</p>
                <p className="max-w-sm text-sm text-text-subtle">
                  It can read and update this workspace&apos;s opportunities, experiments, roadmap, OKRs, and more —
                  scoped to what you can access.
                </p>
              </div>
            )}

            {/* Rendered empty first and filled later: a live region inserted together with its text is often not announced. */}
            {focusMessageId && (
              <p role="status" aria-live="polite" className="sr-only">
                {focusAnnounced === `${activeConversationId}:${focusMessageId}` ? "Showing the linked message." : ""}
              </p>
            )}
            {messages.map((m) => (
              <Fragment key={m.id}>
                <MessageRow focused={(Boolean(focusMessageId) && m.id === focusMessageId) || m.id === highlightedMessageId} message={m} userInitials={userInitials} userId={userId} shared={shared} workspaceId={workspaceId} conversationId={activeConversationId} basePath={basePath} onInspectSubagent={selectChildRun} mentionOptions={mentionOptions} onOpenMentions={loadMentionOptions} onMessageEdited={applyMessageEdit} taskCard={taskCards[m.id]} choices={agentChoices} />
                {activeRecap?.lastViewedMessageId === m.id && (
                  <ThreadRecapDivider
                    idleDurationLabel={activeRecap.idleDurationLabel}
                    unreadMessageCount={activeRecap.unreadMessageCount}
                  />
                )}
              </Fragment>
            ))}

            {isStreaming && (
              <MessageRow
                message={{ id: "streaming", role: "assistant", content: streamingText, toolCalls: liveToolSteps, plan: livePlan, subagents: liveSubagents, model: activeRun?.model ?? (modelPick.model || modelPick.defaultModel) }}
                userInitials={userInitials}
                userId={userId}
                shared={shared}
                phaseLabel={phaseLabel}
                workspaceId={workspaceId}
                conversationId={activeConversationId}
                basePath={basePath}
                onInspectSubagent={selectChildRun}
                mentionOptions={mentionOptions}
                choices={agentChoices}
              />
            )}

            {/* Only shown for a detached run, because it is only true of one: the
                synchronous fallback still dies with this request. */}
            {activeRun && !activeRun.done && runStartedByOther && (
              <p className="pl-10 text-xs text-text-subtle">
                {`${nameOf(runStarterId) ?? "Another participant"} asked this. You can watch, and send your own message once it finishes.`}
              </p>
            )}

            {archived && !accessLost && (
              <div role="status" className="flex flex-wrap items-center gap-2 rounded-lg border border-default bg-surface-inset px-4 py-3 text-sm text-text-secondary">
                <span>This conversation is archived and read-only. Its messages are kept.</span>
                {canRestore && (
                  <Button type="button" variant="outline" size="xs" disabled={restoring} onClick={() => void handleRestoreConversation()}>
                    {restoring ? "Restoring…" : "Restore"}
                  </Button>
                )}
                {restoreFailed && <span role="alert" className="basis-full text-status-danger">We couldn’t restore this conversation. Please try again.</span>}
              </div>
            )}

            {(accessLost ?? (leftNotice ? "left" : null)) && (
              <div role="alert" className="rounded-lg border border-default bg-surface-inset px-4 py-3 text-sm text-text-secondary">
                {(accessLost ?? "left") === "left"
                  ? "You left this conversation. It no longer appears in your list."
                  : "You no longer have access to this conversation."}{" "}
                <Link className="underline" href={`${basePath}/${routeSegment}`}>
                  Start a new chat
                </Link>
              </div>
            )}

            {error && (
              <div className="rounded-lg border border-default bg-status-danger-surface px-4 py-3 text-sm text-status-danger">
                {error}
              </div>
            )}
            {conversationPlan.length > 0 && (
              <div className="pl-10">
                <PlanCard plan={conversationPlan} running={isStreaming} taskHref={(taskId) => `${basePath}/tasks/${taskId}`} />
              </div>
            )}
            {linkedObjects.length > 0 && (
              <div className="pl-10">
                <LinkedObjectsCard key={activeConversationId ?? "none"} items={linkedObjects} orgSlug={orgSlug} workspaceSlug={workspaceSlug} />
              </div>
            )}
            {pendingQuestions.length > 0 && (
              <div
                ref={questionPromptRef}
                role="group"
                aria-label="Question waiting for your answer"
                tabIndex={-1}
                data-testid="chat-question-prompt-host"
                className="rounded-xl pl-10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
              >
                <QuestionPromptCard
                  questions={pendingQuestions}
                  onAnswered={(result: QuestionAnswerSubmissionResult) => {
                    void refreshInteractiveControls()
                    void reconcile(true)
                    if (result.delivery === "continuation_run" && result.runId && activeConversationId) {
                      void (async () => {
                        try {
                          const res = await fetch(
                            `/api/agent/conversations/${activeConversationId}/run?workspaceId=${encodeURIComponent(workspaceId)}`,
                          )
                          if (!res.ok) return
                          const body = (await res.json()) as { run: SerializedRun | null }
                          if (body.run && !body.run.done) void attachToRun(body.run)
                        } catch {
                          /* best-effort stream attach */
                        }
                      })()
                    }
                  }}
                />
              </div>
            )}
            <div ref={bottomRef} />
          </div>
        </ScrollArea>
        </div>

        {selectedChildRun && (
          <ChildAgentTimeline
            run={selectedChildRun}
            allRuns={childAgentRuns}
            onSelectChildRun={selectChildRun}
            compact={isRail}
          />
        )}

        <div className={`border-t border-default bg-surface-panel ${isRail ? "p-3" : "p-3 sm:p-4"}`}>
          {/* Bounded scroll container so supervision cards above the composer never
              clip the composer below (QuestionPromptCard lives in the main transcript
              ScrollArea so multi-question prompts scroll naturally on mobile and desktop). */}
          {/* Polite announcement for screen readers; the card itself is also focused when it appears. */}
          <div role="status" aria-live="polite" className="sr-only">
            {pendingQuestions.length > 0
              ? `${pendingQuestions.length === 1 ? "A question is" : `${pendingQuestions.length} questions are`} waiting for your answer.`
              : ""}
          </div>
          {pendingQuestions.length > 0 && (selectedChildRun || !questionInView) && (
            <div className="mx-auto mb-2 flex w-full max-w-3xl">
              <Button
                type="button"
                variant="outline"
                size="xs"
                data-testid="chat-question-waiting-chip"
                aria-label={selectedChildRun ? "Question waiting in the main conversation. Go to question." : "Question waiting. Go to question."}
                onClick={jumpToQuestion}
              >
                <HelpCircle aria-hidden="true" className="text-status-warning" />
                Question waiting
              </Button>
            </div>
          )}
          {/* dvh, not vh: on iOS the keyboard shrinks the dynamic viewport. overflow-y-auto forces overflow-x to clip, so the
              -mx-1/px-1 (and -my-1/py-1) gutter keeps focus rings and shadows of the cards inside the clip box. */}
          <div className="-mx-1 -my-1 max-h-[45dvh] overflow-y-auto overscroll-contain px-1 py-1">
            {suggestion && !input.trim() && !composerDisabled && !isStreaming && (
              <div className="mx-auto mb-2 flex w-full max-w-3xl">
                <button
                  type="button"
                  data-testid="agent-prompt-suggestion"
                  className="max-w-full truncate rounded-full border border-default bg-surface-inset px-3 py-1 text-left text-sm text-text-subtle hover:bg-surface-interactive hover:text-text-primary"
                  title="Use this suggested reply"
                  onClick={() => {
                    setInput(suggestion)
                    clearSuggestion()
                    composerRef.current?.focus()
                  }}
                >
                  {suggestion}
                </button>
              </div>
            )}
            {activeConversationId && activeRecap && (
              <ThreadRecapCard
                key={activeConversationId}
                recap={activeRecap}
                collapsedByDefault={pendingQuestions.length > 0}
                compact={Boolean(
                  activeSupervision?.proposedReply ||
                    (activeSupervision && activeSupervision.pendingDecisions.length > 0),
                )}
                hideProposedReplyPill={Boolean(activeSupervision?.proposedReply)}
                hideDecisionPill={Boolean(activeSupervision && activeSupervision.pendingDecisions.length > 0)}
                onDismiss={handleDismissRecap}
                onJumpToUnread={handleJumpToRecapDivider}
                onEngage={(kind) =>
                  emitRecapTelemetry("recap_engaged", {
                    conversationId: activeConversationId,
                    kind,
                  })
                }
                className="mb-2.5"
              />
            )}
            {activeConversationId && activeSupervision?.proposedReply && (
              <ProposedReplyCard
                workspaceId={workspaceId}
                conversationId={activeConversationId}
                proposedReply={activeSupervision.proposedReply}
                now={wakeupNow}
                className="mb-2.5"
                onEditInChat={(text) => {
                  setInput(text)
                  composerRef.current?.focus()
                }}
                onApproved={(result) => {
                  void refreshInteractiveControls()
                  void reconcile(true)
                  if (result.runId) {
                    void (async () => {
                      try {
                        const res = await fetch(
                          `/api/agent/conversations/${activeConversationId}/run?workspaceId=${encodeURIComponent(workspaceId)}`,
                        )
                        if (!res.ok) return
                        const body = (await res.json()) as { run: SerializedRun | null }
                        if (body.run && !body.run.done) void attachToRun(body.run)
                      } catch {
                        /* best-effort stream attach */
                      }
                    })()
                  }
                }}
                onDiscarded={() => {
                  void refreshInteractiveControls()
                }}
              />
            )}
            {activeConversationId && activeSupervision && activeSupervision.pendingDecisions.length > 0 && (
              <DecisionCard
                conversationId={activeConversationId}
                decisions={activeSupervision.pendingDecisions}
                className="mb-2.5"
                onAnswered={() => {
                  void refreshInteractiveControls()
                  void reconcile(true)
                }}
                onDismissed={() => {
                  void refreshInteractiveControls()
                }}
              />
            )}
            {activeConversationId && activeSupervision?.managerNotes && (
              <ManagerNotesDisclosure
                notes={activeSupervision.managerNotes}
                now={wakeupNow}
                className="mb-2.5"
              />
            )}
            {pendingWakeup && !isStreaming && pendingQuestions.length === 0 && activeConversationId && (
              <div
                data-testid="chat-wakeup-banner"
                className="mb-2.5 flex items-center justify-between gap-2 rounded-xl border border-border-default bg-surface-inset px-3 py-2 text-xs"
              >
                <span className="flex min-w-0 items-center gap-2 text-text-secondary">
                  <Clock aria-hidden="true" className="size-3.5 shrink-0 text-status-info" />
                  <span className="min-w-0 truncate">
                    <span className="font-medium text-text-primary tabular-nums">
                      Resumes in {formatWakeupCountdown(pendingWakeup.fireAt, wakeupNow)}
                    </span>
                    {pendingWakeup.reason ? ` — ${pendingWakeup.reason}` : ""}
                  </span>
                </span>
                <button
                  type="button"
                  data-testid="chat-wakeup-cancel"
                  disabled={cancelingWakeup}
                  onClick={async () => {
                    if (cancelingWakeup) return
                    setCancelingWakeup(true)
                    try {
                      const qs = new URLSearchParams({ workspaceId, wakeupId: pendingWakeup.id })
                      const res = await fetch(`/api/agent/conversations/${activeConversationId}/wakeups?${qs.toString()}`, {
                        method: "DELETE",
                      })
                      if (res.ok) {
                        setWakeupState({ conversationId: activeConversationId, wakeup: null })
                      }
                    } finally {
                      setCancelingWakeup(false)
                    }
                  }}
                  className="shrink-0 rounded-md border border-border-default bg-surface-card px-2.5 py-1 text-[11px] font-medium text-text-secondary transition-colors hover:border-border-strong hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-50"
                >
                  {cancelingWakeup ? "Canceling…" : "Cancel"}
                </button>
              </div>
            )}
          </div>
          {showEmptyRailSuggestions && (
            <Suspense fallback={null}>
              <EmptyRailSuggestions
                workspaceId={workspaceId}
                enabled={showEmptyRailSuggestions}
                hasDraft={Boolean(input.trim())}
                disabled={composerDisabled}
                onFire={(promptText, snapshotPageUrl) => {
                  void send(false, false, undefined, undefined, { text: promptText, pageUrl: snapshotPageUrl })
                }}
                onEdit={(promptText) => {
                  setInput(promptText)
                  composerRef.current?.focus()
                }}
              />
            </Suspense>
          )}
          <ComposerCard
            textareaRef={composerRef}
            value={input}
            onChange={setInput}
            placeholder={participationView.placeholder}
            sendTone={participationView.sendTone}
            sendButtonText={participationView.sendButtonText}
            sendAriaLabel={participationView.sendAriaLabel}
            accented={participationView.mentioned}
            mentionOptions={mentionOptions}
            onOpenMentions={loadMentionOptions}
            onSend={() => {
              if (canQueue) queueFollowUp()
              else if (!composerDisabled && input.trim()) void send()
            }}
            textareaDisabled={composerDisabled && !canQueue}
            sendDisabled={composerDisabled || !input.trim()}
            running={Boolean(activeRun && !activeRun.done)}
            onStop={() => { setQueued(null); if (activeRun) void cancelRun(activeRun.id) }}
            stopDisabled={!canCancelRun}
            stopTitle={canCancelRun ? "Stop this run (Esc)" : "Only the person who asked, or the owner, can stop this run"}
            readOnly={Boolean(accessLost)}
            onPasteText={accessLost ? undefined : pasteGoogleLinks}
            runStartedByMe={!runStartedByOther}
            status={(runStatusLine || queued) ? (
              <>
                {runStatusLine && (
                  <span className="flex min-w-0 items-center gap-2 text-[12.5px] text-muted-foreground">
                    <Loader2 className="size-3.5 shrink-0 animate-spin motion-reduce:animate-none" aria-hidden="true" />
                    <span className="min-w-0 truncate font-medium text-foreground">{runStatusLine}</span>
                  </span>
                )}
                {queued && (
                  <AttachedChip label={queued} hint="Queued, sends when the agent finishes" onRemove={() => setQueued(null)} />
                )}
              </>
            ) : null}
            contextChips={
              pendingSeedEntity || docChip || attachedItems.length || attachedUploads.length || googleResources.length || attachError ? (
                <>
                  {attachedItems.map((i) => (
                    <AttachedChip key={`${i.type}:${i.id}`} label={i.title} hint={i.typeLabel} onRemove={() => setAttachedItems((l) => l.filter((x) => x !== i))} />
                  ))}
                  {attachedUploads.map((u) => (
                    <AttachedChip key={u.ref} label={u.name} hint="File" file onRemove={() => setAttachedUploads((l) => l.filter((x) => x !== u))} />
                  ))}
                  {googleResources.map((r) => (
                    <AttachedChip key={r.fileId} label={r.label} hint={driveConnected ? "Google Drive" : "Google Drive (not connected)"} file onRemove={() => setGoogleResources((l) => l.filter((x) => x !== r))} />
                  ))}
                  {googleResources.length > 0 && !driveConnected && agentChoices.loaded && (
                    <span className="text-xs text-muted-foreground">Connect Google Drive in <Link href="/settings/agents" className="underline underline-offset-2">Settings → Agents</Link> so the agent can read this.</span>
                  )}
                  {attachError && <span role="alert" className="text-xs text-status-danger">{attachError}</span>}
                  {pendingSeedEntity && (
                    <SeedContextChip label={pendingSeedEntity.label} summary={pendingSeedEntity.summary} sourceUrl={pendingSeedEntity.sourceUrl} onDismiss={() => setPendingSeedEntity(undefined)} />
                  )}
                  {docChip && <SeedContextChip label={docChip.label} summary={docChip.summary} sourceUrl={docChip.sourceUrl} onDismiss={() => setDocChip(null)} />}
                </>
              ) : null
            }
            chips={
              <>
                {!accessLost && (
                  <AttachMenu
                    workspaceId={workspaceId}
                    orgSlug={orgSlug}
                    workspaceSlug={workspaceSlug}
                    disabled={composerDisabled}
                    uploadCount={attachedUploads.length}
                    items={attachedItems}
                    driveConnected={driveConnected}
                    googleResources={googleResources}
                    onPickGoogle={addGoogleResource}
                    onUploaded={(u) => { setAttachError(null); setAttachedUploads((l) => [...l, u]) }}
                    onPickItem={(i) => { setAttachError(null); setAttachedItems((l) => [...l, i]) }}
                    onError={setAttachError}
                  />
                )}
                {!accessLost && (
                  <AdaptiveAgentControl
                    choices={agentChoices}
                    agentValue={agentSelection}
                    defaultAgentName={defaultAgentName}
                    onAgentChange={setAgentPick}
                    modelVisible={modelPick.visible}
                    modelValue={modelPick.model}
                    defaultModelLabel={modelPick.defaultLabel}
                    onModelChange={modelPick.select}
                    agentMode={agentMode}
                    onAgentModeChange={handleAgentModeChange}
                    shared={shared}
                    participationView={participationView}
                    disabled={composerDisabled}
                    onInsertMention={() => {
                      const mentionToken = participationView.quickMentionText
                      setInput((prev) =>
                        prev.toLowerCase().includes(mentionToken.toLowerCase())
                          ? prev
                          : `${mentionToken} ${prev.trimStart()}`,
                      )
                      composerRef.current?.focus()
                    }}
                  />
                )}
                <SubagentTeamPill
                  runs={childAgentRuns}
                  selectedChildRunId={selectedChildRun?.id ?? null}
                  onSelectChildRun={selectChildRun}
                  open={teamPopoverOpen}
                  onOpenChange={handleTeamOpenChange}
                />
              </>
            }
          />
        </div>
      </LivePreviewPanel>
    </div>
  )
}

function AttachedChip({ label, hint, file, onRemove }: { label: string; hint: string; file?: boolean; onRemove: () => void }) {
  return (
    <div title={`${hint}: ${label}`} className="inline-flex h-6 min-w-0 max-w-full items-center gap-1 rounded-md border border-border bg-muted pr-0.5 pl-2 text-xs">
      {file && <FileText className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />}
      <span className="min-w-0 truncate font-medium text-foreground">{label}</span>
      <button type="button" aria-label={`Remove ${label}`} onClick={onRemove} className="relative grid size-[18px] shrink-0 place-items-center rounded text-muted-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring">
        <XIcon className="size-3" aria-hidden="true" />
      </button>
    </div>
  )
}

function MessageRow({
  message,
  focused = false,
  userInitials,
  userId,
  shared,
  phaseLabel,
  workspaceId,
  conversationId,
  basePath,
  onInspectSubagent,
  mentionOptions,
  onOpenMentions,
  onMessageEdited,
  taskCard,
  choices,
}: {
  message: Message
  /** The message a deep link points at: ringed and marked `data-comment-focused`. */
  focused?: boolean
  userInitials: string
  userId: string
  shared: boolean
  phaseLabel?: string | null
  workspaceId: string
  conversationId: string | null
  basePath: string
  onInspectSubagent?: (subagentId: string) => void
  mentionOptions: MentionOptions
  onOpenMentions?: () => void
  onMessageEdited?: (edit: { id: string; content: string; editedAt: string }) => void
  taskCard?: CommentTaskCardData
  choices?: Pick<AgentChoices, "models" | "modelLabels">
}) {
  const isUser = message.role === "user"
  // A message with no recorded author is this tab's own, not yet reported back.
  const fromOther = shared && isUser && Boolean(message.authorUserId) && message.authorUserId !== userId
  const authorName = fromOther ? (message.authorName ?? "Participant") : null
  const harnessBadge = !isUser ? harnessBadgeForModel(message.model, choices) : null
  const stepDecisionIds = !isUser && workspaceId
    ? trackedDecisionRequestIds([...(message.toolCalls ?? []), ...(message.subagents ?? []).flatMap((agent) => agent.steps)])
    : []
  const persistedDecisionIds = !isUser && workspaceId && message.content
    ? trackedDecisionIdsFromText(message.content, basePath).filter((id) => !stepDecisionIds.includes(id))
    : []
  // Stored messages are articles with stable hooks (deep links and E2E target them); the streaming and
  // optimistic copies have no durable id, so they stay plain containers.
  const stored = message.id !== "streaming" && !isLocalMessageId(message.id)
  const Row = stored ? "article" : "div"
  return (
    <Row
      {...(stored ? { id: `message-${message.id}`, "data-testid": "conversation-message", "data-message-id": message.id } : {})}
      {...(stored && focused ? { "data-comment-focused": "true" } : {})}
      className={`flex gap-3 ${isUser && !fromOther ? "flex-row-reverse" : "flex-row"}${stored && focused ? " scroll-mt-4 rounded-xl ring-2 ring-primary/60 ring-offset-2 ring-offset-background" : ""}`}
    >
      <Avatar className="size-7 shrink-0">
        <AvatarFallback className={isUser ? "bg-surface-interactive text-text-secondary" : "bg-primary text-primary-foreground"}>
          {isUser ? (fromOther ? initialsOf(authorName) : userInitials) : <Sparkles className="size-4" aria-hidden="true" />}
        </AvatarFallback>
      </Avatar>
      <div className="flex min-w-0 max-w-[85%] flex-col gap-1">
        {authorName && <span className="px-1 text-xs text-text-subtle">{authorName}</span>}
        {!isUser && harnessBadge && (
          <span
            data-testid="message-harness-badge"
            data-harness={harnessBadge.harness}
            title={harnessBadge.title}
            className="inline-flex w-fit items-center rounded-md border border-default bg-surface-inset px-1.5 py-0.5 text-[10px] font-medium text-text-subtle"
          >
            {harnessBadge.label}
          </span>
        )}
        <div
          className={`min-w-0 rounded-xl px-4 py-2.5 text-sm ${
            isUser
              ? fromOther
                ? "border border-default bg-surface-inset text-text-primary"
                : "bg-primary text-primary-foreground"
              : "border border-default bg-surface-card text-text-primary"
          }`}
        >
          {!isUser && <AgentActivity toolCalls={message.toolCalls} plan={message.plan} subagents={message.subagents} running={message.id === "streaming"} workspaceId={workspaceId} conversationId={conversationId} basePath={basePath} onInspectSubagent={onInspectSubagent} />}
          {persistedDecisionIds.length > 0 && (
            <div className="mb-2.5 flex flex-col gap-2">
              {persistedDecisionIds.map((id) => (
                <TrackedDecisionChatCard key={id} requestId={id} basePath={basePath} />
              ))}
            </div>
          )}
          {isUser && isApprovalUpdateMessage(message.content) ? (
            <div data-testid="approval-update-message">
              <p className="mb-1 text-xs font-medium text-text-subtle">Approval update (system-generated)</p>
              <p className="whitespace-pre-wrap break-words">{message.content.slice(APPROVAL_UPDATE_PREFIX.length)}</p>
            </div>
          ) : isUser && shared ? (
            // People's words in a shared conversation render like the old Discussion did: markdown, mention chips,
            // PR chips. Private chats keep plain text (see the module doc of message-actions).
            <SharedMessageContent
              message={message}
              authorLabel={message.authorName ?? "Participant"}
              workspaceId={workspaceId}
              conversationId={conversationId}
              mentionOptions={mentionOptions}
              onOpenMentions={onOpenMentions}
              onEdited={(edit) => onMessageEdited?.(edit)}
              onPrimary={!fromOther}
              bodyClassName={fromOther ? undefined : "[&_a]:text-primary-foreground [&_code]:text-text-primary"}
            />
          ) : isUser ? (
            <p className="whitespace-pre-wrap break-words">{plainTextOf(message.content)}</p>
          ) : message.content ? (
            <>
              <Markdown>{message.content}</Markdown>
              <InlineTurnArtifacts content={message.content} />
            </>
          ) : phaseLabel ? (
            <p className="flex items-center gap-1.5 text-text-subtle">
              <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
              {phaseLabel}
            </p>
          ) : (
            <p className="text-text-subtle">…</p>
          )}
        </div>
        {taskCard && stored && <CommentTaskCard card={taskCard} startsRun={false} taskHref={`${basePath}/tasks/${taskCard.taskId}`} />}
      </div>
    </Row>
  )
}

/** Left padding of a chat-list row by spawn depth. Written out so Tailwind sees every class. */
const ROW_INDENT = ["pl-3", "pl-6", "pl-9"]

function statusOfConversation(c: AgentListConversation): BoardColumnId | null {
  if (!c.lastActivityAt) return null
  return classifyBoardCard({
    runStatus: c.runStatus ?? null,
    substatus: c.substatus ?? null,
    pendingQuestions: c.pendingQuestions,
    pendingDecisions: c.pendingDecisions,
    proposedReply: c.proposedReply ?? null,
    scheduledWakeup: c.scheduledWakeup ?? null,
    messageCount: c.messageCount ?? 1,
    lastActivityAt: c.lastActivityAt,
    reviewedAt: c.reviewedAt ?? null,
  })
}

const STATUS_STYLE: Record<
  BoardColumnId,
  { label: string; dot: string; badge: string; showInlineBadge: boolean; spinning?: boolean }
> = {
  needs_you: {
    label: "Needs you",
    dot: "bg-status-warning animate-pulse",
    badge: "bg-status-warning-surface text-status-warning",
    showInlineBadge: true,
  },
  working: {
    label: "Running",
    dot: "bg-status-info animate-pulse",
    badge: "bg-status-info-surface text-status-info",
    showInlineBadge: true,
    spinning: true,
  },
  awaiting: {
    label: "Awaiting",
    dot: "bg-status-warning animate-pulse",
    badge: "bg-status-warning-surface text-status-warning",
    showInlineBadge: true,
  },
  waiting: {
    label: "Waiting",
    dot: "bg-status-info",
    badge: "bg-status-info-surface text-status-info",
    showInlineBadge: true,
  },
  new: {
    label: "Unread",
    dot: "bg-primary",
    badge: "bg-primary/10 text-primary dark:bg-primary/20",
    showInlineBadge: true,
  },
  done: {
    label: "Done",
    dot: "bg-status-success",
    badge: "bg-status-success-surface text-status-success",
    showInlineBadge: false,
  },
  failed: {
    label: "Failed",
    dot: "bg-status-danger",
    badge: "bg-status-danger-surface text-status-danger",
    showInlineBadge: true,
  },
  ready: {
    label: "Ready",
    dot: "bg-status-neutral",
    badge: "bg-status-neutral-surface text-status-neutral",
    showInlineBadge: false,
  },
}

/** One chat-list row. With rich fields it renders a 2-line preview, inline status pills, subtask fraction, PR badge, child-agent count, and relative age. */
function ConversationRow({
  c,
  depth = 0,
  status,
  timestampMode = "created",
  active,
  basePath,
  routeSegment = "agent",
  archived,
  onSelect,
  onToggleArchived,
  onOpenTeam,
}: {
  c: AgentListConversation
  /** 0 for an ordinary chat; 1-2 for a thread started by another thread, shown under its parent. */
  depth?: number
  status: BoardColumnId | null
  /** Show created age in flat Created mode and last-activity age in Status/Squad grouped modes. */
  timestampMode?: "created" | "activity"
  active: boolean
  basePath: string
  routeSegment?: "agent" | "conversations"
  archived: boolean
  onSelect?: () => void
  onToggleArchived: () => void
  onOpenTeam?: () => void
}) {
  const archiveLabel = archived ? "Restore chat" : "Archive chat"
  const style = status ? STATUS_STYLE[status] : null
  const isUnread = status === "new" && !active
  const showDot = Boolean(style && style.showInlineBadge)
  const shortTargetCode = c.targetLabel ? c.targetLabel.split(/[·:]/)[0]?.trim() : null
  const preview =
    status === "needs_you"
      ? c.pendingDecisions?.[0]?.question ?? c.proposedReply?.text ?? c.summary
      : status === "awaiting" && c.pendingQuestions?.[0]
        ? c.pendingQuestions[0].question
        : status === "waiting" && c.scheduledWakeup
          ? `Resumes in ${formatWakeupCountdown(c.scheduledWakeup.fireAt)}${c.scheduledWakeup.reason ? ` — ${c.scheduledWakeup.reason}` : ""}`
          : status === "working"
            ? c.currentActivity
            : c.summary
  const prBadge = formatPrBadge(c.prUrl)
  const subtasks = c.subtasks && c.subtasks.total > 0 ? c.subtasks : null
  const childAgents = c.childAgents && c.childAgents.total > 0 ? c.childAgents : null
  const childBadgeLabel = childAgents
    ? `${childAgents.total} ${childAgents.total === 1 ? "sub-agent" : "sub-agents"}${
        childAgents.active > 0
          ? ` (${childAgents.active} working)`
          : childAgents.failed > 0
            ? ` (${childAgents.failed} failed)`
            : ""
      }`
    : null
  const displayTimestamp =
    timestampMode === "created" ? (c.createdAt ?? c.lastActivityAt) : (c.lastActivityAt ?? c.createdAt)
  const showMetaRow = Boolean(
    (style && style.showInlineBadge) ||
      shortTargetCode ||
      c.threadStatus === "RESOLVED" ||
      subtasks ||
      prBadge ||
      (childAgents && childBadgeLabel) ||
      displayTimestamp,
  )

  return (
    <li className="group relative" data-testid="chat-list-row" data-conversation-id={c.id}>
      <div
        data-active={active ? "true" : undefined}
        data-unread={isUnread ? "true" : undefined}
        className={cn(
          "relative rounded-lg border py-2 pr-3 text-sm transition-colors has-[a:focus-visible]:ring-2 has-[a:focus-visible]:ring-ring/40",
          ROW_INDENT[Math.min(depth, 2)],
          active
            ? "border-primary/25 bg-primary/10 text-text-primary dark:border-primary/35 dark:bg-primary/15"
            : "border-transparent text-text-secondary hover:bg-surface-interactive-hover hover:text-text-primary",
        )}
      >
        {active && (
          <span
            aria-hidden="true"
            data-testid="chat-row-active-rail"
            className="pointer-events-none absolute inset-y-1.5 left-0 w-[3px] rounded-r-full bg-primary"
          />
        )}
        {showDot && style && (
          <span
            aria-hidden="true"
            data-testid="chat-row-status-dot"
            className={cn(
              "pointer-events-none absolute right-3 top-3.5 size-2 rounded-full transition-opacity group-hover:opacity-0 group-focus-within:opacity-0",
              style.dot,
            )}
          />
        )}
        <span className="flex items-center gap-2 pr-6">
          {depth > 0 && <CornerDownRightIcon aria-label="Spawned by another thread" className="size-3 shrink-0 text-text-subtle" />}
          <Link
            href={`${basePath}/${routeSegment}?c=${c.id}`}
            onClick={onSelect}
            aria-current={active ? "page" : undefined}
            className={cn(
              "min-w-0 flex-1 truncate focus-visible:outline-none after:absolute after:inset-0 after:rounded-lg",
              active || isUnread ? "font-semibold text-text-primary" : "font-medium",
            )}
          >
            {c.title || "Untitled chat"}
          </Link>
        </span>
        {preview && (
          <span className="mt-0.5 block truncate text-xs text-text-subtle">
            {preview}
          </span>
        )}
        {showMetaRow && (
          <span className="mt-1 flex flex-wrap items-center gap-1.5 text-xs">
            {displayTimestamp && (
              <span className="tabular-nums text-text-subtle" suppressHydrationWarning>
                {formatRelativeTime(displayTimestamp)}
              </span>
            )}
            {shortTargetCode && (
              <span className="max-w-[96px] truncate rounded border border-border-default bg-surface-card px-1.5 py-0.5 text-[10px] font-medium text-text-secondary">
                {shortTargetCode}
              </span>
            )}
            {c.threadStatus === "RESOLVED" && (
              <span className="rounded bg-status-success-surface px-1.5 py-0.5 text-[10px] font-medium text-status-success">
                Resolved
              </span>
            )}
            {subtasks && (
              <span className="rounded bg-surface-card px-1.5 py-0.5 text-[11px] tabular-nums text-text-subtle">
                {subtasks.completed}/{subtasks.total}
              </span>
            )}
            {prBadge && (
              <span className="inline-flex items-center gap-0.5 rounded bg-status-success-surface px-1.5 py-0.5 text-[11px] font-medium text-status-success">
                <GitPullRequest aria-hidden="true" className="size-2.5" />
                #{prBadge.number}
              </span>
            )}
            {childAgents && childBadgeLabel && (
              onOpenTeam ? (
                <Link
                  href={`${basePath}/${routeSegment}?c=${c.id}&team=1`}
                  onClick={(e) => {
                    if (active) e.preventDefault()
                    onOpenTeam()
                  }}
                  data-testid="chat-row-child-agents"
                  aria-label={childBadgeLabel}
                  title={childBadgeLabel}
                  className={cn(
                    "relative z-10 inline-flex items-center gap-0.5 rounded border px-1.5 py-0.5 text-[11px] font-medium tabular-nums transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
                    childAgents.active > 0
                      ? "border-status-info/30 bg-status-info-surface text-status-info"
                      : childAgents.failed > 0
                        ? "border-status-danger/30 bg-status-danger-surface text-status-danger"
                        : "border-border-default bg-surface-card text-text-subtle hover:text-text-primary",
                  )}
                >
                  <span aria-hidden="true">◉</span>
                  <span>{childAgents.total}</span>
                </Link>
              ) : (
                <span
                  data-testid="chat-row-child-agents"
                  aria-label={childBadgeLabel}
                  className="inline-flex items-center gap-0.5 rounded bg-surface-card px-1.5 py-0.5 text-[11px] tabular-nums text-text-subtle"
                >
                  <span aria-hidden="true">◉</span>
                  <span>{childAgents.total}</span>
                </span>
              )
            )}
            {style && style.showInlineBadge && (
              <span
                data-testid="chat-row-status-badge"
                className={cn("ml-auto inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium", style.badge)}
              >
                {style.spinning && <Loader2 aria-hidden="true" className="size-2.5 animate-spin" />}
                {style.label}
              </span>
            )}
          </span>
        )}
      </div>
      <Button
        variant="ghost"
        size="icon-sm"
        className="absolute right-1 top-1.5 z-10 opacity-0 focus-visible:opacity-100 group-hover:opacity-100"
        onClick={onToggleArchived}
        aria-label={archiveLabel}
        title={archiveLabel}
      >
        {archived ? <ArchiveRestore aria-hidden="true" /> : <Archive aria-hidden="true" />}
      </Button>
    </li>
  )
}
