/**
 * `docs` events (lib/agent-runs.ts): the run channel's docs phase stores the sandbox's doc tree as ordinary events. Only the
 * app's own (trusted) channel may do that, the pieces must not eat the run's event/byte budget, and the transcript endpoints
 * must never hand their content to a browser.
 */
import { describe, expect, it, vi } from "vitest"

vi.mock("@/lib/agent-sandbox", () => ({ stopSandboxByName: vi.fn() }))
vi.mock("@/lib/agent-mcp-key", () => ({ revokeAgentMcpKey: vi.fn() }))
vi.mock("@/lib/pm-agent-service", () => ({ finishInterviewProcessing: vi.fn(), reportPmAgentFailure: vi.fn() }))

import { MAX_RETAINED_DOCS_EVENTS, appendAgentRunEvents, hashAgentRunWorkerToken, listAgentRunEvents } from "@/lib/agent-runs"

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
function fakePrisma(row: Record<string, unknown>, storedDocsEvents = 0) {
  const prisma: Any = {
    agentRun: { findUnique: vi.fn().mockResolvedValue(row), updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
    agentRunEvent: { findMany: vi.fn().mockResolvedValue([]), createMany: vi.fn().mockResolvedValue({}), count: vi.fn().mockResolvedValue(storedDocsEvents) },
    agentAuditLog: { createMany: vi.fn().mockResolvedValue({}) },
  }
  prisma.$transaction = (fn: (tx: Any) => Promise<unknown>) => fn(prisma)
  return prisma
}
const docsEvent = (seq: number) => ({ seq, type: "docs" as const, payload: { kind: "docs", id: "u", part: "data", index: seq, data: "AAAA" } })

describe("appendAgentRunEvents, docs pieces", () => {
  it("refuses docs events from the HTTP callback, even with a valid worker token", async () => {
    const prisma = fakePrisma(runRow())
    await expect(appendAgentRunEvents({ prisma, runId: RUN_ID, rawToken: TOKEN, events: [docsEvent(1)], now: NOW })).rejects.toMatchObject({ status: 400, code: "INVALID_EVENT_TYPE" })
    expect(prisma.agentRunEvent.createMany).not.toHaveBeenCalled()
  })

  it("stores them for the trusted channel without counting them against the run budget", async () => {
    const prisma = fakePrisma(runRow({ eventCount: 1_999 }))
    await expect(appendAgentRunEvents({ prisma, runId: RUN_ID, trusted: true, events: [docsEvent(1), docsEvent(2), docsEvent(3)], now: NOW })).resolves.toMatchObject({ acceptedSeqs: [1, 2, 3] })
    const rows = prisma.agentRunEvent.createMany.mock.calls[0][0].data as { payloadJson: string }[]
    expect(rows.every((row) => JSON.parse(row.payloadJson).data === "AAAA")).toBe(true)
    // lastSeq moves; the counters do not (1,999 would otherwise tip over the 2,000 cap).
    expect(prisma.agentRun.updateMany.mock.calls[0][0].data).toMatchObject({ lastSeq: 3, eventCount: 1_999, payloadBytes: 0 })
  })

  it("keeps the row but drops the content, and counts it, once a run holds the allowed number of pieces", async () => {
    const prisma = fakePrisma(runRow(), MAX_RETAINED_DOCS_EVENTS)
    await appendAgentRunEvents({ prisma, runId: RUN_ID, trusted: true, events: [docsEvent(1)], now: NOW })
    const rows = prisma.agentRunEvent.createMany.mock.calls[0][0].data as { payloadJson: string }[]
    expect(JSON.parse(rows[0].payloadJson)).toEqual({ kind: "docs", dropped: true })
    expect(prisma.agentRun.updateMany.mock.calls[0][0].data).toMatchObject({ eventCount: 1 })
  })

  it("does not change how other event types are counted", async () => {
    const prisma = fakePrisma(runRow())
    await appendAgentRunEvents({ prisma, runId: RUN_ID, trusted: true, events: [{ seq: 1, type: "agent", payload: { type: "assistant" } }], now: NOW })
    expect(prisma.agentRun.updateMany.mock.calls[0][0].data).toMatchObject({ eventCount: 1 })
    expect(prisma.agentRunEvent.count).not.toHaveBeenCalled()
  })
})

describe("listAgentRunEvents", () => {
  it("never returns the content of a docs event, but keeps its place in the sequence", async () => {
    const prisma: Any = {
      agentRunEvent: {
        findMany: vi.fn().mockResolvedValue([
          { seq: 1, type: "agent", payloadJson: '{"a":1}', createdAt: NOW },
          { seq: 2, type: "docs", payloadJson: '{"kind":"docs","data":"secret"}', createdAt: NOW },
        ]),
      },
    }
    const events = await listAgentRunEvents({ prisma, runId: RUN_ID })
    expect(events.map((e: Any) => [e.seq, e.payloadJson])).toEqual([[1, '{"a":1}'], [2, "null"]])
  })
})
