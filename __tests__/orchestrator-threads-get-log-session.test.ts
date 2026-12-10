/**
 * threads_get_log (lib/orchestrator/mcp-tools.ts) reads a thread's run events directly. The run channel's `session` events carry a whole
 * transcript for the next turn, so they must never be part of what this tool returns, whether or not a type filter is given.
 */
import { describe, expect, it, vi } from "vitest"
import { handleThreadsGetLog, type OrchestratorToolDeps } from "@/lib/orchestrator/mcp-tools"
import type { CallingThreadContext } from "@/lib/orchestrator/scope"

const caller: CallingThreadContext = {
  runId: "run-1",
  conversationId: "11111111-1111-1111-1111-111111111111",
  workspaceId: "22222222-2222-2222-2222-222222222222",
  userId: "33333333-3333-3333-3333-333333333333",
  agentId: null,
  squadId: null,
  orchestrator: null,
}

function setup() {
  const findMany = vi.fn(async () => [])
  const conversation = { id: caller.conversationId, workspaceId: caller.workspaceId, userId: caller.userId, title: "Thread", squadId: null, archivedAt: null, summary: null, prUrl: null, updatedAt: new Date(0) }
  const prisma = {
    agentConversation: { findFirst: async () => conversation },
    agentRun: { findMany: async () => [{ id: "run-1" }] },
    agentRunEvent: { findMany },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any
  const deps: OrchestratorToolDeps = { prisma, resolveCaller: async () => caller }
  return { deps, findMany }
}
const typeFilter = (findMany: ReturnType<typeof vi.fn>) => (findMany.mock.calls[0] as unknown as [{ where: { type: unknown } }])[0].where.type

describe("handleThreadsGetLog and session events", () => {
  it("excludes session events when no type is asked for", async () => {
    const { deps, findMany } = setup()
    await handleThreadsGetLog({}, deps)
    expect(typeFilter(findMany)).toEqual({ not: "session" })
  })

  it("keeps an ordinary type filter", async () => {
    const { deps, findMany } = setup()
    await handleThreadsGetLog({ type: "status" }, deps)
    expect(typeFilter(findMany)).toBe("status")
  })

  it("does not return session events even when they are asked for by name", async () => {
    const { deps, findMany } = setup()
    await handleThreadsGetLog({ type: "session" }, deps)
    expect(typeFilter(findMany)).toEqual({ not: "session" })
  })
})
