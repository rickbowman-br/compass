/**
 * `session` events (lib/agent-runs.ts): the run channel's session phase stores the sandbox's transcript as ordinary events. Only the
 * app's own (trusted) channel may do that, the pieces must not eat the run's event/byte budget (up to a bound), and the transcript
 * endpoints must never hand their content to a browser.
 */
import { describe, expect, it, vi } from "vitest"

vi.mock("@/lib/agent-sandbox", () => ({ stopSandboxByName: vi.fn() }))
vi.mock("@/lib/agent-mcp-key", () => ({ revokeAgentMcpKey: vi.fn() }))
vi.mock("@/lib/pm-agent-service", () => ({ finishInterviewProcessing: vi.fn(), reportPmAgentFailure: vi.fn() }))

import { MAX_RETAINED_SESSION_EVENTS, appendAgentRunEvents, hashAgentRunWorkerToken, listAgentRunEvents } from "@/lib/agent-runs"
import { MAX_AGENT_SESSION_BYTES } from "@/lib/agent-session"
import { MAX_SESSION_PIECES } from "@/lib/agent-run-session-protocol"

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any
const NOW = new Date("2026-11-06T12:00:00.000Z")
const RUN_ID = "22222222-2222-4222-8222-222222222222"
const TOKEN = "t".repeat(43)

function runRow(overrides: Record<string, unknown> = {}) {
  return {
    id: RUN_ID, conversationId: "c-1", workspaceId: "ws-1", userId: "u-1", status: "RUNNING", kind: "CHAT", claimId: null, apiKeyId: null,
    sandboxName: "compass-agent-conv-x", packProvenance: "[]", model: null, workerTokenHash: hashAgentRunWorkerToken(TOKEN),
    deadlineAt: new Date(NOW.getTime() + 60_000), lastSeq: 0, eventCount: 0, payloadBytes: 0, ...overrides,
  }
}
function fakePrisma(row: Record<string, unknown>, storedSessionEvents = 0) {
  const prisma: Any = {
    agentRun: { findUnique: vi.fn().mockResolvedValue(row), updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
    agentRunEvent: { findMany: vi.fn().mockResolvedValue([]), createMany: vi.fn().mockResolvedValue({}), count: vi.fn().mockResolvedValue(storedSessionEvents) },
    agentAuditLog: { createMany: vi.fn().mockResolvedValue({}) },
  }
  prisma.$transaction = (fn: (tx: Any) => Promise<unknown>) => fn(prisma)
  return prisma
}
const piece = (seq: number) => ({ seq, type: "session" as const, payload: { kind: "session", id: "u", part: "data", index: seq, data: "AAAA" } })

describe("appendAgentRunEvents, session pieces", () => {
  it("refuses session events from the HTTP callback, even with a valid worker token", async () => {
    const prisma = fakePrisma(runRow())
    await expect(appendAgentRunEvents({ prisma, runId: RUN_ID, rawToken: TOKEN, events: [piece(1)], now: NOW })).rejects.toMatchObject({ status: 400, code: "INVALID_EVENT_TYPE" })
    expect(prisma.agentRunEvent.createMany).not.toHaveBeenCalled()
  })

  it("stores them for the trusted channel without counting them against the run budget", async () => {
    const prisma = fakePrisma(runRow({ eventCount: 1_999 }))
    await expect(appendAgentRunEvents({ prisma, runId: RUN_ID, trusted: true, events: [piece(1), piece(2), piece(3)], now: NOW })).resolves.toMatchObject({ acceptedSeqs: [1, 2, 3] })
    const rows = prisma.agentRunEvent.createMany.mock.calls[0][0].data as { payloadJson: string }[]
    expect(rows.every((row) => JSON.parse(row.payloadJson).data === "AAAA")).toBe(true)
    expect(prisma.agentRun.updateMany.mock.calls[0][0].data).toMatchObject({ lastSeq: 3, eventCount: 1_999, payloadBytes: 0 })
  })

  it("keeps the row but drops the content, and counts it, once a run holds the allowed number of pieces", async () => {
    const prisma = fakePrisma(runRow(), MAX_RETAINED_SESSION_EVENTS)
    await appendAgentRunEvents({ prisma, runId: RUN_ID, trusted: true, events: [piece(1)], now: NOW })
    const rows = prisma.agentRunEvent.createMany.mock.calls[0][0].data as { payloadJson: string }[]
    expect(JSON.parse(rows[0].payloadJson)).toEqual({ kind: "session", dropped: true })
    expect(prisma.agentRun.updateMany.mock.calls[0][0].data).toMatchObject({ eventCount: 1 })
  })

  it("has room for the largest transcript the app accepts, and for no more than a bounded number of pieces", () => {
    const piecesNeeded = Math.ceil(MAX_AGENT_SESSION_BYTES / 30_000)
    expect(MAX_RETAINED_SESSION_EVENTS).toBeGreaterThanOrEqual(piecesNeeded)
    expect(MAX_SESSION_PIECES).toBeGreaterThanOrEqual(piecesNeeded)
    expect(MAX_RETAINED_SESSION_EVENTS).toBeLessThanOrEqual(MAX_SESSION_PIECES)
  })

  it("does not change how other event types are counted", async () => {
    const prisma = fakePrisma(runRow())
    await appendAgentRunEvents({ prisma, runId: RUN_ID, trusted: true, events: [{ seq: 1, type: "agent", payload: { type: "assistant" } }], now: NOW })
    expect(prisma.agentRun.updateMany.mock.calls[0][0].data).toMatchObject({ eventCount: 1 })
    expect(prisma.agentRunEvent.count).not.toHaveBeenCalled()
  })
})

describe("listAgentRunEvents", () => {
  it("never returns the content of a session event, but keeps its place in the sequence", async () => {
    const prisma: Any = {
      agentRunEvent: {
        findMany: vi.fn().mockResolvedValue([
          { seq: 1, type: "agent", payloadJson: '{"a":1}', createdAt: NOW },
          { seq: 2, type: "session", payloadJson: '{"kind":"session","data":"secret"}', createdAt: NOW },
        ]),
      },
    }
    const events = await listAgentRunEvents({ prisma, runId: RUN_ID })
    expect(events.map((e: Any) => [e.seq, e.payloadJson])).toEqual([[1, '{"a":1}'], [2, "null"]])
  })
})
