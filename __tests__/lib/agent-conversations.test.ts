import { describe, it, expect, vi, beforeEach } from "vitest"
import { accessibleConversationsWhere } from "@/lib/agent-conversation-access"

const mockPrisma = {
  agentConversation: { findMany: vi.fn(), findFirst: vi.fn() },
  agentMessage: { findMany: vi.fn() },
  agentConversationParticipant: { findFirst: vi.fn() },
  user: { findMany: vi.fn() },
}
vi.mock("@/lib/db", () => ({ default: () => mockPrisma }))

import { resetAgentParticipantsAvailabilityCache } from "@/lib/agent-conversation-participants"
import { listAgentConversations, getAgentConversationMessages } from "@/lib/agent-conversations"

beforeEach(() => {
  vi.clearAllMocks()
  resetAgentParticipantsAvailabilityCache()
  mockPrisma.user.findMany.mockResolvedValue([])
})

describe("listAgentConversations", () => {
  it("scopes to (workspaceId, userId), newest first", async () => {
    mockPrisma.agentConversation.findMany.mockResolvedValue([
      { id: "c1", title: "Hi", createdAt: new Date(), updatedAt: new Date() },
    ])
    const res = await listAgentConversations("ws-1", "user-1")
    expect(res).toHaveLength(1)
    expect(mockPrisma.agentConversation.findMany).toHaveBeenCalledWith({
      where: { ...accessibleConversationsWhere("ws-1", "user-1"), archivedAt: null },
      orderBy: { updatedAt: "desc" },
      select: { id: true, title: true, createdAt: true, updatedAt: true },
      take: 50,
    })
  })
})

describe("getAgentConversationMessages", () => {
  it("returns null for a conversation not owned by the user in the workspace (no leak)", async () => {
    mockPrisma.agentConversation.findFirst.mockResolvedValue(null)
    const res = await getAgentConversationMessages("c-x", "ws-1", "user-1")
    expect(res).toBeNull()
    expect(mockPrisma.agentConversation.findFirst).toHaveBeenCalledWith({
      where: { id: "c-x", ...accessibleConversationsWhere("ws-1", "user-1") },
      select: { userId: true, visibility: true, interviewProcessingJson: true, archivedAt: true, title: true, summary: true, updatedAt: true },
    })
    expect(mockPrisma.agentMessage.findMany).not.toHaveBeenCalled()
  })

  it("returns messages oldest-first when owned", async () => {
    mockPrisma.agentConversation.findFirst.mockResolvedValue({ userId: "user-1" })
    mockPrisma.agentMessage.findMany.mockResolvedValue([
      { id: "m1", role: "user", content: "hi", createdAt: new Date(), authorUserId: null, model: null },
      { id: "m2", role: "assistant", content: "hello", createdAt: new Date(), authorUserId: null, model: "gemini-4-neon-high" },
    ])
    const res = await getAgentConversationMessages("c1", "ws-1", "user-1")
    expect(res).toHaveLength(2)
    expect(res?.[0].model).toBeNull()
    expect(res?.[1].model).toBe("gemini-4-neon-high")
    expect(mockPrisma.agentMessage.findMany).toHaveBeenCalledWith({
      where: { conversationId: "c1" },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      select: { id: true, role: true, content: true, createdAt: true, model: true, authorUserId: true, authorType: true, messageKind: true, editedAt: true },
    })
  })
})
