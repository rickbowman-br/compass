/**
 * Read access for the agent chat UI (Phase 4). Who may see a conversation is
 * decided in one place, lib/agent-conversation-access.ts; these
 * helpers go through it rather than restating the predicate, so a user only
 * ever reads conversations they can access in a workspace they belong to.
 */

import getPrisma from "@/lib/db"
import type { AppPrismaClient } from "@/lib/db"
import { agentParticipantsAvailable } from "@/lib/agent-conversation-participants"
import { sanitizeAuthorLabel } from "@/lib/agent-author-label"
import { accessibleConversationsWhere, ownedConversationsWhere } from "@/lib/agent-conversation-access"
import { canEditMessage, effectiveAuthorId, isWorkspaceAdmin, loadAccessibleConversation } from "@/lib/conversation-messages"
import { withConflictRetry } from "@/lib/transaction-conflict"

export type ConversationSummary = {
  id: string
  title: string | null
  createdAt: Date
  updatedAt: Date
}

export type ChatMessage = {
  id: string
  role: string
  content: string
  createdAt: Date
  /**
   * Who sent a user message. A message that predates sharing carries no
   * author on disk and is reported as the conversation owner's; assistant messages
   * are `null` because the agent is not a participant.
   */
  authorUserId: string | null
  authorName: string | null
  /** When a person last changed the text, or null if never. Drives the "Edited" marker. */
  editedAt: Date | null
  /** "HUMAN" | "AGENT" | "EXTERNAL" | "SYSTEM"; null on rows that predate migration 124. */
  authorType: string | null
  /** "MESSAGE" | "COMMENT" | "PLAN_PROPOSAL" | "SYSTEM_RESOLUTION"; null on older rows. */
  messageKind: string | null
  /** Computed on the server for the caller (author, or workspace admin); the client never infers it. */
  canEdit: boolean
  /** Always false until messages can be archived (TASK-195 S2). */
  canDelete: boolean
  /** Model id that produced an assistant message, or null for user messages / legacy rows. */
  model?: string | null
}

/**
 * The conversations a user can access in a workspace, most-recently-updated first.
 * Archived chats are excluded unless `archived` is true, in which case ONLY archived
 * chats are returned.
 */
export async function listAgentConversations(
  workspaceId: string,
  userId: string,
  { archived = false }: { archived?: boolean } = {}
): Promise<ConversationSummary[]> {
  const prisma = getPrisma()
  return prisma.agentConversation.findMany({
    where: { ...accessibleConversationsWhere(workspaceId, userId), archivedAt: archived ? { not: null } : null },
    orderBy: { updatedAt: "desc" },
    select: { id: true, title: true, createdAt: true, updatedAt: true },
    take: 50,
  })
}

export type ConversationSearchResult = ConversationSummary & {
  /** Short excerpt around the first matching message, or null for a title-only match. */
  snippet: string | null
}

export const CONVERSATION_SEARCH_MAX_QUERY = 100
export const CONVERSATION_SEARCH_LIMIT = 30
const SNIPPET_RADIUS = 60

/** A one-line excerpt of `content` centred on the first case-insensitive hit of `q`. */
export function buildSnippet(content: string, q: string): string {
  const flat = content.replace(/\s+/g, " ").trim()
  const at = flat.toLowerCase().indexOf(q.toLowerCase())
  if (at < 0) return flat.slice(0, SNIPPET_RADIUS * 2)
  const start = Math.max(0, at - SNIPPET_RADIUS)
  const end = Math.min(flat.length, at + q.length + SNIPPET_RADIUS)
  return (start > 0 ? "…" : "") + flat.slice(start, end) + (end < flat.length ? "…" : "")
}

/**
 * Whole-conversation search: conversations the user can access whose title or any
 * message contains `query` (case-insensitive substring; works on both DSQL and plain
 * Postgres, no extensions). Builds on the shared access predicate so results can never
 * include a conversation the caller may not see.
 */
export async function searchAgentConversations(
  workspaceId: string,
  userId: string,
  query: string
): Promise<ConversationSearchResult[]> {
  const q = query.trim().slice(0, CONVERSATION_SEARCH_MAX_QUERY)
  if (!q) return []
  const prisma = getPrisma()
  const match = { contains: q, mode: "insensitive" as const }
  const access = accessibleConversationsWhere(workspaceId, userId)
  const rows = await prisma.agentConversation.findMany({
    where: {
      AND: [access, { archivedAt: null }, { OR: [{ title: match }, { messages: { some: { content: match } } }] }],
    },
    orderBy: { updatedAt: "desc" },
    select: { id: true, title: true, createdAt: true, updatedAt: true },
    take: CONVERSATION_SEARCH_LIMIT,
  })
  if (rows.length === 0) return []

  const hits = await prisma.agentMessage.findMany({
    where: { conversationId: { in: rows.map((r) => r.id) }, content: match },
    orderBy: { createdAt: "desc" },
    select: { conversationId: true, content: true },
    take: rows.length * 5,
  })
  const snippets = new Map<string, string>()
  for (const hit of hits) {
    if (!snippets.has(hit.conversationId)) snippets.set(hit.conversationId, buildSnippet(hit.content, q))
  }
  return rows.map((r) => ({ ...r, snippet: snippets.get(r.id) ?? null }))
}

/**
 * Messages for one conversation, oldest-first. Returns null if the conversation
 * doesn't exist or this user can't access it in this workspace (no data leak).
 */
export async function getAgentConversationMessages(
  conversationId: string,
  workspaceId: string,
  userId: string,
  options: {
    /**
     * Polling cursor: only messages created at or after this instant. Inclusive on
     * purpose, so two messages sharing a millisecond cannot be skipped; callers
     * dedupe by id.
     */
    after?: Date
    /**
     * With `after`, also return every message that has been edited, however old. A poll that only asks for new messages
     * would never see somebody else's edit to an older one. Edited rows are few, and callers merge by id.
     */
    includeEdited?: boolean
  } = {}
): Promise<ChatMessage[] | null> {
  const prisma = getPrisma()
  const conversation = await loadAccessibleConversation(prisma, { conversationId, workspaceId, userId })
  if (!conversation) return null
  const access = { ownerUserId: conversation.userId }
  const withAuthor = await agentParticipantsAvailable(prisma)
  const rows = await prisma.agentMessage.findMany({
    where: {
      conversationId,
      ...(options.after
        ? options.includeEdited && withAuthor
          ? { OR: [{ createdAt: { gte: options.after } }, { editedAt: { not: null } }] }
          : { createdAt: { gte: options.after } }
        : {}),
    },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: withAuthor
      ? { id: true, role: true, content: true, createdAt: true, model: true, authorUserId: true, authorType: true, messageKind: true, editedAt: true }
      : { id: true, role: true, content: true, createdAt: true, model: true },
  })

  const authored = rows.map((row) => ({
    row,
    authorUserId:
      row.role === "user" ? ((row as { authorUserId?: string | null }).authorUserId ?? access.ownerUserId) : null,
  }))
  const ids = [...new Set(authored.flatMap((a) => (a.authorUserId ? [a.authorUserId] : [])))]
  const users = ids.length
    ? await prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, email: true } })
    : []
  const names = new Map(users.map((u) => [u.id, sanitizeAuthorLabel(u.name, u.email)]))

  type Extra = { authorType?: string | null; messageKind?: string | null; editedAt?: Date | null; model?: string | null }
  // The admin lookup is only needed when somebody else's words are in play, so a plain own-messages read costs nothing extra.
  const editContext = { ownerUserId: conversation.userId, visibility: conversation.visibility, isInterview: conversation.interviewProcessingJson != null, userId, archived: conversation.archivedAt != null }
  // Rights use the RAW stored author (null stays null for a mirror-origin comment whose author is unknown); `authorUserId` above is only the display fallback.
  const storedAuthor = (row: unknown) => (row as { authorUserId?: string | null }).authorUserId ?? null
  const needsAdmin = authored.some(({ row }) => row.role === "user" && effectiveAuthorId({ authorUserId: storedAuthor(row), messageKind: (row as Extra).messageKind ?? null }, conversation.userId) !== userId)
  const isAdmin = needsAdmin && conversation.visibility === "WORKSPACE" ? await isWorkspaceAdmin(prisma, workspaceId, userId) : false

  return authored.map(({ row, authorUserId }) => {
    const extra = row as Extra
    const authorType = extra.authorType ?? null
    const messageKind = extra.messageKind ?? null
    return {
      id: row.id,
      role: row.role,
      content: row.content,
      createdAt: row.createdAt,
      authorUserId,
      authorName: authorUserId ? (names.get(authorUserId) ?? null) : null,
      editedAt: extra.editedAt ?? null,
      authorType,
      messageKind,
      canEdit: canEditMessage(
        { role: row.role, content: row.content, authorUserId: storedAuthor(row), authorType, messageKind },
        { ...editContext, isAdmin },
      ),
      // There is no per-message delete in the shared-conversation model (archive is the only removal, see lib/conversation-archive.ts).
      // The field stays, always false, because it is part of the wire contract the panel and /conversations page already parse.
      canDelete: false,
      model: row.role === "assistant" ? (extra.model ?? null) : null,
    }
  })
}

/**
 * Stamp or clear `archivedAt` without disturbing `updatedAt`.
 *
 * Prisma's updatedAt write extension sets `now` on any update that omits the column, which would reorder every list, so
 * the conversation's own value is written back explicitly. That value is re-read here (inside the caller's transaction)
 * and the write is compare-and-set on it: if a message bumped `updatedAt` in between, the write matches no row and is
 * retried against the new value, so a concurrent bump is never reverted. Returns whether anything changed (false when the
 * row is already in the requested state or is gone), so repeats are no-ops.
 */
export async function stampConversationArchived(
  db: Pick<AppPrismaClient, "agentConversation">,
  input: { conversationId: string; workspaceId: string; archived: boolean; now?: Date },
): Promise<boolean> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const current = await db.agentConversation.findUnique({
      where: { id: input.conversationId },
      select: { archivedAt: true, updatedAt: true },
    })
    if (!current || (current.archivedAt != null) === input.archived) return false
    const { count } = await db.agentConversation.updateMany({
      where: {
        id: input.conversationId,
        workspaceId: input.workspaceId,
        updatedAt: current.updatedAt,
        archivedAt: input.archived ? null : { not: null },
      },
      data: { archivedAt: input.archived ? (input.now ?? new Date()) : null, updatedAt: current.updatedAt },
    })
    if (count > 0) return true
  }
  throw new Error("Could not update the conversation; please try again.")
}

/**
 * Archive or restore a PRIVATE conversation. Owner-only: a participant who wants a shared chat out of their way leaves
 * it instead. Returns false when the caller is not the owner (or has no access), which routes report as 404.
 */
export async function setAgentConversationArchived(
  conversationId: string,
  workspaceId: string,
  userId: string,
  archived: boolean
): Promise<boolean> {
  const prisma = getPrisma()
  const owned = await prisma.agentConversation.findFirst({
    where: { id: conversationId, ...ownedConversationsWhere(workspaceId, userId) },
    select: { id: true },
  })
  if (!owned) return false
  await withConflictRetry(() => stampConversationArchived(prisma, { conversationId, workspaceId, archived }))
  return true
}
